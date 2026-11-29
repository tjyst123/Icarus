import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { fetch } from "undici";

export const DEFAULT_BILIBILI_UID = 4_875_349;
export const DEFAULT_BILIBILI_BASE_URL = "https://api.live.bilibili.com";

interface BilibiliEnvelope<T> {
  code: number;
  message?: string;
  msg?: string;
  data?: T;
}

interface RoomInfoOldData {
  roomStatus?: number;
  liveStatus?: number;
  roomid?: number;
  title?: string;
}

interface RoomInfoData {
  uid?: number;
  room_id?: number;
  live_status?: number;
  title?: string;
  live_time?: string;
}

export interface BilibiliLiveStatus {
  uid: number;
  roomId: number;
  live: boolean;
  title: string;
  roomUrl: string;
  liveTime: string | null;
  broadcastKey: string;
}

export interface LiveDelivery {
  broadcastKey: string;
  deliveredAt: string;
  roomUrl: string;
  title: string;
}

export interface LiveMonitorState {
  version: 1;
  lastObserved?: {
    uid: number;
    live: boolean;
    roomId: number;
    broadcastKey: string;
    checkedAt: string;
  };
  deliveries: Record<string, LiveDelivery>;
}

export interface BilibiliLiveClientOptions {
  uid: number;
  baseUrl?: string;
  timeoutMs?: number;
}

export class BilibiliLiveError extends Error {
  override readonly name = "BilibiliLiveError";
}

export class BilibiliLiveClient {
  private readonly uid: number;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;

  constructor(options: BilibiliLiveClientOptions) {
    this.uid = options.uid;
    this.baseUrl = (options.baseUrl || DEFAULT_BILIBILI_BASE_URL).replace(/\/+$/, "");
    this.timeoutMs = options.timeoutMs ?? 10_000;
  }

  async getLiveStatus(): Promise<BilibiliLiveStatus> {
    const roomInfo = await this.getJson<RoomInfoOldData>(
      "/room/v1/Room/getRoomInfoOld",
      { mid: this.uid },
    );
    const status = parseBilibiliRoomInfo(roomInfo, this.uid);
    if (!status.live) {
      return status;
    }

    const detail = await this.getJson<RoomInfoData>(
      "/room/v1/Room/get_info",
      { room_id: status.roomId },
    );
    return parseBilibiliLiveDetail(status, detail, this.uid);
  }

  private async getJson<T>(
    path: string,
    query: Record<string, string | number>,
  ): Promise<T> {
    const url = new URL(`${this.baseUrl}${path}`);
    for (const [key, value] of Object.entries(query)) {
      url.searchParams.set(key, String(value));
    }

    let lastError: unknown;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const response = await fetch(url, {
          headers: {
            accept: "application/json",
            referer: "https://live.bilibili.com/",
            "user-agent":
              "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131 Safari/537.36",
          },
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        const text = await response.text();
        if (!response.ok) {
          const error = new BilibiliLiveError(
            `Bilibili API returned HTTP ${response.status}`,
          );
          if (response.status >= 500 && attempt === 0) {
            lastError = error;
            continue;
          }
          throw error;
        }

        let payload: BilibiliEnvelope<T>;
        try {
          payload = JSON.parse(text) as BilibiliEnvelope<T>;
        } catch {
          throw new BilibiliLiveError("Bilibili API returned invalid JSON");
        }
        if (payload.code !== 0 || payload.data === undefined) {
          throw new BilibiliLiveError(
            `Bilibili API error ${payload.code}: ${payload.msg || payload.message || "unknown error"}`,
          );
        }
        return payload.data;
      } catch (error) {
        lastError = error;
        if (attempt > 0 || error instanceof BilibiliLiveError) {
          throw error;
        }
      }
    }

    throw new BilibiliLiveError(
      `Bilibili request failed: ${lastError instanceof Error ? lastError.message : String(lastError)}`,
    );
  }
}

export function parseBilibiliRoomInfo(
  data: unknown,
  expectedUid: number,
): BilibiliLiveStatus {
  if (typeof data !== "object" || data === null) {
    throw new BilibiliLiveError("Bilibili room data is invalid");
  }
  const room = data as RoomInfoOldData;
  if (
    !Number.isInteger(room.roomid) ||
    (room.roomid as number) <= 0 ||
    !Number.isInteger(room.liveStatus)
  ) {
    throw new BilibiliLiveError("Bilibili room data is missing live state");
  }
  const roomId = room.roomid as number;
  const live = room.liveStatus === 1;
  return {
    uid: expectedUid,
    roomId,
    live,
    title: sanitizeLiveTitle(room.title),
    roomUrl: `https://live.bilibili.com/${roomId}`,
    liveTime: null,
    broadcastKey: live ? `${roomId}:current` : `${roomId}:offline`,
  };
}

export function buildLiveMessage(
  displayName: string,
  status: BilibiliLiveStatus,
): string {
  const name = sanitizeDisplayName(displayName);
  return [
    `${name}开播了！`,
    `直播标题：${status.title}`,
    `直播间：${status.roomUrl}`,
  ].join("\n");
}

export function parseBilibiliLiveDetail(
  status: BilibiliLiveStatus,
  detail: unknown,
  expectedUid: number,
): BilibiliLiveStatus {
  if (typeof detail !== "object" || detail === null) {
    throw new BilibiliLiveError("Bilibili live detail is invalid");
  }
  const room = detail as RoomInfoData;
  if (
    room.uid !== expectedUid ||
    room.room_id !== status.roomId ||
    room.live_status !== 1 ||
    !isValidLiveTime(room.live_time)
  ) {
    throw new BilibiliLiveError(
      "Bilibili live detail is missing the current broadcast time",
    );
  }
  const liveTime = room.live_time.trim();
  return {
    ...status,
    title: sanitizeLiveTitle(room.title || status.title),
    liveTime,
    broadcastKey: `${status.roomId}:${liveTime}`,
  };
}

export function groupsNeedingNotification(
  state: LiveMonitorState,
  status: BilibiliLiveStatus,
  groupOpenids: string[],
): string[] {
  if (!status.live) {
    return [];
  }
  return [...new Set(groupOpenids)].filter(
    (groupOpenid) =>
      state.deliveries[groupOpenid]?.broadcastKey !== status.broadcastKey,
  );
}

export async function readLiveMonitorState(
  path: string,
): Promise<LiveMonitorState> {
  try {
    const parsed = JSON.parse(await readFile(path, "utf8")) as LiveMonitorState;
    if (
      parsed?.version !== 1 ||
      typeof parsed.deliveries !== "object" ||
      parsed.deliveries === null ||
      Array.isArray(parsed.deliveries)
    ) {
      throw new BilibiliLiveError(`Invalid live monitor state at ${path}`);
    }
    return parsed;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { version: 1, deliveries: {} };
    }
    throw error;
  }
}

export async function writeLiveMonitorState(
  path: string,
  state: LiveMonitorState,
): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  await rename(temporary, path);
}

function sanitizeLiveTitle(value: unknown): string {
  const normalized =
    typeof value === "string"
      ? value.replace(/\s+/g, " ").trim()
      : "";
  return normalized ? normalized.slice(0, 120) : "直播已开始";
}

function sanitizeDisplayName(value: string): string {
  const normalized = value.replace(/\s+/g, " ").trim();
  return normalized || "圈哥";
}

function isValidLiveTime(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.trim() !== "" &&
    !value.startsWith("0000-00-00")
  );
}
