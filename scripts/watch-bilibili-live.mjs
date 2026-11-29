import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { QQBot } from "@tencent-connect/qqbot-nodejs";
import { loadQqGroupSessions } from "./lib/qq-groups.mjs";

const coreRoot = resolve(process.env.DOTA_AGENT_ROOT || "/opt/qq-dota-agent");
const statePath = resolve(
  process.env.BILIBILI_STATE_FILE ||
    join(coreRoot, "data/bilibili-live/state.json"),
);
const uid = parsePositiveInteger(
  process.env.BILIBILI_UID || "4875349",
  "BILIBILI_UID",
);
const displayName = process.env.BILIBILI_DISPLAY_NAME?.trim() || "圈哥";
const targetGroup = process.env.BILIBILI_QQ_GROUP_OPENID?.trim();
const dryRun = process.argv.includes("--dry-run");

const {
  BilibiliLiveClient,
  buildLiveMessage,
  groupsNeedingNotification,
  readLiveMonitorState,
  writeLiveMonitorState,
} = await import(
  pathToFileURL(join(coreRoot, "dist/src/bilibili/live.js")).href
);

main().catch((error) => {
  console.error(
    JSON.stringify({
      level: "error",
      message: "bilibili live monitor failed",
      meta: { error: error instanceof Error ? error.message : String(error) },
    }),
  );
  process.exitCode = 1;
});

async function main() {
  const client = new BilibiliLiveClient({ uid });
  const status = await client.getLiveStatus();
  const sessions = await loadQqGroupSessions();
  const groupOpenids = targetGroup
    ? [targetGroup]
    : sessions.map((session) => session.groupOpenid);

  if (groupOpenids.length === 0 && !dryRun) {
    throw new Error("no QQ group session mapping found");
  }
  if (targetGroup && !sessions.some((session) => session.groupOpenid === targetGroup)) {
    throw new Error("configured Bilibili target group has no QQ session mapping");
  }

  const state = await readLiveMonitorState(statePath);
  const checkedAt = new Date().toISOString();
  const pendingGroups = groupsNeedingNotification(state, status, groupOpenids);
  const message = status.live ? buildLiveMessage(displayName, status) : undefined;

  if (dryRun) {
    console.log(
      JSON.stringify({
        level: "info",
        message: "bilibili live dry run",
        meta: {
          uid,
          live: status.live,
          roomId: status.roomId,
          roomUrl: status.roomUrl,
          title: status.title,
          broadcastKey: status.broadcastKey,
          targetGroups: groupOpenids.length,
          pendingGroups: pendingGroups.length,
          notification: message,
        },
      }),
    );
    return;
  }

  state.lastObserved = {
    uid,
    live: status.live,
    roomId: status.roomId,
    broadcastKey: status.broadcastKey,
    checkedAt,
  };

  if (!status.live || pendingGroups.length === 0) {
    await writeLiveMonitorState(statePath, state);
    console.log(
      JSON.stringify({
        level: "info",
        message: "no bilibili live notification due",
        meta: {
          uid,
          live: status.live,
          roomId: status.roomId,
          broadcastKey: status.broadcastKey,
          targetGroups: groupOpenids.length,
        },
      }),
    );
    return;
  }

  const bot = new QQBot({
    appId: requireEnv("QQBOT_APPID"),
    appSecret: requireEnv("QQBOT_SECRET"),
    transport: "websocket",
    logger: console,
  });
  const results = [];
  const failures = [];

  for (const groupOpenid of pendingGroups) {
    try {
      const groupState = await bot.api.get(
        `/v2/groups/${encodeURIComponent(groupOpenid)}/bot_state`,
      );
      if (groupState?.allow_proactive_msg !== true) {
        throw new Error("proactive messages are not enabled for the group");
      }
      await bot.sendText(
        { scope: "group", targetId: groupOpenid },
        message,
      );
      state.deliveries[groupOpenid] = {
        broadcastKey: status.broadcastKey,
        deliveredAt: new Date().toISOString(),
        roomUrl: status.roomUrl,
        title: status.title,
      };
      await writeLiveMonitorState(statePath, state);
      results.push({ sent: true, roomUrl: status.roomUrl });
    } catch (error) {
      failures.push(error instanceof Error ? error.message : String(error));
    }
  }

  console.log(
    JSON.stringify({
      level: failures.length > 0 ? "warn" : "info",
      message: "bilibili live notifications",
      meta: {
        uid,
        roomId: status.roomId,
        broadcastKey: status.broadcastKey,
        sent: results.length,
        failed: failures.length,
      },
    }),
  );
  if (failures.length > 0) {
    throw new Error(
      `${failures.length} Bilibili live notification(s) failed: ${failures.join("; ")}`,
    );
  }
}

function parsePositiveInteger(value, name) {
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
