import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { loadQqGroupSessions } from "./lib/qq-groups.mjs";
import {
  createQqBot,
  sendProactiveGroupText,
} from "./lib/qq-delivery.mjs";

const coreRoot = resolve(process.env.DOTA_AGENT_ROOT || process.cwd());
const shadowMode = process.argv.includes("--shadow");
const statePath = resolve(
  process.env.CIRCLE_MATCH_STATE_FILE ||
    join(
      coreRoot,
      shadowMode
        ? "data/circle-matches/shadow-state.json"
        : "data/circle-matches/state.json",
    ),
);
const accountId = positiveInteger(
  process.env.CIRCLE_ACCOUNT_ID || "185012790",
  "CIRCLE_ACCOUNT_ID",
);
const displayName = process.env.CIRCLE_MATCH_DISPLAY_NAME?.trim() || "圈哥";
const targetGroup = process.env.CIRCLE_MATCH_QQ_GROUP_OPENID?.trim();
const dryRun = process.argv.includes("--dry-run");
const signal = new AbortController();

const {
  SteamMatchHistoryClient,
  SteamMatchApiError,
  advanceMatchMonitor,
  buildCircleMatchMessage,
  buildCircleMatchPendingMessage,
  duePendingMatches,
  generateCircleMatchComment,
  groupsNeedingDelivery,
  groupsNeedingMatchNotice,
  resolveCircleMatchDetails,
  readMatchMonitorState,
  recordMatchCommentContext,
  recordMatchDelivery,
  recordMatchNotice,
  recordPendingFailure,
  resolveMatchPollInterval,
  writeMatchMonitorState,
  isCircleMatchPushEligible,
  DEFAULT_MATCH_POLL_INTERVAL_MS,
} = await import(
  pathToFileURL(join(coreRoot, "dist/src/dota/match-subscription.js")).href
);
const { loadConfig } = await import(
  pathToFileURL(join(coreRoot, "dist/src/config.js")).href
);
const { JsonLogger } = await import(
  pathToFileURL(join(coreRoot, "dist/src/logger.js")).href
);
const { OpenDotaHttp } = await import(
  pathToFileURL(join(coreRoot, "dist/src/dota/http.js")).href
);
const { OpenDotaClient } = await import(
  pathToFileURL(join(coreRoot, "dist/src/dota/client.js")).href
);

const intervalMs = resolveMatchPollInterval(
  process.env.CIRCLE_MATCH_POLL_MS || String(DEFAULT_MATCH_POLL_INTERVAL_MS),
);
const config = loadConfig(undefined, { requireQqCredentials: false });
const environmentProxy =
  process.env.OPENDOTA_PROXY_URL ||
  process.env.HTTPS_PROXY ||
  process.env.HTTP_PROXY ||
  "";
if (environmentProxy) {
  config.openDota.proxyUrl = environmentProxy;
}
const logger = new JsonLogger(config.server.logLevel);
const steam = new SteamMatchHistoryClient({
  apiKey: requireEnv("STEAM_API_KEY"),
  ...(process.env.STEAM_PROXY_URL
    ? { proxyUrl: process.env.STEAM_PROXY_URL }
    : {}),
});
const openDotaHttp = new OpenDotaHttp(
  {
    baseUrl: config.openDota.baseUrl,
    apiKey: config.openDota.apiKey,
    proxyUrl: config.openDota.proxyUrl,
    proxyUsername: config.openDota.proxyUsername,
    proxyPassword: config.openDota.proxyPassword,
    timeoutMs: config.openDota.timeoutMs,
    maxRetries: config.openDota.maxRetries,
    rateLimitPerMinute: config.openDota.rateLimitPerMinute,
  },
  logger,
);
const heroData = new OpenDotaClient(config, logger);
let heroConstants;
let qqBot;
let stopping = false;

process.once("SIGINT", stop);
process.once("SIGTERM", stop);

main().catch(async (error) => {
  logger.error("circle match monitor failed", {
    error: error instanceof Error ? error.message : String(error),
  });
  await closeResources();
  process.exitCode = 1;
});

async function main() {
  await heroData.initialize();
  const state = await readMatchMonitorState(statePath);

  do {
    const startedAt = Date.now();
    let delayMs = intervalMs;
    try {
      const result = await checkOnce(state);
      logger.info("circle match poll", result);
      if (
        result.newMatches > 0 ||
        result.deliveries > 0 ||
        result.notices > 0 ||
        result.failures > 0 ||
        result.baselined ||
        result.stateChanged
      ) {
        await writeMatchMonitorState(statePath, state);
      }
    } catch (error) {
      logger.error("circle match check failed", {
        error: error instanceof Error ? error.message : String(error),
        status: error instanceof SteamMatchApiError ? error.status : undefined,
      });
      if (error instanceof SteamMatchApiError && error.retryAfterMs) {
        delayMs = Math.max(intervalMs, error.retryAfterMs);
      } else if (error instanceof SteamMatchApiError && error.status === 429) {
        delayMs = 60_000;
      } else {
        delayMs = Math.min(Math.max(intervalMs * 2, 15_000), 60_000);
      }
    }

    if (dryRun) {
      break;
    }
    const elapsed = Date.now() - startedAt;
    await waitFor(Math.max(0, delayMs - elapsed));
  } while (!stopping);

  await closeResources();
}

async function checkOnce(state) {
  const now = new Date();
  const sessions = shadowMode ? [] : await loadQqGroupSessions();
  const groupOpenids = shadowMode
    ? ["__shadow__"]
    : targetGroup
      ? [targetGroup]
      : sessions.map((session) => session.groupOpenid);
  if (
    targetGroup &&
    !sessions.some((session) => session.groupOpenid === targetGroup)
  ) {
    throw new Error(
      "configured CIRCLE_MATCH_QQ_GROUP_OPENID has no QQ session mapping",
    );
  }

  const beforeGroups = new Set(state.initializedGroups);
  const trackedStateBefore = JSON.stringify({
    observed: state.observed,
    pending: state.pending,
  });
  const matches = await steam.getRecentMatches(accountId, 20);
  const newMatches = advanceMatchMonitor(state, matches, groupOpenids, now);
  const baselined = state.initializedGroups.length > beforeGroups.size;
  const stateChanged =
    trackedStateBefore !==
    JSON.stringify({ observed: state.observed, pending: state.pending });
  let deliveries = 0;
  let notices = 0;
  let failures = 0;

  for (const pending of duePendingMatches(state, new Date())) {
    const dueGroups = groupsNeedingDelivery(
      state,
      pending.matchId,
      groupOpenids,
    );
    if (dueGroups.length === 0) {
      continue;
    }

    let resolved;
    try {
      resolved = await resolveCircleMatchDetails(
        (path) => openDotaHttp.getJson(path),
        pending.matchId,
        accountId,
        {
          ...(pending.matchSeqNum !== undefined
            ? { matchSeqNum: pending.matchSeqNum }
            : {}),
          getSteamMatch: (matchSeqNum, expectedMatchId) =>
            steam.getMatchBySequenceNum(matchSeqNum, expectedMatchId),
        },
      );
    } catch (error) {
      const noticeGroups = groupsNeedingMatchNotice(
        state,
        pending.matchId,
        groupOpenids,
      );
      const notice = buildCircleMatchPendingMessage(displayName);
      if (shadowMode) {
        logger.info("circle match shadow pending notice", {
          matchId: pending.matchId,
          groups: noticeGroups.length,
          message: notice,
        });
        for (const groupOpenid of noticeGroups) {
          recordMatchNotice(state, pending.matchId, groupOpenid, new Date());
          notices += 1;
        }
      } else if (dryRun) {
        logger.info("circle match dry run pending notice", {
          matchId: pending.matchId,
          groups: noticeGroups.length,
          message: notice,
        });
      } else if (noticeGroups.length > 0) {
        qqBot ??= createQqBot();
        for (const groupOpenid of noticeGroups) {
          try {
            await sendProactiveGroupText(qqBot, groupOpenid, notice);
            recordMatchNotice(state, pending.matchId, groupOpenid, new Date());
            notices += 1;
            await writeMatchMonitorState(statePath, state);
          } catch (noticeError) {
            failures += 1;
            logger.warn("circle match pending notice failed", {
              matchId: pending.matchId,
              error: errorMessage(noticeError),
            });
          }
        }
      }
      recordPendingFailure(state, pending.matchId, new Date());
      failures += 1;
      logger.warn("circle match details unavailable; retry scheduled", {
        matchId: pending.matchId,
        detectedAt: pending.detectedAt,
        attempts: pending.attempts,
        error: errorMessage(error),
      });
      continue;
    }

    logger.info("circle match details ready", {
      matchId: pending.matchId,
      source: resolved.source,
      detectedAt: pending.detectedAt,
      endToSteamDetectedMs: Math.max(
        0,
        Date.parse(pending.detectedAt) - resolved.details.endedAt * 1_000,
      ),
      steamToOpenDotaDetailMs: Math.max(
        0,
        Date.now() - Date.parse(pending.detectedAt),
      ),
      endToOpenDotaDetailMs: Math.max(
        0,
        Date.now() - resolved.details.endedAt * 1_000,
      ),
    });
    heroConstants ??= (await heroData.getHeroConstants()).value;
    const commentResult = await generateCircleMatchComment(
      displayName,
      resolved.details,
      heroConstants,
      {
        recentOutcomes: state.recentOutcomes ?? [],
        recentComments: state.recentComments ?? [],
      },
      { logger },
    );
    const message = buildCircleMatchMessage(
      displayName,
      resolved.details,
      heroConstants,
      commentResult.comment,
    );

    if (shadowMode) {
      logger.info("circle match shadow notification", {
        matchId: pending.matchId,
        source: resolved.source,
        commentSource: commentResult.source,
        commentArchetype: commentResult.archetype,
        detectedAt: pending.detectedAt,
        endToSteamDetectedMs: Math.max(
          0,
          Date.parse(pending.detectedAt) -
            resolved.details.endedAt * 1_000,
        ),
        steamToOpenDotaDetailMs: Math.max(
          0,
          Date.now() - Date.parse(pending.detectedAt),
        ),
        endToOpenDotaDetailMs: Math.max(
          0,
          Date.now() - resolved.details.endedAt * 1_000,
        ),
        message,
      });
      recordMatchCommentContext(state, resolved.details, commentResult.comment);
      recordMatchDelivery(state, pending.matchId, "__shadow__", new Date());
      await writeMatchMonitorState(statePath, state);
      continue;
    }

    if (dryRun) {
      logger.info("circle match dry run notification", {
        matchId: pending.matchId,
        commentSource: commentResult.source,
        commentArchetype: commentResult.archetype,
        groups: dueGroups.length,
        message,
      });
      continue;
    }

    qqBot ??= createQqBot();
    logger.info("circle match comment ready", {
      matchId: pending.matchId,
      commentSource: commentResult.source,
      commentArchetype: commentResult.archetype,
    });
    let recordedCommentContext = false;
    for (const groupOpenid of dueGroups) {
      try {
        await sendProactiveGroupText(qqBot, groupOpenid, message);
        if (!recordedCommentContext) {
          recordMatchCommentContext(
            state,
            resolved.details,
            commentResult.comment,
          );
          recordedCommentContext = true;
        }
        recordMatchDelivery(state, pending.matchId, groupOpenid, new Date());
        deliveries += 1;
        await writeMatchMonitorState(statePath, state);
      } catch (error) {
        failures += 1;
        recordPendingFailure(state, pending.matchId, new Date());
        logger.warn("circle match QQ delivery failed", {
          matchId: pending.matchId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  return {
    accountId,
    steamMatches: matches.length,
    eligibleMatches: matches.filter((match) =>
      isCircleMatchPushEligible(match.lobbyType),
    ).length,
    groups: groupOpenids.length,
    initializedGroups: state.initializedGroups.length,
    newMatches: newMatches.length,
    pending: Object.keys(state.pending).length,
    deliveries,
    notices,
    failures,
    baselined,
    stateChanged,
    shadowMode,
  };
}

function stop() {
  stopping = true;
  signal.abort();
}

async function waitFor(ms) {
  if (stopping || ms <= 0) {
    return;
  }
  await new Promise((resolvePromise) => {
    const timeout = setTimeout(resolvePromise, ms);
    signal.signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timeout);
        resolvePromise();
      },
      { once: true },
    );
  });
}

async function closeResources() {
  await Promise.allSettled([
    steam.close(),
    openDotaHttp.close(),
    heroData.close(),
  ]);
}

function positiveInteger(value, name) {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  return parsed;
}

function requireEnv(name) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not configured`);
  return value;
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}
