import type {
  DataEnvelope,
  OpenDotaPeerSummary,
  OpenDotaRecentMatch,
  OpenDotaWinLoss,
} from "../dota/types.js";

export const DEFAULT_CIRCLE_ANCHOR_ACCOUNT_ID = 185012790;
export const CIRCLE_WHITE_LINE = 55;
export const CIRCLE_BLACK_LINE = 45;
export const CIRCLE_MIN_SAMPLE_GAMES = 10;

export type CircleVerdict =
  | "anchor"
  | "white"
  | "black"
  | "neutral"
  | "unknown";

export interface RecentPerformance {
  games: number;
  wins: number;
  losses: number;
  winRate: number;
  kda: number;
  gpm: number;
  xpm: number;
  lastHits: number;
  heroDamage: number;
}

export interface GlobalPerformance {
  games: number;
  wins: number;
  losses: number;
  winRate: number;
}

export interface CircleStandingAnalysis {
  targetAccountId: number;
  anchorAccountId: number;
  verdict: CircleVerdict;
  label: string;
  withGames: number;
  withWins: number;
  withWinRate: number;
  lowSample: boolean;
  relationText: string;
  circleReview: string;
  recent: RecentPerformance;
  global: GlobalPerformance;
  recentReview: string;
  globalReview: string;
  warnings: string[];
}

export interface CircleStandingInput {
  targetAccountId: number;
  anchorAccountId: number;
  anchorPeers?: DataEnvelope<OpenDotaPeerSummary[]>;
  recent: DataEnvelope<OpenDotaRecentMatch[]>;
  winLoss: DataEnvelope<OpenDotaWinLoss>;
}

export function analyzeCircleStanding(
  input: CircleStandingInput,
): CircleStandingAnalysis {
  const recent = summarizeRecent(input.recent.value);
  const global = summarizeGlobal(input.winLoss.value, recent.games);
  const peer =
    input.targetAccountId === input.anchorAccountId
      ? undefined
      : input.anchorPeers?.value.find(
          (candidate) => candidate.account_id === input.targetAccountId,
        );
  const withGames = peer?.with_games ?? 0;
  const withWins = peer?.with_win ?? 0;
  const withWinRate = percentage(withWins, withGames);
  const lowSample =
    withGames > 0 && withGames < CIRCLE_MIN_SAMPLE_GAMES;
  const verdict = classifyVerdict(
    input.targetAccountId,
    input.anchorAccountId,
    withGames,
    withWinRate,
  );
  const label = verdictLabel(verdict);
  const warnings: string[] = [];

  if (verdict === "unknown" && input.targetAccountId !== input.anchorAccountId) {
    warnings.push(
      input.anchorPeers
        ? `OpenDota 没有返回该账号与圈哥 ${input.anchorAccountId} 的同队记录，不能判定圈白或圈黑。`
        : `圈哥 ${input.anchorAccountId} 的搭档数据获取失败，暂时不能判定圈白或圈黑。`,
    );
  }
  if (lowSample) {
    warnings.push(
      `与圈哥只有 ${withGames} 局同队样本，身份判断仅作参考。`,
    );
  }
  if (recent.games < 5) {
    warnings.push("近期样本少于 5 局，最近表现评价仅作参考。");
  }
  if (global.games === 0) {
    warnings.push("缺少公开胜负统计，无法评价全局表现。");
  }

  const relationText =
    verdict === "anchor"
      ? `目标账号就是圈哥本人（${input.anchorAccountId}）。`
      : withGames > 0
        ? `与圈哥 ${input.anchorAccountId} 同队 ${withGames} 局，${withWins} 胜，胜率 ${formatPercent(withWinRate)}；圈白线 ${CIRCLE_WHITE_LINE}%，圈黑线 ${CIRCLE_BLACK_LINE}%。`
        : `与圈哥 ${input.anchorAccountId} 没有可用的同队记录。`;

  return {
    targetAccountId: input.targetAccountId,
    anchorAccountId: input.anchorAccountId,
    verdict,
    label,
    withGames,
    withWins,
    withWinRate,
    lowSample,
    relationText,
    circleReview: reviewCircle(
      verdict,
      withGames,
      withWins,
      withWinRate,
      input.anchorAccountId,
      input.targetAccountId,
    ),
    recent,
    global,
    recentReview: reviewRecent(recent, input.targetAccountId),
    globalReview: reviewGlobal(global, input.targetAccountId),
    warnings,
  };
}

export function renderCircleStandingAnalysis(
  analysis: CircleStandingAnalysis,
): string[] {
  return [
    `**${analysis.label}**`,
    "### 锐评",
    analysis.circleReview,
    ...analysis.warnings.map((warning) => `- ${warning}`),
    "",
    "### 最近表现",
    analysis.recentReview,
    "",
    "### 全局表现",
    analysis.globalReview,
  ];
}

function classifyVerdict(
  targetAccountId: number,
  anchorAccountId: number,
  withGames: number,
  withWinRate: number,
): CircleVerdict {
  if (targetAccountId === anchorAccountId) {
    return "anchor";
  }
  if (withGames <= 0) {
    return "unknown";
  }
  if (withWinRate >= CIRCLE_WHITE_LINE) {
    return "white";
  }
  if (withWinRate < CIRCLE_BLACK_LINE) {
    return "black";
  }
  return "neutral";
}

function summarizeRecent(matches: OpenDotaRecentMatch[]): RecentPerformance {
  const recent = [...matches].sort((a, b) => b.start_time - a.start_time);
  const wins = recent.filter(isWin).length;
  const kills = sum(recent.map((match) => match.kills));
  const deaths = sum(recent.map((match) => match.deaths));
  const assists = sum(recent.map((match) => match.assists));
  return {
    games: recent.length,
    wins,
    losses: recent.length - wins,
    winRate: percentage(wins, recent.length),
    kda: deaths === 0 ? kills + assists : (kills + assists) / deaths,
    gpm: average(recent.map((match) => match.gold_per_min)),
    xpm: average(recent.map((match) => match.xp_per_min)),
    lastHits: average(recent.map((match) => match.last_hits)),
    heroDamage: average(recent.map((match) => match.hero_damage)),
  };
}

function summarizeGlobal(
  winLoss: OpenDotaWinLoss,
  fallbackGames: number,
): GlobalPerformance {
  const wins = Math.max(0, winLoss.win || 0);
  const losses = Math.max(0, winLoss.lose || 0);
  const games = wins + losses || fallbackGames;
  return {
    games,
    wins,
    losses,
    winRate: percentage(wins, games),
  };
}

function reviewCircle(
  verdict: CircleVerdict,
  withGames: number,
  withWins: number,
  withWinRate: number,
  anchorAccountId: number,
  accountId: number,
): string {
  if (verdict === "white") {
    const record = `跟圈哥同队 ${withGames} 局，${withWins} 胜，胜率 ${formatPercent(withWinRate)}。圈白。`;
    if (withWinRate >= 75) {
      return pick(accountId, [
        `${record}这个数字不是“还凑合”，是圈哥上分直通车，含金量拉满。`,
        `${record}已经不是互相拖飞机的级别了，属于组排增益开到最大。`,
      ]);
    }
    return `${record}能过线就已经不是拖后腿，至少属于稳定的组排增益，继续这么打就行。`;
  }
  if (verdict === "black") {
    const record = `跟圈哥同队 ${withGames} 局，${withWins} 胜，胜率 ${formatPercent(withWinRate)}。圈黑。`;
    if (withWinRate < 30) {
      return pick(accountId, [
        `${record}不是发挥起伏，是稳定触发失败条件；自己打和跟圈哥打像两套系统。`,
        `${record}这已经不是磨合期，属于熟人局一开就直接隐身。`,
      ]);
    }
    return `${record}没到彻底送穿，但跟圈哥一起明显入不敷出，配合这块得返厂检修。`;
  }
  if (verdict === "neutral") {
    return `跟圈哥同队 ${withGames} 局，${withWins} 胜，胜率 ${formatPercent(withWinRate)}。不白不黑，赢输像开盲盒，既没把人抬起来，也没把人按下去。`;
  }
  if (verdict === "anchor") {
    return `目标账号就是圈哥本人（${anchorAccountId}）。不给自己发白黑牌，这份同队统计就是其他人的标尺。`;
  }
  return `和圈哥没有可用的同队记录，先判“无法判断”。没样本就不开庭，省得又扣错帽子。`;
}

function reviewRecent(
  recent: RecentPerformance,
  accountId: number,
): string {
  if (recent.games === 0) {
    return "最近一场公开比赛都没抓到，状态没法开庭，先不硬评。";
  }
  const record = `最近 ${recent.games} 局 ${recent.wins} 胜 ${recent.losses} 负（${formatPercent(recent.winRate)}）`;
  const stats = `KDA ${recent.kda.toFixed(2)}，GPM ${Math.round(recent.gpm)}，XPM ${Math.round(recent.xpm)}`;
  if (recent.winRate >= 60) {
    return pick(accountId, [
      `${record}，${stats}。状态确实在线，不是靠队友发工资的数据。`,
      `${record}，${stats}。最近能上分，${recent.kda >= 3 ? "KDA也没拖后腿" : "KDA虽然一般，但赢就是赢"}。`,
    ]);
  }
  if (recent.winRate >= 45) {
    return pick(accountId, [
      `${record}，${stats}。五五开，属于系统发保底，亮点不够，但也没资格判死刑。`,
      `${record}，${stats}。不上不下，纯正常波动，暂时别急着封神也别急着埋。`,
    ]);
  }
  return pick(accountId, [
    `${record}，${stats}。胜率不到四成，先别怪版本和队友，自己的节奏得先救回来。`,
    `${record}，${stats}。最近这战绩有点抽象，少打两把“尽力局”，比说手感不好管用。`,
  ]);
}

function reviewGlobal(
  global: GlobalPerformance,
  accountId: number,
): string {
  if (global.games === 0) {
    return "公开总胜负一条没有，全局成色没法看，先不下结论。";
  }
  const stats = `全局 ${global.games} 局，${global.wins} 胜 ${global.losses} 负，胜率 ${formatPercent(global.winRate)}`;
  if (global.winRate >= 55) {
    return pick(accountId, [
      `${stats}。长期正收益，不是最近几把天胡烧出来的。`,
      `${stats}。总战绩确实有东西，这个胜率不是靠嘴硬撑的。`,
    ]);
  }
  if (global.winRate >= 45) {
    return pick(accountId, [
      `${stats}。标准的“能玩，但先别到处收徒”区间。`,
      `${stats}。五五开，稳定得像系统保底，想出师还得再攒点硬货。`,
    ]);
  }
  return pick(accountId, [
    `${stats}。总体负收益，嘴上可以不服，数据已经把椅子搬好了。`,
    `${stats}。长期胜率没过四成半，别急着挑队友，先把能赢的局处理明白。`,
  ]);
}

function pick(accountId: number, options: string[]): string {
  return options[Math.abs(accountId) % options.length]!;
}

function verdictLabel(verdict: CircleVerdict): string {
  return {
    anchor: "圈哥本人",
    white: "圈白",
    black: "圈黑",
    neutral: "中立",
    unknown: "无法判断",
  }[verdict];
}

function isWin(match: OpenDotaRecentMatch): boolean {
  return match.player_slot < 128 === match.radiant_win;
}

function sum(values: Array<number | null | undefined>): number {
  return values.reduce<number>(
    (total, value) => total + (value ?? 0),
    0,
  );
}

function average(values: Array<number | null | undefined>): number {
  const numbers = values.filter(
    (value): value is number =>
      typeof value === "number" && Number.isFinite(value),
  );
  return numbers.length === 0
    ? 0
    : sum(numbers) / numbers.length;
}

function percentage(value: number, total: number): number {
  return total > 0 ? (value / total) * 100 : 0;
}

function formatPercent(value: number): string {
  return `${value.toFixed(1)}%`;
}
