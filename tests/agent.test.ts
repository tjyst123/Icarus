import assert from "node:assert/strict";
import test from "node:test";
import { DotaAgent } from "../src/agent.js";
import { parseCommand } from "../src/commands.js";
import { JsonLogger } from "../src/logger.js";
import type { AppConfig } from "../src/config.js";
import type {
  DataEnvelope,
  DotaDataSource,
  OpenDotaHeroConstant,
  OpenDotaMatchResponse,
  OpenDotaMatchSummary,
  OpenDotaPeerSummary,
  OpenDotaPlayerCounts,
  OpenDotaPlayerResponse,
  OpenDotaRecentMatch,
} from "../src/dota/types.js";

const config: AppConfig = {
  qq: {
    appId: "test",
    appSecret: "test",
    transport: "websocket",
    groupAllowlist: [],
    requireMention: true,
    markdownSupport: true,
  },
  openDota: {
    baseUrl: "https://api.opendota.com/api",
    apiKey: "",
    proxyUrl: "",
    proxyUsername: "",
    proxyPassword: "",
    timeoutMs: 1_000,
    maxRetries: 0,
    rateLimitPerMinute: 60,
    cache: {
      directory: "data/cache",
      playerTtlSeconds: 1,
      recentMatchesTtlSeconds: 1,
      matchTtlSeconds: 1,
      heroesTtlSeconds: 1,
    },
  },
  analysis: { recentMatchLimit: 20 },
  llm: {
    enabled: false,
    baseUrl: "",
    apiKey: "",
    model: "",
    thinking: "disabled",
    proxyUrl: "",
    timeoutMs: 1_000,
  },
  server: {
    logLevel: "error",
    logFile: "",
    healthFile: "data/health.json",
  },
};

const fetchedAt = new Date("2026-11-24T00:00:00.000Z");
const heroConstants: Record<string, OpenDotaHeroConstant> = {
  "1": { id: 1, name: "npc_dota_hero_antimage", localized_name: "敌法师" },
};

function envelope<T>(value: T): DataEnvelope<T> {
  return { value, fetchedAt, cached: false, stale: false };
}

class FakeData implements DotaDataSource {
  getPlayer(_accountId: number): Promise<DataEnvelope<OpenDotaPlayerResponse>> {
    return Promise.resolve(
      envelope({
        profile: { account_id: 70388657, personaname: "测试玩家" },
        rank_tier: 40,
        computed_mmr: 3000,
      }),
    );
  }

  getWinLoss(): Promise<DataEnvelope<{ win: number; lose: number }>> {
    return Promise.resolve(envelope({ win: 12, lose: 8 }));
  }

  getRecentMatches(
    _accountId: number,
    _limit: number,
  ): Promise<DataEnvelope<OpenDotaRecentMatch[]>> {
    return Promise.resolve(
      envelope([
        {
          match_id: 1,
          player_slot: 0,
          radiant_win: true,
          hero_id: 1,
          start_time: 1_795_445_614,
          duration: 1_600,
          game_mode: 22,
          lobby_type: 7,
          kills: 10,
          deaths: 2,
          assists: 8,
          xp_per_min: 700,
          gold_per_min: 600,
          hero_damage: 20_000,
          last_hits: 250,
        },
      ]),
    );
  }

  getPlayerHeroes(): Promise<DataEnvelope<Array<{ hero_id: number; games: number; win: number }>>> {
    return Promise.resolve(envelope([{ hero_id: 1, games: 8, win: 5 }]));
  }

  getPlayerCounts(): Promise<DataEnvelope<OpenDotaPlayerCounts>> {
    return Promise.resolve(
      envelope({
        lobby_type: {
          "7": { games: 12, win: 7 },
          "0": { games: 8, win: 5 },
        },
      }),
    );
  }

  getPlayerPeers(): Promise<DataEnvelope<OpenDotaPeerSummary[]>> {
    return Promise.resolve(
      envelope([
        {
          account_id: 2,
          personaname: "搭档",
          with_games: 8,
          with_win: 5,
          against_games: 1,
        },
      ]),
    );
  }

  getPlayerMatches(
    _accountId: number,
    _limit: number,
  ): Promise<DataEnvelope<OpenDotaMatchSummary[]>> {
    return Promise.resolve(
      envelope([
        {
          match_id: 1,
          player_slot: 0,
          radiant_win: true,
          hero_id: 1,
          start_time: 1_795_445_614,
          duration: 1_600,
          game_mode: 22,
          lobby_type: 7,
          kills: 10,
          deaths: 2,
          assists: 8,
          average_rank: 40,
          party_size: 2,
        },
      ]),
    );
  }

  getMatch(_matchId: number): Promise<DataEnvelope<OpenDotaMatchResponse>> {
    return Promise.resolve(
      envelope({
        match_id: 1,
        start_time: 1_795_445_614,
        duration: 1_600,
        radiant_win: true,
        game_mode: 22,
        lobby_type: 7,
        players: [],
        radiant_gold_adv: null,
      }),
    );
  }

  getHeroConstants(): Promise<DataEnvelope<Record<string, OpenDotaHeroConstant>>> {
    return Promise.resolve(envelope(heroConstants));
  }

  requestMatchParse(_matchId: number): Promise<string> {
    return Promise.resolve("job-1");
  }
}

test("executes account query without an LLM", async () => {
  const agent = new DotaAgent(config, new FakeData(), new JsonLogger("error"));
  const command = parseCommand("账号 70388657 5");
  const result = await agent.execute(command, "账号 70388657 5");
  assert.equal(result.query, true);
  assert.match(result.messages.join("\n"), /测试玩家/);
  assert.match(result.messages.join("\n"), /敌法师/);
  assert.match(result.messages.join("\n"), /数据来源 OpenDota/);
});

test("returns help without querying the data source", async () => {
  const agent = new DotaAgent(config, new FakeData(), new JsonLogger("error"));
  const result = await agent.execute(parseCommand("帮助"), "帮助");
  assert.equal(result.query, false);
  assert.match(result.messages[0] ?? "", /Dota 查询助手/);
});
