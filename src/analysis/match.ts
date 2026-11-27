import { formatDuration, formatUnixTime } from "../time.js";
import type {
  DataEnvelope,
  OpenDotaHeroConstant,
  OpenDotaMatchPlayer,
  OpenDotaMatchResponse,
} from "../dota/types.js";
import { formatNumber, heroName, renderSourceNote, safeText } from "./account.js";

export interface MatchAnalysisInput {
  match: DataEnvelope<OpenDotaMatchResponse>;
  heroConstants: DataEnvelope<Record<string, OpenDotaHeroConstant>>;
}

const GAME_MODES: Record<number, string> = {
  1: "全英雄选择",
  2: "队长模式",
  3: "随机征召",
  4: "单一征召",
  5: "全随机",
  11: "反队长模式",
  12: "队长征召",
  16: "技能征召",
  18: "全随机死亡竞赛",
  22: "全英雄选择（排位）",
  23: "Turbo",
};

const LOBBY_TYPES: Record<number, string> = {
  0: "普通",
  1: "练习",
  2: "教程",
  3: "合作社",
  4: "战队",
  5: "组队",
  6: "自定义",
  7: "排位",
};

const LANE_ROLES: Record<number, string> = {
  1: "优势路",
  2: "中路",
  3: "劣势路",
  4: "游走",
};

export function renderMatchAnalysis(input: MatchAnalysisInput): string {
  const match = input.match.value;
  const heroMap = input.heroConstants.value;
  const players = match.players ?? [];
  const parsed = Array.isArray(match.radiant_gold_adv) && match.radiant_gold_adv.length > 0;
  const radiantWin = Boolean(match.radiant_win);
  const winner = radiantWin ? "天辉" : "夜魇";

  const radiant = players.filter((player) => playerSide(player) === "radiant");
  const dire = players.filter((player) => playerSide(player) === "dire");
  const radiantKills = teamKills(radiant);
  const direKills = teamKills(dire);
  const topRadiant = topPlayers(radiant, heroMap);
  const topDire = topPlayers(dire, heroMap);
  const picks = renderPicks(match, heroMap);
  const advantage = parsed ? findMaxAdvantage(match.radiant_gold_adv ?? []) : undefined;
  const xpAdvantage = parsed ? findMaxAdvantage(match.radiant_xp_adv ?? []) : undefined;

  const lines = [
    `## 比赛 ${match.match_id}`,
    `${formatUnixTime(match.start_time)} · ${formatDuration(match.duration)} · ${gameMode(match.game_mode)} · ${lobbyType(match.lobby_type)}`,
    `结果：**${winner}胜利**`,
    `数据完整性：${parsed ? "已解析回放" : "基础比赛数据，尚无经济/经验时间线"}`,
    "",
    `### 团队数据`,
    `击杀：天辉 ${radiantKills} - 夜魇 ${direKills}`,
  ];

  if (advantage) {
    lines.push(
      `最大经济差：${advantage.value >= 0 ? "天辉" : "夜魇"}领先约 ${Math.abs(advantage.value).toLocaleString("zh-CN")}，约第 ${advantage.minute} 分钟。`,
    );
  }
  if (xpAdvantage) {
    lines.push(
      `最大经验差：${xpAdvantage.value >= 0 ? "天辉" : "夜魇"}领先约 ${Math.abs(xpAdvantage.value).toLocaleString("zh-CN")}，约第 ${xpAdvantage.minute} 分钟。`,
    );
  }

  lines.push("", "### 关键选手");
  lines.push(`天辉：${topRadiant || "暂无可用数据"}`);
  lines.push(`夜魇：${topDire || "暂无可用数据"}`);

  if (picks) {
    lines.push("", "### 阵容", picks);
  }

  if (!parsed) {
    lines.push("", `如需经济曲线、团战等高级数据，可发送：\`解析 ${match.match_id}\`。`);
  }

  lines.push("", `> ${renderSourceNote(input.match)}`);
  return lines.join("\n");
}

function playerSide(player: OpenDotaMatchPlayer): "radiant" | "dire" {
  return (player.isRadiant ?? player.player_slot < 128) ? "radiant" : "dire";
}

function teamKills(players: OpenDotaMatchPlayer[]): number {
  return players.reduce((total, player) => total + (player.kills ?? 0), 0);
}

function topPlayers(
  players: OpenDotaMatchPlayer[],
  heroMap: Record<string, OpenDotaHeroConstant>,
): string {
  return [...players]
    .sort((a, b) => (b.net_worth ?? 0) - (a.net_worth ?? 0))
    .slice(0, 3)
    .map((player) => {
      const name = safeText(player.personaname || player.name || `玩家 ${player.player_slot}`, 30);
      return `${name}（${heroName(heroMap, player.hero_id)}）${player.kills}/${player.deaths}/${player.assists}，NW ${formatNumber(player.net_worth ?? 0, 0)}，GPM ${formatNumber(player.gold_per_min ?? 0, 0)}`;
    })
    .join("\n");
}

function renderPicks(
  match: OpenDotaMatchResponse,
  heroMap: Record<string, OpenDotaHeroConstant>,
): string {
  const picks = (match.picks_bans ?? []).filter((item) => item.is_pick);
  if (picks.length === 0) {
    return "";
  }
  const radiant = picks.filter((item) => item.team === 0).map((item) => heroName(heroMap, item.hero_id));
  const dire = picks.filter((item) => item.team === 1).map((item) => heroName(heroMap, item.hero_id));
  return [
    `天辉：${radiant.join("、") || "未知"}`,
    `夜魇：${dire.join("、") || "未知"}`,
  ].join("\n");
}

function findMaxAdvantage(values: number[]): { value: number; minute: number } | undefined {
  let result: { value: number; minute: number } | undefined;
  values.forEach((value, minute) => {
    if (
      typeof value === "number" &&
      Number.isFinite(value) &&
      (!result || Math.abs(value) > Math.abs(result.value))
    ) {
      result = { value, minute };
    }
  });
  return result;
}

function gameMode(value: number): string {
  return GAME_MODES[value] ?? `模式 ${value}`;
}

function lobbyType(value: number): string {
  return LOBBY_TYPES[value] ?? `大厅 ${value}`;
}

export function laneRoleLabel(value: number | null | undefined): string {
  return value ? LANE_ROLES[value] ?? "未知" : "未知";
}
