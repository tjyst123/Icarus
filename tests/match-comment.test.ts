import assert from "node:assert/strict";
import test from "node:test";
import { Response as UndiciResponse, type fetch as UndiciFetch } from "undici";
import {
  buildCircleMatchComment,
  computeMatchStreak,
  createMatchMonitorState,
  extractCircleMatchProfile,
  generateCircleMatchComment,
  inferMatchRole,
  normalizeAndValidateMatchComment,
  recordMatchCommentContext,
  resolveMatchCommentLlmConfig,
  type CircleMatchDetails,
  type MatchArchetype,
} from "../src/dota/match-subscription.js";
import { buildCircleMatchCommentCandidates } from "../src/dota/match-comment.js";

const HERO_CONSTANTS = {
  "36": {
    id: 36,
    name: "npc_dota_hero_necrolyte",
    localized_name: "瘟疫法师",
    roles: ["Carry", "Nuker", "Durable", "Disabler"],
  },
  "30": {
    id: 30,
    name: "npc_dota_hero_witch_doctor",
    localized_name: "巫医",
    roles: ["Support", "Nuker", "Disabler"],
  },
  "14": {
    id: 14,
    name: "npc_dota_hero_pudge",
    localized_name: "帕吉",
    roles: ["Disabler", "Initiator", "Durable", "Nuker"],
  },
  "1": {
    id: 1,
    name: "npc_dota_hero_antimage",
    localized_name: "敌法师",
    roles: ["Carry", "Escape", "Nuker"],
  },
};

function baseDetails(
  overrides: Partial<CircleMatchDetails> = {},
): CircleMatchDetails {
  return {
    matchId: 9110500000,
    startTime: 1795950000,
    duration: 2100,
    gameMode: 22,
    lobbyType: 7,
    heroId: 36,
    kills: 5,
    deaths: 5,
    assists: 10,
    win: true,
    endedAt: 1795952100,
    ...overrides,
  };
}

function makeOutcomeRun(count: number, win: boolean) {
  return Array.from({ length: count }, (_, index) => ({
    matchId: 500 + index,
    win,
    endedAt: 1000 + index * 100,
  }));
}

test("classifies all 20 match archetypes accurately", () => {
  const cases: Array<{
    expected: MatchArchetype;
    expectedTier?: "none" | "mild" | "strong" | "epic";
    details: CircleMatchDetails;
    recentOutcomes?: Array<{ matchId: number; win: boolean; endedAt: number }>;
  }> = [
    {
      expected: "win_streak_breaker_epic",
      expectedTier: "epic",
      details: baseDetails({ win: true, endedAt: 9000 }),
      recentOutcomes: makeOutcomeRun(6, false),
    },
    {
      expected: "win_streak_breaker",
      expectedTier: "mild",
      details: baseDetails({ win: true, endedAt: 9000 }),
      recentOutcomes: makeOutcomeRun(3, false),
    },
    {
      expected: "win_streak_godlike",
      expectedTier: "epic",
      details: baseDetails({ win: true, endedAt: 9000 }),
      recentOutcomes: makeOutcomeRun(9, true),
    },
    {
      expected: "win_streak_hot",
      expectedTier: "strong",
      details: baseDetails({ win: true, endedAt: 9000 }),
      recentOutcomes: makeOutcomeRun(5, true),
    },
    {
      expected: "win_streak",
      expectedTier: "mild",
      details: baseDetails({ win: true, endedAt: 9000 }),
      recentOutcomes: makeOutcomeRun(2, true),
    },
    {
      expected: "win_carry",
      expectedTier: "none",
      details: baseDetails({
        win: true,
        kills: 15,
        deaths: 2,
        assists: 14,
        teamDamageRank: 1,
      }),
    },
    {
      expected: "win_carried",
      details: baseDetails({
        win: true,
        kills: 1,
        deaths: 9,
        assists: 4,
      }),
    },
    {
      expected: "win_stomp",
      details: baseDetails({
        win: true,
        duration: 1320,
        kills: 6,
        deaths: 2,
        assists: 8,
      }),
    },
    {
      expected: "win_marathon",
      details: baseDetails({
        win: true,
        duration: 3600,
        kills: 6,
        deaths: 5,
        assists: 12,
      }),
    },
    {
      expected: "win_normal",
      details: baseDetails({
        win: true,
        duration: 2100,
        kills: 5,
        deaths: 5,
        assists: 10,
      }),
    },
    {
      expected: "loss_streak_breaker",
      expectedTier: "strong",
      details: baseDetails({ win: false, endedAt: 9000 }),
      recentOutcomes: makeOutcomeRun(6, true),
    },
    {
      expected: "loss_streak_abyss",
      expectedTier: "epic",
      details: baseDetails({ win: false, endedAt: 9000 }),
      recentOutcomes: makeOutcomeRun(9, false),
    },
    {
      expected: "loss_streak_tilt",
      expectedTier: "strong",
      details: baseDetails({ win: false, endedAt: 9000 }),
      recentOutcomes: makeOutcomeRun(5, false),
    },
    {
      expected: "loss_streak",
      expectedTier: "mild",
      details: baseDetails({ win: false, endedAt: 9000 }),
      recentOutcomes: makeOutcomeRun(2, false),
    },
    {
      expected: "loss_feed",
      details: baseDetails({
        win: false,
        kills: 2,
        deaths: 12,
        assists: 6,
      }),
    },
    {
      expected: "loss_effort",
      details: baseDetails({
        win: false,
        kills: 12,
        deaths: 2,
        assists: 14,
        teamDamageRank: 1,
      }),
    },
    {
      expected: "loss_pacifist",
      details: baseDetails({
        win: false,
        heroId: 1,
        kills: 4,
        deaths: 4,
        assists: 6,
        towerDamage: 0,
        goldPerMin: 560,
        lastHits: 280,
      }),
    },
    {
      expected: "loss_stomp",
      details: baseDetails({
        win: false,
        duration: 1260,
        kills: 3,
        deaths: 4,
        assists: 4,
      }),
    },
    {
      expected: "loss_marathon",
      details: baseDetails({
        win: false,
        duration: 3720,
        kills: 6,
        deaths: 7,
        assists: 11,
      }),
    },
    {
      expected: "loss_normal",
      details: baseDetails({
        win: false,
        duration: 2200,
        kills: 4,
        deaths: 5,
        assists: 8,
      }),
    },
  ];

  const seen = new Set<MatchArchetype>();
  for (const item of cases) {
    const profile = extractCircleMatchProfile(
      "圈哥",
      item.details,
      HERO_CONSTANTS,
      { recentOutcomes: item.recentOutcomes },
    );
    assert.equal(profile.archetype, item.expected);
    if (item.expectedTier) {
      assert.equal(profile.streakTier, item.expectedTier);
    }
    seen.add(profile.archetype);
  }
  assert.equal(seen.size, 20);
});

test("every local meme bank entry passes validation for its archetype", () => {
  const archetypes: Array<{
    archetype: MatchArchetype;
    details: CircleMatchDetails;
    recentOutcomes?: Array<{ matchId: number; win: boolean; endedAt: number }>;
  }> = [
    {
      archetype: "win_streak_breaker_epic",
      details: baseDetails({ win: true, endedAt: 9000 }),
      recentOutcomes: makeOutcomeRun(6, false),
    },
    {
      archetype: "win_streak_breaker",
      details: baseDetails({ win: true, endedAt: 9000 }),
      recentOutcomes: makeOutcomeRun(3, false),
    },
    {
      archetype: "win_streak_godlike",
      details: baseDetails({ win: true, endedAt: 9000 }),
      recentOutcomes: makeOutcomeRun(9, true),
    },
    {
      archetype: "win_streak_hot",
      details: baseDetails({ win: true, endedAt: 9000 }),
      recentOutcomes: makeOutcomeRun(5, true),
    },
    {
      archetype: "win_streak",
      details: baseDetails({ win: true, endedAt: 9000 }),
      recentOutcomes: makeOutcomeRun(2, true),
    },
    {
      archetype: "win_carry",
      details: baseDetails({ win: true, kills: 15, deaths: 2, assists: 12 }),
    },
    {
      archetype: "win_carried",
      details: baseDetails({ win: true, kills: 1, deaths: 9, assists: 4 }),
    },
    {
      archetype: "win_stomp",
      details: baseDetails({ win: true, duration: 1320 }),
    },
    {
      archetype: "win_marathon",
      details: baseDetails({ win: true, duration: 3600 }),
    },
    {
      archetype: "win_normal",
      details: baseDetails({ win: true }),
    },
    {
      archetype: "loss_streak_breaker",
      details: baseDetails({ win: false, endedAt: 9000 }),
      recentOutcomes: makeOutcomeRun(6, true),
    },
    {
      archetype: "loss_streak_abyss",
      details: baseDetails({ win: false, endedAt: 9000 }),
      recentOutcomes: makeOutcomeRun(9, false),
    },
    {
      archetype: "loss_streak_tilt",
      details: baseDetails({ win: false, endedAt: 9000 }),
      recentOutcomes: makeOutcomeRun(5, false),
    },
    {
      archetype: "loss_streak",
      details: baseDetails({ win: false, endedAt: 9000 }),
      recentOutcomes: makeOutcomeRun(2, false),
    },
    {
      archetype: "loss_feed",
      details: baseDetails({ win: false, kills: 2, deaths: 12, assists: 6 }),
    },
    {
      archetype: "loss_effort",
      details: baseDetails({ win: false, kills: 12, deaths: 2, assists: 14 }),
    },
    {
      archetype: "loss_pacifist",
      details: baseDetails({
        win: false,
        towerDamage: 0,
        goldPerMin: 520,
      }),
    },
    {
      archetype: "loss_stomp",
      details: baseDetails({ win: false, duration: 1260 }),
    },
    {
      archetype: "loss_marathon",
      details: baseDetails({ win: false, duration: 3720 }),
    },
    {
      archetype: "loss_normal",
      details: baseDetails({ win: false }),
    },
  ];

  for (const item of archetypes) {
    const profile = extractCircleMatchProfile(
      "圈哥",
      item.details,
      HERO_CONSTANTS,
      { recentOutcomes: item.recentOutcomes },
    );
    assert.equal(profile.archetype, item.archetype);
    const candidates = buildCircleMatchCommentCandidates(profile, item.details);
    assert.ok(candidates.length >= 5);
    for (const candidate of candidates) {
      const validated = normalizeAndValidateMatchComment(
        candidate,
        item.details,
      );
      assert.ok(
        validated,
        `expected candidate to pass validation (${item.archetype}): ${candidate}`,
      );
    }
  }
});

test("avoids repeating recent comments in local fallback", () => {
  const details = baseDetails({ matchId: 9110500001, win: true });
  const first = buildCircleMatchComment("圈哥", details, HERO_CONSTANTS);
  const second = buildCircleMatchComment("圈哥", details, HERO_CONSTANTS, {
    recentComments: [first],
  });
  assert.notEqual(second, first);
});

test("computes streaks and records up to 30 outcomes idempotently on retries", () => {
  const state = createMatchMonitorState();
  for (let index = 0; index < 12; index += 1) {
    const match = baseDetails({
      matchId: 100 + index,
      win: true,
      endedAt: 1000 + index * 100,
    });
    recordMatchCommentContext(state, match, `短评${index}`);
  }
  // Retry same matchId should not double-count.
  recordMatchCommentContext(
    state,
    baseDetails({ matchId: 111, win: true, endedAt: 2100 }),
    "短评11",
  );

  const match13 = baseDetails({ matchId: 112, win: true, endedAt: 2200 });
  const streak = computeMatchStreak(state.recentOutcomes, match13);
  assert.equal(streak.winStreak, 13);
  assert.equal(state.recentOutcomes?.length, 12);
  assert.equal(state.recentComments?.length, 10);
});

test("generateCircleMatchComment passes streakTier and accepts streak-breaker win phrasing", async () => {
  const win10 = baseDetails({
    matchId: 9110500088,
    win: true,
    endedAt: 9000,
  });
  let sentPayload: Record<string, unknown> | undefined;
  const win10Result = await generateCircleMatchComment(
    "圈哥",
    win10,
    HERO_CONSTANTS,
    { recentOutcomes: makeOutcomeRun(9, true) },
    {
      config: {
        enabled: true,
        baseUrl: "https://api.deepseek.com",
        apiKey: "test-key",
        model: "deepseek-flash",
        timeoutMs: 4000,
        proxyUrl: "",
      },
      fetchImpl: (async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as {
          messages: Array<{ content: string }>;
        };
        sentPayload = JSON.parse(body.messages[1]!.content) as Record<
          string,
          unknown
        >;
        return new UndiciResponse(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: "10连胜了？今天这号是TI冠军代打的吧！",
                },
              },
            ],
          }),
          { status: 200 },
        );
      }) as typeof UndiciFetch,
    },
  );
  assert.equal(win10Result.source, "llm");
  assert.equal(win10Result.archetype, "win_streak_godlike");
  assert.equal(sentPayload?.streakTier, "epic");
  assert.equal(sentPayload?.winStreak, 10);
  assert.equal(typeof sentPayload?.intensityHint, "string");

  const breakerResult = await generateCircleMatchComment(
    "圈哥",
    win10,
    HERO_CONSTANTS,
    { recentOutcomes: makeOutcomeRun(7, false) },
    {
      config: {
        enabled: true,
        baseUrl: "https://api.deepseek.com",
        apiKey: "test-key",
        model: "deepseek-flash",
        timeoutMs: 4000,
        proxyUrl: "",
      },
      fetchImpl: (async () =>
        new UndiciResponse(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: "熬过7连跪终于赢了，群里直接过年！",
                },
              },
            ],
          }),
          { status: 200 },
        )) as typeof UndiciFetch,
    },
  );
  assert.equal(breakerResult.source, "llm");
  assert.equal(breakerResult.archetype, "win_streak_breaker_epic");
  assert.equal(breakerResult.comment, "熬过7连跪终于赢了，群里直接过年！");
});

test("generateCircleMatchComment uses valid Flash response and strips quotes", async () => {
  const details = baseDetails({
    matchId: 9110500099,
    win: false,
    kills: 6,
    deaths: 11,
    assists: 16,
  });
  let calledUrl = "";
  let calledModel = "";
  const result = await generateCircleMatchComment(
    "圈哥",
    details,
    HERO_CONSTANTS,
    {},
    {
      config: {
        enabled: true,
        baseUrl: "https://api.deepseek.com",
        apiKey: "test-key",
        model: "deepseek-flash",
        timeoutMs: 4000,
        proxyUrl: "",
      },
      fetchImpl: (async (url, init) => {
        calledUrl = String(url);
        const body = JSON.parse(String(init?.body)) as { model: string };
        calledModel = body.model;
        return new UndiciResponse(
          JSON.stringify({
            choices: [
              {
                message: {
                  content:
                    "“死11次主要是帮队友骗完对面大招，这波牺牲很体面。”",
                },
              },
            ],
          }),
          { status: 200 },
        );
      }) as typeof UndiciFetch,
    },
  );

  assert.equal(calledUrl, "https://api.deepseek.com/chat/completions");
  assert.equal(calledModel, "deepseek-flash");
  assert.equal(result.source, "llm");
  assert.equal(result.archetype, "loss_feed");
  assert.equal(
    result.comment,
    "死11次主要是帮队友骗完对面大招，这波牺牲很体面。",
  );
});

test("generateCircleMatchComment rejects bad LLM output and falls back cleanly", async () => {
  const details = baseDetails({
    matchId: 9110500099,
    win: true,
    kills: 15,
    deaths: 2,
    assists: 12,
  });
  const recentComments = ["这把瘟疫法师确实有东西，差点以为进错直播间了。"];
  const fallback = buildCircleMatchComment("圈哥", details, HERO_CONSTANTS, {
    recentComments,
  });
  const badOutputs = [
    "太短了",
    "这是一段明显超过四十五个字的废话文学长篇大论，写得跟工作周报一样，让人根本不想在群里点开看。",
    "这把狠狠夸一下圈哥，建议继续加油。",
    "别难过，基地炸了下把再来。",
    "这把真的连跪了，太可惜。",
    "这把瘟疫法师打得不错！🔥",
    "这把瘟疫法师确实有东西，差点以为进错直播间了。",
  ];

  for (const content of badOutputs) {
    const result = await generateCircleMatchComment(
      "圈哥",
      details,
      HERO_CONSTANTS,
      { recentComments },
      {
        config: {
          enabled: true,
          baseUrl: "https://api.deepseek.com",
          apiKey: "test-key",
          model: "deepseek-flash",
          timeoutMs: 4000,
          proxyUrl: "",
        },
        fetchImpl: (async () =>
          new UndiciResponse(
            JSON.stringify({ choices: [{ message: { content } }] }),
            { status: 200 },
          )) as typeof UndiciFetch,
      },
    );
    assert.equal(result.source, "fallback", `expected rejection for: ${content}`);
    assert.equal(result.comment, fallback);
  }
});

test("generateCircleMatchComment falls back on HTTP errors, timeouts, or disabled config", async () => {
  const details = baseDetails({ matchId: 9110500099, win: false });
  const fallback = buildCircleMatchComment("圈哥", details, HERO_CONSTANTS);

  const errorResult = await generateCircleMatchComment(
    "圈哥",
    details,
    HERO_CONSTANTS,
    {},
    {
      config: {
        enabled: true,
        baseUrl: "https://api.deepseek.com",
        apiKey: "test-key",
        model: "deepseek-flash",
        timeoutMs: 4000,
        proxyUrl: "",
      },
      fetchImpl: (async () =>
        new UndiciResponse("error", {
          status: 500,
        })) as typeof UndiciFetch,
    },
  );
  assert.equal(errorResult.source, "fallback");
  assert.equal(errorResult.comment, fallback);

  const timeoutResult = await generateCircleMatchComment(
    "圈哥",
    details,
    HERO_CONSTANTS,
    {},
    {
      config: {
        enabled: true,
        baseUrl: "https://api.deepseek.com",
        apiKey: "test-key",
        model: "deepseek-flash",
        timeoutMs: 4000,
        proxyUrl: "",
      },
      fetchImpl: (async () => {
        const error = new Error("aborted");
        error.name = "AbortError";
        throw error;
      }) as typeof UndiciFetch,
    },
  );
  assert.equal(timeoutResult.source, "fallback");
  assert.equal(timeoutResult.comment, fallback);

  let fetchCalled = false;
  const disabledResult = await generateCircleMatchComment(
    "圈哥",
    details,
    HERO_CONSTANTS,
    {},
    {
      config: resolveMatchCommentLlmConfig({
        DEEPSEEK_API_KEY: "test-key",
        CIRCLE_MATCH_LLM_COMMENT: "0",
      }),
      fetchImpl: (async () => {
        fetchCalled = true;
        return new UndiciResponse("{}");
      }) as typeof UndiciFetch,
    },
  );
  assert.equal(fetchCalled, false);
  assert.equal(disabledResult.source, "fallback");
  assert.equal(disabledResult.comment, fallback);
});

test("infers support vs core role and omits tower/death nitpicks appropriately", async () => {
  const supportLoss = baseDetails({
    heroId: 30,
    win: false,
    duration: 2400,
    kills: 4,
    deaths: 7,
    assists: 19,
    towerDamage: 0,
    heroHealing: 4200,
    goldPerMin: 310,
    lastHits: 48,
    teamDamageRank: 2,
    teamDeathRank: 2,
    teamNetWorthRank: 5,
    obsPlaced: 9,
    senPlaced: 6,
  });
  const supportProfile = extractCircleMatchProfile(
    "圈哥",
    supportLoss,
    HERO_CONSTANTS,
  );
  assert.equal(supportProfile.role, "support");
  assert.equal(supportProfile.archetype, "loss_normal");
  assert.ok(!supportProfile.tags.includes("建筑伤害为0"));
  assert.ok(!supportProfile.tags.includes("队内伤害垫底"));
  assert.ok(supportProfile.tags.includes("辅助伤害队内前二"));
  assert.ok(supportProfile.tags.includes("治疗量4200"));
  assert.ok(supportProfile.tags.includes("高助攻(19)"));
  assert.ok(supportProfile.tags.includes("视野劳模(15眼)"));

  let sentSupportBody: Record<string, unknown> | undefined;
  let sentSupportPayload: Record<string, unknown> | undefined;
  await generateCircleMatchComment(
    "圈哥",
    supportLoss,
    HERO_CONSTANTS,
    {},
    {
      config: resolveMatchCommentLlmConfig({ DEEPSEEK_API_KEY: "test-key" }),
      fetchImpl: (async (_url, init) => {
        sentSupportBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        const messages = sentSupportBody.messages as Array<{ content: string }>;
        sentSupportPayload = JSON.parse(messages[1]!.content) as Record<
          string,
          unknown
        >;
        return new UndiciResponse(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: "巫医全场插15个眼还打进输出前二，系统这波实在太针对。",
                },
              },
            ],
          }),
          { status: 200 },
        );
      }) as typeof UndiciFetch,
    },
  );
  assert.deepEqual(sentSupportBody?.thinking, { type: "enabled" });
  assert.equal(sentSupportBody?.max_tokens, 1536);
  assert.equal("temperature" in (sentSupportBody ?? {}), false);
  assert.equal(sentSupportPayload?.role, "support");
  assert.equal(sentSupportPayload?.roleLabel, "辅助位");
  assert.equal("towerDamage" in (sentSupportPayload ?? {}), false);
  assert.equal("goldPerMin" in (sentSupportPayload ?? {}), false);
  assert.equal(sentSupportPayload?.teamDamageRank, 2);
  assert.equal(sentSupportPayload?.heroHealing, 4200);

  const supportWin = baseDetails({
    heroId: 30,
    win: true,
    duration: 2400,
    kills: 2,
    deaths: 10,
    assists: 18,
    towerDamage: 400,
    goldPerMin: 340,
    lastHits: 40,
    teamDamageRank: 5,
    teamDeathRank: 1,
    teamNetWorthRank: 5,
    killParticipation: 0.65,
  });
  const supportWinProfile = extractCircleMatchProfile(
    "圈哥",
    supportWin,
    HERO_CONSTANTS,
  );
  assert.equal(supportWinProfile.role, "support");
  assert.equal(supportWinProfile.archetype, "win_normal");
  assert.ok(!supportWinProfile.tags.includes("队内阵亡第一"));
  assert.ok(!supportWinProfile.tags.includes("队内伤害垫底"));

  const coreWin = baseDetails({
    heroId: 36,
    win: true,
    kills: 10,
    deaths: 8,
    assists: 12,
    towerDamage: 9200,
    goldPerMin: 610,
    lastHits: 240,
    teamDamageRank: 1,
    teamDeathRank: 1,
    teamNetWorthRank: 1,
  });
  const coreWinProfile = extractCircleMatchProfile(
    "圈哥",
    coreWin,
    HERO_CONSTANTS,
  );
  assert.equal(coreWinProfile.role, "core");
  assert.ok(!coreWinProfile.tags.includes("队内阵亡第一"));
  assert.ok(coreWinProfile.tags.includes("推塔猛(9200塔伤)"));

  let sentCoreWinPayload: Record<string, unknown> | undefined;
  await generateCircleMatchComment(
    "圈哥",
    coreWin,
    HERO_CONSTANTS,
    {},
    {
      config: resolveMatchCommentLlmConfig({ DEEPSEEK_API_KEY: "test-key" }),
      fetchImpl: (async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as {
          messages: Array<{ content: string }>;
        };
        sentCoreWinPayload = JSON.parse(body.messages[1]!.content) as Record<
          string,
          unknown
        >;
        return new UndiciResponse(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: "瘟疫法师九千塔伤直接拆穿对面，圈黑今晚集体关机。",
                },
              },
            ],
          }),
          { status: 200 },
        );
      }) as typeof UndiciFetch,
    },
  );
  assert.equal("teamDeathRank" in (sentCoreWinPayload ?? {}), false);
  assert.equal(
    inferMatchRole(
      baseDetails({ heroId: 30, goldPerMin: 560, lastHits: 210, teamNetWorthRank: 2 }),
      HERO_CONSTANTS["30"],
    ),
    "core",
  );
});

test("supports disabling thinking via env and rejects condescending cliches", async () => {
  const disabledThinking = resolveMatchCommentLlmConfig({
    DEEPSEEK_API_KEY: "test-key",
    CIRCLE_MATCH_COMMENT_THINKING: "disabled",
  });
  assert.equal(disabledThinking.thinking, "disabled");

  let sentBody: Record<string, unknown> | undefined;
  await generateCircleMatchComment(
    "圈哥",
    baseDetails({ win: true }),
    HERO_CONSTANTS,
    {},
    {
      config: disabledThinking,
      fetchImpl: (async (_url, init) => {
        sentBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return new UndiciResponse(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: "圈哥这把瘟疫法师节奏拉满，圈黑连夜撤回一条锐评。",
                },
              },
            ],
          }),
          { status: 200 },
        );
      }) as typeof UndiciFetch,
    },
  );
  assert.deepEqual(sentBody?.thinking, { type: "disabled" });
  assert.equal(sentBody?.max_tokens, 80);
  assert.equal(sentBody?.temperature, 0.9);

  const condescendingOutputs = [
    "10杀2死还推了1万多塔伤，圈哥这把勉强算个正常人，居然没拖后腿。",
    "圈哥这主宰20614塔伤加631的GPM，总算没当团队拖油瓶了。",
    "赢了是赢了，但队内阵亡第一，圈哥这巫医赢得相当凑合。",
    "51分钟21杀还打了五万一伤害，圈哥这把主宰总算没白占着大哥位。",
    "44分钟3/10/19，圈哥这幽鬼是又当苦力又当突破口。",
    "47分钟14杀12死，圈哥的主宰属实是杀得热闹送得也勤快。",
  ];
  for (const output of condescendingOutputs) {
    assert.equal(
      normalizeAndValidateMatchComment(output, baseDetails({ win: true })),
      undefined,
      `expected rejection for condescending output: ${output}`,
    );
  }
});
