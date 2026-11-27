import { InputError, normalizeAccountId, normalizeMatchId } from "./dota/ids.js";

export type ParsedCommand =
  | { kind: "help" }
  | { kind: "account"; accountId: number; steamId64: string; limit: number }
  | { kind: "match"; matchId: number }
  | { kind: "parse"; matchId: number }
  | { kind: "error"; message: string };

const ACCOUNT_COMMANDS = new Set(["账号", "账户", "玩家", "account", "player"]);
const MATCH_COMMANDS = new Set(["比赛", "对局", "match"]);
const PARSE_COMMANDS = new Set(["解析", "parse"]);
const HELP_COMMANDS = new Set(["帮助", "help", "命令"]);

export function parseCommand(input: string, defaultLimit = 20): ParsedCommand {
  const text = input
    .replace(/<@!?\d+>/g, " ")
    .replace(/<@all>/gi, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (!text) {
    return { kind: "error", message: "请输入命令，例如：账号 70388657" };
  }

  const [rawCommand = "", ...args] = text.split(" ");
  const command = rawCommand.toLowerCase();

  if (HELP_COMMANDS.has(command)) {
    return { kind: "help" };
  }

  if (ACCOUNT_COMMANDS.has(command)) {
    const id = args[0];
    if (!id) {
      return { kind: "error", message: "用法：账号 <Dota Account ID 或 SteamID64> [近期局数]" };
    }

    let normalized;
    try {
      normalized = normalizeAccountId(id);
    } catch (error) {
      return {
        kind: "error",
        message: error instanceof InputError ? error.message : "无法解析账号 ID",
      };
    }

    const parsedLimit = args[1] ? Number(args[1]) : defaultLimit;
    if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 50) {
      return { kind: "error", message: "近期局数必须是 1 到 50 之间的整数" };
    }

    return {
      kind: "account",
      accountId: normalized.accountId,
      steamId64: normalized.steamId64,
      limit: parsedLimit,
    };
  }

  if (MATCH_COMMANDS.has(command)) {
    const id = args[0];
    if (!id) {
      return { kind: "error", message: "用法：比赛 <Match ID>" };
    }
    try {
      return { kind: "match", matchId: normalizeMatchId(id) };
    } catch (error) {
      return {
        kind: "error",
        message: error instanceof InputError ? error.message : "无法解析比赛 ID",
      };
    }
  }

  if (PARSE_COMMANDS.has(command)) {
    const id = args[0];
    if (!id) {
      return { kind: "error", message: "用法：解析 <Match ID>" };
    }
    try {
      return { kind: "parse", matchId: normalizeMatchId(id) };
    } catch (error) {
      return {
        kind: "error",
        message: error instanceof InputError ? error.message : "无法解析比赛 ID",
      };
    }
  }

  return {
    kind: "error",
    message: "无法识别命令。发送“帮助”查看可用命令。",
  };
}

export const HELP_TEXT = `## Dota 查询助手

- \`账号 <Account ID | SteamID64> [局数]\`：查看账号资料、近期表现和英雄池
- \`比赛 <Match ID>\`：查看对局结果、阵容和关键数据
- \`解析 <Match ID>\`：请求 OpenDota 补充回放级数据
- \`帮助\`：显示本说明

示例：
\`账号 70388657 20\`
\`比赛 9102627872\`

数据来自 OpenDota，仅查询公开比赛数据。`;
