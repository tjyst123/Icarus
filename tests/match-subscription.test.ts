import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  DEFAULT_MATCH_POLL_INTERVAL_MS,
  MatchDetailsUnavailableError,
  SteamMatchHistoryClient,
  advanceMatchMonitor,
  buildCircleMatchComment,
  buildCircleMatchMessage,
  buildCircleMatchPendingMessage,
  createMatchMonitorState,
  duePendingMatches,
  groupsNeedingDelivery,
  groupsNeedingMatchNotice,
  isCircleMatchPushEligible,
  parseCircleMatchDetails,
  parseCircleRecentMatch,
  parseSteamMatchBySequenceNum,
  parseSteamMatchHistory,
  readMatchMonitorState,
  recordMatchDelivery,
  recordMatchNotice,
  recordPendingFailure,
  resolveCircleMatchDetails,
  resolveMatchPollInterval,
  writeMatchMonitorState,
} from "../src/dota/match-subscription.js";

const CIRCLE_ID = 185012790;

function steamPayload() {
  return {
    result: {
      status: 1,
      matches: [
        {
          match_id: 9110493237,
          match_seq_num: 7650000000,
          start_time: 1795955510,
          lobby_type: 7,
          players: [
            { account_id: 138682788, player_slot: 0, hero_id: 114 },
            {
              account_id: CIRCLE_ID,
              player_slot: 131,
              hero_id: 36,
            },
          ],
        },
      ],
    },
  };
}

function openDotaPayload() {
  return {
    match_id: 9110493237,
    start_time: 1795955510,
    duration: 2596,
    radiant_win: true,
    game_mode: 22,
    lobby_type: 7,
    players: [
      {
        account_id: CIRCLE_ID,
        player_slot: 131,
        hero_id: 36,
        kills: 6,
        deaths: 11,
        assists: 16,
      },
    ],
  };
}

test("parses the Steam history for the circle player", () => {
  assert.deepEqual(parseSteamMatchHistory(steamPayload(), CIRCLE_ID), [
    {
      matchId: 9110493237,
      matchSeqNum: 7650000000,
      startTime: 1795955510,
      lobbyType: 7,
      playerSlot: 131,
      heroId: 36,
    },
  ]);
});

test("parses complete Steam sequence details and rejects a mismatched match", () => {
  const payload = {
    result: {
      status: 1,
      matches: [
        {
          ...openDotaPayload(),
          match_seq_num: 7650000000,
        },
      ],
    },
  };
  const raw = parseSteamMatchBySequenceNum(payload, 9110493237);
  const details = parseCircleMatchDetails(raw, 9110493237, CIRCLE_ID);
  assert.equal(details.win, false);
  assert.deepEqual(
    [details.kills, details.deaths, details.assists],
    [6, 11, 16],
  );
  assert.throws(
    () => parseSteamMatchBySequenceNum(payload, 9110493238),
    MatchDetailsUnavailableError,
  );
});

test("requests Steam match details by sequence number", async () => {
  let requestedUrl: URL | undefined;
  let requestedKey: string | undefined;
  const server = createServer((request, response) => {
    requestedUrl = new URL(request.url ?? "/", "http://127.0.0.1");
    requestedKey = request.headers["x-webapi-key"] as string | undefined;
    response.writeHead(200, { "content-type": "application/json" });
    response.end(
      JSON.stringify({
        result: {
          status: 1,
          matches: [
            {
              ...openDotaPayload(),
              match_seq_num: 7650000000,
            },
          ],
        },
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const client = new SteamMatchHistoryClient({
    apiKey: "test-key",
    baseUrl: `http://127.0.0.1:${address.port}`,
  });
  try {
    const payload = await client.getMatchBySequenceNum(7650000000, 9110493237);
    assert.equal(payload.match_id, 9110493237);
    assert.equal(
      requestedUrl?.pathname,
      "/IDOTA2Match_570/GetMatchHistoryBySequenceNum/v1/",
    );
    assert.equal(
      requestedUrl?.searchParams.get("start_at_match_seq_num"),
      "7650000000",
    );
    assert.equal(requestedUrl?.searchParams.get("matches_requested"), "1");
    assert.equal(requestedKey, "test-key");
  } finally {
    await client.close();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
});

test("rejects Steam errors and hidden match history", () => {
  assert.throws(
    () =>
      parseSteamMatchHistory(
        {
          result: {
            status: 15,
            status_detail: "Private profile",
          },
        },
        CIRCLE_ID,
      ),
    /Private profile/,
  );
});

test("parses a complete OpenDota match and derives the circle result", () => {
  const details = parseCircleMatchDetails(
    openDotaPayload(),
    9110493237,
    CIRCLE_ID,
  );
  assert.equal(details.win, false);
  assert.equal(details.endedAt, 1795958106);
  assert.deepEqual(
    {
      heroId: details.heroId,
      kda: [details.kills, details.deaths, details.assists],
    },
    { heroId: 36, kda: [6, 11, 16] },
  );
});

test("derives optional telemetry and teammate ranks when OpenDota includes full team stats", () => {
  const payload = openDotaPayload();
  const basePlayers = payload.players as Array<Record<string, unknown>>;
  basePlayers[0] = {
    ...basePlayers[0],
    hero_damage: 32000,
    tower_damage: 1200,
    hero_healing: 4800,
    gold_per_min: 520,
    xp_per_min: 610,
    net_worth: 21000,
    last_hits: 210,
  };
  basePlayers.push(
    {
      account_id: 1,
      player_slot: 128,
      hero_id: 1,
      kills: 10,
      deaths: 4,
      assists: 8,
      hero_damage: 25000,
      net_worth: 26000,
    },
    {
      account_id: 2,
      player_slot: 129,
      hero_id: 2,
      kills: 4,
      deaths: 12,
      assists: 10,
      hero_damage: 18000,
      net_worth: 14000,
    },
    {
      account_id: 3,
      player_slot: 0,
      hero_id: 8,
      kills: 30,
      deaths: 1,
      assists: 5,
      hero_damage: 99999,
      net_worth: 35000,
    },
  );
  const details = parseCircleMatchDetails(payload, 9110493237, CIRCLE_ID);
  assert.equal(details.heroDamage, 32000);
  assert.equal(details.towerDamage, 1200);
  assert.equal(details.heroHealing, 4800);
  assert.equal(details.goldPerMin, 520);
  assert.equal(details.xpPerMin, 610);
  assert.equal(details.netWorth, 21000);
  assert.equal(details.lastHits, 210);
  assert.equal(details.teamDamageRank, 1);
  assert.equal(details.teamDeathRank, 2);
  assert.equal(details.teamNetWorthRank, 2);
  assert.equal(details.teamKills, 20);
  assert.equal(details.killParticipation, 1);
});

test("keeps incomplete OpenDota matches pending", () => {
  const payload = openDotaPayload();
  payload.players = [];
  assert.throws(
    () => parseCircleMatchDetails(payload, 9110493237, CIRCLE_ID),
    MatchDetailsUnavailableError,
  );
});

test("parses the flat OpenDota recent-match fallback", () => {
  const details = parseCircleRecentMatch(
    {
      match_id: 9110493237,
      start_time: 1795955510,
      duration: 2596,
      radiant_win: true,
      game_mode: 22,
      lobby_type: 7,
      player_slot: 131,
      hero_id: 36,
      kills: 6,
      deaths: 11,
      assists: 16,
      hero_damage: 18500,
      tower_damage: 0,
      gold_per_min: 430,
      xp_per_min: 500,
      last_hits: 140,
    },
    9110493237,
    CIRCLE_ID,
  );
  assert.equal(details.win, false);
  assert.equal(details.endedAt, 1795958106);
  assert.equal(details.heroDamage, 18500);
  assert.equal(details.towerDamage, 0);
  assert.equal(details.goldPerMin, 430);
  assert.equal(details.xpPerMin, 500);
  assert.equal(details.lastHits, 140);
});

test("falls back to recentMatches when direct details are unavailable", async () => {
  const result = await resolveCircleMatchDetails(
    async (path) => {
      if (path.startsWith("/matches/")) {
        throw new Error("HTTP 404");
      }
      return [
        {
          match_id: 9110493237,
          start_time: 1795955510,
          duration: 2596,
          radiant_win: true,
          game_mode: 22,
          lobby_type: 7,
          player_slot: 131,
          hero_id: 36,
          kills: 6,
          deaths: 11,
          assists: 16,
        },
      ];
    },
    9110493237,
    CIRCLE_ID,
  );
  assert.equal(result.source, "recentMatches");
  assert.equal(result.details.win, false);
});

test("prefers Steam sequence details and does not call OpenDota when complete", async () => {
  let openDotaCalls = 0;
  let requestedSequence: number | undefined;
  const details = await resolveCircleMatchDetails(
    async () => {
      openDotaCalls += 1;
      throw new Error("should not be called");
    },
    9110493237,
    CIRCLE_ID,
    {
      matchSeqNum: 7650000000,
      getSteamMatch: async (matchSeqNum) => {
        requestedSequence = matchSeqNum;
        return openDotaPayload();
      },
    },
  );
  assert.equal(details.source, "steamSequence");
  assert.equal(requestedSequence, 7650000000);
  assert.equal(openDotaCalls, 0);
});

test("falls back to OpenDota when Steam sequence details fail", async () => {
  let openDotaCalls = 0;
  const details = await resolveCircleMatchDetails(
    async (path) => {
      openDotaCalls += 1;
      if (path.startsWith("/matches/")) {
        return openDotaPayload();
      }
      throw new Error("unexpected recentMatches request");
    },
    9110493237,
    CIRCLE_ID,
    {
      matchSeqNum: 7650000000,
      getSteamMatch: async () => {
        throw new Error("Steam sequence unavailable");
      },
    },
  );
  assert.equal(details.source, "match");
  assert.equal(openDotaCalls, 1);
});

test("reports both OpenDota detail paths as pending when neither is ready", async () => {
  await assert.rejects(
    () =>
      resolveCircleMatchDetails(
        async () => {
          throw new Error("HTTP 404");
        },
        9110493237,
        CIRCLE_ID,
      ),
    /direct: HTTP 404; recentMatches: HTTP 404/,
  );
});

test("builds the plain-text match notification", () => {
  const details = parseCircleMatchDetails(
    openDotaPayload(),
    9110493237,
    CIRCLE_ID,
  );
  assert.equal(
    buildCircleMatchMessage("圈哥", details, {
      "36": {
        id: 36,
        name: "npc_dota_hero_necrolyte",
        localized_name: "瘟疫法师",
      },
    }),
    [
      "【圈哥战绩】负",
      "英雄：瘟疫法师",
      "KDA：6/11/16",
      "时长：43分16秒",
      "模式：全英雄选择（排位）",
      "结束：2026/11/29 21:15",
      "比赛：https://www.opendota.com/matches/9110493237",
      "",
      "这把主打一个重在参与，输赢交给天意，人头交给对面。",
    ].join("\n"),
  );
});

test("uses one short sarcastic line to praise wins and soften losses", () => {
  const loss = parseCircleMatchDetails(
    openDotaPayload(),
    9110493237,
    CIRCLE_ID,
  );
  const win = {
    ...loss,
    matchId: 9110493238,
    win: true,
    kills: 20,
    deaths: 2,
    assists: 20,
  };
  const constants = {
    "36": {
      id: 36,
      name: "npc_dota_hero_necrolyte",
      localized_name: "瘟疫法师",
    },
  };
  assert.match(
    buildCircleMatchComment("圈哥", loss, constants),
    /重在参与|大招都骗完了|保护视力|带来了快乐|实战演练/,
  );
  assert.match(
    buildCircleMatchComment("圈哥", win, constants),
    /代练登错号|提前下班|截屏留念|嘴直接缝上|进错直播间/,
  );
  for (const comment of [
    buildCircleMatchComment("圈哥", loss, constants),
    buildCircleMatchComment("圈哥", win, constants),
  ]) {
    const length = Array.from(comment.replace(/\s/g, "")).length;
    assert.ok(length >= 10 && length <= 45);
    assert.doesNotMatch(comment, /家人|外貌|现实生活/);
  }
});

test("builds a short pending notice and tracks it once per group and match", () => {
  const state = createMatchMonitorState();
  const matches = parseSteamMatchHistory(steamPayload(), CIRCLE_ID);
  advanceMatchMonitor(
    state,
    matches,
    ["group-a", "group-b"],
    new Date("2026-11-29T15:00:00.000Z"),
  );
  const second = {
    matchId: 9110590000,
    startTime: 1795959000,
    lobbyType: 7,
    playerSlot: 4,
    heroId: 8,
  };
  advanceMatchMonitor(
    state,
    [second, ...matches],
    ["group-a", "group-b"],
    new Date("2026-11-29T16:00:00.000Z"),
  );

  assert.equal(
    buildCircleMatchPendingMessage("圈哥"),
    "圈哥本局已结束，详情暂未获取，获取后会在群内补发。",
  );
  assert.deepEqual(
    groupsNeedingMatchNotice(state, 9110590000, ["group-a", "group-b"]),
    ["group-a", "group-b"],
  );
  recordMatchNotice(
    state,
    9110590000,
    "group-a",
    new Date("2026-11-29T16:00:01.000Z"),
  );
  assert.deepEqual(
    groupsNeedingMatchNotice(state, 9110590000, ["group-a", "group-b"]),
    ["group-b"],
  );
  assert.deepEqual(
    groupsNeedingDelivery(state, 9110590000, ["group-a", "group-b"]),
    ["group-a", "group-b"],
  );
});

test("baselines the first group without backfilling history", () => {
  const state = createMatchMonitorState();
  const matches = parseSteamMatchHistory(steamPayload(), CIRCLE_ID);
  const now = new Date("2026-11-29T15:00:00.000Z");

  assert.deepEqual(advanceMatchMonitor(state, matches, ["group-a"], now), []);
  assert.deepEqual(state.pending, {});
  assert.deepEqual(groupsNeedingDelivery(state, 9110493237, ["group-a"]), []);
  assert.deepEqual(state.initializedGroups, ["group-a"]);
});

test("queues only matches observed after baseline", () => {
  const state = createMatchMonitorState();
  const first = parseSteamMatchHistory(steamPayload(), CIRCLE_ID);
  advanceMatchMonitor(
    state,
    first,
    ["group-a"],
    new Date("2026-11-29T15:00:00.000Z"),
  );

  const second = {
    matchId: 9110590000,
    startTime: 1795959000,
    lobbyType: 7,
    playerSlot: 4,
    heroId: 8,
  };
  const newMatches = advanceMatchMonitor(
    state,
    [second, ...first],
    ["group-a"],
    new Date("2026-11-29T16:00:00.000Z"),
  );
  assert.deepEqual(newMatches, [second]);
  assert.equal(state.pending["9110590000"]?.matchId, 9110590000);
  assert.deepEqual(
    groupsNeedingDelivery(state, 9110590000, ["group-a"]),
    ["group-a"],
  );

  advanceMatchMonitor(
    state,
    [second, ...first],
    ["group-a"],
    new Date("2026-11-29T16:00:10.000Z"),
  );
  assert.equal(Object.keys(state.pending).length, 1);
});

test("queues only ranked and normal matchmaking games", () => {
  const state = createMatchMonitorState();
  const first = parseSteamMatchHistory(steamPayload(), CIRCLE_ID);
  advanceMatchMonitor(
    state,
    first,
    ["group-a"],
    new Date("2026-11-29T15:00:00.000Z"),
  );

  const ranked = {
    matchId: 9110590000,
    startTime: 1795959000,
    lobbyType: 7,
    playerSlot: 4,
    heroId: 8,
  };
  const normal = {
    ...ranked,
    matchId: 9110590001,
    startTime: 1795959060,
    lobbyType: 0,
  };
  const team = {
    ...ranked,
    matchId: 9110590002,
    startTime: 1795959120,
    lobbyType: 4,
  };
  const custom = {
    ...ranked,
    matchId: 9110590003,
    startTime: 1795959180,
    lobbyType: 6,
  };

  const newMatches = advanceMatchMonitor(
    state,
    [custom, team, normal, ranked, ...first],
    ["group-a"],
    new Date("2026-11-29T16:00:00.000Z"),
  );

  assert.deepEqual(newMatches, [normal, ranked]);
  assert.deepEqual(Object.keys(state.pending).sort(), [
    "9110590000",
    "9110590001",
  ]);
  assert.equal(isCircleMatchPushEligible(0), true);
  assert.equal(isCircleMatchPushEligible(7), true);
  assert.equal(isCircleMatchPushEligible(4), false);
  assert.equal(isCircleMatchPushEligible(6), false);
});

test("drops legacy pending matches outside ranked and normal matchmaking", () => {
  const state = createMatchMonitorState();
  state.initializedGroups.push("group-a");
  state.deliveries["group-a"] = {};
  state.observed["9110590002"] = {
    startTime: 1795959120,
    lobbyType: 4,
    heroId: 8,
    detectedAt: "2026-11-29T15:00:00.000Z",
  };
  state.pending["9110590002"] = {
    matchId: 9110590002,
    startTime: 1795959120,
    detectedAt: "2026-11-29T15:00:00.000Z",
    attempts: 0,
    nextAttemptAt: "2026-11-29T15:00:00.000Z",
  };

  assert.deepEqual(
    duePendingMatches(state, new Date("2026-11-29T16:00:00.000Z")),
    [],
  );
  advanceMatchMonitor(
    state,
    [],
    ["group-a"],
    new Date("2026-11-29T16:00:00.000Z"),
  );
  assert.deepEqual(state.pending, {});
});

test("backfills sequence numbers for existing pending matches", () => {
  const state = createMatchMonitorState();
  state.initializedGroups.push("group-a");
  state.deliveries["group-a"] = {};
  state.observed["9110493237"] = {
    startTime: 1795955510,
    lobbyType: 7,
    heroId: 36,
    detectedAt: "2026-11-29T15:00:00.000Z",
  };
  state.pending["9110493237"] = {
    matchId: 9110493237,
    startTime: 1795955510,
    detectedAt: "2026-11-29T15:00:00.000Z",
    attempts: 3,
    nextAttemptAt: "2026-11-29T15:00:30.000Z",
  };

  advanceMatchMonitor(
    state,
    parseSteamMatchHistory(steamPayload(), CIRCLE_ID),
    ["group-a"],
    new Date("2026-11-29T15:01:00.000Z"),
  );
  assert.equal(state.observed["9110493237"]?.matchSeqNum, 7650000000);
  assert.equal(state.pending["9110493237"]?.matchSeqNum, 7650000000);
});

test("tracks per-group delivery and retries failures", () => {
  const state = createMatchMonitorState();
  const first = parseSteamMatchHistory(steamPayload(), CIRCLE_ID);
  advanceMatchMonitor(
    state,
    first,
    ["group-a", "group-b"],
    new Date("2026-11-29T15:00:00.000Z"),
  );
  const second = {
    matchId: 9110590000,
    startTime: 1795959000,
    lobbyType: 7,
    playerSlot: 4,
    heroId: 8,
  };
  advanceMatchMonitor(
    state,
    [second, ...first],
    ["group-a", "group-b"],
    new Date("2026-11-29T16:00:00.000Z"),
  );

  recordMatchDelivery(
    state,
    9110590000,
    "group-a",
    new Date("2026-11-29T16:00:01.000Z"),
  );
  assert.equal(state.pending["9110590000"]?.matchId, 9110590000);
  assert.deepEqual(
    groupsNeedingDelivery(state, 9110590000, ["group-a", "group-b"]),
    ["group-b"],
  );

  recordPendingFailure(
    state,
    9110590000,
    new Date("2026-11-29T16:00:02.000Z"),
  );
  assert.equal(
    state.pending["9110590000"]?.nextAttemptAt,
    "2026-11-29T16:00:12.000Z",
  );
  assert.deepEqual(
    duePendingMatches(state, new Date("2026-11-29T16:00:11.000Z")),
    [],
  );

  recordMatchDelivery(
    state,
    9110590000,
    "group-b",
    new Date("2026-11-29T16:00:13.000Z"),
  );
  assert.deepEqual(state.pending, {});
});

test("new groups are baselined while existing groups still receive a pending match", () => {
  const state = createMatchMonitorState();
  const first = parseSteamMatchHistory(steamPayload(), CIRCLE_ID);
  advanceMatchMonitor(
    state,
    first,
    ["group-a"],
    new Date("2026-11-29T15:00:00.000Z"),
  );
  const second = {
    matchId: 9110590000,
    startTime: 1795959000,
    lobbyType: 7,
    playerSlot: 4,
    heroId: 8,
  };
  advanceMatchMonitor(
    state,
    [second, ...first],
    ["group-a"],
    new Date("2026-11-29T16:00:00.000Z"),
  );
  advanceMatchMonitor(
    state,
    [second, ...first],
    ["group-a", "group-b"],
    new Date("2026-11-29T16:00:10.000Z"),
  );

  assert.deepEqual(
    groupsNeedingDelivery(state, 9110590000, ["group-a", "group-b"]),
    ["group-a"],
  );
});

test("persists state atomically and validates corrupt input", async () => {
  const directory = await mkdtemp(join(tmpdir(), "circle-match-monitor-"));
  const path = join(directory, "nested", "state.json");
  try {
    const empty = createMatchMonitorState();
    assert.deepEqual(await readMatchMonitorState(path), empty);
    await writeMatchMonitorState(path, empty);
    assert.deepEqual(await readMatchMonitorState(path), empty);

    await writeFile(
      path,
      JSON.stringify({
        version: 1,
        initializedGroups: [],
        observed: {},
        pending: {},
        deliveries: {},
      }),
      "utf8",
    );
    const legacy = await readMatchMonitorState(path);
    assert.deepEqual(legacy.notices, {});
    assert.deepEqual(legacy.recentOutcomes, []);
    assert.deepEqual(legacy.recentComments, []);

    await writeFile(path, "{broken", "utf8");
    await assert.rejects(() => readMatchMonitorState(path));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("defaults to ten-second polling and rejects aggressive intervals", () => {
  assert.equal(
    resolveMatchPollInterval(undefined),
    DEFAULT_MATCH_POLL_INTERVAL_MS,
  );
  assert.equal(resolveMatchPollInterval("5000"), 5000);
  assert.throws(
    () => resolveMatchPollInterval("1000"),
    /between 5000 and 300000/,
  );
});
