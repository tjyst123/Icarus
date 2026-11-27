import type { AppConfig } from "../config.js";
import { FileCache } from "../cache.js";
import type { JsonLogger } from "../logger.js";
import { OpenDotaHttp } from "./http.js";
import type {
  DataEnvelope,
  DotaDataSource,
  OpenDotaHeroConstant,
  OpenDotaHeroPerformance,
  OpenDotaMatchSummary,
  OpenDotaMatchResponse,
  OpenDotaPeerSummary,
  OpenDotaPlayerCounts,
  OpenDotaPlayerResponse,
  OpenDotaRecentMatch,
  OpenDotaWinLoss,
} from "./types.js";

const CHINESE_HERO_LIST_URL =
  "https://www.dota2.com/datafeed/herolist?language=schinese";

export class OpenDotaClient implements DotaDataSource {
  private readonly http: OpenDotaHttp;
  private readonly cache: FileCache;

  constructor(
    private readonly config: AppConfig,
    logger: JsonLogger,
  ) {
    this.http = new OpenDotaHttp(
      {
        baseUrl: config.openDota.baseUrl,
        apiKey: config.openDota.apiKey,
        proxyUrl: config.openDota.proxyUrl,
        proxyUsername: config.openDota.proxyUsername,
        proxyPassword: config.openDota.proxyPassword,
        timeoutMs: config.openDota.timeoutMs,
        maxRetries: config.openDota.maxRetries,
        rateLimitPerMinute: config.openDota.rateLimitPerMinute,
      },
      logger,
    );
    this.cache = new FileCache(config.openDota.cache.directory);
  }

  async initialize(): Promise<void> {
    await this.cache.initialize();
  }

  async close(): Promise<void> {
    await this.http.close();
  }

  getPlayer(accountId: number): Promise<DataEnvelope<OpenDotaPlayerResponse>> {
    return this.cached(
      `player:${accountId}`,
      `/players/${accountId}`,
      { language: "zh" },
      this.config.openDota.cache.playerTtlSeconds,
    );
  }

  getWinLoss(accountId: number): Promise<DataEnvelope<OpenDotaWinLoss>> {
    return this.cached(
      `wl:${accountId}`,
      `/players/${accountId}/wl`,
      {},
      this.config.openDota.cache.playerTtlSeconds,
    );
  }

  getRecentMatches(
    accountId: number,
    limit: number,
  ): Promise<DataEnvelope<OpenDotaRecentMatch[]>> {
    return this.cached<OpenDotaRecentMatch[]>(
      `recent:${accountId}`,
      `/players/${accountId}/recentMatches`,
      {},
      this.config.openDota.cache.recentMatchesTtlSeconds,
    ).then((envelope) => ({
      ...envelope,
      value: envelope.value.slice(0, limit),
    }));
  }

  getPlayerHeroes(
    accountId: number,
  ): Promise<DataEnvelope<OpenDotaHeroPerformance[]>> {
    return this.cached(
      `hero-performance:${accountId}`,
      `/players/${accountId}/heroes`,
      { limit: 100 },
      this.config.openDota.cache.playerTtlSeconds,
    );
  }

  getPlayerCounts(
    accountId: number,
  ): Promise<DataEnvelope<OpenDotaPlayerCounts>> {
    return this.cached(
      `player-counts:${accountId}`,
      `/players/${accountId}/counts`,
      {},
      this.config.openDota.cache.playerTtlSeconds,
    );
  }

  getPlayerPeers(
    accountId: number,
  ): Promise<DataEnvelope<OpenDotaPeerSummary[]>> {
    return this.cached(
      `player-peers:${accountId}`,
      `/players/${accountId}/peers`,
      {},
      this.config.openDota.cache.playerTtlSeconds,
    );
  }

  getPlayerMatches(
    accountId: number,
    limit: number,
  ): Promise<DataEnvelope<OpenDotaMatchSummary[]>> {
    return this.cached(
      `player-matches:${accountId}:${limit}`,
      `/players/${accountId}/matches`,
      { limit },
      this.config.openDota.cache.recentMatchesTtlSeconds,
    );
  }

  getMatch(matchId: number): Promise<DataEnvelope<OpenDotaMatchResponse>> {
    return this.cached(
      `match:${matchId}`,
      `/matches/${matchId}`,
      {},
      this.config.openDota.cache.matchTtlSeconds,
    );
  }

  getHeroConstants(): Promise<
    DataEnvelope<Record<string, OpenDotaHeroConstant>>
  > {
    return this.loadHeroConstants();
  }

  async requestMatchParse(matchId: number): Promise<string> {
    const response = await this.http.postJson<{
      job?: { jobId?: string };
      jobId?: string;
    }>(`/request/${matchId}`);
    return response.job?.jobId ?? response.jobId ?? "pending";
  }

  private async cached<T>(
    key: string,
    path: string,
    query: Record<string, string | number | boolean | undefined>,
    ttlSeconds: number,
    absoluteUrl = false,
  ): Promise<DataEnvelope<T>> {
    const fresh = await this.cache.getFresh<T>(key, ttlSeconds);
    if (fresh) {
      return {
        value: fresh.value,
        fetchedAt: fresh.storedAt,
        cached: true,
        stale: false,
      };
    }

    try {
      const value = absoluteUrl
        ? await this.http.getAbsoluteJson<T>(path, query)
        : await this.http.getJson<T>(path, query);
      await this.cache.set(key, value);
      return {
        value,
        fetchedAt: new Date(),
        cached: false,
        stale: false,
      };
    } catch (error) {
      const stale = await this.cache.getAny<T>(key);
      if (stale) {
        return {
          value: stale.value,
          fetchedAt: stale.storedAt,
          cached: true,
          stale: true,
        };
      }
      throw error;
    }
  }

  private async loadHeroConstants(): Promise<
    DataEnvelope<Record<string, OpenDotaHeroConstant>>
  > {
    const constants = await this.cached<Record<string, OpenDotaHeroConstant>>(
      "hero-constants",
      "/constants/heroes",
      {},
      this.config.openDota.cache.heroesTtlSeconds,
    );

    try {
      const localized = await this.cached<{
        result?: {
          data?: {
            heroes?: Array<{
              id: number;
              name?: string;
              name_loc?: string;
            }>;
          };
        };
      }>(
        "hero-names:schinese",
        CHINESE_HERO_LIST_URL,
        {},
        this.config.openDota.cache.heroesTtlSeconds,
        true,
      );
      const names = new Map(
        (localized.value.result?.data?.heroes ?? []).map((hero) => [
          hero.id,
          hero.name_loc || hero.name,
        ]),
      );
      const merged = Object.fromEntries(
        Object.entries(constants.value).map(([key, hero]) => [
          key,
          {
            ...hero,
            localized_name: names.get(hero.id) || hero.localized_name || hero.name,
          },
        ]),
      );
      return { ...constants, value: merged };
    } catch {
      return constants;
    }
  }
}
