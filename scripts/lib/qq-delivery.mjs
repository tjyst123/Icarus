import { QQBot } from "@tencent-connect/qqbot-nodejs";

export function createQqBot() {
  return new QQBot({
    appId: requireEnv("QQBOT_APPID"),
    appSecret: requireEnv("QQBOT_SECRET"),
    transport: "websocket",
    logger: console,
  });
}

export async function sendProactiveGroupText(bot, groupOpenid, text) {
  const target = String(groupOpenid || "").trim();
  if (!target) {
    throw new Error("groupOpenid is required");
  }
  const groupState = await bot.api.get(
    `/v2/groups/${encodeURIComponent(target)}/bot_state`,
  );
  if (groupState?.allow_proactive_msg !== true) {
    throw new Error("proactive messages are not enabled for the group");
  }
  await bot.sendText({ scope: "group", targetId: target }, text);
}

function requireEnv(name) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not configured`);
  return value;
}
