import { mkdir, readFile, rename } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  CIRCLE_WATCH_CACHE_TTL_MS,
  CIRCLE_WATCH_DEFAULT_TIME_ZONE,
  buildCircleBoards,
  circlePeriodBounds,
  type CachedGroupMessage,
  type CircleBoardSnapshot,
  type CircleContextMessage,
  type CircleDeliveryRecord,
  type CircleOpinionRecord,
  type CircleRankingPeriod,
  type CircleStance,
  type PendingCircleAnalysis,
} from "./circle-watch.js";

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

  async recordOpinion(record: CircleOpinionRecord): Promise<void> {
    await this.ready();
    this.requireDatabase()
      .prepare(
        `INSERT INTO circle_opinions
          (message_id, group_key, sender_id, sender_name, content, context_json,
           stance, score, reason, message_at, analyzed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(message_id) DO UPDATE SET
           group_key = excluded.group_key,
           sender_id = excluded.sender_id,
           sender_name = excluded.sender_name,
           content = excluded.content,
           context_json = excluded.context_json,
           stance = excluded.stance,
           score = excluded.score,
           reason = excluded.reason,
           message_at = excluded.message_at,
           analyzed_at = excluded.analyzed_at`,
      )
      .run(
        record.messageId,
        record.groupKey,
        record.senderId,
        record.senderName,
        record.content,
        JSON.stringify(record.context),
        record.stance,
        record.score,
        record.reason,
        record.messageAt ?? Date.parse(record.analyzedAt),
        record.analyzedAt,
      );
  }

  async hasOpinion(messageId: string): Promise<boolean> {
    await this.ready();
    return Boolean(
      this.requireDatabase()
        .prepare("SELECT 1 FROM circle_opinions WHERE message_id = ?")
        .get(messageId),
    );
  }

  async getOpinion(messageId: string): Promise<CircleOpinionRecord | undefined> {
    await this.ready();
    const row = this.requireDatabase()
      .prepare("SELECT * FROM circle_opinions WHERE message_id = ?")
      .get(messageId);
    return row ? opinionFromRow(row) : undefined;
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

  async listOpinions(): Promise<CircleOpinionRecord[]> {
    await this.ready();
    return this.requireDatabase()
      .prepare(
        `SELECT * FROM circle_opinions
          ORDER BY message_at ASC, analyzed_at ASC`,
      )
      .all()
      .map(opinionFromRow);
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
    const rows = groupKey
      ? db
          .prepare(
            `SELECT * FROM circle_opinions
              WHERE group_key = ?
                AND message_at >= ?
                AND message_at < ?
                AND stance IN ('white', 'black')
              ORDER BY message_at ASC`,
          )
          .all(groupKey, bounds.startAt, bounds.endAt)
      : db
          .prepare(
            `SELECT * FROM circle_opinions
              WHERE message_at >= ?
                AND message_at < ?
                AND stance IN ('white', 'black')
              ORDER BY message_at ASC`,
          )
          .all(bounds.startAt, bounds.endAt);
    return buildCircleBoards(
      rows.map(opinionFromRow),
      period,
      referenceNow,
      timeZone,
      groupKey,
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
      CREATE INDEX IF NOT EXISTS idx_circle_opinions_board
        ON circle_opinions(group_key, message_at, stance, score);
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

  private prune(now: number): void {
    if (!this.database) return;
    this.database
      .prepare("DELETE FROM message_cache WHERE received_at < ?")
      .run(now - this.ttlMs);
  }

  private requireDatabase(): DatabaseSync {
    if (!this.database) throw new Error("circle watch database not initialized");
    return this.database;
  }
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
