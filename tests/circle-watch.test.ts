import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  CIRCLE_WATCH_CACHE_TTL_MS,
  buildCircleBoards,
  buildCircleJokeMaterial,
  circleBoardTitle,
  circlePeriodBounds,
  hasCircleKeyword,
  isCircleRankingQuery,
  parseCircleOpinion,
  renderCircleJokeMaterial,
  renderCircleRankingMarkdown,
  signedCircleScore,
} from "../src/analysis/circle-watch.js";
import { CircleWatchStore } from "../src/analysis/sqlite-store.js";

function message(
  id: string,
  receivedAt: number,
  content = `消息 ${id}`,
  senderId = "user-a",
) {
  return {
    id,
    groupKey: "group-1",
    senderId,
    senderName: senderId,
    content,
    mentioned: false,
    receivedAt,
  };
}

test("expires cached group messages after 30 seconds", async () => {
  const directory = await mkdtemp(join(tmpdir(), "qq-circle-watch-"));
  let now = Date.parse("2026-11-27T02:00:00.000Z");
  try {
    const store = new CircleWatchStore({
      directory,
      now: () => now,
    });
    await store.recordMessage(message("fresh", now));

    now += CIRCLE_WATCH_CACHE_TTL_MS + 1;
    const restarted = new CircleWatchStore({
      directory,
      now: () => now,
    });
    const cached = await restarted.listCachedMessages();
    assert.equal(CIRCLE_WATCH_CACHE_TTL_MS, 30_000);
    assert.deepEqual(cached, []);
    restarted.close();
    store.close();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("uses local receipt time for TTL and original send time for ranking", async () => {
  const directory = await mkdtemp(join(tmpdir(), "qq-circle-timestamps-"));
  const receivedAt = Date.parse("2026-11-28T02:00:00.000Z");
  const sentAt = receivedAt - 60 * 60 * 1000;
  try {
    const store = new CircleWatchStore({
      directory,
      now: () => receivedAt + 29_000,
    });
    const original = await store.recordMessage({
      ...message("delayed", receivedAt, "圈哥这波不错"),
      sentAt,
    });
    assert.equal((await store.listCachedMessages()).length, 1);

    const opinion = parseCircleOpinion(
      { related: true, stance: "white", score: 66, reason: "正面评价" },
      original,
      [],
      "2026-11-28T02:00:30.000Z",
    );
    assert.equal(opinion?.messageAt, sentAt);
    store.close();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("returns the previous two messages from the same group as context", async () => {
  const directory = await mkdtemp(join(tmpdir(), "qq-circle-context-"));
  const now = Date.parse("2026-11-27T02:00:00.000Z");
  try {
    const store = new CircleWatchStore({ directory, now: () => now });
    await store.recordMessage(message("one", now));
    await store.recordMessage(message("two", now + 1));
    await store.recordMessage(message("three", now + 2));
    const current = await store.recordMessage(
      message("current", now + 3, "圈哥今天怎么样"),
    );
    const context = await store.getContext("group-1", current, 2);
    assert.deepEqual(
      context.map((item) => item.id),
      ["two", "three"],
    );
    store.close();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("persists failed analyses until they can be retried", async () => {
  const directory = await mkdtemp(join(tmpdir(), "qq-circle-pending-"));
  const now = Date.parse("2026-11-27T02:00:00.000Z");
  try {
    const store = new CircleWatchStore({ directory, now: () => now });
    const original = await store.recordMessage(message("pending", now));
    await store.putPending({
      message: original,
      context: [],
      attempts: 2,
      nextAttemptAt: now + 60_000,
      lastError: "temporary outage",
    });

    const restarted = new CircleWatchStore({ directory, now: () => now });
    const pending = await restarted.listPending();
    assert.equal(pending.length, 1);
    assert.equal(pending[0]?.message.id, "pending");
    assert.equal(pending[0]?.attempts, 2);
    await restarted.removePending("pending");
    assert.equal((await restarted.listPending()).length, 0);
    restarted.close();
    store.close();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("migrates legacy JSON and JSONL files into SQLite", async () => {
  const directory = await mkdtemp(join(tmpdir(), "qq-circle-migration-"));
  const now = Date.parse("2026-11-28T02:00:00.000Z");
  try {
    await writeFile(
      join(directory, "message-cache.json"),
      JSON.stringify({
        version: 1,
        nextSequence: 2,
        messages: [
          {
            ...message("legacy-message", now, "旧缓存"),
            sequence: 1,
          },
        ],
      }),
    );
    await writeFile(
      join(directory, "circle-opinions.jsonl"),
      `${JSON.stringify({
        messageId: "legacy-opinion",
        groupKey: "group-1",
        senderId: "user-a",
        senderName: "旧用户",
        content: "圈哥这波很强",
        context: [],
        stance: "white",
        score: 60,
        reason: "正面评价",
        messageAt: now,
        analyzedAt: new Date(now).toISOString(),
      })}\n`,
    );
    await writeFile(
      join(directory, "circle-analysis-pending.json"),
      JSON.stringify({
        version: 1,
        items: [
          {
            message: {
              ...message("legacy-pending", now),
              sequence: 2,
            },
            context: [],
            attempts: 1,
            nextAttemptAt: now + 60_000,
          },
        ],
      }),
    );
    await writeFile(
      join(directory, "scheduled-delivery.json"),
      JSON.stringify({
        version: 1,
        deliveries: {
          "group-1:month:2026-12-01": {
            sentAt: new Date(now).toISOString(),
            title: "圈月榜",
            path: "/tmp/report.png",
            period: "month",
            groupOpenid: "group-1",
          },
        },
      }),
    );

    const store = new CircleWatchStore({ directory, now: () => now });
    assert.equal((await store.listCachedMessages()).length, 1);
    const board = await store.board("week", "group-1", undefined, now);
    assert.equal(board.white.length, 1);
    assert.equal(board.whiteCount, 1);
    assert.equal(board.whiteTopSpeaker?.count, 1);
    assert.equal((await store.listPending()).length, 1);
    assert.equal(
      await store.hasDelivery("group-1:month:2026-12-01"),
      true,
    );
    store.close();

    const names = await readdir(directory);
    assert.equal(names.some((name) => name === "circle-watch.sqlite"), true);
    assert.equal(
      names.some((name) => name.startsWith("message-cache.json.migrated-")),
      true,
    );
    assert.equal(
      names.some((name) =>
        name.startsWith("circle-watch.sqlite.pre-aggregate-"),
      ),
      true,
    );
    const db = new DatabaseSync(
      join(directory, "circle-watch.sqlite"),
      { readOnly: true },
    );
    assert.equal(
      db
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'circle_opinions'",
        )
        .get(),
      undefined,
    );
    db.close();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("migrates existing raw SQLite opinions into bounded period aggregates", async () => {
  const directory = await mkdtemp(join(tmpdir(), "qq-circle-sqlite-migration-"));
  const now = Date.parse("2026-11-28T02:00:00.000Z");
  try {
    const db = new DatabaseSync(
      join(directory, "circle-watch.sqlite"),
    );
    db.exec(`
      CREATE TABLE metadata (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE circle_opinions (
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
    `);
    db.prepare(
      "INSERT INTO metadata(key, value) VALUES ('legacy_json_migrated', ?)",
    ).run(new Date(now).toISOString());
    const insert = db.prepare(
      `INSERT INTO circle_opinions
        (message_id, group_key, sender_id, sender_name, content, context_json,
         stance, score, reason, message_at, analyzed_at)
       VALUES (?, 'group-1', ?, ?, ?, '[]', ?, ?, ?, ?, ?)`,
    );
    insert.run(
      "legacy-white",
      "white-user",
      "旧白",
      "旧圈白发言",
      "white",
      70,
      "迁移",
      now,
      new Date(now).toISOString(),
    );
    insert.run(
      "legacy-black",
      "black-user",
      "旧黑",
      "旧圈黑发言",
      "black",
      -80,
      "迁移",
      now + 1,
      new Date(now + 1).toISOString(),
    );
    db.close();

    const store = new CircleWatchStore({ directory, now: () => now });
    const board = await store.board("week", "group-1", undefined, now);
    assert.equal(board.whiteCount, 1);
    assert.equal(board.blackCount, 1);
    assert.equal(board.white[0]?.content, "旧圈白发言");
    assert.equal(board.black[0]?.content, "旧圈黑发言");
    store.close();

    const verify = new DatabaseSync(
      join(directory, "circle-watch.sqlite"),
      { readOnly: true },
    );
    assert.equal(
      verify
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'circle_opinions'",
        )
        .get(),
      undefined,
    );
    assert.equal(
      Number(
        verify
          .prepare("SELECT COUNT(*) AS count FROM circle_period_boards")
          .get()?.count,
      ),
      8,
    );
    verify.close();
    const names = await readdir(directory);
    assert.equal(
      names.some((name) =>
        name.startsWith("circle-watch.sqlite.pre-aggregate-"),
      ),
      true,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("matches circle keywords and rejects ranking queries from opinion intake", async () => {
  assert.equal(hasCircleKeyword("这人真是圈白"), true);
  assert.equal(hasCircleKeyword("⭕️"), true);
  assert.equal(hasCircleKeyword("Dota 比赛"), false);
  assert.equal(isCircleRankingQuery("看看本月圈黑榜"), true);
  assert.equal(isCircleRankingQuery("本周谁圈黑发言最多"), true);
  assert.equal(isCircleRankingQuery("圈哥这也太强了"), false);
});

test("parses signed scores and refuses underspecified model output", () => {
  const original = {
    ...message("m1", Date.now(), "圈哥这也太强了"),
    sequence: 1,
  };
  const white = parseCircleOpinion(
    { related: true, stance: "white", score: 73, reason: "明确夸奖" },
    original,
    [],
    "2026-11-27T02:00:00.000Z",
  );
  assert.equal(white?.score, 73);
  assert.equal(signedCircleScore("black", 61), -61);
  assert.equal(
    parseCircleOpinion(
      { related: true, stance: "black", score: 0, reason: "无效" },
      original,
      [],
    ),
    undefined,
  );
  assert.equal(
    parseCircleOpinion(
      { related: true, stance: "white", score: 50, reason: "" },
      original,
      [],
    ),
    undefined,
  );
});

test("uses Shanghai calendar boundaries for week, month, and year", () => {
  const now = Date.parse("2026-11-27T10:00:00.000Z");
  const week = circlePeriodBounds("week", now);
  const month = circlePeriodBounds("month", now);
  const year = circlePeriodBounds("year", now);
  const all = circlePeriodBounds("all", now);

  assert.equal(new Date(week.startAt).toISOString(), "2026-11-22T16:00:00.000Z");
  assert.equal(new Date(week.endAt).toISOString(), "2026-11-29T16:00:00.000Z");
  assert.equal(new Date(month.startAt).toISOString(), "2026-10-31T16:00:00.000Z");
  assert.equal(new Date(year.startAt).toISOString(), "2025-12-31T16:00:00.000Z");
  assert.deepEqual(all, { startAt: 0, endAt: now });
});

test("uses circle board titles for each ranking period", () => {
  assert.equal(circleBoardTitle("week"), "圈周榜");
  assert.equal(circleBoardTitle("month"), "圈月榜");
  assert.equal(circleBoardTitle("year"), "圈年榜");
  assert.equal(circleBoardTitle("all"), "圈总榜");
});

test("deduplicates repeated statements by keeping the earliest occurrence", () => {
  const base = {
    groupKey: "group-1",
    context: [],
    messageAt: Date.parse("2026-11-27T02:00:00.000Z"),
    analyzedAt: "2026-11-27T02:00:00.000Z",
  };
  const snapshot = buildCircleBoards(
    [
      {
        ...base,
        messageId: "a1",
        senderId: "a",
        senderName: "甲",
        content: "夸甲一",
        stance: "white",
        score: 60,
        reason: "夸",
      },
      {
        ...base,
        messageId: "a2",
        senderId: "a",
        senderName: "甲（新）",
        content: "夸甲二",
        stance: "white",
        score: 40,
        reason: "继续夸",
        analyzedAt: "2026-11-27T02:01:00.000Z",
      },
      {
        ...base,
        messageId: "a1-repeat",
        senderId: "c",
        senderName: "丙",
        content: " 夸甲一 ",
        stance: "white",
        score: 100,
        reason: "复读",
        messageAt: base.messageAt + 2_000,
        analyzedAt: "2026-11-27T02:02:00.000Z",
      },
      {
        ...base,
        messageId: "b1",
        senderId: "b",
        senderName: "乙",
        content: "黑乙一",
        stance: "black",
        score: -70,
        reason: "黑",
      },
      {
        ...base,
        messageId: "b2",
        senderId: "b",
        senderName: "乙",
        content: "黑乙二",
        stance: "black",
        score: -20,
        reason: "继续黑",
      },
      {
        ...base,
        messageId: "b1-repeat",
        senderId: "c",
        senderName: "丙",
        content: "黑乙一",
        stance: "black",
        score: -100,
        reason: "复读",
        messageAt: base.messageAt + 2_000,
        analyzedAt: "2026-11-27T02:02:00.000Z",
      },
      {
        ...base,
        messageId: "other-group",
        groupKey: "group-2",
        senderId: "c",
        senderName: "外群",
        content: "外群不应出现",
        stance: "white",
        score: 100,
        reason: "不属于本群",
      },
    ],
    "week",
    Date.parse("2026-11-27T10:00:00.000Z"),
    "Asia/Shanghai",
    "group-1",
  );

  assert.deepEqual(
    snapshot.white.map((entry) => [
      entry.rank,
      entry.senderName,
      entry.content,
    ]),
    [
      [1, "甲", "夸甲一"],
      [2, "甲（新）", "夸甲二"],
    ],
  );
  assert.deepEqual(
    snapshot.black.map((entry) => [
      entry.rank,
      entry.senderName,
      entry.content,
    ]),
    [
      [1, "乙", "黑乙一"],
      [2, "乙", "黑乙二"],
    ],
  );
  assert.equal(snapshot.whiteCount, 3);
  assert.equal(snapshot.blackCount, 3);
  assert.equal(snapshot.participants, 3);
  assert.equal(snapshot.whiteTopSpeaker?.senderName, "甲（新）");
  assert.equal(snapshot.whiteTopSpeaker?.count, 2);
  assert.equal(snapshot.blackTopSpeaker?.senderName, "乙");
  assert.equal(snapshot.blackTopSpeaker?.count, 2);
  const markdown = renderCircleRankingMarkdown(snapshot);
  assert.match(markdown, /夸甲一/);
  assert.match(markdown, /黑乙二/);
  assert.match(markdown, /本期发言最多/);
  assert.match(markdown, /圈黑：乙（2 条）/);
  assert.doesNotMatch(markdown, /丙/);
  assert.doesNotMatch(markdown, /\d+ 分/);
});

test("limits both circle boards to ten and reports the most active speakers", () => {
  const messageAt = Date.parse("2026-11-27T02:00:00.000Z");
  const base = {
    groupKey: "group-1",
    context: [],
    messageAt,
    analyzedAt: "2026-11-27T02:00:00.000Z",
    senderId: "speaker",
    senderName: "群友",
    reason: "测试",
  };
  const snapshot = buildCircleBoards(
    Array.from({ length: 12 }, (_, index) => [
      {
        ...base,
        messageId: `white-${index}`,
        content: `圈白素材 ${index}`,
        stance: "white" as const,
        score: 100 - index,
      },
      {
        ...base,
        messageId: `black-${index}`,
        content: `圈黑素材 ${index}`,
        stance: "black" as const,
        score: -100 + index,
      },
    ]).flat(),
    "year",
    Date.parse("2026-11-27T10:00:00.000Z"),
    "Asia/Shanghai",
    "group-1",
  );

  const material = buildCircleJokeMaterial(snapshot);
  assert.equal(snapshot.white.length, 10);
  assert.equal(snapshot.black.length, 10);
  assert.equal(snapshot.whiteCount, 12);
  assert.equal(snapshot.blackCount, 12);
  assert.equal(snapshot.whiteTopSpeaker?.count, 12);
  assert.equal(snapshot.blackTopSpeaker?.count, 12);
  assert.equal(material.white.length, 10);
  assert.equal(material.black.length, 10);
  assert.equal(material.white[0]?.content, "圈白素材 0");
  assert.equal(material.black[0]?.content, "圈黑素材 0");
  const markdown = renderCircleRankingMarkdown(snapshot);
  assert.match(markdown, /### 圈黑 Top 10/);
  assert.match(markdown, /### 圈白 Top 10/);
  assert.match(markdown, /圈黑：群友（12 条）/);
  assert.match(markdown, /圈白：群友（12 条）/);

  const prompt = renderCircleJokeMaterial(material);
  assert.match(prompt, /圈黑 Top 10/);
  assert.match(prompt, /圈白 Top 10/);
  assert.match(prompt, /150–300 字笑话/);
  assert.doesNotMatch(prompt, /\d+ 分/);
});

test("keeps aggregate top ten bounded while counting every raw statement", async () => {
  const directory = await mkdtemp(join(tmpdir(), "qq-circle-aggregate-"));
  const now = Date.parse("2026-11-27T10:00:00.000Z");
  try {
    const store = new CircleWatchStore({ directory, now: () => now });
    const base = {
      groupKey: "group-1",
      context: [],
      reason: "测试",
      analyzedAt: new Date(now).toISOString(),
    };
    for (let index = 0; index < 30; index += 1) {
      await store.recordOpinion({
        ...base,
        messageId: `white-${index}`,
        senderId: "frequent",
        senderName: "高频群友",
        content: `圈白候选 ${index}`,
        stance: "white",
        score: 100 - index,
        messageAt: now + index,
      });
    }
    for (let index = 0; index < 5; index += 1) {
      await store.recordOpinion({
        ...base,
        messageId: `repeat-${index}`,
        senderId: "repeater",
        senderName: "复读群友",
        content: "同一条复读",
        stance: "white",
        score: 1,
        messageAt: now + 100 + index,
      });
    }

    const week = await store.board("week", "group-1", undefined, now);
    const all = await store.board("all", "group-1", undefined, now);
    assert.equal(week.white.length, 10);
    assert.equal(week.whiteCount, 35);
    assert.equal(week.whiteTopSpeaker?.senderName, "高频群友");
    assert.equal(week.whiteTopSpeaker?.count, 30);
    assert.equal(all.white.length, 10);
    assert.equal(all.whiteCount, 35);
    assert.equal(all.period, "all");
    const anchors = await store.getScoringAnchors("group-1");
    assert.equal(anchors.white.length, 10);
    assert.equal(anchors.black.length, 0);
    assert.equal(anchors.white[0]?.content, "圈白候选 0");
    assert.equal(anchors.white[0]?.score, 100);

    const db = new DatabaseSync(
      join(directory, "circle-watch.sqlite"),
      { readOnly: true },
    );
    const boardRows = db
      .prepare(
        "SELECT entries_json FROM circle_period_boards",
      )
      .all();
    assert.equal(boardRows.length, 4);
    for (const row of boardRows) {
      assert.ok(JSON.parse(String(row.entries_json)).length <= 10);
    }
    assert.equal(
      db
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'circle_opinions'",
        )
        .get(),
      undefined,
    );
    db.close();
    store.close();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("updates week, month, year, and all-time aggregate buckets independently", async () => {
  const directory = await mkdtemp(join(tmpdir(), "qq-circle-periods-"));
  const now = Date.parse("2026-11-28T10:00:00.000Z");
  try {
    const store = new CircleWatchStore({ directory, now: () => now });
    const insert = async (
      messageId: string,
      content: string,
      messageAt: number,
    ) => {
      await store.recordOpinion({
        messageId,
        groupKey: "group-1",
        senderId: "speaker",
        senderName: "同一群友",
        content,
        context: [],
        stance: "white",
        score: 60,
        reason: "周期测试",
        messageAt,
        analyzedAt: new Date(messageAt).toISOString(),
      });
    };
    await insert(
      "current-week",
      "本周发言",
      Date.parse("2026-11-28T02:00:00.000Z"),
    );
    await insert(
      "previous-week",
      "上周发言",
      Date.parse("2026-11-20T02:00:00.000Z"),
    );
    await insert(
      "previous-month",
      "上月发言",
      Date.parse("2026-10-20T02:00:00.000Z"),
    );
    await insert(
      "previous-year",
      "去年发言",
      Date.parse("2025-12-20T02:00:00.000Z"),
    );

    const week = await store.board("week", "group-1", undefined, now);
    const previousWeek = await store.board(
      "week",
      "group-1",
      undefined,
      Date.parse("2026-11-20T10:00:00.000Z"),
    );
    const month = await store.board("month", "group-1", undefined, now);
    const year = await store.board("year", "group-1", undefined, now);
    const all = await store.board("all", "group-1", undefined, now);
    store.close();

    assert.deepEqual(
      [week.whiteCount, previousWeek.whiteCount, month.whiteCount, year.whiteCount, all.whiteCount],
      [1, 1, 2, 3, 4],
    );
    assert.equal(week.white[0]?.content, "本周发言");
    assert.equal(previousWeek.white[0]?.content, "上周发言");
    assert.equal(all.whiteTopSpeaker?.count, 4);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("uses the earliest message time when duplicate content arrives out of order", async () => {
  const directory = await mkdtemp(join(tmpdir(), "qq-circle-out-of-order-"));
  const now = Date.parse("2026-11-28T10:00:00.000Z");
  try {
    const store = new CircleWatchStore({ directory, now: () => now });
    await store.recordOpinion({
      messageId: "later",
      groupKey: "group-1",
      senderId: "later-user",
      senderName: "后发用户",
      content: "同一条复读",
      context: [],
      stance: "white",
      score: 90,
      reason: "后到",
      messageAt: now + 1_000,
      analyzedAt: new Date(now + 1_000).toISOString(),
    });
    await store.recordOpinion({
      messageId: "earlier",
      groupKey: "group-1",
      senderId: "earlier-user",
      senderName: "先发用户",
      content: "同一条复读",
      context: [],
      stance: "white",
      score: 50,
      reason: "先发",
      messageAt: now,
      analyzedAt: new Date(now).toISOString(),
    });
    const board = await store.board("week", "group-1", undefined, now);
    assert.equal(board.white.length, 1);
    assert.equal(board.white[0]?.senderName, "先发用户");
    assert.equal(board.whiteCount, 2);
    store.close();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
