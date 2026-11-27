import type { ParsedCommand } from "./commands.js";
import { HELP_TEXT } from "./commands.js";
import type { DotaDataSource, DataEnvelope } from "./dota/types.js";
import { OpenDotaError } from "./dota/http.js";
import { InputError } from "./dota/ids.js";
import type { AppConfig } from "./config.js";
import type { JsonLogger } from "./logger.js";
import type { NarrativeEnhancer } from "./analysis/llm.js";
import { renderAccountAnalysis } from "./analysis/account.js";
import { renderMatchAnalysis } from "./analysis/match.js";

export interface AgentResponse {
  messages: string[];
  query: boolean;
}

export class DotaAgent {
  constructor(
    private readonly config: AppConfig,
    private readonly data: DotaDataSource,
    private readonly logger: JsonLogger,
    private readonly enhancer?: NarrativeEnhancer,
  ) {}

  async execute(command: ParsedCommand, question: string): Promise<AgentResponse> {
    switch (command.kind) {
      case "help":
        return { messages: [HELP_TEXT], query: false };
      case "error":
        return { messages: [command.message], query: false };
      case "account":
        return {
          messages: await this.account(command, question),
          query: true,
        };
      case "match":
        return {
          messages: await this.match(command.matchId, question),
          query: true,
        };
      case "parse":
        return {
          messages: await this.parse(command.matchId),
          query: true,
        };
    }
  }

  acknowledgement(command: ParsedCommand): string | undefined {
    if (command.kind === "account") {
      return `收到，正在查询账号 ${command.accountId}…`;
    }
    if (command.kind === "match") {
      return `收到，正在查询比赛 ${command.matchId}…`;
    }
    if (command.kind === "parse") {
      return `收到，正在提交比赛 ${command.matchId} 的解析请求…`;
    }
    return undefined;
  }

  private async account(
    command: Extract<ParsedCommand, { kind: "account" }>,
    question: string,
  ): Promise<string[]> {
    const [player, winLoss, recent, heroPerformance, heroConstants] = await Promise.all([
      this.data.getPlayer(command.accountId),
      this.data.getWinLoss(command.accountId),
      this.data.getRecentMatches(command.accountId, command.limit),
      this.data.getPlayerHeroes(command.accountId),
      this.data.getHeroConstants(),
    ]);

    const local = renderAccountAnalysis({
      accountId: command.accountId,
      steamId64: command.steamId64,
      requestedLimit: command.limit,
      player,
      winLoss,
      recent,
      heroPerformance,
      heroConstants,
    });
    const facts = JSON.stringify(
      {
        accountId: command.accountId,
        steamId64: command.steamId64,
        player: player.value,
        winLoss: winLoss.value,
        recent: recent.value.slice(0, command.limit),
        heroPerformance: heroPerformance.value.slice(0, 10),
        fetchedAt: recent.fetchedAt.toISOString(),
        cached: recent.cached,
        stale: recent.stale,
      },
      null,
      2,
    );
    const text = await this.enhancer?.enhance(question, facts, local);
    return this.ensureSource(text ?? local, recent);
  }

  private async match(
    matchId: number,
    question: string,
  ): Promise<string[]> {
    const [match, heroConstants] = await Promise.all([
      this.data.getMatch(matchId),
      this.data.getHeroConstants(),
    ]);
    const local = renderMatchAnalysis({ match, heroConstants });
    const facts = JSON.stringify(
      {
        match: match.value,
        fetchedAt: match.fetchedAt.toISOString(),
        cached: match.cached,
        stale: match.stale,
      },
      null,
      2,
    );
    const text = await this.enhancer?.enhance(question, facts, local);
    return this.ensureSource(text ?? local, match);
  }

  private async parse(matchId: number): Promise<string[]> {
    const jobId = await this.data.requestMatchParse(matchId);
    return [
      `已提交比赛 ${matchId} 的回放解析请求。\n任务：\`${jobId}\`\n解析需要一段时间，请稍后重新发送“比赛 ${matchId}”查看结果。`,
    ];
  }

  private ensureSource(text: string, envelope: DataEnvelope<unknown>): string[] {
    const normalized = text.trim();
    if (!normalized) {
      return ["没有可返回的数据。"];
    }
    const withSource = normalized.includes("数据来源 OpenDota")
      ? normalized
      : `${normalized}\n\n> 数据来源 OpenDota · 获取时间 ${envelope.fetchedAt.toISOString()}`;
    return withSource.length > 2_800 ? withSource.match(/[\s\S]{1,2800}/g) ?? [withSource] : [withSource];
  }
}

export function userFacingError(error: unknown): string {
  if (error instanceof InputError) {
    return error.message;
  }
  if (error instanceof OpenDotaError) {
    if (error.status === 404) {
      return "没有查询到对应数据。请确认 ID 正确，或该比赛/账号是否公开。";
    }
    if (error.status === 429) {
      return "数据服务请求过于频繁，请稍后再试。";
    }
    return error.message.includes("超时")
      ? "数据服务响应超时，请稍后再试。"
      : "数据服务暂时不可用，请稍后再试。";
  }
  return "处理查询时发生异常，请稍后再试。";
}
