import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, readdir, rename } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  CIRCLE_BOARD_STORAGE_LIMIT,
  CIRCLE_REVIEW_PAGE_SIZE,
  CIRCLE_WATCH_CACHE_TTL_MS,
  CIRCLE_WATCH_DEFAULT_TIME_ZONE,
  buildCircleBoardFromAggregates,
  circleBoardStance,
  circlePeriodBounds,
  circleReviewCode,
  mergeCircleTopStatements,
  normalizeCircleStatementContent,
  type CachedGroupMessage,
  type CircleBoardStance,
  type CircleBoardSnapshot,
  type CircleContextMessage,
  type CircleDeliveryRecord,
  type CircleFrequencyEntry,
  type CircleOpinionRecord,
  type CircleRankingPeriod,
  type CircleReviewEntry,
  type CircleReviewPage,
  type CircleScoringAnchors,
  type CircleStance,
  type CircleTopStatement,
  type PendingCircleAnalysis,
} from "./circle-watch.js";

const CIRCLE_RECENT_OPINION_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const CIRCLE_AGGREGATE_MIGRATION_KEY = "circle_opinion_aggregates_v1";
const CIRCLE_TOP20_BACKFILL_KEY = "circle_top20_backfill_v1";
const CIRCLE_REVIEW_INVITE_DEFAULT_TTL_MS = 180 * 24 * 60 * 60 * 1000;
const CIRCLE_REVIEW_SESSION_DEFAULT_TTL_MS = 365 * 24 * 60 * 60 * 1000;

interface LegacyCacheEnvelope {
  version: 1;
  messages: CachedGroupMessage[];
}

interface LegacyPendingEnvelope {
  version: 1;
  items: PendingCircleAnalysis[];
}

interface LegacyDeliveryEnvelope {
  version: 1;
  deliveries: Record<string, CircleDeliveryRecord>;
}

interface AggregateBucket {
  scope: CircleRankingPeriod;
  startAt: number;
  endAt: number;
}

export interface SqliteCircleWatchStoreOptions {
  directory: string;
  ttlMs?: number;
  now?: () => number;
}

export class CircleWatchStore {
  readonly directory: string;
  readonly ttlMs: number;

  private readonly now: () => number;
  private readonly databasePath: string;
  private database: DatabaseSync | undefined;
  private initializeTask: Promise<void> | undefined;

  constructor(options: SqliteCircleWatchStoreOptions) {
    this.directory = options.directory;
    this.ttlMs = options.ttlMs ?? CIRCLE_WATCH_CACHE_TTL_MS;
    this.now = options.now ?? Date.now;
    this.databasePath = join(this.directory, "circle-watch.sqlite");
  }

  async ready(): Promise<void> {
    this.initializeTask ??= this.initialize();
    await this.initializeTask;
  }

  close(): void {
    this.database?.close();
    this.database = undefined;
  }

  async recordMessage(
    input: Omit<CachedGroupMessage, "sequence">,
  ): Promise<CachedGroupMessage> {
    if (input.mentioned) {
      throw new Error("messages mentioning the bot must not be persisted");
    }
    await this.ready();
    const db = this.requireDatabase();
    this.prune(this.now());
    const existing = selectMessage(db, input.id);
    if (existing) return existing;

    db.exec("BEGIN IMMEDIATE");
    try {
      const sequence = Number(
        db
          .prepare(
            "SELECT COALESCE(MAX(sequence), 0) + 1 AS sequence FROM message_cache",
          )
          .get()?.sequence || 1,
      );
      db.prepare(
        `INSERT INTO message_cache
          (id, group_key, sender_id, sender_name, content, mentioned,
           received_at, sent_at, sequence)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        input.id,
        input.groupKey,
        input.senderId,
        input.senderName,
        input.content,
        input.mentioned ? 1 : 0,
        input.receivedAt,
        input.sentAt ?? null,
        sequence,
      );
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    return selectMessage(db, input.id) ?? { ...input, sequence: 1 };
  }

  async getContext(
    groupKey: string,
    current: Pick<CachedGroupMessage, "id" | "receivedAt" | "sequence">,
    limit = 2,
  ): Promise<CircleContextMessage[]> {
    await this.ready();
    const db = this.requireDatabase();
    this.prune(this.now());
    const rows = db
      .prepare(
        `SELECT id, sender_id, sender_name, content, received_at
           FROM message_cache
          WHERE group_key = ?
            AND id <> ?
            AND (
              received_at < ?
              OR (received_at = ? AND sequence < ?)
            )
          ORDER BY received_at DESC, sequence DESC
          LIMIT ?`,
      )
      .all(
        groupKey,
        current.id,
        current.receivedAt,
        current.receivedAt,
        current.sequence,
        Math.max(0, limit),
      );
    return rows
      .map(
        (row): CircleContextMessage => ({
          id: String(row.id),
          senderId: String(row.sender_id),
          senderName: String(row.sender_name),
          content: String(row.content),
          receivedAt: Number(row.received_at),
        }),
      )
      .reverse();
  }

  async recordOpinion(record: CircleOpinionRecord): Promise<boolean> {
    await this.ready();
    const db = this.requireDatabase();
    const recordedAt = this.now();
    db.exec("BEGIN IMMEDIATE");
    try {
      const inserted = Number(
        db
          .prepare(
            `INSERT OR IGNORE INTO circle_recent_opinions
              (message_id, recorded_at)
             VALUES (?, ?)`,
          )
          .run(record.messageId, recordedAt).changes,
      );
      if (inserted === 0) {
        db.exec("COMMIT");
        return false;
      }

      if (
        (record.stance === "black" || record.stance === "white") ||
        record.content.trim()
      ) {
        for (const bucket of circleAggregateBuckets(
          record.messageAt ?? Date.parse(record.analyzedAt),
        )) {
          applyOpinionToAggregates(db, bucket, record, recordedAt);
        }
      }
      db.exec("COMMIT");
      this.prune(recordedAt);
      return true;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  async hasOpinion(messageId: string): Promise<boolean> {
    await this.ready();
    this.prune(this.now());
    return Boolean(
      this.requireDatabase()
        .prepare(
          "SELECT 1 FROM circle_recent_opinions WHERE message_id = ?",
        )
        .get(messageId),
    );
  }

  async getScoringAnchors(
    groupKey?: string,
    limit = 10,
  ): Promise<CircleScoringAnchors> {
    await this.ready();
    const db = this.requireDatabase();
    const rows = groupKey
      ? db
          .prepare(
            `SELECT stance, entries_json
               FROM circle_period_boards
              WHERE group_key = ?
                AND scope = 'all'
                AND period_start = 0`,
          )
          .all(groupKey)
      : db
          .prepare(
            `SELECT stance, entries_json
               FROM circle_period_boards
              WHERE scope = 'all'
                AND period_start = 0`,
          )
          .all();
    const statements: Record<"black" | "white", CircleTopStatement[]> = {
      black: [],
      white: [],
    };
    for (const row of rows) {
      const stance = String(row.stance);
      if (stance !== "black" && stance !== "white") continue;
      statements[stance].push(
        ...parseTopStatements(row.entries_json, stance),
      );
    }
    const count = Math.min(
      CIRCLE_BOARD_STORAGE_LIMIT,
      Math.max(1, Math.trunc(limit)),
    );
    return {
      white: this.applyManualScores(
        collapseTopStatements(statements.white, "white"),
      ).slice(0, count),
      black: this.applyManualScores(
        collapseTopStatements(statements.black, "black"),
      ).slice(0, count),
    };
  }

  async reviewPage(
    period: CircleRankingPeriod,
    groupKey: string,
    stance: CircleBoardStance | "all" = "all",
    page = 1,
    timeZone = CIRCLE_WATCH_DEFAULT_TIME_ZONE,
    referenceNow = this.now(),
  ): Promise<CircleReviewPage> {
    await this.ready();
    const bounds = circlePeriodBounds(period, referenceNow, timeZone);
    const rows =
      stance === "all"
        ? this.requireDatabase()
            .prepare(
              `SELECT stance, entries_json
                 FROM circle_period_boards
                WHERE group_key = ?
                  AND scope = ?
                  AND period_start = ?`,
            )
            .all(groupKey, period, bounds.startAt)
        : this.requireDatabase()
            .prepare(
              `SELECT stance, entries_json
                 FROM circle_period_boards
                WHERE group_key = ?
                  AND scope = ?
                  AND period_start = ?
                  AND stance = ?`,
            )
            .all(groupKey, period, bounds.startAt, stance);
    const entries: CircleTopStatement[] = [];
    for (const row of rows) {
      const boardStance = String(row.stance);
      if (
        boardStance !== "black" &&
        boardStance !== "white" &&
        boardStance !== "neutral"
      ) {
        continue;
      }
      entries.push(
        ...parseTopStatements(row.entries_json, boardStance),
      );
    }
    const order: Record<CircleBoardStance, number> = {
      black: 0,
      white: 1,
      neutral: 2,
    };
    const annotated = this.applyManualScores(entries).sort(
      (left, right) =>
        order[circleBoardStance(left.stance)] -
          order[circleBoardStance(right.stance)] ||
        compareScoredStatements(left, right),
    );
    const totalPages = Math.max(
      1,
      Math.ceil(annotated.length / CIRCLE_REVIEW_PAGE_SIZE),
    );
    const currentPage = Math.min(
      totalPages,
      Math.max(1, Math.trunc(page) || 1),
    );
    const start = (currentPage - 1) * CIRCLE_REVIEW_PAGE_SIZE;
    return {
      period,
      ...bounds,
      stance,
      page: currentPage,
      pageSize: CIRCLE_REVIEW_PAGE_SIZE,
      total: annotated.length,
      totalPages,
      entries: annotated
        .slice(start, start + CIRCLE_REVIEW_PAGE_SIZE)
        .map(toReviewEntry),
    };
  }

  async recordManualScore(
    period: CircleRankingPeriod,
    referenceNow: number,
    groupKey: string,
    reviewCode: string,
    reviewerId: string,
    score: number,
  ): Promise<CircleReviewEntry> {
    await this.ready();
    if (!reviewerId.trim()) throw new Error("reviewer identity is unavailable");
    if (!Number.isInteger(score) || score < -100 || score > 100) {
      throw new Error("manual score must be an integer from -100 to 100");
    }
    const normalizedCode = reviewCode.trim().toUpperCase();
    const bounds = circlePeriodBounds(
      period,
      referenceNow,
      CIRCLE_WATCH_DEFAULT_TIME_ZONE,
    );
    const rows = this.requireDatabase()
      .prepare(
        `SELECT stance, entries_json
           FROM circle_period_boards
          WHERE group_key = ?
            AND scope = ?
            AND period_start = ?`,
      )
      .all(groupKey, period, bounds.startAt);
    const matches: CircleTopStatement[] = [];
    for (const row of rows) {
      const boardStance = String(row.stance);
      if (
        boardStance !== "black" &&
        boardStance !== "white" &&
        boardStance !== "neutral"
      ) {
        continue;
      }
      for (const entry of parseTopStatements(
        row.entries_json,
        boardStance,
      )) {
        if (circleReviewCode(entry.messageId) === normalizedCode) {
          matches.push(entry);
        }
      }
    }
    if (matches.length === 0) {
      throw new Error("review entry was not found in this group period");
    }
    if (matches.length > 1) {
      throw new Error("review code is ambiguous");
    }
    const matched = matches[0];
    if (!matched) throw new Error("review entry was not found");
    const db = this.requireDatabase();
    db.prepare(
      `INSERT INTO circle_manual_scores
        (message_id, group_key, scope, period_start, reviewer_id, score, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(message_id, reviewer_id) DO UPDATE SET
         group_key = excluded.group_key,
         scope = excluded.scope,
         period_start = excluded.period_start,
         score = excluded.score,
         updated_at = excluded.updated_at`,
    ).run(
      matched.messageId,
      groupKey,
      period,
      bounds.startAt,
      reviewerId,
      score,
      this.now(),
    );
    const [annotated] = this.applyManualScores(matches);
    if (!annotated) throw new Error("review score could not be resolved");
    return toReviewEntry(annotated);
  }

  async reviewerScoresByCode(
    period: CircleRankingPeriod,
    groupKey: string,
    reviewerId: string,
    timeZone = CIRCLE_WATCH_DEFAULT_TIME_ZONE,
    referenceNow = this.now(),
  ): Promise<Record<string, number>> {
    await this.ready();
    const bounds = circlePeriodBounds(period, referenceNow, timeZone);
    const rows = this.requireDatabase()
      .prepare(
        `SELECT stance, entries_json
           FROM circle_period_boards
          WHERE group_key = ?
            AND scope = ?
            AND period_start = ?`,
      )
      .all(groupKey, period, bounds.startAt);
    const codeByMessageId = new Map<string, string>();
    for (const row of rows) {
      const boardStance = String(row.stance);
      if (
        boardStance !== "black" &&
        boardStance !== "white" &&
        boardStance !== "neutral"
      ) {
        continue;
      }
      for (const entry of parseTopStatements(
        row.entries_json,
        boardStance,
      )) {
        codeByMessageId.set(
          entry.messageId,
          circleReviewCode(entry.messageId),
        );
      }
    }
    const ids = [...codeByMessageId.keys()];
    if (ids.length === 0) return {};
    const placeholders = ids.map(() => "?").join(", ");
    const scores = this.requireDatabase()
      .prepare(
        `SELECT message_id, score
           FROM circle_manual_scores
          WHERE reviewer_id = ?
            AND message_id IN (${placeholders})`,
      )
      .all(reviewerId, ...ids);
    return Object.fromEntries(
      scores.map((row) => [
        codeByMessageId.get(String(row.message_id)) ?? "",
        Number(row.score),
      ]),
    );
  }

  async createReviewInvite(
    groupKey: string,
    ttlMs = CIRCLE_REVIEW_INVITE_DEFAULT_TTL_MS,
  ): Promise<{ token: string; expiresAt: number }> {
    await this.ready();
    if (!groupKey.trim()) throw new Error("group key is required");
    const token = randomBytes(24).toString("base64url");
    const expiresAt = this.now() + Math.max(60_000, ttlMs);
    this.requireDatabase()
      .prepare(
        `INSERT INTO circle_review_invites
          (token_hash, group_key, created_at, expires_at)
         VALUES (?, ?, ?, ?)`,
      )
      .run(hashReviewToken(token), groupKey, this.now(), expiresAt);
    return { token, expiresAt };
  }

  async groupForReviewInvite(token: string): Promise<string | undefined> {
    await this.ready();
    if (!token) return undefined;
    const row = this.requireDatabase()
      .prepare(
        `SELECT group_key
           FROM circle_review_invites
          WHERE token_hash = ?
            AND expires_at > ?`,
      )
      .get(hashReviewToken(token), this.now());
    return row ? String(row.group_key) : undefined;
  }

  async createReviewSession(
    inviteToken: string,
    nickname: string,
    ttlMs = CIRCLE_REVIEW_SESSION_DEFAULT_TTL_MS,
  ): Promise<
    | {
        status: "ok";
        token: string;
        reviewerId: string;
        nickname: string;
        groupKey: string;
        expiresAt: number;
      }
    | { status: "invalid_invite" }
    | { status: "nickname_taken" }
    | { status: "invalid_nickname" }
    | undefined
  > {
    const groupKey = await this.groupForReviewInvite(inviteToken);
    if (!groupKey) return { status: "invalid_invite" };
    const displayName = nickname.trim().replace(/\s+/g, " ");
    if (
      [...displayName].length < 2 ||
      [...displayName].length > 20 ||
      /[\u0000-\u001f\u007f]/.test(displayName)
    ) {
      return { status: "invalid_nickname" };
    }
    const token = randomBytes(32).toString("base64url");
    const reviewerId = `web_${randomBytes(18).toString("base64url")}`;
    const expiresAt = this.now() + Math.max(60_000, ttlMs);
    const db = this.requireDatabase();
    db.exec("BEGIN IMMEDIATE");
    try {
      db.prepare(
        "DELETE FROM circle_review_sessions WHERE expires_at <= ?",
      ).run(this.now());
      const created = Number(
        db.prepare(
          `INSERT OR IGNORE INTO circle_review_reviewers
            (group_key, reviewer_id, nickname, nickname_key, created_at)
           VALUES (?, ?, ?, ?, ?)`,
        ).run(
          groupKey,
          reviewerId,
          displayName,
          normalizeReviewNickname(displayName),
          this.now(),
        ).changes,
      );
      if (created === 0) {
        db.exec("ROLLBACK");
        return { status: "nickname_taken" };
      }
      db.prepare(
        `INSERT INTO circle_review_sessions
          (session_hash, group_key, reviewer_id, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?)`,
      ).run(
        hashReviewToken(token),
        groupKey,
        reviewerId,
        this.now(),
        expiresAt,
      );
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    return {
      status: "ok",
      token,
      reviewerId,
      nickname: displayName,
      groupKey,
      expiresAt,
    };
  }

  async reviewSession(
    token: string,
  ): Promise<
    { groupKey: string; reviewerId: string; nickname: string } | undefined
  > {
    await this.ready();
    if (!token) return undefined;
    const row = this.requireDatabase()
      .prepare(
        `SELECT sessions.group_key, sessions.reviewer_id, reviewers.nickname
           FROM circle_review_sessions AS sessions
           JOIN circle_review_reviewers AS reviewers
             ON reviewers.group_key = sessions.group_key
            AND reviewers.reviewer_id = sessions.reviewer_id
          WHERE sessions.session_hash = ?
            AND sessions.expires_at > ?`,
      )
      .get(hashReviewToken(token), this.now());
    return row
      ? {
          groupKey: String(row.group_key),
          reviewerId: String(row.reviewer_id),
          nickname: String(row.nickname),
        }
      : undefined;
  }

  async listReviewGroupKeys(): Promise<string[]> {
    await this.ready();
    return this.requireDatabase()
      .prepare(
        `SELECT DISTINCT group_key
           FROM circle_period_boards
          ORDER BY group_key`,
      )
      .all()
      .map((row) => String(row.group_key));
  }

  async putPending(item: PendingCircleAnalysis): Promise<void> {
    await this.ready();
    this.requireDatabase()
      .prepare(
        `INSERT INTO pending_analysis
          (message_id, message_json, context_json, attempts,
           next_attempt_at, last_error)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(message_id) DO UPDATE SET
           message_json = excluded.message_json,
           context_json = excluded.context_json,
           attempts = excluded.attempts,
           next_attempt_at = excluded.next_attempt_at,
           last_error = excluded.last_error`,
      )
      .run(
        item.message.id,
        JSON.stringify(item.message),
        JSON.stringify(item.context),
        item.attempts,
        item.nextAttemptAt,
        item.lastError ?? null,
      );
  }

  async listPending(): Promise<PendingCircleAnalysis[]> {
    await this.ready();
    return this.requireDatabase()
      .prepare(
        `SELECT message_json, context_json, attempts, next_attempt_at, last_error
           FROM pending_analysis
          ORDER BY next_attempt_at ASC, message_id ASC`,
      )
      .all()
      .map((row) => ({
        message: JSON.parse(String(row.message_json)) as CachedGroupMessage,
        context: JSON.parse(String(row.context_json)) as CircleContextMessage[],
        attempts: Number(row.attempts),
        nextAttemptAt: Number(row.next_attempt_at),
        ...(row.last_error ? { lastError: String(row.last_error) } : {}),
      }));
  }

  async removePending(messageId: string): Promise<void> {
    await this.ready();
    this.requireDatabase()
      .prepare("DELETE FROM pending_analysis WHERE message_id = ?")
      .run(messageId);
  }

  async listCachedMessages(): Promise<CachedGroupMessage[]> {
    await this.ready();
    const db = this.requireDatabase();
    this.prune(this.now());
    return db
      .prepare(
        `SELECT * FROM message_cache
          ORDER BY received_at ASC, sequence ASC`,
      )
      .all()
      .map(messageFromRow);
  }

  async board(
    period: CircleRankingPeriod,
    groupKey?: string,
    timeZone = CIRCLE_WATCH_DEFAULT_TIME_ZONE,
    referenceNow = this.now(),
  ): Promise<CircleBoardSnapshot> {
    await this.ready();
    const bounds = circlePeriodBounds(period, referenceNow, timeZone);
    const db = this.requireDatabase();
    const boardRows = groupKey
      ? db
          .prepare(
            `SELECT stance, entries_json
               FROM circle_period_boards
              WHERE group_key = ?
                AND scope = ?
                AND period_start = ?`,
          )
          .all(groupKey, period, bounds.startAt)
      : db
          .prepare(
            `SELECT stance, entries_json
               FROM circle_period_boards
              WHERE scope = ?
                AND period_start = ?`,
          )
          .all(period, bounds.startAt);
    const speakerRows = groupKey
      ? db
          .prepare(
            `SELECT stance, sender_id, sender_name, statement_count, last_at
               FROM circle_period_speakers
              WHERE group_key = ?
                AND scope = ?
                AND period_start = ?`,
          )
          .all(groupKey, period, bounds.startAt)
      : db
          .prepare(
            `SELECT stance, sender_id, sender_name, statement_count, last_at
               FROM circle_period_speakers
              WHERE scope = ?
                AND period_start = ?`,
          )
          .all(period, bounds.startAt);

    const statements: Record<"black" | "white", CircleTopStatement[]> = {
      black: [],
      white: [],
    };
    const neutralStatements: CircleTopStatement[] = [];
    for (const row of boardRows) {
      const stance = String(row.stance);
      if (
        stance !== "black" &&
        stance !== "white" &&
        stance !== "neutral"
      ) {
        continue;
      }
      const parsed = parseTopStatements(row.entries_json, stance);
      if (stance === "neutral") {
        neutralStatements.push(...parsed);
      } else {
        statements[stance].push(...parsed);
      }
    }
    const speakers = aggregateFrequencyRows(speakerRows);
    return buildCircleBoardFromAggregates(
      period,
      referenceNow,
      timeZone,
      this.applyManualScores(
        collapseTopStatements(statements.white, "white"),
      ),
      this.applyManualScores(
        collapseTopStatements(statements.black, "black"),
      ),
      this.applyManualScores(
        collapseTopStatements(neutralStatements, "neutral"),
      ),
      speakers.white,
      speakers.black,
    );
  }

  async hasDelivery(deliveryKey: string): Promise<boolean> {
    await this.ready();
    return Boolean(
      this.requireDatabase()
        .prepare("SELECT 1 FROM scheduled_delivery WHERE delivery_key = ?")
        .get(deliveryKey),
    );
  }

  async recordDelivery(
    deliveryKey: string,
    record: CircleDeliveryRecord,
  ): Promise<void> {
    await this.ready();
    this.requireDatabase()
      .prepare(
        `INSERT INTO scheduled_delivery
          (delivery_key, sent_at, title, path, period, group_openid)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(delivery_key) DO UPDATE SET
           sent_at = excluded.sent_at,
           title = excluded.title,
           path = excluded.path,
           period = excluded.period,
           group_openid = excluded.group_openid`,
      )
      .run(
        deliveryKey,
        record.sentAt,
        record.title,
        record.path,
        record.period,
        record.groupOpenid,
      );
  }

  private async initialize(): Promise<void> {
    await mkdir(this.directory, { recursive: true });
    const db = new DatabaseSync(this.databasePath);
    this.database = db;
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS message_cache (
        id TEXT PRIMARY KEY,
        group_key TEXT NOT NULL,
        sender_id TEXT NOT NULL,
        sender_name TEXT NOT NULL,
        content TEXT NOT NULL,
        mentioned INTEGER NOT NULL,
        received_at INTEGER NOT NULL,
        sent_at INTEGER,
        sequence INTEGER NOT NULL UNIQUE
      );
      CREATE INDEX IF NOT EXISTS idx_message_cache_group_time
        ON message_cache(group_key, received_at, sequence);
      CREATE TABLE IF NOT EXISTS circle_opinions (
        message_id TEXT PRIMARY KEY,
        group_key TEXT NOT NULL,
        sender_id TEXT NOT NULL,
        sender_name TEXT NOT NULL,
        content TEXT NOT NULL,
        context_json TEXT NOT NULL,
        stance TEXT NOT NULL,
        score INTEGER NOT NULL,
        reason TEXT NOT NULL,
        message_at INTEGER NOT NULL,
        analyzed_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS circle_period_boards (
        group_key TEXT NOT NULL,
        scope TEXT NOT NULL,
        period_start INTEGER NOT NULL,
        stance TEXT NOT NULL,
        entries_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY(group_key, scope, period_start, stance)
      );
      CREATE INDEX IF NOT EXISTS idx_circle_period_boards_lookup
        ON circle_period_boards(scope, period_start, group_key, stance);
      CREATE TABLE IF NOT EXISTS circle_manual_scores (
        message_id TEXT NOT NULL,
        group_key TEXT NOT NULL,
        scope TEXT NOT NULL,
        period_start INTEGER NOT NULL,
        reviewer_id TEXT NOT NULL,
        score INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY(message_id, reviewer_id)
      );
      CREATE INDEX IF NOT EXISTS idx_circle_manual_scores_lookup
        ON circle_manual_scores(message_id);
      CREATE TABLE IF NOT EXISTS circle_review_invites (
        token_hash TEXT PRIMARY KEY,
        group_key TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_circle_review_invites_group
        ON circle_review_invites(group_key, expires_at);
      CREATE TABLE IF NOT EXISTS circle_review_sessions (
        session_hash TEXT PRIMARY KEY,
        group_key TEXT NOT NULL,
        reviewer_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_circle_review_sessions_expiry
        ON circle_review_sessions(expires_at);
      CREATE TABLE IF NOT EXISTS circle_review_reviewers (
        group_key TEXT NOT NULL,
        reviewer_id TEXT NOT NULL,
        nickname TEXT NOT NULL,
        nickname_key TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY(group_key, reviewer_id),
        UNIQUE(group_key, nickname_key)
      );
      CREATE TABLE IF NOT EXISTS circle_period_speakers (
        group_key TEXT NOT NULL,
        scope TEXT NOT NULL,
        period_start INTEGER NOT NULL,
        stance TEXT NOT NULL,
        sender_id TEXT NOT NULL,
        sender_name TEXT NOT NULL,
        statement_count INTEGER NOT NULL,
        last_at INTEGER NOT NULL,
        PRIMARY KEY(group_key, scope, period_start, stance, sender_id)
      );
      CREATE INDEX IF NOT EXISTS idx_circle_period_speakers_rank
        ON circle_period_speakers(
          scope, period_start, group_key, stance, statement_count DESC, last_at DESC
        );
      CREATE TABLE IF NOT EXISTS circle_recent_opinions (
        message_id TEXT PRIMARY KEY,
        recorded_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_circle_recent_opinions_time
        ON circle_recent_opinions(recorded_at);
      CREATE TABLE IF NOT EXISTS pending_analysis (
        message_id TEXT PRIMARY KEY,
        message_json TEXT NOT NULL,
        context_json TEXT NOT NULL,
        attempts INTEGER NOT NULL,
        next_attempt_at INTEGER NOT NULL,
        last_error TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_pending_analysis_due
        ON pending_analysis(next_attempt_at);
      CREATE TABLE IF NOT EXISTS scheduled_delivery (
        delivery_key TEXT PRIMARY KEY,
        sent_at TEXT NOT NULL,
        title TEXT NOT NULL,
        path TEXT NOT NULL,
        period TEXT NOT NULL,
        group_openid TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS metadata (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);
    await this.migrateLegacyFiles();
    await this.migrateRawOpinions();
    await this.backfillCandidateBoards();
    this.prune(this.now());
  }

  private async migrateLegacyFiles(): Promise<void> {
    const db = this.requireDatabase();
    if (
      db
        .prepare("SELECT 1 FROM metadata WHERE key = 'legacy_json_migrated'")
        .get()
    ) {
      return;
    }
    const cache = await readLegacyJson<LegacyCacheEnvelope>(
      join(this.directory, "message-cache.json"),
    );
    const pending = await readLegacyJson<LegacyPendingEnvelope>(
      join(this.directory, "circle-analysis-pending.json"),
    );
    const deliveries = await readLegacyJson<LegacyDeliveryEnvelope>(
      join(this.directory, "scheduled-delivery.json"),
    );
    const opinionsText = await readLegacyText(
      join(this.directory, "circle-opinions.jsonl"),
    );
    const opinions = opinionsText
      .split("\n")
      .filter(Boolean)
      .flatMap((line) => {
        try {
          const value = JSON.parse(line) as CircleOpinionRecord;
          return isOpinion(value) ? [value] : [];
        } catch {
          return [];
        }
      });

    db.exec("BEGIN IMMEDIATE");
    try {
      for (const message of cache?.messages || []) {
        if (!isCachedMessage(message)) continue;
        db.prepare(
          `INSERT OR IGNORE INTO message_cache
            (id, group_key, sender_id, sender_name, content, mentioned,
             received_at, sent_at, sequence)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          message.id,
          message.groupKey,
          message.senderId,
          message.senderName,
          message.content,
          message.mentioned ? 1 : 0,
          message.receivedAt,
          message.sentAt ?? null,
          message.sequence,
        );
      }
      for (const opinion of opinions) {
        insertLegacyOpinion(db, opinion);
      }
      for (const item of pending?.items || []) {
        if (!isPending(item)) continue;
        db.prepare(
          `INSERT OR IGNORE INTO pending_analysis
            (message_id, message_json, context_json, attempts,
             next_attempt_at, last_error)
           VALUES (?, ?, ?, ?, ?, ?)`,
        ).run(
          item.message.id,
          JSON.stringify(item.message),
          JSON.stringify(item.context),
          item.attempts,
          item.nextAttemptAt,
          item.lastError ?? null,
        );
      }
      for (const [key, record] of Object.entries(
        deliveries?.deliveries || {},
      )) {
        db.prepare(
          `INSERT OR IGNORE INTO scheduled_delivery
            (delivery_key, sent_at, title, path, period, group_openid)
           VALUES (?, ?, ?, ?, ?, ?)`,
        ).run(
          key,
          record.sentAt,
          record.title,
          record.path,
          record.period,
          record.groupOpenid,
        );
      }
      db.prepare(
        "INSERT OR REPLACE INTO metadata(key, value) VALUES (?, ?)",
      ).run("legacy_json_migrated", new Date(this.now()).toISOString());
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }

    const suffix = `.migrated-${new Date(this.now())
      .toISOString()
      .replaceAll(":", "-")}`;
    for (const name of [
      "message-cache.json",
      "circle-opinions.jsonl",
      "circle-analysis-pending.json",
      "scheduled-delivery.json",
    ]) {
      try {
        await rename(join(this.directory, name), join(this.directory, name + suffix));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
  }

  private async migrateRawOpinions(): Promise<void> {
    const db = this.requireDatabase();
    const migrated = db
      .prepare("SELECT value FROM metadata WHERE key = ?")
      .get(CIRCLE_AGGREGATE_MIGRATION_KEY);
    if (migrated) {
      db.exec("DROP TABLE IF EXISTS circle_opinions");
      return;
    }
    const rows = db
      .prepare(
        `SELECT * FROM circle_opinions
          ORDER BY message_at ASC, message_id ASC`,
      )
      .all()
      .map(opinionFromRow);
    let backupPath: string | undefined;
    if (rows.length > 0) {
      backupPath = join(
        this.directory,
        `circle-watch.sqlite.pre-aggregate-${new Date(this.now())
          .toISOString()
          .replaceAll(":", "-")}`,
      );
      db.exec(
        `VACUUM INTO '${backupPath.replaceAll("'", "''")}'`,
      );
    }

    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(`
        DELETE FROM circle_period_boards;
        DELETE FROM circle_period_speakers;
        DELETE FROM circle_recent_opinions;
      `);
      const migratedAt = this.now();
      for (const opinion of rows) {
        if (!opinion.content.trim()) continue;
        for (const bucket of circleAggregateBuckets(
          opinion.messageAt ?? Date.parse(opinion.analyzedAt),
        )) {
          applyOpinionToAggregates(db, bucket, opinion, migratedAt);
        }
      }
      db.prepare(
        "INSERT OR REPLACE INTO metadata(key, value) VALUES (?, ?)",
      ).run(
        CIRCLE_AGGREGATE_MIGRATION_KEY,
        JSON.stringify({
          migratedAt: new Date(migratedAt).toISOString(),
          sourceRows: rows.length,
          ...(backupPath ? { backupPath } : {}),
        }),
      );
      db.exec("DROP TABLE circle_opinions");
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    db.exec("VACUUM");
  }

  private async backfillCandidateBoards(): Promise<void> {
    const db = this.requireDatabase();
    if (
      db
        .prepare("SELECT 1 FROM metadata WHERE key = ?")
        .get(CIRCLE_TOP20_BACKFILL_KEY)
    ) {
      return;
    }
    const backupNames = (await readdir(this.directory))
      .filter((name) =>
        name.startsWith("circle-watch.sqlite.pre-aggregate-"),
      )
      .sort();
    const latest = backupNames.at(-1);
    if (!latest) return;

    const backup = new DatabaseSync(join(this.directory, latest), {
      readOnly: true,
    });
    let rows: CircleOpinionRecord[] = [];
    try {
      const hasLegacyTable = Boolean(
        backup
          .prepare(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'circle_opinions'",
          )
          .get(),
      );
      if (hasLegacyTable) {
        rows = backup
          .prepare(
            `SELECT * FROM circle_opinions
              ORDER BY message_at ASC, message_id ASC`,
          )
          .all()
          .map(opinionFromRow);
      }
    } finally {
      backup.close();
    }

    const migratedAt = this.now();
    db.exec("BEGIN IMMEDIATE");
    try {
      for (const opinion of rows) {
        if (!opinion.content.trim()) continue;
        for (const bucket of circleAggregateBuckets(
          opinion.messageAt ?? Date.parse(opinion.analyzedAt),
        )) {
          applyCandidateToAggregates(db, bucket, opinion, migratedAt);
        }
        db.prepare(
          `INSERT OR IGNORE INTO circle_recent_opinions
            (message_id, recorded_at)
           VALUES (?, ?)`,
        ).run(opinion.messageId, migratedAt);
      }
      db.prepare(
        "INSERT OR REPLACE INTO metadata(key, value) VALUES (?, ?)",
      ).run(
        CIRCLE_TOP20_BACKFILL_KEY,
        JSON.stringify({
          migratedAt: new Date(migratedAt).toISOString(),
          backup: latest,
          sourceRows: rows.length,
        }),
      );
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  private applyManualScores(
    entries: CircleTopStatement[],
  ): CircleTopStatement[] {
    if (entries.length === 0) return [];
    const ids = [...new Set(entries.map((entry) => entry.messageId))];
    const placeholders = ids.map(() => "?").join(", ");
    const rows = this.requireDatabase()
      .prepare(
        `SELECT message_id, COUNT(*) AS manual_count,
                AVG(score) AS manual_average
           FROM circle_manual_scores
          WHERE message_id IN (${placeholders})
          GROUP BY message_id`,
      )
      .all(...ids);
    const scores = new Map(
      rows.map((row) => [
        String(row.message_id),
        {
          count: Number(row.manual_count),
          average:
            Math.round(Number(row.manual_average) * 10) / 10,
        },
      ]),
    );
    return entries.map((entry) => {
      const manual = scores.get(entry.messageId);
      return {
        ...entry,
        score: manual?.average ?? entry.agentScore,
        ...(manual
          ? {
              manualCount: manual.count,
              manualAverage: manual.average,
            }
          : {}),
      };
    });
  }

  private prune(now: number): void {
    if (!this.database) return;
    this.database
      .prepare(
        "DELETE FROM message_cache WHERE mentioned = 1 OR received_at < ?",
      )
      .run(now - this.ttlMs);
    this.database
      .prepare("DELETE FROM circle_recent_opinions WHERE recorded_at < ?")
      .run(now - CIRCLE_RECENT_OPINION_RETENTION_MS);
  }

  private requireDatabase(): DatabaseSync {
    if (!this.database) throw new Error("circle watch database not initialized");
    return this.database;
  }
}

function applyOpinionToAggregates(
  db: DatabaseSync,
  bucket: AggregateBucket,
  opinion: CircleOpinionRecord,
  updatedAt: number,
): void {
  const messageAt = opinion.messageAt ?? Date.parse(opinion.analyzedAt);
  const boardStance = circleBoardStance(opinion.stance);
  if (boardStance !== "neutral") {
    db.prepare(
      `INSERT INTO circle_period_speakers
        (group_key, scope, period_start, stance, sender_id, sender_name,
         statement_count, last_at)
       VALUES (?, ?, ?, ?, ?, ?, 1, ?)
       ON CONFLICT(group_key, scope, period_start, stance, sender_id)
       DO UPDATE SET
         sender_name = CASE
           WHEN excluded.last_at >= circle_period_speakers.last_at
           THEN excluded.sender_name
           ELSE circle_period_speakers.sender_name
         END,
         statement_count = circle_period_speakers.statement_count + 1,
         last_at = MAX(circle_period_speakers.last_at, excluded.last_at)`,
    ).run(
      opinion.groupKey,
      bucket.scope,
      bucket.startAt,
      boardStance,
      opinion.senderId,
      opinion.senderName,
      messageAt,
    );
  }

  applyCandidateToAggregates(db, bucket, opinion, updatedAt);
}

function applyCandidateToAggregates(
  db: DatabaseSync,
  bucket: AggregateBucket,
  opinion: CircleOpinionRecord,
  updatedAt: number,
): void {
  const boardStance = circleBoardStance(opinion.stance);
  const current = db
    .prepare(
      `SELECT entries_json
         FROM circle_period_boards
        WHERE group_key = ?
          AND scope = ?
          AND period_start = ?
          AND stance = ?`,
    )
    .get(opinion.groupKey, bucket.scope, bucket.startAt, boardStance);
  const entries = parseTopStatements(current?.entries_json, boardStance);
  const merged = mergeCircleTopStatements(
    entries,
    opinion,
    CIRCLE_BOARD_STORAGE_LIMIT,
  );
  if (
    current &&
    JSON.stringify(entries) === JSON.stringify(merged)
  ) {
    return;
  }
  db.prepare(
    `INSERT INTO circle_period_boards
      (group_key, scope, period_start, stance, entries_json, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(group_key, scope, period_start, stance)
     DO UPDATE SET
       entries_json = excluded.entries_json,
       updated_at = excluded.updated_at`,
  ).run(
    opinion.groupKey,
    bucket.scope,
    bucket.startAt,
    boardStance,
    JSON.stringify(merged),
    updatedAt,
  );
}

function circleAggregateBuckets(timestamp: number): AggregateBucket[] {
  return (["week", "month", "year", "all"] as const).map((scope) => ({
    scope,
    ...circlePeriodBounds(scope, timestamp),
  }));
}

function parseTopStatements(
  raw: unknown,
  fallbackStance: CircleBoardStance = "black",
): CircleTopStatement[] {
  if (typeof raw !== "string" || !raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .flatMap((value) => {
        const entry = normalizeTopStatement(value, fallbackStance);
        return entry ? [entry] : [];
      })
      .slice(0, CIRCLE_BOARD_STORAGE_LIMIT);
  } catch {
    return [];
  }
}

function normalizeTopStatement(
  value: unknown,
  fallbackStance: CircleBoardStance,
): CircleTopStatement | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const item = value as Partial<CircleTopStatement>;
  if (
    typeof item.messageId !== "string" ||
    typeof item.senderId !== "string" ||
    typeof item.senderName !== "string" ||
    typeof item.content !== "string" ||
    typeof item.score !== "number" ||
    typeof item.messageAt !== "number"
  ) {
    return undefined;
  }
  const stance = isCircleStance(item.stance)
    ? item.stance
    : fallbackStance;
  const agentScore =
    typeof item.agentScore === "number" ? item.agentScore : item.score;
  return {
    messageId: item.messageId,
    senderId: item.senderId,
    senderName: item.senderName,
    content: item.content,
    stance,
    agentScore,
    score: agentScore,
    reason: typeof item.reason === "string" ? item.reason : "",
    messageAt: item.messageAt,
  };
}

function isCircleStance(value: unknown): value is CircleStance {
  return (
    value === "black" ||
    value === "white" ||
    value === "neutral" ||
    value === "unrelated"
  );
}

function hashReviewToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function normalizeReviewNickname(nickname: string): string {
  return nickname
    .normalize("NFKC")
    .trim()
    .replace(/\s+/g, " ")
    .toLocaleLowerCase("zh-CN");
}

function aggregateFrequencyRows(
  rows: Record<string, unknown>[],
): Record<"black" | "white", CircleFrequencyEntry[]> {
  const speakers: Record<"black" | "white", Map<string, CircleFrequencyEntry>> =
    {
      black: new Map(),
      white: new Map(),
    };
  for (const row of rows) {
    const stance = String(row.stance);
    if (stance !== "black" && stance !== "white") continue;
    const senderId = String(row.sender_id);
    const lastAt = Number(row.last_at);
    const existing = speakers[stance].get(senderId);
    if (existing) {
      existing.count += Number(row.statement_count);
      if (lastAt >= existing.lastAt) {
        existing.senderName = String(row.sender_name);
        existing.lastAt = lastAt;
      }
    } else {
      speakers[stance].set(senderId, {
        senderId,
        senderName: String(row.sender_name),
        count: Number(row.statement_count),
        lastAt,
      });
    }
  }
  return {
    black: [...speakers.black.values()],
    white: [...speakers.white.values()],
  };
}

function collapseTopStatements(
  entries: CircleTopStatement[],
  stance: CircleBoardStance,
): CircleTopStatement[] {
  const sorted = [...entries].sort(
    (left, right) =>
      left.messageAt - right.messageAt ||
      left.messageId.localeCompare(right.messageId, "en"),
  );
  const seen = new Set<string>();
  const unique: CircleTopStatement[] = [];
  for (const entry of sorted) {
    const key = normalizeCircleStatementContent(entry.content);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    unique.push(entry);
  }
  return unique.sort((left, right) =>
    compareScoredStatements(left, right, stance),
  );
}

function compareScoredStatements(
  left: CircleTopStatement,
  right: CircleTopStatement,
  stance: CircleBoardStance = circleBoardStance(left.stance),
): number {
  return (
    (stance === "white"
      ? right.score - left.score
      : stance === "black"
        ? left.score - right.score
        : right.score - left.score) ||
    right.messageAt - left.messageAt ||
    left.messageId.localeCompare(right.messageId, "en")
  );
}

function toReviewEntry(entry: CircleTopStatement): CircleReviewEntry {
  return {
    ...entry,
    reviewCode: circleReviewCode(entry.messageId),
    boardStance: circleBoardStance(entry.stance),
  };
}

function insertLegacyOpinion(
  db: DatabaseSync,
  opinion: CircleOpinionRecord,
): void {
  db.prepare(
    `INSERT OR IGNORE INTO circle_opinions
      (message_id, group_key, sender_id, sender_name, content,
       context_json, stance, score, reason, message_at, analyzed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    opinion.messageId,
    opinion.groupKey,
    opinion.senderId,
    opinion.senderName,
    opinion.content,
    JSON.stringify(opinion.context),
    opinion.stance,
    opinion.score,
    opinion.reason,
    opinion.messageAt ?? Date.parse(opinion.analyzedAt),
    opinion.analyzedAt,
  );
}

function selectMessage(
  db: DatabaseSync,
  id: string,
): CachedGroupMessage | undefined {
  const row = db.prepare("SELECT * FROM message_cache WHERE id = ?").get(id);
  return row ? messageFromRow(row) : undefined;
}

function messageFromRow(row: Record<string, unknown>): CachedGroupMessage {
  return {
    id: String(row.id),
    groupKey: String(row.group_key),
    senderId: String(row.sender_id),
    senderName: String(row.sender_name),
    content: String(row.content),
    mentioned: Number(row.mentioned) === 1,
    receivedAt: Number(row.received_at),
    ...(row.sent_at === null
      ? {}
      : { sentAt: Number(row.sent_at) }),
    sequence: Number(row.sequence),
  };
}

function opinionFromRow(row: Record<string, unknown>): CircleOpinionRecord {
  return {
    messageId: String(row.message_id),
    groupKey: String(row.group_key),
    senderId: String(row.sender_id),
    senderName: String(row.sender_name),
    content: String(row.content),
    context: JSON.parse(String(row.context_json)) as CircleContextMessage[],
    stance: String(row.stance) as CircleStance,
    score: Number(row.score),
    reason: String(row.reason),
    messageAt: Number(row.message_at),
    analyzedAt: String(row.analyzed_at),
  };
}

function isCachedMessage(value: unknown): value is CachedGroupMessage {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const item = value as Partial<CachedGroupMessage>;
  return (
    typeof item.id === "string" &&
    typeof item.groupKey === "string" &&
    typeof item.senderId === "string" &&
    typeof item.senderName === "string" &&
    typeof item.content === "string" &&
    typeof item.receivedAt === "number" &&
    typeof item.sequence === "number"
  );
}

function isOpinion(value: unknown): value is CircleOpinionRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const item = value as Partial<CircleOpinionRecord>;
  return (
    typeof item.messageId === "string" &&
    typeof item.groupKey === "string" &&
    typeof item.senderId === "string" &&
    typeof item.senderName === "string" &&
    typeof item.content === "string" &&
    Array.isArray(item.context) &&
    typeof item.stance === "string" &&
    typeof item.score === "number" &&
    typeof item.reason === "string" &&
    typeof item.analyzedAt === "string"
  );
}

function isPending(value: unknown): value is PendingCircleAnalysis {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const item = value as Partial<PendingCircleAnalysis>;
  return (
    isCachedMessage(item.message) &&
    Array.isArray(item.context) &&
    typeof item.attempts === "number" &&
    typeof item.nextAttemptAt === "number"
  );
}

async function readLegacyText(path: string): Promise<string> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  }
}

async function readLegacyJson<T>(path: string): Promise<T | undefined> {
  const text = await readLegacyText(path);
  if (!text) return undefined;
  try {
    return JSON.parse(text) as T;
  } catch {
    return undefined;
  }
}
