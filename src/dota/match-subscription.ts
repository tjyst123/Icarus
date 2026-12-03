import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import {
  fetch,
  ProxyAgent,
  type Dispatcher,
} from "undici";
import { formatDuration, formatUnixTime } from "../time.js";
import { heroName, safeText } from "../analysis/account.js";
import {
  buildCircleMatchComment,
  computeMatchStreak,
  extractCircleMatchProfile,
  generateCircleMatchComment,
  inferMatchRole,
  normalizeAndValidateMatchComment,
  resolveMatchCommentLlmConfig,
  type CircleMatchCommentContext,
  type CircleMatchCommentResult,
  type CircleMatchProfile,
  type MatchArchetype,
  type MatchCommentLlmConfig,
  type MatchRole,
  type StreakTier,
} from "./match-comment.js";
import type {
  OpenDotaHeroConstant,
  OpenDotaMatchResponse,
  OpenDotaRecentMatch,
} from "./types.js";

export {
  buildCircleMatchComment,
  computeMatchStreak,
  extractCircleMatchProfile,
  generateCircleMatchComment,
  inferMatchRole,
  normalizeAndValidateMatchComment,
  resolveMatchCommentLlmConfig,
  type CircleMatchCommentContext,
  type CircleMatchCommentResult,
  type CircleMatchProfile,
  type MatchArchetype,
  type MatchCommentLlmConfig,
  type MatchRole,
  type StreakTier,
};

export const DEFAULT_CIRCLE_ACCOUNT_ID = 185_012_790;
export const DEFAULT_STEAM_API_BASE_URL = "https://api.steampowered.com";
export const DEFAULT_MATCH_POLL_INTERVAL_MS = 10_000;
export const MIN_MATCH_POLL_INTERVAL_MS = 5_000;
const MAX_OBSERVED_MATCHES = 200;
const MAX_GROUP_DELIVERIES = 1_000;
const MAX_DETAIL_RETRY_MS = 5 * 60_000;

interface SteamPlayer {
  account_id?: number;
  player_slot?: number;
  hero_id?: number;
}

interface SteamRawMatch {
  match_id?: number;
  match_seq_num?: number;
  start_time?: number;
  lobby_type?: number;
  players?: SteamPlayer[];
}

interface SteamHistoryPayload {
  result?: {
    status?: number;
    status_detail?: string;
    matches?: SteamRawMatch[];
  };
}

interface SteamSequencePayload {
  result?: {
    status?: number;
    status_detail?: string;
    matches?: unknown[];
  };
}

export interface SteamMatchSummary {
  matchId: number;
  matchSeqNum?: number;
  startTime: number;
  lobbyType: number;
  playerSlot: number;
  heroId: number;
}

export interface CircleMatchDetails {
  matchId: number;
  startTime: number;
  duration: number;
  gameMode: number;
  lobbyType: number;
  heroId: number;
  kills: number;
  deaths: number;
  assists: number;
  win: boolean;
  endedAt: number;
  heroDamage?: number;
  towerDamage?: number;
  heroHealing?: number;
  goldPerMin?: number;
  xpPerMin?: number;
  netWorth?: number;
  lastHits?: number;
  laneRole?: number;
  isRoaming?: boolean;
  obsPlaced?: number;
  senPlaced?: number;
  campsStacked?: number;
  teamDamageRank?: number;
  teamDeathRank?: number;
  teamNetWorthRank?: number;
  teamKills?: number;
  killParticipation?: number;
}

export interface ResolveCircleMatchDetailsOptions {
  matchSeqNum?: number;
  getSteamMatch?: (
    matchSeqNum: number,
    expectedMatchId: number,
  ) => Promise<unknown>;
}

export interface RecentMatchOutcome {
  matchId: number;
  win: boolean;
  endedAt: number;
}

export interface ObservedMatch {
  matchSeqNum?: number;
  startTime: number;
  lobbyType: number;
  heroId: number;
  detectedAt: string;
}

export interface PendingMatch {
  matchId: number;
  matchSeqNum?: number;
  lobbyType?: number;
  startTime: number;
  detectedAt: string;
  attempts: number;
  nextAttemptAt: string;
}

export interface MatchDelivery {
  deliveredAt: string;
}

export interface MatchNotice {
  notifiedAt: string;
}

export interface CircleMatchMonitorState {
  version: 1;
  initializedGroups: string[];
  observed: Record<string, ObservedMatch>;
  pending: Record<string, PendingMatch>;
  deliveries: Record<string, Record<string, MatchDelivery>>;
  notices: Record<string, Record<string, MatchNotice>>;
  recentOutcomes?: RecentMatchOutcome[];
  recentComments?: string[];
}

export interface SteamMatchHistoryClientOptions {
  apiKey: string;
  baseUrl?: string;
  proxyUrl?: string;
  timeoutMs?: number;
}

export class SteamMatchApiError extends Error {
  override readonly name = "SteamMatchApiError";

  constructor(
    message: string,
    readonly status: number | undefined,
    readonly retryAfterMs: number | undefined,
  ) {
    super(message);
  }
}

export class MatchDetailsUnavailableError extends Error {
  override readonly name = "MatchDetailsUnavailableError";
}

export class SteamMatchHistoryClient {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly dispatcher: Dispatcher | undefined;

  constructor(options: SteamMatchHistoryClientOptions) {
    const apiKey = options.apiKey.trim();
    if (!apiKey) {
      throw new SteamMatchApiError(
        "Steam API key is not configured",
        undefined,
        undefined,
      );
    }
    this.apiKey = apiKey;
    this.baseUrl = (options.baseUrl || DEFAULT_STEAM_API_BASE_URL).replace(
      /\/+$/,
      "",
    );
    this.timeoutMs = options.timeoutMs ?? 15_000;
    this.dispatcher = options.proxyUrl
      ? new ProxyAgent({ uri: options.proxyUrl })
      : undefined;
  }

  async getRecentMatches(
    accountId: number,
    limit = 20,
  ): Promise<SteamMatchSummary[]> {
    const url = new URL(
      `${this.baseUrl}/IDOTA2Match_570/GetMatchHistory/v1/`,
    );
    url.searchParams.set("account_id", String(accountId));
    url.searchParams.set("matches_requested", String(limit));
    url.searchParams.set("format", "json");

    const payload = await this.requestJson(
      url,
      "Steam match history",
    );
    return parseSteamMatchHistory(payload, accountId);
  }

  async getMatchBySequenceNum(
    matchSeqNum: number,
    expectedMatchId: number,
  ): Promise<OpenDotaMatchResponse> {
    const url = new URL(
      `${this.baseUrl}/IDOTA2Match_570/GetMatchHistoryBySequenceNum/v1/`,
    );
    url.searchParams.set("start_at_match_seq_num", String(matchSeqNum));
    url.searchParams.set("matches_requested", "1");
    url.searchParams.set("format", "json");

    const payload = await this.requestJson(
      url,
      "Steam match sequence details",
    );
    return parseSteamMatchBySequenceNum(payload, expectedMatchId);
  }

  private async requestJson(url: URL, label: string): Promise<unknown> {
    const response = await fetch(url, {
      headers: {
        accept: "application/json",
        "x-webapi-key": this.apiKey,
      },
      ...(this.dispatcher ? { dispatcher: this.dispatcher } : {}),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const text = await response.text();
    if (!response.ok) {
      throw new SteamMatchApiError(
        `${label} returned HTTP ${response.status}`,
        response.status,
        parseRetryAfter(response.headers.get("retry-after")),
      );
    }

    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new SteamMatchApiError(
        `${label} returned invalid JSON`,
        response.status,
        undefined,
      );
    }
  }

  async close(): Promise<void> {
    await this.dispatcher?.close();
  }
}

export function parseSteamMatchHistory(
  payload: unknown,
  accountId: number,
): SteamMatchSummary[] {
  if (typeof payload !== "object" || payload === null) {
    throw new SteamMatchApiError(
      "Steam match history response is invalid",
      undefined,
      undefined,
    );
  }
  const result = (payload as SteamHistoryPayload).result;
  if (!result || result.status !== 1) {
    const detail =
      typeof result?.status_detail === "string" && result.status_detail.trim()
        ? result.status_detail.trim().slice(0, 200)
        : "unknown error";
    throw new SteamMatchApiError(
      `Steam match history status ${result?.status ?? "missing"}: ${detail}`,
      undefined,
      undefined,
    );
  }
  if (!Array.isArray(result.matches)) {
    throw new SteamMatchApiError(
      "Steam match history is missing matches",
      undefined,
      undefined,
    );
  }

  const unique = new Map<number, SteamMatchSummary>();
  for (const raw of result.matches) {
    const matchId = positiveInteger(raw?.match_id);
    const matchSeqNum = positiveInteger(raw?.match_seq_num);
    const startTime = positiveInteger(raw?.start_time);
    const lobbyType = integer(raw?.lobby_type);
    const player = (raw?.players ?? []).find(
      (candidate) => Number(candidate.account_id) === accountId,
    );
    const playerSlot = integer(player?.player_slot);
    const heroId = positiveInteger(player?.hero_id);
    if (
      matchId === undefined ||
      startTime === undefined ||
      lobbyType === undefined ||
      playerSlot === undefined ||
      heroId === undefined
    ) {
      continue;
    }
    unique.set(matchId, {
      matchId,
      ...(matchSeqNum !== undefined ? { matchSeqNum } : {}),
      startTime,
      lobbyType,
      playerSlot,
      heroId,
    });
  }
  return [...unique.values()].sort((a, b) => b.startTime - a.startTime);
}

export function parseSteamMatchBySequenceNum(
  payload: unknown,
  expectedMatchId: number,
): OpenDotaMatchResponse {
  if (typeof payload !== "object" || payload === null) {
    throw new SteamMatchApiError(
      "Steam match sequence response is invalid",
      undefined,
      undefined,
    );
  }
  const result = (payload as SteamSequencePayload).result;
  if (!result || result.status !== 1) {
    const detail =
      typeof result?.status_detail === "string" && result.status_detail.trim()
        ? result.status_detail.trim().slice(0, 200)
        : "unknown error";
    throw new SteamMatchApiError(
      `Steam match sequence status ${result?.status ?? "missing"}: ${detail}`,
      undefined,
      undefined,
    );
  }
  if (!Array.isArray(result.matches)) {
    throw new SteamMatchApiError(
      "Steam match sequence response is missing matches",
      undefined,
      undefined,
    );
  }

  const match = result.matches.find(
    (candidate): candidate is OpenDotaMatchResponse =>
      typeof candidate === "object" &&
      candidate !== null &&
      Number((candidate as { match_id?: unknown }).match_id) === expectedMatchId,
  );
  if (!match) {
    throw new MatchDetailsUnavailableError(
      `Steam sequence response did not include match ${expectedMatchId}`,
    );
  }
  return match;
}

export function parseCircleMatchDetails(
  payload: unknown,
  expectedMatchId: number,
  accountId: number,
): CircleMatchDetails {
  if (typeof payload !== "object" || payload === null) {
    throw new MatchDetailsUnavailableError("OpenDota match details are invalid");
  }
  const match = payload as OpenDotaMatchResponse;
  const matchId = positiveInteger(match.match_id);
  const startTime = positiveInteger(match.start_time);
  const duration = positiveInteger(match.duration);
  const gameMode = integer(match.game_mode);
  const lobbyType = integer(match.lobby_type);
  if (
    matchId !== expectedMatchId ||
    startTime === undefined ||
    duration === undefined ||
    gameMode === undefined ||
    lobbyType === undefined ||
    typeof match.radiant_win !== "boolean"
  ) {
    throw new MatchDetailsUnavailableError(
      "OpenDota match details are not complete yet",
    );
  }

  const player = (match.players ?? []).find(
    (candidate) => Number(candidate.account_id) === accountId,
  );
  const playerSlot = integer(player?.player_slot);
  const heroId = positiveInteger(player?.hero_id);
  const kills = integer(player?.kills);
  const deaths = integer(player?.deaths);
  const assists = integer(player?.assists);
  if (
    !player ||
    playerSlot === undefined ||
    heroId === undefined ||
    kills === undefined ||
    deaths === undefined ||
    assists === undefined
  ) {
    throw new MatchDetailsUnavailableError(
      "OpenDota match details do not include the circle player yet",
    );
  }

  const telemetry = extractOptionalTelemetry(player);
  const isRadiant = playerSlot < 128;
  const teammates = (match.players ?? []).filter((candidate) => {
    const slot = integer(candidate?.player_slot);
    return slot !== undefined && (slot < 128) === isRadiant;
  });

  let teamDamageRank: number | undefined;
  if (telemetry.heroDamage !== undefined) {
    const damageValues = teammates
      .map((candidate) => integer(candidate.hero_damage))
      .filter((value): value is number => value !== undefined);
    if (damageValues.length >= 2) {
      teamDamageRank =
        1 + damageValues.filter((value) => value > telemetry.heroDamage!).length;
    }
  }

  let teamDeathRank: number | undefined;
  const deathValues = teammates
    .map((candidate) => integer(candidate.deaths))
    .filter((value): value is number => value !== undefined);
  if (deathValues.length >= 2) {
    teamDeathRank = 1 + deathValues.filter((value) => value > deaths).length;
  }

  let teamNetWorthRank: number | undefined;
  if (telemetry.netWorth !== undefined) {
    const netWorthValues = teammates
      .map((candidate) => integer(candidate.net_worth))
      .filter((value): value is number => value !== undefined);
    if (netWorthValues.length >= 2) {
      teamNetWorthRank =
        1 + netWorthValues.filter((value) => value > telemetry.netWorth!).length;
    }
  } else if (telemetry.goldPerMin !== undefined) {
    const gpmValues = teammates
      .map((candidate) => integer(candidate.gold_per_min))
      .filter((value): value is number => value !== undefined);
    if (gpmValues.length >= 2) {
      teamNetWorthRank =
        1 + gpmValues.filter((value) => value > telemetry.goldPerMin!).length;
    }
  }

  let teamKills: number | undefined;
  let killParticipation: number | undefined;
  const killValues = teammates
    .map((candidate) => integer(candidate.kills))
    .filter((value): value is number => value !== undefined);
  if (killValues.length >= 2) {
    teamKills = killValues.reduce((sum, value) => sum + value, 0);
    if (teamKills > 0) {
      killParticipation = Math.min(
        1,
        Number(((kills + assists) / teamKills).toFixed(3)),
      );
    }
  }

  return {
    matchId,
    startTime,
    duration,
    gameMode,
    lobbyType,
    heroId,
    kills,
    deaths,
    assists,
    win: isRadiant === match.radiant_win,
    endedAt: startTime + duration,
    ...telemetry,
    ...(teamDamageRank !== undefined ? { teamDamageRank } : {}),
    ...(teamDeathRank !== undefined ? { teamDeathRank } : {}),
    ...(teamNetWorthRank !== undefined ? { teamNetWorthRank } : {}),
    ...(teamKills !== undefined ? { teamKills } : {}),
    ...(killParticipation !== undefined ? { killParticipation } : {}),
  };
}

export function parseCircleRecentMatch(
  payload: unknown,
  expectedMatchId: number,
  accountId: number,
): CircleMatchDetails {
  if (typeof payload !== "object" || payload === null) {
    throw new MatchDetailsUnavailableError(
      "OpenDota recent match entry is invalid",
    );
  }
  const match = payload as OpenDotaRecentMatch;
  const matchId = positiveInteger(match.match_id);
  const startTime = positiveInteger(match.start_time);
  const duration = positiveInteger(match.duration);
  const gameMode = integer(match.game_mode);
  const lobbyType = integer(match.lobby_type);
  const playerSlot = integer(match.player_slot);
  const heroId = positiveInteger(match.hero_id);
  const kills = integer(match.kills);
  const deaths = integer(match.deaths);
  const assists = integer(match.assists);
  if (
    matchId !== expectedMatchId ||
    startTime === undefined ||
    duration === undefined ||
    gameMode === undefined ||
    lobbyType === undefined ||
    playerSlot === undefined ||
    heroId === undefined ||
    kills === undefined ||
    deaths === undefined ||
    assists === undefined ||
    typeof match.radiant_win !== "boolean"
  ) {
    throw new MatchDetailsUnavailableError(
      "OpenDota recent match details are not complete yet",
    );
  }
  return {
    matchId,
    startTime,
    duration,
    gameMode,
    lobbyType,
    heroId,
    kills,
    deaths,
    assists,
    win: (playerSlot < 128) === match.radiant_win,
    endedAt: startTime + duration,
    ...extractOptionalTelemetry(match),
  };
}

export async function resolveCircleMatchDetails(
  getJson: (path: string) => Promise<unknown>,
  matchId: number,
  accountId: number,
  options: ResolveCircleMatchDetailsOptions = {},
): Promise<{
  details: CircleMatchDetails;
  source: "steamSequence" | "match" | "recentMatches";
}> {
  let steamError: unknown;
  if (options.matchSeqNum !== undefined && options.getSteamMatch) {
    try {
      const payload = await options.getSteamMatch(
        options.matchSeqNum,
        matchId,
      );
      return {
        details: parseCircleMatchDetails(payload, matchId, accountId),
        source: "steamSequence",
      };
    } catch (error) {
      steamError = error;
    }
  }

  let directError: unknown;
  try {
    const payload = await getJson(`/matches/${matchId}`);
    return {
      details: parseCircleMatchDetails(payload, matchId, accountId),
      source: "match",
    };
  } catch (error) {
    directError = error;
  }

  try {
    const recent = await getJson(`/players/${accountId}/recentMatches`);
    const entry = Array.isArray(recent)
      ? recent.find(
          (candidate) =>
            typeof candidate === "object" &&
            candidate !== null &&
            Number((candidate as { match_id?: unknown }).match_id) === matchId,
        )
      : undefined;
    return {
      details: parseCircleRecentMatch(entry, matchId, accountId),
      source: "recentMatches",
    };
  } catch (fallbackError) {
    throw new MatchDetailsUnavailableError(
      [
        "Match details are unavailable",
        ...(steamError !== undefined
          ? [`steam: ${errorMessage(steamError)}`]
          : []),
        `direct: ${errorMessage(directError)}`,
        `recentMatches: ${errorMessage(fallbackError)}`,
      ].join("; "),
    );
  }
}

export function buildCircleMatchMessage(
  displayName: string,
  details: CircleMatchDetails,
  constants: Record<string, OpenDotaHeroConstant>,
  commentOverride?: string,
): string {
  const name = safeText(displayName || "圈哥", 20);
  const result = details.win ? "胜" : "负";
  const hero = heroName(constants, details.heroId);
  const mode = gameModeLabel(details.gameMode);
  const lobby = lobbyTypeLabel(details.lobbyType);
  const modeText =
    details.gameMode === 22 && details.lobbyType === 7
      ? mode
      : [mode, lobby].filter(Boolean).join(" · ") || "未知模式";
  const comment =
    commentOverride?.trim() ||
    buildCircleMatchComment(displayName, details, constants);
  return [
    `【${name}战绩】${result}`,
    `英雄：${hero}`,
    `KDA：${details.kills}/${details.deaths}/${details.assists}`,
    `时长：${formatDuration(details.duration)}`,
    `模式：${modeText}`,
    `结束：${formatUnixTime(details.endedAt)}`,
    `比赛：https://www.opendota.com/matches/${details.matchId}`,
    "",
    comment,
  ].join("\n");
}

export function buildCircleMatchPendingMessage(displayName: string): string {
  const name = safeText(displayName || "圈哥", 20);
  return `${name}本局已结束，详情暂未获取，获取后会在群内补发。`;
}

export function createMatchMonitorState(): CircleMatchMonitorState {
  return {
    version: 1,
    initializedGroups: [],
    observed: {},
    pending: {},
    deliveries: {},
    notices: {},
    recentOutcomes: [],
    recentComments: [],
  };
}

export function advanceMatchMonitor(
  state: CircleMatchMonitorState,
  matches: SteamMatchSummary[],
  groupOpenids: string[],
  now: Date,
): SteamMatchSummary[] {
  removeIneligiblePending(state);
  const groups = unique(groupOpenids);
  const initialized = new Set(state.initializedGroups);
  const hadInitializedGroups = state.initializedGroups.length > 0;
  const initializedNow: string[] = [];

  for (const groupOpenid of groups) {
    if (initialized.has(groupOpenid)) {
      continue;
    }
    initialized.add(groupOpenid);
    initializedNow.push(groupOpenid);
    state.initializedGroups.push(groupOpenid);
    const deliveries = state.deliveries[groupOpenid] ?? {};
    const notices = state.notices[groupOpenid] ?? {};
    for (const matchId of [
      ...matches.map((match) => String(match.matchId)),
      ...Object.keys(state.pending),
    ]) {
      deliveries[matchId] = { deliveredAt: now.toISOString() };
      notices[matchId] = { notifiedAt: now.toISOString() };
    }
    state.deliveries[groupOpenid] = deliveries;
    state.notices[groupOpenid] = notices;
  }

  const newMatches: SteamMatchSummary[] = [];
  for (const match of matches) {
    const key = String(match.matchId);
    const observed = state.observed[key];
    if (observed) {
      if (
        observed.matchSeqNum === undefined &&
        match.matchSeqNum !== undefined
      ) {
        observed.matchSeqNum = match.matchSeqNum;
      }
      const pending = state.pending[key];
      if (
        pending &&
        pending.matchSeqNum === undefined &&
        match.matchSeqNum !== undefined
      ) {
        pending.matchSeqNum = match.matchSeqNum;
      }
      if (pending && pending.lobbyType === undefined) {
        pending.lobbyType = match.lobbyType;
      }
      continue;
    }
    state.observed[key] = {
      ...(match.matchSeqNum !== undefined
        ? { matchSeqNum: match.matchSeqNum }
        : {}),
      startTime: match.startTime,
      lobbyType: match.lobbyType,
      heroId: match.heroId,
      detectedAt: now.toISOString(),
    };
    if (
      hadInitializedGroups &&
      isCircleMatchPushEligible(match.lobbyType)
    ) {
      newMatches.push(match);
      state.pending[key] = {
        matchId: match.matchId,
        ...(match.matchSeqNum !== undefined
          ? { matchSeqNum: match.matchSeqNum }
          : {}),
        lobbyType: match.lobbyType,
        startTime: match.startTime,
        detectedAt: now.toISOString(),
        attempts: 0,
        nextAttemptAt: now.toISOString(),
      };
    }
  }

  if (initializedNow.length > 0) {
    removeCompletedPending(state);
  }
  pruneState(state);
  return newMatches;
}

export function duePendingMatches(
  state: CircleMatchMonitorState,
  now: Date,
): PendingMatch[] {
  return Object.values(state.pending)
    .filter((pending) => {
      const lobbyType =
        pending.lobbyType ??
        state.observed[String(pending.matchId)]?.lobbyType;
      return (
        lobbyType !== undefined &&
        isCircleMatchPushEligible(lobbyType) &&
        Date.parse(pending.nextAttemptAt) <= now.getTime()
      );
    })
    .sort((a, b) => a.startTime - b.startTime);
}

export function isCircleMatchPushEligible(lobbyType: number): boolean {
  return lobbyType === 0 || lobbyType === 7;
}

export function groupsNeedingDelivery(
  state: CircleMatchMonitorState,
  matchId: number,
  groupOpenids: string[],
): string[] {
  const key = String(matchId);
  return unique(groupOpenids).filter(
    (groupOpenid) =>
      state.initializedGroups.includes(groupOpenid) &&
      !state.deliveries[groupOpenid]?.[key],
  );
}

export function groupsNeedingMatchNotice(
  state: CircleMatchMonitorState,
  matchId: number,
  groupOpenids: string[],
): string[] {
  const key = String(matchId);
  return unique(groupOpenids).filter(
    (groupOpenid) =>
      state.initializedGroups.includes(groupOpenid) &&
      !state.notices[groupOpenid]?.[key],
  );
}

export function recordMatchNotice(
  state: CircleMatchMonitorState,
  matchId: number,
  groupOpenid: string,
  now: Date,
): void {
  const key = String(matchId);
  const notices = state.notices[groupOpenid] ?? {};
  notices[key] = { notifiedAt: now.toISOString() };
  state.notices[groupOpenid] = notices;
  pruneState(state);
}

export function recordMatchDelivery(
  state: CircleMatchMonitorState,
  matchId: number,
  groupOpenid: string,
  now: Date,
): void {
  const key = String(matchId);
  const deliveries = state.deliveries[groupOpenid] ?? {};
  deliveries[key] = { deliveredAt: now.toISOString() };
  state.deliveries[groupOpenid] = deliveries;
  removeCompletedPending(state);
  pruneState(state);
}

const MAX_RECENT_OUTCOMES = 30;
const MAX_RECENT_COMMENTS = 10;

export function recordMatchCommentContext(
  state: CircleMatchMonitorState,
  details: CircleMatchDetails,
  comment: string,
): void {
  const previousOutcomes = (state.recentOutcomes ?? []).filter(
    (entry) => entry.matchId !== details.matchId,
  );
  state.recentOutcomes = [
    {
      matchId: details.matchId,
      win: details.win,
      endedAt: details.endedAt,
    },
    ...previousOutcomes,
  ]
    .sort((left, right) => right.endedAt - left.endedAt)
    .slice(0, MAX_RECENT_OUTCOMES);

  const normalizedComment = comment.trim();
  if (normalizedComment) {
    const previousComments = (state.recentComments ?? []).filter(
      (entry) => entry !== normalizedComment,
    );
    state.recentComments = [normalizedComment, ...previousComments].slice(
      0,
      MAX_RECENT_COMMENTS,
    );
  }
}

export function recordPendingFailure(
  state: CircleMatchMonitorState,
  matchId: number,
  now: Date,
): void {
  const pending = state.pending[String(matchId)];
  if (!pending) {
    return;
  }
  pending.attempts += 1;
  const retryMs = Math.min(
    MAX_DETAIL_RETRY_MS,
    10_000 * 2 ** Math.max(0, pending.attempts - 1),
  );
  pending.nextAttemptAt = new Date(now.getTime() + retryMs).toISOString();
}

export async function readMatchMonitorState(
  path: string,
): Promise<CircleMatchMonitorState> {
  try {
    const parsed = JSON.parse(await readFile(path, "utf8")) as Partial<
      CircleMatchMonitorState
    >;
    if (
      parsed?.version !== 1 ||
      !Array.isArray(parsed.initializedGroups) ||
      !isRecord(parsed.observed) ||
      !isRecord(parsed.pending) ||
      !isRecord(parsed.deliveries)
    ) {
      throw new Error(`Invalid circle match monitor state at ${path}`);
    }
    const recentOutcomes = Array.isArray(parsed.recentOutcomes)
      ? parsed.recentOutcomes
          .filter(
            (item): item is RecentMatchOutcome =>
              isRecord(item) &&
              positiveInteger(item.matchId) !== undefined &&
              typeof item.win === "boolean" &&
              positiveInteger(item.endedAt) !== undefined,
          )
          .map((item) => ({
            matchId: Number(item.matchId),
            win: item.win,
            endedAt: Number(item.endedAt),
          }))
          .slice(0, MAX_RECENT_OUTCOMES)
      : [];
    const recentComments = Array.isArray(parsed.recentComments)
      ? parsed.recentComments
          .filter((item): item is string => typeof item === "string")
          .map((item) => item.trim())
          .filter(Boolean)
          .slice(0, MAX_RECENT_COMMENTS)
      : [];
    return {
      version: 1,
      initializedGroups: parsed.initializedGroups,
      observed: parsed.observed,
      pending: parsed.pending,
      deliveries: parsed.deliveries,
      notices: isRecord(parsed.notices)
        ? (parsed.notices as Record<string, Record<string, MatchNotice>>)
        : {},
      recentOutcomes,
      recentComments,
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return createMatchMonitorState();
    }
    throw error;
  }
}

export async function writeMatchMonitorState(
  path: string,
  state: CircleMatchMonitorState,
): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  await rename(temporary, path);
}

export function resolveMatchPollInterval(value: string | undefined): number {
  if (!value?.trim()) {
    return DEFAULT_MATCH_POLL_INTERVAL_MS;
  }
  const parsed = Number(value);
  if (
    !Number.isSafeInteger(parsed) ||
    parsed < MIN_MATCH_POLL_INTERVAL_MS ||
    parsed > 300_000
  ) {
    throw new Error(
      `CIRCLE_MATCH_POLL_MS must be between ${MIN_MATCH_POLL_INTERVAL_MS} and 300000`,
    );
  }
  return parsed;
}

function removeCompletedPending(state: CircleMatchMonitorState): void {
  for (const [key] of Object.entries(state.pending)) {
    const complete = state.initializedGroups.every(
      (groupOpenid) => state.deliveries[groupOpenid]?.[key],
    );
    if (complete) {
      delete state.pending[key];
    }
  }
}

function removeIneligiblePending(state: CircleMatchMonitorState): void {
  for (const [key, pending] of Object.entries(state.pending)) {
    const lobbyType =
      pending.lobbyType ?? state.observed[key]?.lobbyType;
    if (
      lobbyType !== undefined &&
      !isCircleMatchPushEligible(lobbyType)
    ) {
      delete state.pending[key];
    }
  }
}

function pruneState(state: CircleMatchMonitorState): void {
  const observed = Object.entries(state.observed)
    .sort((a, b) => b[1].startTime - a[1].startTime)
    .slice(0, MAX_OBSERVED_MATCHES);
  state.observed = Object.fromEntries(observed);

  for (const [groupOpenid, deliveries] of Object.entries(state.deliveries)) {
    const recent = Object.entries(deliveries)
      .sort(
        (a, b) =>
          Date.parse(b[1].deliveredAt) - Date.parse(a[1].deliveredAt),
      )
      .slice(0, MAX_GROUP_DELIVERIES);
    state.deliveries[groupOpenid] = Object.fromEntries(recent);
  }

  for (const [groupOpenid, notices] of Object.entries(state.notices)) {
    const recent = Object.entries(notices)
      .sort(
        (a, b) =>
          Date.parse(b[1].notifiedAt) - Date.parse(a[1].notifiedAt),
      )
      .slice(0, MAX_GROUP_DELIVERIES);
    state.notices[groupOpenid] = Object.fromEntries(recent);
  }
}

function parseRetryAfter(value: string | null): number | undefined {
  if (!value) {
    return undefined;
  }
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return seconds * 1_000;
  }
  const timestamp = Date.parse(value);
  return Number.isNaN(timestamp)
    ? undefined
    : Math.max(0, timestamp - Date.now());
}

function extractOptionalTelemetry(source: {
  hero_damage?: number | null;
  tower_damage?: number | null;
  hero_healing?: number | null;
  gold_per_min?: number | null;
  xp_per_min?: number | null;
  net_worth?: number | null;
  last_hits?: number | null;
  lane_role?: number | null;
  is_roaming?: boolean | null;
  obs_placed?: number | null;
  sen_placed?: number | null;
  camps_stacked?: number | null;
}): {
  heroDamage?: number;
  towerDamage?: number;
  heroHealing?: number;
  goldPerMin?: number;
  xpPerMin?: number;
  netWorth?: number;
  lastHits?: number;
  laneRole?: number;
  isRoaming?: boolean;
  obsPlaced?: number;
  senPlaced?: number;
  campsStacked?: number;
} {
  const heroDamage = integer(source.hero_damage);
  const towerDamage = integer(source.tower_damage);
  const heroHealing = integer(source.hero_healing);
  const goldPerMin = integer(source.gold_per_min);
  const xpPerMin = integer(source.xp_per_min);
  const netWorth = integer(source.net_worth);
  const lastHits = integer(source.last_hits);
  const laneRole = integer(source.lane_role);
  const isRoaming =
    typeof source.is_roaming === "boolean" ? source.is_roaming : undefined;
  const obsPlaced = integer(source.obs_placed);
  const senPlaced = integer(source.sen_placed);
  const campsStacked = integer(source.camps_stacked);
  return {
    ...(heroDamage !== undefined ? { heroDamage } : {}),
    ...(towerDamage !== undefined ? { towerDamage } : {}),
    ...(heroHealing !== undefined ? { heroHealing } : {}),
    ...(goldPerMin !== undefined ? { goldPerMin } : {}),
    ...(xpPerMin !== undefined ? { xpPerMin } : {}),
    ...(netWorth !== undefined ? { netWorth } : {}),
    ...(lastHits !== undefined ? { lastHits } : {}),
    ...(laneRole !== undefined ? { laneRole } : {}),
    ...(isRoaming !== undefined ? { isRoaming } : {}),
    ...(obsPlaced !== undefined ? { obsPlaced } : {}),
    ...(senPlaced !== undefined ? { senPlaced } : {}),
    ...(campsStacked !== undefined ? { campsStacked } : {}),
  };
}

function positiveInteger(value: unknown): number | undefined {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

function integer(value: unknown): number | undefined {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

function unique(values: string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function gameModeLabel(value: number): string {
  return (
    {
      1: "全英雄选择",
      2: "队长模式",
      3: "随机征召",
      4: "单一征召",
      5: "全随机",
      11: "反队长模式",
      12: "队长征召",
      16: "技能征召",
      18: "全随机死亡竞赛",
      22: "全英雄选择（排位）",
      23: "Turbo",
    } as Record<number, string>
  )[value] ?? `模式 ${value}`;
}

function lobbyTypeLabel(value: number): string {
  return (
    {
      0: "普通",
      1: "练习",
      2: "教程",
      3: "合作社",
      4: "战队",
      5: "组队",
      6: "自定义",
      7: "排位",
    } as Record<number, string>
  )[value] ?? `大厅 ${value}`;
}
