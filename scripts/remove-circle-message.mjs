import { join, resolve } from "node:path";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const messageId = readArgument("--message-id");
if (!messageId) {
  throw new Error("usage: node scripts/remove-circle-message.mjs --message-id <id> --yes");
}
if (!process.argv.includes("--yes")) {
  throw new Error("refusing to remove persisted records without --yes");
}

const directory =
  process.env.DOTA_CIRCLE_WATCH_DIR ||
  resolve(process.env.DOTA_AGENT_ROOT || root, "data/circle-watch");
const db = new DatabaseSync(join(directory, "circle-watch.sqlite"));
const affected = new Map();
let boardEntries = 0;
let manualScores = 0;
let recentOpinions = 0;
let pendingAnalyses = 0;
let cachedMessages = 0;
let speakerBuckets = 0;

db.exec("BEGIN IMMEDIATE");
try {
  const rows = db
    .prepare(
      `SELECT group_key, scope, period_start, stance, entries_json
         FROM circle_period_boards`,
    )
    .all();
  const update = db.prepare(
    `UPDATE circle_period_boards
        SET entries_json = ?, updated_at = ?
      WHERE group_key = ? AND scope = ? AND period_start = ? AND stance = ?`,
  );
  const now = Date.now();
  for (const row of rows) {
    const entries = JSON.parse(String(row.entries_json));
    if (!Array.isArray(entries)) continue;
    const matched = entries.filter(
      (entry) =>
        entry &&
        typeof entry === "object" &&
        entry.messageId === messageId,
    );
    if (matched.length === 0) continue;
    boardEntries += matched.length;
    for (const entry of matched) {
      affected.set(
        [
          String(row.group_key),
          String(row.stance),
          String(entry.senderId),
        ].join("\0"),
        {
          groupKey: String(row.group_key),
          stance: String(row.stance),
          senderId: String(entry.senderId),
        },
      );
    }
    update.run(
      JSON.stringify(
        entries.filter(
          (entry) =>
            !(
              entry &&
              typeof entry === "object" &&
              entry.messageId === messageId
            ),
        ),
      ),
      now,
      row.group_key,
      row.scope,
      row.period_start,
      row.stance,
    );
  }

  const decrementSpeaker = db.prepare(
    `UPDATE circle_period_speakers
        SET statement_count = statement_count - 1
      WHERE group_key = ?
        AND stance = ?
        AND sender_id = ?
        AND statement_count > 0`,
  );
  for (const item of affected.values()) {
    speakerBuckets += Number(
      decrementSpeaker.run(
        item.groupKey,
        item.stance,
        item.senderId,
      ).changes,
    );
  }
  db.prepare(
    "DELETE FROM circle_period_speakers WHERE statement_count <= 0",
  ).run();

  manualScores = Number(
    db
      .prepare("DELETE FROM circle_manual_scores WHERE message_id = ?")
      .run(messageId).changes,
  );
  recentOpinions = Number(
    db
      .prepare("DELETE FROM circle_recent_opinions WHERE message_id = ?")
      .run(messageId).changes,
  );
  pendingAnalyses = Number(
    db
      .prepare("DELETE FROM pending_analysis WHERE message_id = ?")
      .run(messageId).changes,
  );
  cachedMessages = Number(
    db.prepare("DELETE FROM message_cache WHERE id = ?").run(messageId)
      .changes,
  );
  db.exec("COMMIT");
} catch (error) {
  db.exec("ROLLBACK");
  throw error;
} finally {
  db.close();
}

console.log(
  JSON.stringify(
    {
      messageId,
      boardEntries,
      manualScores,
      recentOpinions,
      pendingAnalyses,
      cachedMessages,
      speakerBuckets,
    },
    null,
    2,
  ),
);

function readArgument(name) {
  const index = process.argv.indexOf(name);
  if (index >= 0) return process.argv[index + 1];
  const prefix = `${name}=`;
  return process.argv.find((argument) => argument.startsWith(prefix))?.slice(
    prefix.length,
  );
}
