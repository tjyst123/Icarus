import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { extname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  CircleWatchStore,
  type SqliteCircleWatchStoreOptions,
} from "../analysis/sqlite-store.js";
import { previousPeriodReference } from "../analysis/circle-schedule.js";
import type {
  CircleBoardStance,
  CircleRankingPeriod,
  CircleReviewEntry,
  CircleReviewPage,
} from "../analysis/circle-watch.js";

const SESSION_COOKIE = "circle_review_session";
const MAX_JSON_BODY_BYTES = 16_384;

type ReviewOffset = "current" | "previous";

interface ReviewSession {
  groupKey: string;
  reviewerId: string;
  nickname: string;
}

export interface CircleReviewServerOptions {
  store: CircleWatchStore;
  staticDir?: string;
  now?: () => number;
  secureCookies?: boolean;
}

export interface RunningCircleReviewServer {
  server: Server;
  close(): Promise<void>;
}

interface PublicReviewEntry {
  reviewCode: string;
  stance: CircleReviewEntry["stance"];
  boardStance: CircleBoardStance;
  senderName: string;
  content: string;
  reason: string;
  messageAt: number;
  agentScore: number;
  actualScore: number;
  manualCount: number;
  manualAverage?: number;
  myScore?: number;
}

export function createCircleReviewServer(
  options: CircleReviewServerOptions,
): Server {
  const now = options.now ?? Date.now;
  const staticRoot = resolve(
    options.staticDir ?? resolve(process.cwd(), "web/circle-review"),
  );
  const assetCache = new Map<string, Buffer>();
  const rates = new Map<string, { startedAt: number; count: number }>();

  const server = createServer(async (request, response) => {
    setSecurityHeaders(response);
    try {
      await routeRequest(
        request,
        response,
        options,
        staticRoot,
        assetCache,
        rates,
        now,
      );
    } catch (error) {
      console.error(
        JSON.stringify({
          level: "error",
          message: "circle review request failed",
          error: error instanceof Error ? error.message : String(error),
        }),
      );
      if (!response.headersSent) {
        sendJson(response, 500, {
          error: "服务器处理评审请求失败，请稍后重试",
        });
      } else {
        response.end();
      }
    }
  });
  return server;
}

export async function startCircleReviewServer(
  options: SqliteCircleWatchStoreOptions & {
    host?: string;
    port?: number;
    staticDir?: string;
    secureCookies?: boolean;
  },
): Promise<RunningCircleReviewServer> {
  const store = new CircleWatchStore(options);
  await store.ready();
  const server = createCircleReviewServer({
    store,
    ...(options.staticDir ? { staticDir: options.staticDir } : {}),
    ...(options.now ? { now: options.now } : {}),
    ...(options.secureCookies === undefined
      ? {}
      : { secureCookies: options.secureCookies }),
  });
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 8787;
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(port, host, () => {
      server.off("error", rejectListen);
      resolveListen();
    });
  });
  return {
    server,
    async close() {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
      store.close();
    },
  };
}

async function routeRequest(
  request: IncomingMessage,
  response: ServerResponse,
  options: CircleReviewServerOptions,
  staticDir: string,
  assetCache: Map<string, Buffer>,
  rates: Map<string, { startedAt: number; count: number }>,
  now: () => number,
): Promise<void> {
  const method = request.method ?? "GET";
  const url = new URL(request.url ?? "/", "http://circle-review.local");
  const path = url.pathname;

  if (
    method === "POST" &&
    request.headers["sec-fetch-site"] &&
    request.headers["sec-fetch-site"] !== "same-origin"
  ) {
    sendJson(response, 403, { error: "拒绝跨站评审请求" });
    return;
  }

  if (method === "GET" && path === "/health") {
    sendJson(response, 200, { ok: true });
    return;
  }

  const inviteMatch = path.match(/^\/r\/([A-Za-z0-9_-]{20,})$/);
  if (method === "GET" && inviteMatch?.[1]) {
    const existing = await sessionFromRequest(request, options.store);
    if (existing) {
      sendRedirect(response, "/review");
      return;
    }
    const groupKey = await options.store.groupForReviewInvite(inviteMatch[1]);
    if (!groupKey) {
      sendHtml(response, 404, "链接无效或已过期", "请向群管理员获取新的评审链接。");
      return;
    }
    await serveAsset(response, staticDir, assetCache, "index.html");
    return;
  }

  if (method === "GET" && (path === "/" || path === "/index.html")) {
    await serveAsset(response, staticDir, assetCache, "index.html");
    return;
  }
  if (method === "GET" && path === "/review") {
    const session = await sessionFromRequest(request, options.store);
    if (!session) {
      sendRedirect(response, "/");
      return;
    }
    await serveAsset(response, staticDir, assetCache, "index.html");
    return;
  }
  if (method === "GET" && path === "/app.js") {
    await serveAsset(response, staticDir, assetCache, "app.js");
    return;
  }
  if (method === "GET" && path === "/styles.css") {
    await serveAsset(response, staticDir, assetCache, "styles.css");
    return;
  }

  if (method === "GET" && path === "/api/session") {
    const session = await sessionFromRequest(request, options.store);
    if (!session) {
      sendJson(response, 401, { error: "请使用群内评审链接进入" });
      return;
    }
    sendJson(response, 200, {
      reviewerLabel: session.nickname,
      privacyNote: "昵称仅用于区分群内评审身份；页面不会展示 QQ OpenID。",
    });
    return;
  }

  if (method === "POST" && path === "/api/join") {
    const body = await readJsonBody(request);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      sendJson(response, 400, { error: "登录信息格式无效" });
      return;
    }
    const input = body as Record<string, unknown>;
    const inviteToken = String(input.inviteToken ?? "").trim();
    const nickname = String(input.nickname ?? "");
    if (!/^[A-Za-z0-9_-]{20,}$/.test(inviteToken)) {
      sendJson(response, 404, { error: "评审链接无效或已过期" });
      return;
    }
    const session = await options.store.createReviewSession(
      inviteToken,
      nickname,
    );
    if (!session || session.status === "invalid_invite") {
      sendJson(response, 404, { error: "评审链接无效或已过期" });
      return;
    }
    if (session.status === "invalid_nickname") {
      sendJson(response, 400, { error: "昵称需为 2 到 20 个字符" });
      return;
    }
    if (session.status === "nickname_taken") {
      sendJson(response, 409, { error: "该昵称已被使用，请换一个昵称" });
      return;
    }
    response.setHeader(
      "Set-Cookie",
      sessionCookie(session.token, options.secureCookies === true),
    );
    sendJson(response, 200, {
      ok: true,
      reviewerLabel: session.nickname,
    });
    return;
  }

  if (method === "GET" && path === "/api/reviews") {
    const session = await sessionFromRequest(request, options.store);
    if (!session) {
      sendJson(response, 401, { error: "评审会话已失效，请重新打开群内链接" });
      return;
    }
    const parsed = parseReviewQuery(url, now());
    const pages: CircleReviewPage[] = [];
    const myScores = await options.store.reviewerScoresByCode(
      parsed.period,
      session.groupKey,
      session.reviewerId,
      undefined,
      parsed.referenceNow,
    );
    const totals: Record<CircleBoardStance, number> = {
      black: 0,
      white: 0,
      neutral: 0,
    };
    for (const stance of ["black", "white", "neutral"] as const) {
      totals[stance] = (
        await options.store.reviewPage(
          parsed.period,
          session.groupKey,
          stance,
          1,
          undefined,
          parsed.referenceNow,
        )
      ).total;
    }
    const all = await options.store.reviewPage(
      parsed.period,
      session.groupKey,
      "all",
      1,
      undefined,
      parsed.referenceNow,
    );
    pages.push(all);
    for (let page = 2; page <= all.totalPages; page += 1) {
      pages.push(
        await options.store.reviewPage(
          parsed.period,
          session.groupKey,
          "all",
          page,
          undefined,
          parsed.referenceNow,
        ),
      );
    }
    const entries = pages
      .flatMap((page) => page.entries)
      .filter(
        (entry) =>
          !parsed.stance || entry.boardStance === parsed.stance,
      )
      .map((entry) => publicEntry(entry, myScores[entry.reviewCode]));
    sendJson(response, 200, {
      period: parsed.period,
      offset: parsed.offset,
      startAt: all.startAt,
      endAt: all.endAt,
      totals,
      reviewedByMe: Object.keys(myScores).length,
      entries,
    });
    return;
  }

  if (method === "POST" && path === "/api/scores") {
    const session = await sessionFromRequest(request, options.store);
    if (!session) {
      sendJson(response, 401, { error: "评审会话已失效，请重新打开群内链接" });
      return;
    }
    if (!allowRate(rates, session.reviewerId, now())) {
      sendJson(response, 429, { error: "提交过于频繁，请稍后再试" });
      return;
    }
    const body = await readJsonBody(request);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      sendJson(response, 400, { error: "请求格式无效" });
      return;
    }
    const input = body as Record<string, unknown>;
    const parsed = parseReviewQuery(
      new URL(
        `/api/reviews?period=${encodeURIComponent(String(input.period))}&offset=${encodeURIComponent(String(input.offset ?? "current"))}`,
        "http://circle-review.local",
      ),
      now(),
    );
    const reviewCode = String(input.reviewCode ?? "").trim();
    const score = Number(input.score);
    if (
      !/^[0-9A-F]{8}$/i.test(reviewCode) ||
      !Number.isInteger(score) ||
      score < -100 ||
      score > 100
    ) {
      sendJson(response, 400, { error: "评分必须是 -100 到 100 的整数" });
      return;
    }
    const entry = await options.store.recordManualScore(
      parsed.period,
      parsed.referenceNow,
      session.groupKey,
      reviewCode,
      session.reviewerId,
      score,
    );
    sendJson(
      response,
      200,
      publicEntry(entry, score),
    );
    return;
  }

  sendJson(response, 404, { error: "未找到请求的页面" });
}

function parseReviewQuery(
  url: URL,
  now: number,
): {
  period: CircleRankingPeriod;
  offset: ReviewOffset;
  stance?: CircleBoardStance;
  referenceNow: number;
} {
  const periodValue = url.searchParams.get("period");
  const period: CircleRankingPeriod =
    periodValue === "month" ||
    periodValue === "year" ||
    periodValue === "all"
      ? periodValue
      : "week";
  const offset: ReviewOffset =
    url.searchParams.get("offset") === "previous" ? "previous" : "current";
  const stanceValue = url.searchParams.get("stance");
  const stance: CircleBoardStance | undefined =
    stanceValue === "black" ||
    stanceValue === "white" ||
    stanceValue === "neutral"
      ? stanceValue
      : undefined;
  return {
    period,
    offset,
    ...(stance ? { stance } : {}),
    referenceNow:
      offset === "previous" && period !== "all"
        ? previousPeriodReference(period, now)
        : now,
  };
}

function publicEntry(
  entry: CircleReviewEntry,
  myScore?: number,
): PublicReviewEntry {
  return {
    reviewCode: entry.reviewCode,
    stance: entry.stance,
    boardStance: entry.boardStance,
    senderName: entry.senderName,
    content: entry.content,
    reason: entry.reason,
    messageAt: entry.messageAt,
    agentScore: entry.agentScore,
    actualScore: entry.score,
    manualCount: entry.manualCount ?? 0,
    ...(entry.manualAverage === undefined
      ? {}
      : { manualAverage: entry.manualAverage }),
    ...(myScore === undefined ? {} : { myScore }),
  };
}

async function sessionFromRequest(
  request: IncomingMessage,
  store: CircleWatchStore,
): Promise<ReviewSession | undefined> {
  const token = parseCookies(request.headers.cookie)[SESSION_COOKIE];
  return token ? store.reviewSession(token) : undefined;
}

function parseCookies(raw: string | undefined): Record<string, string> {
  if (!raw) return {};
  const cookies: Record<string, string> = {};
  for (const part of raw.split(";")) {
    const separator = part.indexOf("=");
    if (separator <= 0) continue;
    const name = part.slice(0, separator).trim();
    const value = part.slice(separator + 1).trim();
    if (name) cookies[name] = decodeURIComponent(value);
  }
  return cookies;
}

function sessionCookie(token: string, secure: boolean): string {
  return [
    `${SESSION_COOKIE}=${encodeURIComponent(token)}`,
    "HttpOnly",
    "Path=/",
    "SameSite=Lax",
    "Max-Age=31536000",
    ...(secure ? ["Secure"] : []),
  ].join("; ");
}

function allowRate(
  rates: Map<string, { startedAt: number; count: number }>,
  reviewerId: string,
  at: number,
): boolean {
  const current = rates.get(reviewerId);
  if (!current || at - current.startedAt >= 60_000) {
    rates.set(reviewerId, { startedAt: at, count: 1 });
    return true;
  }
  if (current.count >= 120) return false;
  current.count += 1;
  return true;
}

async function readJsonBody(
  request: IncomingMessage,
): Promise<unknown> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > MAX_JSON_BODY_BYTES) {
      throw new Error("request body is too large");
    }
    chunks.push(buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return undefined;
  }
}

async function serveAsset(
  response: ServerResponse,
  staticDir: string,
  cache: Map<string, Buffer>,
  name: string,
): Promise<void> {
  let content = cache.get(name);
  if (!content) {
    content = await readFile(resolve(staticDir, name));
    cache.set(name, content);
  }
  response.writeHead(200, {
    "content-type": mimeType(name),
    "content-length": content.length,
  });
  response.end(content);
}

function mimeType(name: string): string {
  const extension = extname(name);
  if (extension === ".css") return "text/css; charset=utf-8";
  if (extension === ".js") return "text/javascript; charset=utf-8";
  return "text/html; charset=utf-8";
}

function sendJson(
  response: ServerResponse,
  status: number,
  value: unknown,
): void {
  const body = Buffer.from(JSON.stringify(value));
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": body.length,
  });
  response.end(body);
}

function sendRedirect(response: ServerResponse, location: string): void {
  response.writeHead(303, {
    location,
    "cache-control": "no-store",
  });
  response.end();
}

function sendHtml(
  response: ServerResponse,
  status: number,
  title: string,
  message: string,
): void {
  const body = Buffer.from(
    `<!doctype html><meta charset="utf-8"><title>${title}</title><style>body{font-family:system-ui;background:#090d16;color:#edf4ff;display:grid;place-items:center;min-height:100vh;margin:0}.card{max-width:440px;padding:32px;background:#111a2a;border:1px solid #26344a;border-radius:20px}h1{font-size:24px}p{color:#9aaabd;line-height:1.7}</style><div class="card"><h1>${title}</h1><p>${message}</p></div>`,
  );
  response.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "content-length": body.length,
  });
  response.end(body);
}

function setSecurityHeaders(response: ServerResponse): void {
  response.setHeader("cache-control", "no-store");
  response.setHeader("content-security-policy", [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self' data:",
    "connect-src 'self'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join("; "));
  response.setHeader("referrer-policy", "no-referrer");
  response.setHeader("x-content-type-options", "nosniff");
  response.setHeader("x-frame-options", "DENY");
}

async function main(): Promise<void> {
  const directory =
    process.env.DOTA_CIRCLE_WATCH_DIR ??
    resolve(process.env.DOTA_AGENT_ROOT ?? process.cwd(), "data/circle-watch");
  const host = process.env.CIRCLE_REVIEW_HOST ?? "127.0.0.1";
  const port = Number(process.env.CIRCLE_REVIEW_PORT ?? "8787");
  const running = await startCircleReviewServer({
    directory,
    host,
    port,
    staticDir:
      process.env.CIRCLE_REVIEW_STATIC_DIR ??
      resolve(process.env.DOTA_AGENT_ROOT ?? process.cwd(), "web/circle-review"),
    secureCookies: process.env.CIRCLE_REVIEW_COOKIE_SECURE === "true",
  });
  console.log(
    JSON.stringify({
      level: "info",
      message: "circle review server ready",
      host,
      port,
    }),
  );
  const shutdown = () => {
    void running.close().finally(() => process.exit(0));
  };
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
}

if (
  process.argv[1] &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url
) {
  void main().catch((error) => {
    console.error(
      JSON.stringify({
        level: "error",
        message: "circle review server failed to start",
        error: error instanceof Error ? error.message : String(error),
      }),
    );
    process.exit(1);
  });
}
