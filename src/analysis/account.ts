import { formatDate, formatDuration, formatPercent, formatUnixTime } from "../time.js";
import type {
  DataEnvelope,
  OpenDotaHeroConstant,
  OpenDotaHeroPerformance,
  OpenDotaPlayerResponse,
  OpenDotaRecentMatch,
  OpenDotaWinLoss,
} from "../dota/types.js";
import {
  renderCircleStandingAnalysis,
  type CircleStandingAnalysis,
} from "./circle-anchor.js";

const RANK_NAMES: Record<number, string> = {
  1: "先锋",
  2: "卫士",
  3: "十字军",
  4: "执政官",
  5: "传奇",
  6: "万古流芳",
  7: "超凡入圣",
  8: "冠绝一世",
};

const RANK_STARS = ["", "I", "II", "III", "IV", "V"];

export interface AccountAnalysisInput {
  accountId: number;
  steamId64: string;
  requestedLimit: number;
  player: DataEnvelope<OpenDotaPlayerResponse>;
  winLoss: DataEnvelope<OpenDotaWinLoss>;
  recent: DataEnvelope<OpenDotaRecentMatch[]>;
  heroPerformance: DataEnvelope<OpenDotaHeroPerformance[]>;
  heroConstants: DataEnvelope<Record<string, OpenDotaHeroConstant>>;
  circleStanding?: CircleStandingAnalysis;
}

export function renderAccountAnalysis(input: AccountAnalysisInput): string {
  const { player, winLoss, recent, heroPerformance, heroConstants } = input;
  const profile = player.value.profile;
  const name = safeText(profile?.personaname || profile?.name || "未知玩家");
  const recentMatches = [...recent.value]
    .sort((a, b) => b.start_time - a.start_time)
    .slice(0, input.requestedLimit);
  const heroMap = heroConstants.value;
  const wins = recentMatches.filter(isWin).length;
  const losses = recentMatches.length - wins;
  const totalKills = sum(recentMatches.map((match) => match.kills));
  const totalDeaths = sum(recentMatches.map((match) => match.deaths));
  const totalAssists = sum(recentMatches.map((match) => match.assists));
  const kda = totalDeaths === 0 ? totalKills + totalAssists : (totalKills + totalAssists) / totalDeaths;
  const avg = (selector: (match: OpenDotaRecentMatch) => number | null | undefined): number =>
    average(recentMatches.map(selector));

  const ranked = player.value.rank_tier;
  const rankText = ranked ? rankName(ranked) : "未公开或暂无段位";
  const mmrText =
    player.value.computed_mmr === null || player.value.computed_mmr === undefined
      ? "未知"
      : `约 ${Math.round(player.value.computed_mmr)}`;

  const topHeroes = [...heroPerformance.value]
    .sort((a, b) => b.games - a.games)
    .slice(0, 5)
    .map(
      (hero) =>
        `${heroName(heroMap, hero.hero_id)} ${hero.games}局 ${hero.win}/${hero.games}胜`,
    );

  const observations: string[] = [];
  if (recentMatches.length < 5) {
    observations.push("近期样本少于 5 局，趋势判断仅作参考。");
  }
  if (recentMatches.length > 0) {
    const winRate = (wins / recentMatches.length) * 100;
    if (winRate >= 60) {
      observations.push("近期胜率偏强，但仍需结合对手水平和样本量判断。");
    } else if (winRate <= 40) {
      observations.push("近期胜率偏低，建议重点查看英雄选择和参战表现。");
    }
    if (kda < 2.5) {
      observations.push("近期 KDA 偏低，可能需要减少无收益死亡。");
    }
    if (avg((match) => match.gold_per_min) > 0 && avg((match) => match.xp_per_min) > 0) {
      observations.push(
        `近期经济效率：GPM ${Math.round(avg((match) => match.gold_per_min))}，XPM ${Math.round(avg((match) => match.xp_per_min))}。`,
      );
    }
  } else {
    observations.push("暂无可用近期比赛，可能未公开比赛记录或 OpenDota 尚未入库。");
  }
  if (winLoss.value.win + winLoss.value.lose > 0) {
    const total = winLoss.value.win + winLoss.value.lose;
    observations.push(
      `公开历史总计 ${winLoss.value.win} 胜 ${winLoss.value.lose} 负，胜率 ${formatPercent((winLoss.value.win / total) * 100)}。`,
    );
  }

  const lastMatchTime = recentMatches[0]?.start_time;
  const sourceNote = renderSourceNote(player, recent);

  return [
    `## Dota 账号：${name}`,
    `Account ID：\`${input.accountId}\`  SteamID64：\`${input.steamId64}\``,
    `段位：${rankText}  MMR 估算：${mmrText}`,
    lastMatchTime ? `最近比赛：${formatUnixTime(lastMatchTime)}` : "最近比赛：暂无",
    "",
    `### 最近 ${recentMatches.length} 局`,
    `战绩：${wins} 胜 ${losses} 负，胜率 ${recentMatches.length ? formatPercent((wins / recentMatches.length) * 100) : "未知"}`,
    `平均 KDA：${formatNumber(kda, 2)}  GPM：${formatNumber(avg((match) => match.gold_per_min), 0)}  XPM：${formatNumber(avg((match) => match.xp_per_min), 0)}`,
    `平均英雄伤害：${formatNumber(avg((match) => match.hero_damage), 0)}  平均补刀：${formatNumber(avg((match) => match.last_hits), 1)}`,
    "",
    "### 英雄池",
    topHeroes.length > 0 ? topHeroes.join("\n") : "暂无可用的英雄统计。",
    "",
    ...(input.circleStanding
      ? [...renderCircleStandingAnalysis(input.circleStanding), ""]
      : [
          "### 判断",
          observations.map((item) => `- ${item}`).join("\n"),
        ]),
    "",
    `> ${sourceNote}`,
  ].join("\n");
}

export function rankName(rankTier: number): string {
  const tier = Math.floor(rankTier / 10);
  const star = rankTier % 10;
  const medal = RANK_NAMES[tier] ?? "未知段位";
  return `${medal}${RANK_STARS[star] ?? ""}`;
}

export function renderSourceNote(
  envelope: DataEnvelope<unknown>,
  recent?: DataEnvelope<unknown>,
): string {
  const latest = recent ?? envelope;
  const status = latest.stale ? "缓存数据，OpenDota 当前请求失败" : latest.cached ? "缓存命中" : "实时请求";
  return `数据来源 OpenDota · ${status} · 获取时间 ${formatDate(latest.fetchedAt)}`;
}

export function isWin(match: OpenDotaRecentMatch): boolean {
  return (match.player_slot < 128) === match.radiant_win;
}

export function safeText(value: string, maxLength = 80): string {
  return value
    .replace(/<@!?\d+>/g, "")
    .replace(/[<>`*_#[\]{}()]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLength) || "未知";
}

export function heroName(
  heroMap: Record<string, OpenDotaHeroConstant>,
  heroId: number,
): string {
  const hero = heroMap[String(heroId)];
  return safeText(hero?.localized_name || hero?.name || `英雄 ${heroId}`, 40);
}

export function formatNumber(value: number, digits: number): string {
  if (!Number.isFinite(value) || value <= 0) {
    return "未知";
  }
  return value.toFixed(digits);
}

function sum(values: Array<number | null | undefined>): number {
  return values.reduce<number>((total, value) => total + (value ?? 0), 0);
}

function average(values: Array<number | null | undefined>): number {
  const numbers = values.filter((value): value is number => typeof value === "number" && Number.isFinite(value));
  return numbers.length === 0 ? 0 : sum(numbers) / numbers.length;
}
