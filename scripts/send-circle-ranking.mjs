import { mkdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { QQBot } from "@tencent-connect/qqbot-nodejs";

const coreRoot = resolve(process.env.DOTA_AGENT_ROOT || "/opt/qq-dota-agent");
const reportRoot = resolve(
  process.env.DOTA_REPORT_DIR || join(coreRoot, "data/reports"),
);
const circleWatchRoot = resolve(
  process.env.DOTA_CIRCLE_WATCH_DIR || join(coreRoot, "data/circle-watch"),
);
const prefsPaths = [
  process.env.DOTA_QQBOT_DATA_DIR
    ? join(resolve(process.env.DOTA_QQBOT_DATA_DIR), "model-prefs.json")
    : "",
  process.env.QQBOT_DATA_DIR
    ? join(resolve(process.env.QQBOT_DATA_DIR), "model-prefs.json")
    : "",
  join(homedir(), ".dsh-qqbot", "model-prefs.json"),
].filter(Boolean);

const periodArgument = readArgument("--period") || "auto";
if (!["auto", "week", "month", "year", "all"].includes(periodArgument)) {
  throw new Error("--period must be auto, week, month, year, or all");
}
const dryRun = process.argv.includes("--dry-run");
const previous = process.argv.includes("--previous");

const {
  circleDeliveryKey,
  dueCirclePeriods,
  previousPeriodReference,
} = await import(
  pathToFileURL(join(coreRoot, "dist/src/analysis/circle-schedule.js")).href
);
const { CircleWatchStore } = await import(
  pathToFileURL(join(coreRoot, "dist/src/analysis/sqlite-store.js")).href
);

const now = Date.now();
const periods =
  periodArgument === "auto" ? dueCirclePeriods(now) : [periodArgument];
if (periods.length === 0) {
  console.log(
    JSON.stringify({
      level: "info",
      message: "no circle ranking report due today",
      meta: { now: new Date(now).toISOString() },
    }),
  );
  process.exit(0);
}

const groups = await loadGroups();
if (groups.length === 0) {
  throw new Error("no QQ group session mapping found");
}

const deliveryStore = new CircleWatchStore({ directory: circleWatchRoot });
await deliveryStore.ready();
process.once("exit", () => deliveryStore.close());
const plugin = await import(
  `${pathToFileURL(join(coreRoot, "dsh-plugin/index.mjs")).href}?scheduled=${now}`
);
const tools = new Map();
plugin.apply({
  tools: {
    register(tool) {
      tools.set(tool.name, tool);
      return () => {};
    },
  },
  on() {
    return () => {};
  },
});
const rankingTool = tools.get("dota_circle_rankings");
if (!rankingTool) throw new Error("dota_circle_rankings tool is unavailable");

await mkdir(reportRoot, { recursive: true });

const bot = dryRun
  ? undefined
  : new QQBot({
      appId: requireEnv("QQBOT_APPID"),
      appSecret: requireEnv("QQBOT_SECRET"),
      transport: "websocket",
      logger: console,
    });

const results = [];
for (const group of groups) {
  for (const period of periods) {
    const deliveryKey = `${group.groupOpenid}:${circleDeliveryKey(period, now)}`;
    if (!dryRun && (await deliveryStore.hasDelivery(deliveryKey))) {
      results.push({ period, deliveryKey, skipped: "already-sent" });
      continue;
    }
    const shouldUsePrevious =
      periodArgument === "auto" || (previous && period !== "all");
    const referenceNow = shouldUsePrevious
      ? previousPeriodReference(period, now)
      : now;
    const report = await rankingTool.execute(
      {
        period,
        period_offset: shouldUsePrevious ? "previous" : "current",
        _reference_now: referenceNow,
        _external_delivery: true,
      },
      {
        agent: { session: { header: { id: group.sessionId } } },
        concludeTurn() {},
      },
    );
    if (dryRun) {
      results.push({ period, deliveryKey, previewPath: report.path });
      continue;
    }
    const groupState = await bot.api.get(
      `/v2/groups/${encodeURIComponent(group.groupOpenid)}/bot_state`,
    );
    if (groupState?.allow_proactive_msg !== true) {
      throw new Error(
        `group ${group.groupOpenid} has not enabled proactive messages`,
      );
    }
    await bot.sendImage(
      { scope: "group", targetId: group.groupOpenid },
      { localPath: report.path },
    );
    if (report.followup) {
      try {
        await bot.sendText(
          { scope: "group", targetId: group.groupOpenid },
          report.followup,
        );
      } catch (error) {
        console.warn(
          JSON.stringify({
            level: "warn",
            message: "circle review followup send failed",
            meta: {
              deliveryKey,
              error: error instanceof Error ? error.message : String(error),
            },
          }),
        );
      }
    }
    await deliveryStore.recordDelivery(deliveryKey, {
      sentAt: new Date().toISOString(),
      title: report.title,
      path: report.path,
      period,
      groupOpenid: group.groupOpenid,
    });
    results.push({
      period,
      deliveryKey,
      sent: true,
      title: report.title,
      path: report.path,
      followupSent: Boolean(report.followup),
    });
  }
}

console.log(JSON.stringify({ level: "info", message: "circle reports", meta: results }));

async function loadGroups() {
  for (const path of prefsPaths) {
    try {
      const prefs = JSON.parse(await readFile(path, "utf8"));
      return Object.entries(prefs?.sessionIds || {})
        .map(([sessionKey, sessionId]) => {
          const match = sessionKey.match(/^qqbot:[^:]+:group:(.+)$/);
          return match && typeof sessionId === "string"
            ? { groupOpenid: match[1], sessionId }
            : undefined;
        })
        .filter(Boolean);
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
  }
  return [];
}

function readArgument(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

function requireEnv(name) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not configured`);
  return value;
}
