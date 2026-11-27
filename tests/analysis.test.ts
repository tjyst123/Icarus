import assert from "node:assert/strict";
import test from "node:test";
import { renderAccountAnalysis } from "../src/analysis/account.js";
import {
  analyzeCareer,
  renderCareerAnalysis,
} from "../src/analysis/career.js";
import {
  analyzePeerCircle,
  renderPeerCircleAnalysis,
  selectPeerCandidates,
} from "../src/analysis/circle.js";
import {
  analyzeCircleStanding,
  renderCircleStandingAnalysis,
} from "../src/analysis/circle-anchor.js";
import { renderMatchAnalysis } from "../src/analysis/match.js";
import type {
  DataEnvelope,
  OpenDotaHeroConstant,
  OpenDotaMatchResponse,
  OpenDotaMatchSummary,
  OpenDotaPeerSummary,
  OpenDotaPlayerResponse,
  OpenDotaRecentMatch,
} from "../src/dota/types.js";

const fetchedAt = new Date("2026-11-24T00:00:00.000Z");
const heroes: Record<string, OpenDotaHeroConstant> = {
  "1": { id: 1, name: "npc_dota_hero_antimage", localized_name: "敌法师" },
  "7": { id: 7, name: "npc_dota_hero_earthshaker", localized_name: "撼地者" },
  "11": { id: 11, name: "npc_dota_hero_nevermore", localized_name: "影魔" },
};

function envelope<T>(value: T): DataEnvelope<T> {
  return { value, fetchedAt, cached: false, stale: false };
}

test("renders account analysis without inventing missing data", () => {
  const player: OpenDotaPlayerResponse = {
    profile: { account_id: 70388657, personaname: "Dendi" },
    rank_tier: 80,
    computed_mmr: 4495,
  };
  const recent: OpenDotaRecentMatch[] = [
    {
      match_id: 3,
      player_slot: 3,
      radiant_win: true,
      hero_id: 1,
      start_time: 1_795_445_614,
      duration: 1_475,
      game_mode: 22,
      lobby_type: 7,
      kills: 12,
      deaths: 3,
      assists: 3,
      xp_per_min: 701,
      gold_per_min: 547,
      hero_damage: 13_895,
      last_hits: 118,
    },
    {
      match_id: 2,
      player_slot: 0,
      radiant_win: false,
      hero_id: 7,
      start_time: 1_795_400_000,
      duration: 2_000,
      game_mode: 22,
      lobby_type: 7,
      kills: 5,
      deaths: 8,
      assists: 10,
      xp_per_min: null,
      gold_per_min: null,
      hero_damage: null,
      last_hits: null,
    },
  ];

  const output = renderAccountAnalysis({
    accountId: 70388657,
    steamId64: "76561198030654385",
    requestedLimit: 20,
    player: envelope(player),
    winLoss: envelope({ win: 10, lose: 12 }),
    recent: envelope(recent),
    heroPerformance: envelope([
      { hero_id: 1, games: 20, win: 13 },
      { hero_id: 7, games: 8, win: 3 },
    ]),
    heroConstants: envelope(heroes),
  });

  assert.match(output, /冠绝一世/);
  assert.match(output, /敌法师 20局 13\/20胜/);
  assert.match(output, /样本少于 5 局/);
  assert.match(output, /数据来源 OpenDota/);
});

test("classifies an account relative to the circle anchor with recent and global reviews", () => {
  const anchorAccountId = 185_012_790;
  const recent = Array.from({ length: 5 }, (_, index): OpenDotaRecentMatch => ({
    match_id: 900 + index,
    player_slot: 2,
    radiant_win: index < 4,
    hero_id: 1,
    start_time: 1_795_445_000 + index,
    duration: 2_000,
    game_mode: 22,
    lobby_type: 7,
    kills: 9,
    deaths: 3,
    assists: 13,
    xp_per_min: 750,
    gold_per_min: 620,
    hero_damage: 28_000,
    last_hits: 260,
  }));
  const white = analyzeCircleStanding({
    targetAccountId: 111,
    anchorAccountId,
    anchorPeers: envelope([
      { account_id: 111, with_games: 20, with_win: 14 },
      { account_id: 222, with_games: 20, with_win: 6 },
    ]),
    recent: envelope(recent),
    winLoss: envelope({ win: 70, lose: 50 }),
  });
  assert.equal(white.verdict, "white");
  assert.match(white.circleReview, /圈白/);
  assert.doesNotMatch(white.recentReview, /圈哥|同队/);
  assert.doesNotMatch(white.globalReview, /圈哥|同队/);
  const rendered = renderCircleStandingAnalysis(white).join("\n");
  assert.match(rendered, /### 锐评/);
  assert.match(rendered, /### 最近表现/);
  assert.match(rendered, /### 全局表现/);

  const black = analyzeCircleStanding({
    targetAccountId: 222,
    anchorAccountId,
    anchorPeers: envelope([
      { account_id: 111, with_games: 20, with_win: 14 },
      { account_id: 222, with_games: 20, with_win: 6 },
    ]),
    recent: envelope(
      recent
        .slice(0, 4)
        .map((match, index) => ({ ...match, radiant_win: index === 0 })),
    ),
    winLoss: envelope({ win: 40, lose: 60 }),
  });
  assert.equal(black.verdict, "black");
  assert.match(black.circleReview, /圈黑/);
  assert.doesNotMatch(black.recentReview, /圈哥|同队/);
  assert.doesNotMatch(black.globalReview, /圈哥|同队/);

  const unknown = analyzeCircleStanding({
    targetAccountId: 333,
    anchorAccountId,
    anchorPeers: envelope([]),
    recent: envelope([]),
    winLoss: envelope({ win: 0, lose: 0 }),
  });
  assert.equal(unknown.verdict, "unknown");
  assert.match(unknown.circleReview, /没有可用的同队记录/);
});

test("renders parsed match timeline and team performance", () => {
  const match: OpenDotaMatchResponse = {
    match_id: 9_102_627_872,
    start_time: 1_795_445_614,
    duration: 1_475,
    radiant_win: true,
    game_mode: 22,
    lobby_type: 7,
    players: [
      {
        account_id: 1,
        player_slot: 0,
        hero_id: 1,
        isRadiant: true,
        win: 1,
        kills: 6,
        deaths: 3,
        assists: 11,
        gold_per_min: 661,
        net_worth: 20_000,
        personaname: "A",
      },
      {
        player_slot: 1,
        hero_id: 11,
        isRadiant: true,
        win: 1,
        kills: 5,
        deaths: 4,
        assists: 13,
        gold_per_min: 500,
        net_worth: 15_000,
      },
      {
        player_slot: 128,
        hero_id: 7,
        isRadiant: false,
        win: 0,
        kills: 1,
        deaths: 2,
        assists: 0,
        gold_per_min: 494,
        net_worth: 12_000,
      },
    ],
    picks_bans: [
      { is_pick: true, team: 0, hero_id: 1 },
      { is_pick: true, team: 1, hero_id: 7 },
    ],
    radiant_gold_adv: [0, 500, -1_000, 4_500],
    radiant_xp_adv: [0, 200, 300, 1_000],
  };

  const output = renderMatchAnalysis({ match: envelope(match), heroConstants: envelope(heroes) });
  assert.match(output, /天辉胜利/);
  assert.match(output, /已解析回放/);
  assert.match(output, /最大经济差：天辉领先约 4,500/);
  assert.match(output, /敌法师/);
});

test("marks unparsed matches and exposes parse hint", () => {
  const match: OpenDotaMatchResponse = {
    match_id: 42,
    start_time: 1_795_445_614,
    duration: 1_475,
    radiant_win: false,
    game_mode: 22,
    lobby_type: 7,
    players: [],
    radiant_gold_adv: null,
  };
  const output = renderMatchAnalysis({ match: envelope(match), heroConstants: envelope(heroes) });
  assert.match(output, /基础比赛数据/);
  assert.match(output, /解析 42/);
});

test("builds career insights from history, brackets, parties and peers", () => {
  const summaries: OpenDotaMatchSummary[] = [
    careerMatch(3, 2026, 6, 80, 1, true),
    careerMatch(2, 2026, 5, 70, 1, false),
    careerMatch(1, 2025, 12, 60, 2, true),
    careerMatch(4, 2026, 6, 81, 1, true),
    careerMatch(5, 2026, 6, 82, 1, false),
    careerMatch(6, 2026, 6, 83, 1, true),
    careerMatch(7, 2026, 6, 84, 1, true),
  ];
  const snapshot = analyzeCareer({
    accountId: 70388657,
    player: envelope({
      profile: { personaname: "Dendi", loccountrycode: "UA" },
      rank_tier: 80,
    }),
    winLoss: envelope({ win: 25, lose: 25 }),
    counts: envelope({
      lobby_type: {
        "7": { games: 10, win: 5 },
        "0": { games: 90, win: 45 },
      },
    }),
    heroes: envelope([
      { hero_id: 1, games: 30, win: 18 },
      { hero_id: 11, games: 20, win: 8 },
    ]),
    matches: envelope(summaries),
    peers: envelope([
      {
        account_id: 1,
        personaname: "Partner",
        with_games: 20,
        with_win: 12,
        against_games: 3,
      },
    ]),
    heroConstants: envelope(heroes),
  });

  assert.equal(snapshot.careerWinRate, 50);
  assert.equal(snapshot.brackets[0]?.label, "80–89");
  assert.equal(snapshot.parties.find((item) => item.size === 1)?.label, "单排");
  assert.ok(snapshot.insights.some((insight) => insight.text.includes("天梯占")));
  const markdown = renderCareerAnalysis(snapshot);
  assert.match(markdown, /Dota 生涯报告/);
  assert.match(markdown, /长期搭档/);
  assert.match(markdown, /Partner/);
});

test("classifies peers by win rate and explains position overlap", () => {
  const peers: OpenDotaPeerSummary[] = [
    {
      account_id: 101,
      personaname: "Low partner",
      with_games: 20,
      with_win: 6,
      against_games: 1,
    },
    {
      account_id: 102,
      personaname: "High partner",
      with_games: 20,
      with_win: 14,
      against_games: 1,
    },
    {
      account_id: 103,
      personaname: "Small sample",
      with_games: 2,
      with_win: 0,
      against_games: 4,
    },
  ];
  const candidates = selectPeerCandidates(peers, 50, 10, 2);
  assert.ok(candidates.some((peer) => peer.account_id === 101));
  const snapshot = analyzePeerCircle({
    accountId: 70388657,
    player: envelope({
      profile: { personaname: "Target" },
      rank_tier: 62,
    }),
    winLoss: envelope({ win: 50, lose: 50 }),
    heroes: envelope([{ hero_id: 1, games: 40, win: 20 }]),
    peers: envelope(peers),
    details: new Map([
      [
        101,
        {
          player: { profile: { personaname: "Low partner" }, rank_tier: 51 },
          heroes: [{ hero_id: 1, games: 30, win: 9 }],
        },
      ],
      [
        102,
        {
          player: { profile: { personaname: "High partner" }, rank_tier: 71 },
          heroes: [{ hero_id: 5, games: 30, win: 18 }],
        },
      ],
    ]),
    heroConstants: envelope({
      ...heroes,
      "5": { id: 5, name: "npc_dota_hero_crystal_maiden", localized_name: "水晶室女" },
      "8": { id: 8, name: "npc_dota_hero_juggernaut", localized_name: "主宰" },
    }),
    settings: { minGames: 10, whiteLine: 55, blackLine: 45 },
    detailFailures: 0,
  });

  const low = snapshot.peers.find((peer) => peer.accountId === 101);
  const high = snapshot.peers.find((peer) => peer.accountId === 102);
  const small = snapshot.peers.find((peer) => peer.accountId === 103);
  assert.equal(low?.verdict, "black");
  assert.equal(low?.conflict, "重度");
  assert.match(low?.reason ?? "", /阵容资源竞争/);
  assert.equal(high?.verdict, "white");
  assert.equal(small?.verdict, "black");
  assert.match(small?.reason ?? "", /样本仅 2 局/);
  const markdown = renderPeerCircleAnalysis(snapshot);
  assert.match(markdown, /低胜率搭档/);
  assert.match(markdown, /不代表个人能力/);
  assert.match(markdown, /历史数据/);
});

function careerMatch(
  matchId: number,
  year: number,
  month: number,
  averageRank: number,
  partySize: number,
  radiantWin: boolean,
): OpenDotaMatchSummary {
  return {
    match_id: matchId,
    player_slot: 0,
    radiant_win: radiantWin,
    hero_id: 1,
    start_time: Date.UTC(year, month - 1, 1) / 1000,
    duration: 1_800,
    game_mode: 22,
    lobby_type: 7,
    kills: 8,
    deaths: 4,
    assists: 9,
    average_rank: averageRank,
    party_size: partySize,
  };
}
