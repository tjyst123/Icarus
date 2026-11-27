import { formatPercent } from "../time.js";
import type {
  DataEnvelope,
  OpenDotaHeroConstant,
  OpenDotaHeroPerformance,
  OpenDotaMatchSummary,
  OpenDotaPeerSummary,
  OpenDotaPlayerCounts,
  OpenDotaPlayerResponse,
  OpenDotaWinLoss,
} from "../dota/types.js";
import {
  formatNumber,
  heroName,
  isWin,
  rankName,
  renderSourceNote,
  safeText,
} from "./account.js";
import {
  renderCircleStandingAnalysis,
  type CircleStandingAnalysis,
} from "./circle-anchor.js";

export interface CareerAnalysisInput {
  accountId: number;
  player: DataEnvelope<OpenDotaPlayerResponse>;
  winLoss: DataEnvelope<OpenDotaWinLoss>;
  counts: DataEnvelope<OpenDotaPlayerCounts>;
  heroes: DataEnvelope<OpenDotaHeroPerformance[]>;
  matches: DataEnvelope<OpenDotaMatchSummary[]>;
  peers: DataEnvelope<OpenDotaPeerSummary[]>;
  heroConstants: DataEnvelope<Record<string, OpenDotaHeroConstant>>;
}

export interface CareerInsight {
  tone: "good" | "bad" | "info";
  text: string;
}

export interface CareerHero {
  id: number;
  name: string;
  games: number;
  wins: number;
  winRate: number;
  label: "强项" | "不错" | "一般" | "偏弱" | "短板" | "样本少";
}

export interface CareerPeriod {
  label: string;
  games: number;
  wins: number;
  winRate: number;
  kda?: number;
}

export interface CareerBracket extends CareerPeriod {
  bracket: number;
}

export interface CareerParty extends CareerPeriod {
  size: number;
}

export interface CareerPeer {
  accountId: number;
  name: string;
  games: number;
  wins: number;
  winRate: number;
  againstGames: number;
}

export interface CareerSnapshot {
  accountId: number;
  name: string;
  rank: string;
  rankTier: number;
  country: string;
  careerGames: number;
  careerWins: number;
  careerWinRate: number;
  rankedGames: number;
  rankedWins: number;
  normalGames: number;
  normalWins: number;
  peerCount: number;
  heroes: CareerHero[];
  yearly: CareerPeriod[];
  monthly: CareerPeriod[];
  brackets: CareerBracket[];
  parties: CareerParty[];
  peers: CareerPeer[];
  insights: CareerInsight[];
  warnings: string[];
  sourceNote: string;
}

export function analyzeCareer(input: CareerAnalysisInput): CareerSnapshot {
  const profile = input.player.value.profile;
  const careerWins = input.winLoss.value.win || 0;
  const careerLosses = input.winLoss.value.lose || 0;
  const heroGames = input.heroes.value.reduce((sum, hero) => sum + Math.max(0, hero.games), 0);
  const careerGames = careerWins + careerLosses || heroGames;
  const heroes = input.heroes.value
    .filter((hero) => hero.games > 0)
    .map((hero): CareerHero => {
      const winRate = percentage(hero.win, hero.games);
      return {
        id: hero.hero_id,
        name: heroName(input.heroConstants.value, hero.hero_id),
        games: hero.games,
        wins: hero.win,
        winRate,
        label: heroLabel(hero.games, winRate),
      };
    })
    .sort((a, b) => b.games - a.games)
    .slice(0, 20);

  const matches = [...input.matches.value].sort((a, b) => b.start_time - a.start_time);
  const yearly = aggregatePeriods(matches, (match) => String(new Date(match.start_time * 1000).getUTCFullYear()))
    .map((period) => ({ ...period, label: period.label }));
  const monthly = aggregatePeriods(matches, (match) => {
    const date = new Date(match.start_time * 1000);
    return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}`;
  });

  const bracketTotals = new Map<number, { games: number; wins: number }>();
  const partyTotals = new Map<number, { games: number; wins: number }>();
  for (const match of matches) {
    const won = isSummaryWin(match);
    if (match.average_rank) {
      addTotal(bracketTotals, Math.floor(match.average_rank / 10) * 10, won);
    }
    addTotal(partyTotals, match.party_size ?? 0, won);
  }

  const brackets = [...bracketTotals.entries()]
    .filter(([, value]) => value.games >= 5)
    .sort(([a], [b]) => a - b)
    .map(([bracket, value]): CareerBracket => ({
      bracket,
      label: `${bracket}–${bracket + 9}`,
      games: value.games,
      wins: value.wins,
      winRate: percentage(value.wins, value.games),
    }));

  const parties = [...partyTotals.entries()]
    .sort(([a], [b]) => a - b)
    .map(([size, value]): CareerParty => ({
      size,
      label: partyLabel(size),
      games: value.games,
      wins: value.wins,
      winRate: percentage(value.wins, value.games),
    }));

  const lobbyTypes = input.counts.value.lobby_type ?? {};
  const rankedGames = lobbyTypes["7"]?.games ?? 0;
  const rankedWins = lobbyTypes["7"]?.win ?? 0;
  const normalGames = lobbyTypes["0"]?.games ?? 0;
  const normalWins = lobbyTypes["0"]?.win ?? 0;
  const peers = [...input.peers.value]
    .filter((peer) => peer.with_games > 0)
    .sort((a, b) => b.with_games - a.with_games)
    .slice(0, 12)
    .map((peer): CareerPeer => ({
      accountId: peer.account_id,
      name: safeText(peer.personaname || "未知玩家", 28),
      games: peer.with_games,
      wins: peer.with_win,
      winRate: percentage(peer.with_win, peer.with_games),
      againstGames: peer.against_games ?? 0,
    }));

  const warnings: string[] = [];
  if (matches.length === 0) {
    warnings.push("OpenDota 未返回历史对局，时间线、分段和组排分析不可用。");
  } else if (matches.length < 50) {
    warnings.push(`历史样本只有 ${matches.length} 局，长期趋势仅作参考。`);
  }
  if (matches.length > 0 && brackets.length === 0) {
    warnings.push("历史对局缺少 average_rank，无法可靠分析分段适应。");
  }
  if (matches.length > 0 && parties.length === 0) {
    warnings.push("历史对局缺少 party_size，无法可靠分析组排习惯。");
  }

  const insights = buildInsights({
    heroes,
    brackets,
    parties,
    rankedGames,
    normalGames,
    monthly,
  });

  return {
    accountId: input.accountId,
    name: safeText(profile?.personaname || profile?.name || "未知玩家"),
    rank: input.player.value.rank_tier ? rankName(input.player.value.rank_tier) : "未定级",
    rankTier: input.player.value.rank_tier || 0,
    country: profile?.loccountrycode || "未知",
    careerGames,
    careerWins,
    careerWinRate: percentage(careerWins, careerGames),
    rankedGames,
    rankedWins,
    normalGames,
    normalWins,
    peerCount: input.peers.value.filter((peer) => peer.with_games > 0).length,
    heroes,
    yearly,
    monthly,
    brackets,
    parties,
    peers,
    insights,
    warnings,
    sourceNote: renderSourceNote(input.player, input.matches),
  };
}

export function renderCareerAnalysis(
  snapshot: CareerSnapshot,
  circleStanding?: CircleStandingAnalysis,
): string {
  const strong = snapshot.heroes.filter((hero) => hero.label === "强项").slice(0, 3);
  const weak = snapshot.heroes.filter((hero) => hero.label === "短板").slice(0, 3);
  return [
    `## Dota 生涯报告：${snapshot.name}`,
    `Account ID：\`${snapshot.accountId}\`  段位：${snapshot.rank}  地区：${snapshot.country}`,
    `公开生涯：${snapshot.careerGames} 局，${snapshot.careerWins} 胜，胜率 ${formatPercent(snapshot.careerWinRate)}`,
    `天梯 ${snapshot.rankedGames} 局 · 普通 ${snapshot.normalGames} 局 · 搭档 ${snapshot.peerCount} 人`,
    "",
    ...(circleStanding
      ? [...renderCircleStandingAnalysis(circleStanding), ""]
      : []),
    "### 关键发现",
    ...snapshot.insights.map((insight) => `- ${insight.text}`),
    "",
    "### 英雄池",
    ...snapshot.heroes.slice(0, 10).map(
      (hero) =>
        `- ${hero.name}：${hero.games} 局，${hero.wins} 胜，${formatPercent(hero.winRate)}（${hero.label}）`,
    ),
    "",
    "### 分段适应",
    ...(snapshot.brackets.length > 0
      ? snapshot.brackets.map(
          (item) =>
            `- 平均 ${item.label} 分段：${item.games} 局，胜率 ${formatPercent(item.winRate)}`,
        )
      : ["- 无足够样本。"]),
    "",
    "### 组排习惯",
    ...(snapshot.parties.length > 0
      ? snapshot.parties.map(
          (item) =>
            `- ${item.label}：${item.games} 局，胜率 ${formatPercent(item.winRate)}`,
        )
      : ["- 无足够样本。"]),
    "",
    "### 长期搭档",
    ...(snapshot.peers.length > 0
      ? snapshot.peers.slice(0, 8).map(
          (peer) =>
            `- ${peer.name}：同队 ${peer.games} 局，胜率 ${formatPercent(peer.winRate)}`,
        )
      : ["- 无可用搭档数据。"]),
    "",
    strong.length || weak.length
      ? `样本提示：强项和短板只统计至少 15 局的英雄；${strong.length ? `强项 ${strong.map((hero) => hero.name).join("、")}` : "暂无强项样本"}${weak.length ? `；短板 ${weak.map((hero) => hero.name).join("、")}` : ""}。`
      : "样本提示：暂无达到 15 局的英雄，无法稳定判断强项和短板。",
    `> ${snapshot.sourceNote}`,
  ].join("\n");
}

function buildInsights(input: {
  heroes: CareerHero[];
  brackets: CareerBracket[];
  parties: CareerParty[];
  rankedGames: number;
  normalGames: number;
  monthly: CareerPeriod[];
}): CareerInsight[] {
  const insights: CareerInsight[] = [];
  const rankedTotal = input.rankedGames + input.normalGames;
  if (rankedTotal > 0 && input.rankedGames / rankedTotal < 0.3) {
    insights.push({
      tone: "info",
      text: `天梯占公开对局的 ${formatPercent((input.rankedGames / rankedTotal) * 100)}，段位不能完全代表日常水平。`,
    });
  }

  const strong = input.heroes
    .filter((hero) => hero.games >= 15 && hero.winRate >= 55)
    .sort((a, b) => b.winRate - a.winRate || b.games - a.games)[0];
  if (strong) {
    insights.push({
      tone: "good",
      text: `高频高胜英雄：${strong.name}，${strong.games} 局胜率 ${formatPercent(strong.winRate)}。`,
    });
  }

  const weak = input.heroes
    .filter((hero) => hero.games >= 15 && hero.winRate < 45)
    .sort((a, b) => a.winRate - b.winRate || b.games - a.games)[0];
  if (weak) {
    insights.push({
      tone: "bad",
      text: `高频偏低英雄：${weak.name}，${weak.games} 局胜率 ${formatPercent(weak.winRate)}，适合复盘而不宜直接归因。`,
    });
  }

  const bracket = input.brackets
    .filter((item) => item.games >= 10)
    .sort((a, b) => b.winRate - a.winRate || b.games - a.games)[0];
  if (bracket) {
    insights.push({
      tone: "info",
      text: `平均 ${bracket.label} 分段样本最高：${bracket.games} 局，胜率 ${formatPercent(bracket.winRate)}。`,
    });
  }

  const solo = input.parties.find((item) => item.size === 1 || item.size === 0);
  const five = input.parties.find((item) => item.size === 5);
  if (solo && five && solo.games >= 20 && five.games >= 10) {
    const difference = five.winRate - solo.winRate;
    if (Math.abs(difference) > 8) {
      insights.push({
        tone: "info",
        text:
          difference > 0
            ? `五排胜率比单排高 ${difference.toFixed(1)} 个百分点，团队配合样本更好。`
            : `单排胜率比五排高 ${Math.abs(difference).toFixed(1)} 个百分点，开黑表现存在额外波动。`,
      });
    }
  }

  const recent = [...input.monthly].sort((a, b) => b.label.localeCompare(a.label))[0];
  if (recent && recent.games >= 10) {
    insights.push({
      tone: recent.winRate >= 55 ? "good" : recent.winRate < 45 ? "bad" : "info",
      text: `最近有数据月份 ${recent.label}：${recent.games} 局，胜率 ${formatPercent(recent.winRate)}。`,
    });
  }

  return insights.length > 0
    ? insights.slice(0, 5)
    : [{ tone: "info", text: "公开样本不足，暂不生成方向性结论。" }];
}

function aggregatePeriods(
  matches: OpenDotaMatchSummary[],
  periodOf: (match: OpenDotaMatchSummary) => string,
): CareerPeriod[] {
  const totals = new Map<string, { games: number; wins: number; kills: number; deaths: number; assists: number }>();
  for (const match of matches) {
    if (!match.start_time) {
      continue;
    }
    const key = periodOf(match);
    const value = totals.get(key) ?? { games: 0, wins: 0, kills: 0, deaths: 0, assists: 0 };
    value.games += 1;
    value.wins += isSummaryWin(match) ? 1 : 0;
    value.kills += match.kills || 0;
    value.deaths += match.deaths || 0;
    value.assists += match.assists || 0;
    totals.set(key, value);
  }
  return [...totals.entries()]
    .sort(([a], [b]) => b.localeCompare(a))
    .map(([label, value]) => ({
      label,
      games: value.games,
      wins: value.wins,
      winRate: percentage(value.wins, value.games),
      kda: value.deaths ? (value.kills + value.assists) / value.deaths : value.kills + value.assists,
    }));
}

function addTotal(
  totals: Map<number, { games: number; wins: number }>,
  key: number,
  won: boolean,
): void {
  const value = totals.get(key) ?? { games: 0, wins: 0 };
  value.games += 1;
  value.wins += won ? 1 : 0;
  totals.set(key, value);
}

function isSummaryWin(match: OpenDotaMatchSummary): boolean {
  return (match.player_slot < 128) === match.radiant_win;
}

function percentage(value: number, total: number): number {
  return total > 0 ? (value / total) * 100 : 0;
}

function heroLabel(games: number, winRate: number): CareerHero["label"] {
  if (games < 15) {
    return "样本少";
  }
  if (winRate >= 55) {
    return "强项";
  }
  if (winRate >= 50) {
    return "不错";
  }
  if (winRate >= 45) {
    return "偏弱";
  }
  return "短板";
}

function partyLabel(size: number): string {
  if (size <= 0) return "未标注";
  if (size === 1) return "单排";
  if (size === 2) return "双排";
  if (size === 3) return "三排";
  if (size === 4) return "四排";
  if (size === 5) return "五排";
  return `${size} 人组队`;
}
