export const STEAM_ID64_OFFSET = 76_561_197_960_265_728n;
const MAX_ACCOUNT_ID = 4_294_967_295n;
const MAX_SAFE_ID = BigInt(Number.MAX_SAFE_INTEGER);

export interface NormalizedAccount {
  accountId: number;
  steamId64: string;
  inputKind: "account_id" | "steam_id64" | "profile_url";
}

export function normalizeAccountId(input: string): NormalizedAccount {
  const trimmed = input.trim();
  let candidate = trimmed;
  let inputKind: NormalizedAccount["inputKind"] = "account_id";

  const profileMatch = trimmed.match(
    /^https?:\/\/steamcommunity\.com\/profiles\/(\d+)\/?$/i,
  );
  if (profileMatch?.[1]) {
    candidate = profileMatch[1];
    inputKind = "profile_url";
  }

  if (!/^\d+$/.test(candidate)) {
    throw new InputError("账号 ID 必须是数字 Account ID、SteamID64 或 Steam 数字资料链接");
  }

  const value = BigInt(candidate);
  let accountId: bigint;
  let steamId64: bigint;
  if (value >= STEAM_ID64_OFFSET) {
    accountId = value - STEAM_ID64_OFFSET;
    steamId64 = value;
    inputKind = inputKind === "profile_url" ? "profile_url" : "steam_id64";
  } else {
    accountId = value;
    steamId64 = value + STEAM_ID64_OFFSET;
  }

  if (accountId <= 0n || accountId > MAX_ACCOUNT_ID) {
    throw new InputError("不是有效的 Dota 2 Account ID");
  }

  return {
    accountId: Number(accountId),
    steamId64: steamId64.toString(),
    inputKind,
  };
}

export function normalizeMatchId(input: string): number {
  const trimmed = input.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new InputError("比赛 ID 必须是数字");
  }
  const value = BigInt(trimmed);
  if (value <= 0n || value > MAX_SAFE_ID) {
    throw new InputError("比赛 ID 超出可处理范围");
  }
  return Number(value);
}

export class InputError extends Error {
  override readonly name = "InputError";
}
