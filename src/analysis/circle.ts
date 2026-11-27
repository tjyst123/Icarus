import type {
  DataEnvelope,
  OpenDotaHeroConstant,
  OpenDotaHeroPerformance,
  OpenDotaPeerSummary,
  OpenDotaPlayerResponse,
  OpenDotaWinLoss,
} from "../dota/types.js";
import { HERO_ROLES } from "../dota/hero-roles.js";
import { heroName, rankName, safeText } from "./account.js";
import {
  renderCircleStandingAnalysis,
  type CircleStandingAnalysis,
} from "./circle-anchor.js";

export interface CircleSettings {
  minGames: number;
  whiteLine: number;
  blackLine: number;
}

export interface CircleCandidateDetail {
  player: OpenDotaPlayerResponse;
  heroes: OpenDotaHeroPerformance[];
}

export interface PeerCircleInput {
  accountId: number;
  player: DataEnvelope<OpenDotaPlayerResponse>;
  winLoss: DataEnvelope<OpenDotaWinLoss>;
  heroes: DataEnvelope<OpenDotaHeroPerformance[]>;
  peers: DataEnvelope<OpenDotaPeerSummary[]>;
  details: ReadonlyMap<number, CircleCandidateDetail>;
  heroConstants: DataEnvelope<Record<string, OpenDotaHeroConstant>>;
  settings: CircleSettings;
  detailFailures: number;
}

export interface SharedHero {
  id: number;
  name: string;
  games: number;
}

export interface PeerCircleEntry {
  accountId: number;
  name: string;
  rank: string;
  games: number;
  wins: number;
  winRate: number;
  againstGames: number;
  basis: "team" | "team-low" | "hero";
  mainRole: string;
  conflict: "重度" | "中度" | "轻度" | "无" | "未知";
  similarity: number;
  blackScore: number;
  whiteScore: number;
  delta: number;
  verdict: "black" | "white" | "neutral" | "risk" | "potential";
  reason: string;
  sharedHeroes: SharedHero[];
}

export interface PeerCircleSnapshot {
  accountId: number;
  name: string;
  rank: string;
  targetWinRate: number;
  mainRole: string;
  peerCount: number;
  analyzed: number;
  minGames: number;
  whiteLine: number;
  blackLine: number;
  blackCount: number;
  whiteCount: number;
  riskCount: number;
  peers: PeerCircleEntry[];
  warnings: string[];
}

export function selectPeerCandidates(
  peers: OpenDotaPeerSummary[],
  targetWinRate: number,
  minGames: number,
  limit: number,
): OpenDotaPeerSummary[] {
  const eligible = peers
    .filter((peer) => peer.with_games > 0 && peer.account_id > 0)
    .map((peer) => ({
      peer,
      winRate: percentage(peer.with_win, peer.with_games),
      weight: Math.sqrt(Math.min(peer.with_games, 200) / 200),
    }));
  const primary = eligible.filter((item) => item.peer.with_games >= minGames);
  const secondary = eligible.filter((item) => item.peer.with_games < minGames);
  const negativePool = primary.length >= Math.min(limit, 4) ? primary : eligible;
  const negatives = negativePool
    .filter((item) => item.winRate < targetWinRate)
    .sort(
      (a, b) =>
        (targetWinRate - b.winRate) * b.weight -
          (targetWinRate - a.winRate) * a.weight ||
        b.peer.with_games - a.peer.with_games,
    );
  const positives = negativePool
    .filter((item) => item.winRate >= targetWinRate)
    .sort(
      (a, b) =>
        (b.winRate - targetWinRate) * b.weight -
          (a.winRate - targetWinRate) * a.weight ||
        b.peer.with_games - a.peer.with_games,
    );
  const negativeSlots = Math.max(1, limit - Math.min(2, Math.ceil(limit / 5)));
  const selected = [
    ...negatives.slice(0, negativeSlots),
    ...positives.slice(0, Math.max(0, limit - negativeSlots)),
  ].map((item) => item.peer);

  if (selected.length < limit) {
    const existing = new Set(selected.map((peer) => peer.account_id));
    const fill = [...primary, ...secondary]
      .filter((item) => !existing.has(item.peer.account_id))
      .sort((a, b) => b.peer.with_games - a.peer.with_games)
      .slice(0, limit - selected.length)
      .map((item) => item.peer);
    selected.push(...fill);
  }

  return selected;
}

export function analyzePeerCircle(input: PeerCircleInput): PeerCircleSnapshot {
  const profile = input.player.value.profile;
  const targetWins = input.winLoss.value.win || 0;
  const targetLosses = input.winLoss.value.lose || 0;
  const targetHeroGames = input.heroes.value.reduce((sum, hero) => sum + Math.max(0, hero.games), 0);
  const targetGames = targetWins + targetLosses || targetHeroGames;
  const targetWinRate = percentage(targetWins, targetGames);
  const targetRole = inferRoleProfile(input.heroes.value);
  const targetPool = corePool(input.heroes.value);
  const warnings: string[] = [];

  if (!targetRole.main) {
    warnings.push("目标账号缺少可识别的英雄位置数据，位置冲突判断可能不准确。");
  }
  if (input.detailFailures > 0) {
    warnings.push(`${input.detailFailures} 名搭档的详细资料拉取失败，已降级为胜率判断。`);
  }
  if (targetGames === 0) {
    warnings.push("目标账号没有可用的公开胜场数据，胜率对比可能不稳定。");
  }

  const peers = input.peers.value
    .filter((peer) => peer.with_games > 0 && peer.account_id > 0)
    .map((peer): PeerCircleEntry => {
      const winRate = percentage(peer.with_win, peer.with_games);
      const delta = winRate - targetWinRate;
      const detail = input.details.get(peer.account_id);
      const role = detail ? inferRoleProfile(detail.heroes) : { weights: new Map(), main: undefined };
      const conflict = detail
        ? conflictLevel(targetRole.main, role.main)
        : ("未知" as const);
      const similarity = detail
        ? similarityScore(targetPool, corePool(detail.heroes))
        : 0;
      const sharedHeroes = detail
        ? sharedHeroPool(targetPool, corePool(detail.heroes), input.heroConstants.value)
        : [];
      const basis =
        peer.with_games >= input.settings.minGames
          ? ("team" as const)
          : ("team" as const);
      const lowSample = peer.with_games < input.settings.minGames;
      const classified = classifyPeer({
        winRate,
        delta,
        games: peer.with_games,
        conflict,
        similarity,
        settings: input.settings,
        lowSample,
      });
      const volumeWeight = Math.sqrt(Math.min(peer.with_games, 200) / 200);
      const conflictBonus = { 重度: 12, 中度: 7, 轻度: 2, 无: 0, 未知: 0 }[conflict];
      const blackScore =
        delta < 0 ? -delta * volumeWeight * 2 + conflictBonus + Math.min(similarity * 0.2, 10) : 0;
      const whiteScore = delta > 0 ? delta * volumeWeight * 3 : 0;
      return {
        accountId: peer.account_id,
        name: safeText(peer.personaname || "未知玩家", 28),
        rank: detail?.player.rank_tier ? rankName(detail.player.rank_tier) : "未知",
        games: peer.with_games,
        wins: peer.with_win,
        winRate,
        againstGames: peer.against_games ?? 0,
        basis,
        mainRole: roleName(role.main),
        conflict,
        similarity,
        blackScore,
        whiteScore,
        delta,
        verdict: classified.verdict,
        reason: classified.reason,
        sharedHeroes,
      };
    })
    .sort(
      (a, b) =>
        Math.max(b.blackScore, b.whiteScore) - Math.max(a.blackScore, a.whiteScore) ||
        b.games - a.games,
    );

  return {
    accountId: input.accountId,
    name: safeText(profile?.personaname || profile?.name || "未知玩家"),
    rank: input.player.value.rank_tier ? rankName(input.player.value.rank_tier) : "未定级",
    targetWinRate,
    mainRole: roleName(targetRole.main),
    peerCount: peers.length,
    analyzed: input.details.size,
    minGames: input.settings.minGames,
    whiteLine: input.settings.whiteLine,
    blackLine: input.settings.blackLine,
    blackCount: peers.filter((peer) => peer.verdict === "black").length,
    whiteCount: peers.filter((peer) => peer.verdict === "white").length,
    riskCount: peers.filter((peer) => peer.verdict === "risk").length,
    peers,
    warnings,
  };
}

export function renderPeerCircleAnalysis(
  snapshot: PeerCircleSnapshot,
  circleStanding?: CircleStandingAnalysis,
): string {
  const black = snapshot.peers
    .filter((peer) => peer.verdict === "black")
    .sort((a, b) => b.blackScore - a.blackScore)
    .slice(0, 8);
  const white = snapshot.peers
    .filter((peer) => peer.verdict === "white")
    .sort((a, b) => b.whiteScore - a.whiteScore)
    .slice(0, 8);
  return [
    `## Dota 搭档数据：${snapshot.name}`,
    `Account ID：\`${snapshot.accountId}\`  段位：${snapshot.rank}  主位置：${snapshot.mainRole}`,
    `自身胜率 ${snapshot.targetWinRate.toFixed(1)}% · ${snapshot.peerCount} 名有组队记录的搭档 · 深挖 ${snapshot.analyzed} 人`,
    "",
    ...(circleStanding
      ? [...renderCircleStandingAnalysis(circleStanding), ""]
      : []),
    "### 低胜率搭档（圈黑）",
    ...(black.length
      ? black.map(
          (peer) =>
            `- ${peer.name}：${peer.games} 局 ${peer.winRate.toFixed(1)}%，${peer.conflict === "未知" ? "位置未知" : `位置${peer.conflict}冲突`}，${peer.reason}`,
        )
      : ["- 未达到低胜率阈值。"]) ,
    "",
    "### 高胜率搭档（圈白）",
    ...(white.length
      ? white.map(
          (peer) =>
            `- ${peer.name}：${peer.games} 局 ${peer.winRate.toFixed(1)}%，比自身 ${peer.delta >= 0 ? "+" : ""}${peer.delta.toFixed(1)} 个百分点`,
        )
      : ["- 未达到高胜率阈值。"]),
    "",
    "### 样本与口径",
    `- 默认只看同队至少 ${snapshot.minGames} 局的搭档作为主要判断；少于该场次会在详情中标注样本不足。`,
    `- 圈白阈值 ${snapshot.whiteLine}%，圈黑阈值 ${snapshot.blackLine}%；位置和英雄重合仅用于解释胜率，不代表个人能力结论。`,
    ...snapshot.warnings.map((warning) => `- ${warning}`),
    "- 本报告基于 OpenDota 公开组队统计。低胜率不等于队友故意表现差，历史数据也可能来自旧版本或旧阵容。",
  ].join("\n");
}

function classifyPeer(input: {
  winRate: number;
  delta: number;
  games: number;
  conflict: PeerCircleEntry["conflict"];
  similarity: number;
  settings: CircleSettings;
  lowSample: boolean;
}): { verdict: PeerCircleEntry["verdict"]; reason: string } {
  const heavy = input.conflict === "重度" || input.conflict === "中度";
  const highSimilarity = input.similarity >= 30;
  const prefix = input.lowSample ? `样本仅 ${input.games} 局，仅供参考；` : "";
  if (input.winRate >= input.settings.whiteLine) {
    return {
      verdict: "white",
      reason:
        heavy
          ? `${prefix}胜率高，但位置${input.conflict}冲突，属于能赢但存在结构隐患。`
          : `${prefix}胜率高于设定阈值，配合结果较好。`,
    };
  }
  if (input.winRate < input.settings.blackLine) {
    return {
      verdict: "black",
      reason:
        heavy && highSimilarity
          ? `${prefix}胜率低，且位置${input.conflict}冲突、英雄重合 ${input.similarity.toFixed(0)}，更像是阵容资源竞争。`
          : heavy
            ? `${prefix}胜率低，存在位置${input.conflict}冲突。`
            : `${prefix}胜率低，但位置和英雄池未显示结构性冲突，可能受节奏、沟通或状态影响。`,
    };
  }
  return {
    verdict: "neutral",
    reason: `${prefix}胜率接近自身水平，没有明显搭档效应。`,
  };
}

function inferRoleProfile(heroes: OpenDotaHeroPerformance[]): {
  weights: Map<number, number>;
  main: number | undefined;
} {
  const weights = new Map<number, number>();
  for (const hero of heroes) {
    const roles = HERO_ROLES[hero.hero_id];
    if (!roles?.length || hero.games <= 0) {
      continue;
    }
    weights.set(roles[0]!, (weights.get(roles[0]!) ?? 0) + hero.games);
    for (const role of roles.slice(1)) {
      weights.set(role, (weights.get(role) ?? 0) + hero.games * 0.4);
    }
  }
  let main: number | undefined;
  let best = -1;
  for (const [role, weight] of weights) {
    if (weight > best) {
      best = weight;
      main = role;
    }
  }
  return { weights, main };
}

function conflictLevel(
  target?: number,
  peer?: number,
): PeerCircleEntry["conflict"] {
  if (!target || !peer) {
    return "未知";
  }
  if (target === peer) {
    return "重度";
  }
  const targetCore = target <= 3;
  const peerCore = peer <= 3;
  if (targetCore && peerCore) {
    return "中度";
  }
  if (!targetCore && !peerCore) {
    return "轻度";
  }
  return "无";
}

function corePool(heroes: OpenDotaHeroPerformance[]): Map<number, number> {
  const sorted = heroes
    .filter((hero) => hero.games > 0)
    .sort((a, b) => b.games - a.games);
  const total = sorted.reduce((sum, hero) => sum + hero.games, 0);
  const pool = new Map<number, number>();
  let accumulated = 0;
  for (const hero of sorted) {
    pool.set(hero.hero_id, hero.games);
    accumulated += hero.games;
    if (total > 0 && accumulated / total >= 0.6 && pool.size >= 5) {
      break;
    }
  }
  return pool;
}

function similarityScore(
  target: Map<number, number>,
  peer: Map<number, number>,
): number {
  const shared = [...target.keys()].filter((heroId) => peer.has(heroId));
  const union = new Set([...target.keys(), ...peer.keys()]);
  const jaccard = union.size > 0 ? shared.length / union.size : 0;
  const targetGames = [...target.values()].reduce((sum, games) => sum + games, 0);
  const sharedGames = shared.reduce((sum, heroId) => sum + (target.get(heroId) ?? 0), 0);
  const overlap = targetGames > 0 ? sharedGames / targetGames : 0;
  return Math.min(100, (jaccard * 0.6 + overlap * 0.4) * 100);
}

function sharedHeroPool(
  target: Map<number, number>,
  peer: Map<number, number>,
  constants: Record<string, OpenDotaHeroConstant>,
): SharedHero[] {
  return [...target.keys()]
    .filter((heroId) => peer.has(heroId))
    .sort((a, b) => (target.get(b) ?? 0) - (target.get(a) ?? 0))
    .slice(0, 6)
    .map((heroId) => ({
      id: heroId,
      name: heroName(constants, heroId),
      games: target.get(heroId) ?? 0,
    }));
}

function roleName(role?: number): string {
  if (!role) return "未知";
  return { 1: "1号位", 2: "中单", 3: "3号位", 4: "4号位", 5: "5号位" }[role] ?? "未知";
}

function percentage(value: number, total: number): number {
  return total > 0 ? (value / total) * 100 : 0;
}
