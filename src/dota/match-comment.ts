import { fetch, ProxyAgent } from "undici";
import { heroName, safeText } from "../analysis/account.js";
import type { OpenDotaHeroConstant } from "./types.js";
import type {
  CircleMatchDetails,
  RecentMatchOutcome,
} from "./match-subscription.js";

export type MatchArchetype =
  | "win_streak_breaker_epic"
  | "win_streak_breaker"
  | "win_streak_godlike"
  | "win_streak_hot"
  | "win_streak"
  | "win_carry"
  | "win_carried"
  | "win_stomp"
  | "win_marathon"
  | "win_normal"
  | "loss_streak_breaker"
  | "loss_streak_abyss"
  | "loss_streak_tilt"
  | "loss_streak"
  | "loss_feed"
  | "loss_effort"
  | "loss_pacifist"
  | "loss_stomp"
  | "loss_marathon"
  | "loss_normal";

export type StreakTier = "none" | "mild" | "strong" | "epic";

export interface CircleMatchCommentContext {
  recentOutcomes?: readonly RecentMatchOutcome[] | undefined;
  recentComments?: readonly string[] | undefined;
}

export interface MatchStreakInfo {
  winStreak: number;
  lossStreak: number;
  brokeLossStreak: number;
  brokeWinStreak: number;
}

export interface CircleMatchProfile {
  name: string;
  hero: string;
  kda: string;
  kdaRatio: number;
  durationMinutes: number;
  archetype: MatchArchetype;
  streak: MatchStreakInfo;
  streakTier: StreakTier;
  intensityHint: string;
  tags: string[];
}

export interface MatchCommentLlmConfig {
  enabled: boolean;
  baseUrl: string;
  apiKey: string;
  model: string;
  timeoutMs: number;
  proxyUrl: string;
}

export interface GenerateCircleMatchCommentOptions {
  config?: MatchCommentLlmConfig;
  fetchImpl?: typeof fetch;
  logger?: {
    warn: (message: string, meta?: Record<string, unknown>) => void;
  };
}

export interface CircleMatchCommentResult {
  comment: string;
  source: "llm" | "fallback";
  archetype: MatchArchetype;
}

const DEFAULT_LLM_BASE_URL = "https://api.deepseek.com";
const DEFAULT_LLM_MODEL = "deepseek-flash";
const DEFAULT_LLM_TIMEOUT_MS = 4_000;
const NEAR_DUPLICATE_THRESHOLD = 0.6;
const RECENT_AVOID_LIMIT = 5;

const EMOJI_PATTERN = /\p{Extended_Pictographic}/u;

const BANNED_COMMENT_PATTERN =
  /JSON|候选|短评|点评|开派对|开大会|薛定谔|公共接口|熟悉失败流程|按需回看|显得不懂事|狠狠夸|继续加油|再接再厉/u;

const UNSAFE_COMMENT_PATTERN =
  /家人|父母|爹妈|外貌|长相|现实生活|去死|废物|傻逼|脑残|垃圾人/u;

const WIN_CONTRADICTION_BASE_PATTERN = /别难过|节哀|基地炸了/u;
const WIN_STREAK_BREAKER_PHRASE_PATTERN =
  /(?:终结|熬过|告别|顶着|走出)[^，。！？]{0,4}(?:连败|连跪)|(?:连败|连跪)(?:之后|一朝终结)/gu;
const WIN_LOSS_STREAK_CONTRADICTION_PATTERN = /连败了|连跪/u;
const LOSS_CONTRADICTION_PATTERN =
  /躺赢|赢麻了|恭喜[^，。！？]*赢|分到账|居然真赢了/u;

const SYSTEM_PROMPT = [
  "你是中文 Dota 2 QQ 群里的损友机器人，负责在圈哥每场战绩卡片末尾补一句短评。",
  "要求：",
  "1. 赢局：像勉强承认圈哥这把还行、或者调侃躺赢/膀胱局/连胜，略带阴阳怪气但真心给面子。",
  "2. 输局：表面安慰、顺手补刀，有梗像 Dota 老哥说话；尽力局骂系统/队友，送穿局调侃骗大招/护眼，0推塔调侃和平发育。",
  "3. 连胜或连败场次越多越罕见，语气和情绪必须按 streakTier 与 intensityHint 明显逐级升级：mild 轻松调侃，strong 明显惊叹或急着劝停，epic（如 8 连胜/8 连败以上或终结超长连败）拉满震撼、封神或悲壮拉警报的情绪。",
  "4. 严格只输出 1 句中文，15 到 36 个字，不加引号、标签、emoji、换行或解释。",
  "5. 只能引用用户 JSON 里给出的英雄、KDA、时长、连胜连败、伤害/塔伤/排名等真实数据，严禁编造装备、分路、具体团战过程或现实信息。",
  "6. 严禁AI翻译腔和套话（如“显得不懂事”“熟悉失败流程”“按需回看”“狠狠夸”“继续加油”），严禁人身/外貌/家人攻击。",
  "风格示例：",
  "- 这把瘟疫法师打得不像圈哥本人，建议查下是不是代练登错号了。",
  "- 躺赢也是实力，这把建议给四个队友一人磕一个。",
  "- 10连胜？！今天这号是TI冠军登的吧，快给圈哥磕一个！",
  "- 已经10连跪了，真不黑了，现在只剩心疼，快去睡觉吧！",
  "- 建筑伤害为0，圈哥这把对防御塔充满了人文关怀。",
].join("\n");

export function computeMatchStreak(
  recentOutcomes: readonly RecentMatchOutcome[] | undefined,
  current: Pick<CircleMatchDetails, "matchId" | "win" | "endedAt">,
): MatchStreakInfo {
  const prior = (recentOutcomes ?? [])
    .filter(
      (entry) =>
        entry.matchId !== current.matchId && entry.endedAt <= current.endedAt,
    )
    .sort((left, right) => right.endedAt - left.endedAt);

  let priorWinStreak = 0;
  let priorLossStreak = 0;
  for (const entry of prior) {
    if (entry.win) {
      if (priorLossStreak > 0) break;
      priorWinStreak += 1;
    } else {
      if (priorWinStreak > 0) break;
      priorLossStreak += 1;
    }
  }

  if (current.win) {
    return {
      winStreak: 1 + priorWinStreak,
      lossStreak: 0,
      brokeLossStreak: priorLossStreak >= 3 ? priorLossStreak : 0,
      brokeWinStreak: 0,
    };
  }
  return {
    winStreak: 0,
    lossStreak: 1 + priorLossStreak,
    brokeLossStreak: 0,
    brokeWinStreak: priorWinStreak >= 3 ? priorWinStreak : 0,
  };
}

export function extractCircleMatchProfile(
  displayName: string,
  details: CircleMatchDetails,
  constants: Record<string, OpenDotaHeroConstant>,
  context: CircleMatchCommentContext = {},
): CircleMatchProfile {
  const name = safeText(displayName || "圈哥", 20);
  const hero = heroName(constants, details.heroId);
  const kda = `${details.kills}/${details.deaths}/${details.assists}`;
  const kdaRatio =
    (details.kills + details.assists) / Math.max(1, details.deaths);
  const durationMinutes = Math.max(1, Math.round(details.duration / 60));
  const streak = computeMatchStreak(context.recentOutcomes, details);
  const archetype = classifyMatchArchetype(
    details,
    kdaRatio,
    streak,
  );
  const { tier: streakTier, hint: intensityHint } = resolveStreakIntensity(
    details,
    streak,
  );
  const tags = collectMatchTags(
    details,
    kdaRatio,
    durationMinutes,
    streak,
  );

  return {
    name,
    hero,
    kda,
    kdaRatio: Number(kdaRatio.toFixed(2)),
    durationMinutes,
    archetype,
    streak,
    streakTier,
    intensityHint,
    tags,
  };
}

function resolveStreakIntensity(
  details: CircleMatchDetails,
  streak: MatchStreakInfo,
): { tier: StreakTier; hint: string } {
  if (details.win) {
    if (streak.brokeLossStreak >= 5) {
      return {
        tier: "epic",
        hint: "终结漫长连败，情绪拉满：喜大普奔、放烟花、总算活过来了",
      };
    }
    if (streak.brokeLossStreak >= 3) {
      return {
        tier: "mild",
        hint: "止血首胜，轻松调侃松一口气",
      };
    }
    if (streak.winStreak >= 8) {
      return {
        tier: "epic",
        hint: "史诗级连胜奇观，情绪拉满：震惊、怀疑TI冠军代打、封神、让圈黑原地写检讨",
      };
    }
    if (streak.winStreak >= 5) {
      return {
        tier: "strong",
        hint: "大波连胜气势很猛，情绪明显升级：惊叹、调侃查后台外挂、圈黑集体装死",
      };
    }
    if (streak.winStreak >= 3) {
      return {
        tier: "mild",
        hint: "小连胜起势，轻松阴阳式夸夸",
      };
    }
    return { tier: "none", hint: "单局常规损友式阴阳短评" };
  }

  if (streak.brokeWinStreak >= 8) {
    return {
      tier: "epic",
      hint: "史诗连胜终于终结，震撼调侃神也会流血、圈黑憋惨了终于能开口",
    };
  }
  if (streak.brokeWinStreak >= 5) {
    return {
      tier: "strong",
      hint: "大波连胜被断，调侃欢迎重返人间、系统强行出手",
    };
  }
  if (streak.lossStreak >= 8) {
    return {
      tier: "epic",
      hint: "史诗级连败惨案，情绪拉满：从阴阳升级到震惊拉警报、反常心疼、求快停手睡觉或找V社索赔",
    };
  }
  if (streak.lossStreak >= 5) {
    return {
      tier: "strong",
      hint: "严重连败上头期，情绪明显加重：血压报警、劝立刻关机洗手、调侃给对面做慈善",
    };
  }
  if (streak.lossStreak >= 3) {
    return {
      tier: "mild",
      hint: "小连败，轻松调侃加嘴硬安慰",
    };
  }
  return { tier: "none", hint: "单局常规损友式阴阳短评" };
}

function classifyMatchArchetype(
  details: CircleMatchDetails,
  kdaRatio: number,
  streak: MatchStreakInfo,
): MatchArchetype {
  if (details.win) {
    if (streak.brokeLossStreak >= 5) {
      return "win_streak_breaker_epic";
    }
    if (streak.brokeLossStreak >= 3) {
      return "win_streak_breaker";
    }
    if (streak.winStreak >= 8) {
      return "win_streak_godlike";
    }
    if (streak.winStreak >= 5) {
      return "win_streak_hot";
    }
    if (streak.winStreak >= 3) {
      return "win_streak";
    }
    if (
      (kdaRatio >= 5 && details.kills >= 8) ||
      (kdaRatio >= 4 && details.teamDamageRank === 1) ||
      (details.kills >= 12 && details.deaths <= 4)
    ) {
      return "win_carry";
    }
    if (
      (details.deaths >= 10 && kdaRatio < 2) ||
      kdaRatio < 1.5 ||
      (details.teamDamageRank === 5 &&
        details.kills <= 2 &&
        details.assists <= 8) ||
      (details.kills + details.assists <= 3 && details.duration >= 1200)
    ) {
      return "win_carried";
    }
    if (details.duration <= 1500) {
      return "win_stomp";
    }
    if (details.duration >= 3300) {
      return "win_marathon";
    }
    return "win_normal";
  }

  if (streak.brokeWinStreak >= 5) {
    return "loss_streak_breaker";
  }
  if (streak.lossStreak >= 8) {
    return "loss_streak_abyss";
  }
  if (streak.lossStreak >= 5) {
    return "loss_streak_tilt";
  }
  if (streak.lossStreak >= 3) {
    return "loss_streak";
  }
  if (
    (details.deaths >= 10 && kdaRatio < 2.2) ||
    details.deaths >= 13 ||
    (kdaRatio < 1.0 && details.deaths >= 6) ||
    (details.teamDeathRank === 1 && details.deaths >= 9 && kdaRatio < 2.5)
  ) {
    return "loss_feed";
  }
  if (
    (kdaRatio >= 3.5 && details.kills + details.assists >= 10) ||
    (details.teamDamageRank === 1 && kdaRatio >= 2.2) ||
    (details.kills >= 10 && kdaRatio >= 2.5)
  ) {
    return "loss_effort";
  }
  if (
    details.towerDamage !== undefined &&
    details.towerDamage <= 100 &&
    ((details.goldPerMin !== undefined && details.goldPerMin >= 450) ||
      (details.lastHits !== undefined && details.lastHits >= 150))
  ) {
    return "loss_pacifist";
  }
  if (details.duration <= 1500) {
    return "loss_stomp";
  }
  if (details.duration >= 3300) {
    return "loss_marathon";
  }
  return "loss_normal";
}

function collectMatchTags(
  details: CircleMatchDetails,
  kdaRatio: number,
  durationMinutes: number,
  streak: MatchStreakInfo,
): string[] {
  const tags: string[] = [];
  if (streak.brokeLossStreak >= 3) {
    tags.push(`终结${streak.brokeLossStreak}连败`);
  }
  if (streak.brokeWinStreak >= 5) {
    tags.push(`终结${streak.brokeWinStreak}连胜`);
  }
  if (streak.winStreak >= 8) {
    tags.push(`史诗${streak.winStreak}连胜`);
  } else if (streak.winStreak >= 3) {
    tags.push(`${streak.winStreak}连胜`);
  }
  if (streak.lossStreak >= 8) {
    tags.push(`史诗${streak.lossStreak}连败`);
  } else if (streak.lossStreak >= 3) {
    tags.push(`${streak.lossStreak}连败`);
  }
  if (details.teamDamageRank === 1) {
    tags.push("队内伤害第一");
  } else if (details.teamDamageRank === 5) {
    tags.push("队内伤害垫底");
  }
  if (details.teamDeathRank === 1 && details.deaths >= 6) {
    tags.push("队内阵亡第一");
  }
  if (details.deaths >= 10) {
    tags.push(`阵亡${details.deaths}次`);
  }
  if (details.towerDamage === 0) {
    tags.push("建筑伤害为0");
  } else if (details.towerDamage !== undefined && details.towerDamage <= 100) {
    tags.push(`塔伤仅${details.towerDamage}`);
  }
  if (details.duration >= 3300) {
    tags.push(`膀胱局(${durationMinutes}分钟)`);
  } else if (details.duration <= 1500) {
    tags.push(`速通局(${durationMinutes}分钟)`);
  }
  if (details.killParticipation !== undefined && details.killParticipation >= 0.75) {
    tags.push(`高参战(${Math.round(details.killParticipation * 100)}%)`);
  }
  if (kdaRatio >= 5) {
    tags.push("超高KDA");
  }
  return tags;
}

export function buildCircleMatchCommentCandidates(
  profile: CircleMatchProfile,
  details: CircleMatchDetails,
): string[] {
  const { name, hero, kda, durationMinutes: mins, streak } = profile;
  const { winStreak, lossStreak, brokeLossStreak, brokeWinStreak } = streak;

  switch (profile.archetype) {
    case "win_carry":
      return [
        `这把${hero}打得不像${name}本人，建议查下是不是代练登错号了。`,
        `${name}${kda}把对面打服了，今天的圈黑可以先提前下班。`,
        `${hero}这数据快截屏留念，下次这种局不知道要等到哪个版本。`,
        `${kda}乱杀，${name}这把把圈黑的嘴直接缝上了。`,
        `这把${hero}确实有东西，差点以为进错直播间了。`,
      ];
    case "win_carried":
      return [
        "躺赢也是实力，这把建议给四个队友一人磕一个。",
        `赢了！虽然${hero}主要负责在泉水喊666，但分到账就行。`,
        `队友负重前行，${name}优雅上分，这把赢麻了。`,
        `${kda}也能恰烂分，${name}这运气不去买彩票可惜了。`,
        `过程别问，问就是${name}帮队友吸收了全部压力。`,
      ];
    case "win_stomp":
      return [
        `${mins}分钟打卡下班，${name}甚至没给对面留翻盘的机会。`,
        `不到半小时就拆完了，${name}今天是赶着下播还是手热了？`,
        `对面基地还没捂热就没了，${hero}这把属于降维打击。`,
        `${mins}分钟速通，这把赢快得圈黑都来不及组织语言。`,
        "赢得太痛快了，建议对面直接举报系统匹配机制。",
      ];
    case "win_marathon":
      return [
        `硬打成${mins}分钟膀胱局还赢了，${name}靠的是把对面熬困的战术。`,
        `打满${mins}分钟拿下，分不多，但对面心理阴影拉满了。`,
        `熬了${mins}分钟终于拆完，这把赢在${name}肾好。`,
        `史诗级膀胱局胜利，建议${name}先去喝口水再开下一把。`,
        `苦战${mins}分钟笑到最后，对面这会儿应该已经卸载了。`,
      ];
    case "win_streak":
      return [
        `${winStreak}连胜了？再赢下去圈黑群都要原地解散了。`,
        `${name}豪取${winStreak}连胜，今天谁也别想黑这把${hero}。`,
        `已经${winStreak}连胜，建议立刻收手，把好手感留到明天吹。`,
        `${winStreak}连胜到手，圈白今天过年，圈黑集体失语。`,
        `连赢${winStreak}把，${name}今天是不是偷偷换了新鼠标？`,
      ];
    case "win_streak_hot":
      return [
        `${winStreak}连胜了？！建议严查${name}电脑后台，这绝对不是本人。`,
        `豪取${winStreak}连胜，今天的圈黑群已经全员装死不敢冒泡了。`,
        `连赢${winStreak}把，${name}这手热得发烫，系统都拦不住了。`,
        `${winStreak}连胜达成！这把${hero}打完，圈白直接提前过年。`,
        `居然连赢${winStreak}场，${name}今天是不是请了职业哥代打？`,
      ];
    case "win_streak_godlike":
      return [
        `${winStreak}连胜？！今天这号是TI冠军登的吧，快给${name}磕一个！`,
        `已经${winStreak}连胜了，这已经不是状态好，是Dota界未解之谜！`,
        `${winStreak}连胜封神！群里所有圈黑立刻原地立正写检讨！`,
        `离谱到家的${winStreak}连胜，建议立刻截图刻碑，以后吹一辈子！`,
        `连赢${winStreak}把简直不讲道理，${name}今晚就是天梯活阎王！`,
      ];
    case "win_streak_breaker":
      return [
        `终于止血了！再输下去我都快没词安慰${name}了。`,
        `终结${brokeLossStreak}连败，这把${hero}救了群友的血压。`,
        `${brokeLossStreak}连败之后总算赢了，不容易，建议放串电子鞭炮。`,
        `可算赢了一把，${name}证明了系统没有完全拉黑这个号。`,
        `熬过${brokeLossStreak}连败迎来首胜，今天可以体面下线了。`,
      ];
    case "win_streak_breaker_epic":
      return [
        `终结${brokeLossStreak}连败！群里过年了，快放烟花，${name}总算活过来了！`,
        `熬过${brokeLossStreak}连败终于赢了，这把${hero}含金量堪比TI决赛！`,
        `${brokeLossStreak}连败之后总算见绿，${name}差点把群友都熬抑郁了！`,
        `泪目！顶着${brokeLossStreak}连败压力拿下首胜，今晚可以昂首关机了！`,
        `整整${brokeLossStreak}连败一朝终结，建议${name}立刻截图供起来！`,
      ];
    case "win_normal":
      return [
        `居然真赢了，${hero}这把属于是给圈白发了回年终奖。`,
        `这把没整活就拿下了，${name}正常玩的时候还真像高手。`,
        `${hero}稳稳拿下，虽然不够华丽，但加分它不嫌丑。`,
        "这把赢得挺体面，圈黑翻完战绩只能默默关掉页面。",
        `恭喜${name}上分，今天总算不用在群里找战犯了。`,
      ];
    case "loss_effort":
      return [
        `战犯肯定不是${name}，但分照扣不误，这就是Dota的福报。`,
        "数据赢了，基地炸了，这叫精神胜利法。",
        `${kda}都带不动，不怪${name}，这把确实是四个队友在演。`,
        `${name}尽力了，输在系统匹配机制，建议立刻再开一把检验。`,
        `这把${hero}能打成这样还输，属于是系统强行发连败指标。`,
      ];
    case "loss_feed":
      return [
        `别难过，死${details.deaths}次主要是帮队友把对面大招都骗完了。`,
        "没事，黑白屏幕看久了保护视力，下把一定C。",
        "这把主打一个重在参与，输赢交给天意，人头交给对面。",
        `${kda}的${hero}，问题不大，至少给对面五个人都带来了快乐。`,
        `阵亡${details.deaths}次属于高强度实战演练，下把对面肯定摸不着你。`,
      ];
    case "loss_pacifist":
      return [
        `${details.towerDamage === 0 ? "建筑伤害为0" : `塔伤只有${details.towerDamage}`}，${name}这把对防御塔充满了人文关怀。`,
        `刷得挺欢，塔没咋摸，${name}这把主打一个环保型Dota。`,
        `没事，打架和推塔太粗鲁了，${hero}还是更适合和平发育。`,
        "这把野怪清得明明白白，就是对面防御塔稍微有点孤单。",
        "别气，经济刷出来就是自己的，基地炸了算队友的。",
      ];
    case "loss_stomp":
      return [
        `${mins}分钟就结束了，往好处想，省电省时间，一点不折磨。`,
        `速通失败也是一种效率，${name}这把主打一个绝不加班。`,
        "不到半小时就解脱了，比打一小时再输强多了，赚。",
        `${mins}分钟光速下一把，连热身都不算，完全没伤元气。`,
        "这把输得干脆利落，省下来的时间刚好够开下一把翻本。",
      ];
    case "loss_marathon":
      return [
        `打了${mins}分钟结果基地炸了，没事，至少把今天耐力刷满了。`,
        `熬了${mins}分钟还是没顶住，${name}别气，对面赢得也不体面。`,
        `苦战${mins}分钟遗憾落败，这把扣的不是分，是阳寿。`,
        `${mins}分钟膀胱局惜败，建议${name}先歇五分钟平复血压。`,
        "打了一个钟头才输，说明对面也没多强，下把必赢回来。",
      ];
    case "loss_streak":
      return [
        `已经${lossStreak}连败了，说明系统正在给你攒连胜大礼包，信我。`,
        `连跪${lossStreak}把别慌，黎明前最黑，再开一把说不定触底反弹。`,
        `${lossStreak}连败只是技术性回调，${name}马上就要迎来V型反转。`,
        `连输${lossStreak}把了，往好处想，分掉得越低下一把越好打。`,
        `${lossStreak}连跪达成，建议洗把脸换个英雄，玄学该发力了。`,
      ];
    case "loss_streak_tilt":
      return [
        `已经${lossStreak}连败了，别硬撑了${name}，再打下去屏幕都要拍碎了。`,
        `连跪${lossStreak}把，现在不是打Dota，是在给对面疯狂做慈善。`,
        `${lossStreak}连败报警！建议立刻关机洗冷水脸，今晚系统冲你来的。`,
        `连输${lossStreak}把了，真别上头了，先歇半小时把晦气散一散。`,
        `惨遭${lossStreak}连跪，这已经不是手感问题，是今晚宜躺平忌排位。`,
      ];
    case "loss_streak_abyss":
      return [
        `${lossStreak}连败？！${name}这是拿命测天梯底线吗，求你快停手！`,
        `已经${lossStreak}连跪了，真不黑了，现在只剩心疼，快去睡觉吧！`,
        `${lossStreak}连败史诗奇观达成，建议直接发邮件找V社申请赔偿！`,
        `连输${lossStreak}把还能接着排，${name}这心态不拿世界冠军可惜了！`,
        `整整${lossStreak}连跪，系统已经把你当终极耐压测试员了，快跑！`,
      ];
    case "loss_streak_breaker":
      return [
        `${brokeWinStreak}连胜终于断了，欢迎${name}重返人间，圈黑总算能喘气了。`,
        `终结${brokeWinStreak}连胜！别难过，神也会流血，你已经超额完成指标了。`,
        `连赢${brokeWinStreak}把终于输了一把，系统实在看不下去强行出手了。`,
        `${brokeWinStreak}连胜止步于此，没事，这波攒下的家底够吹三天了。`,
        `好家伙，${brokeWinStreak}连胜居然被断了，圈黑憋了一晚上终于等到机会。`,
      ];
    case "loss_normal":
      return [
        "输一把无伤大雅，权当给下把连胜做铺垫了。",
        `没事，${hero}这把属于正常波动，不算犯罪，最多算没C起来。`,
        `分没了可以再打，但${name}这把的节目效果已经拉满。`,
        "胜败乃兵家常事，只是圈黑群今晚又要加餐了。",
        "这把就当给系统交保护费，下把匹配肯定给安排大腿。",
      ];
  }
}

export function buildCircleMatchComment(
  displayName: string,
  details: CircleMatchDetails,
  constants: Record<string, OpenDotaHeroConstant>,
  context: CircleMatchCommentContext = {},
): string {
  const profile = extractCircleMatchProfile(
    displayName,
    details,
    constants,
    context,
  );
  const candidates = buildCircleMatchCommentCandidates(profile, details);
  const recent = (context.recentComments ?? []).slice(0, RECENT_AVOID_LIMIT);
  const fresh = candidates.filter(
    (candidate) =>
      !recent.includes(candidate) &&
      maxBigramSimilarity(candidate, recent) < NEAR_DUPLICATE_THRESHOLD,
  );
  const pool = fresh.length > 0 ? fresh : candidates;
  return pool[details.matchId % pool.length]!;
}

export function normalizeAndValidateMatchComment(
  raw: string,
  details: CircleMatchDetails,
  recentComments: readonly string[] = [],
): string | undefined {
  let text = String(raw)
    .trim()
    .replace(/^```(?:json|text|markdown)?\s*/i, "")
    .replace(/\s*```$/, "")
    .trim();

  text = text
    .replace(
      /^(?:【(?:短评|点评|夸夸|安慰|锐评)】\s*|(?:短评|点评|夸夸|安慰|锐评|评论)[：:]\s*)+/u,
      "",
    )
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^["'“「]([\s\S]*)["'”」]$/u, "$1")
    .trim();

  const compactLength = Array.from(text.replace(/\s/g, "")).length;
  if (compactLength < 10 || compactLength > 45) {
    return undefined;
  }
  if (EMOJI_PATTERN.test(text)) {
    return undefined;
  }
  if (BANNED_COMMENT_PATTERN.test(text) || UNSAFE_COMMENT_PATTERN.test(text)) {
    return undefined;
  }
  if (details.win && hasWinContradiction(text)) {
    return undefined;
  }
  if (!details.win && LOSS_CONTRADICTION_PATTERN.test(text)) {
    return undefined;
  }

  const recentSlice = recentComments.slice(0, RECENT_AVOID_LIMIT);
  if (
    recentSlice.includes(text) ||
    maxBigramSimilarity(text, recentSlice) >= NEAR_DUPLICATE_THRESHOLD
  ) {
    return undefined;
  }

  return text;
}

export function resolveMatchCommentLlmConfig(
  env: Record<string, string | undefined> = process.env,
): MatchCommentLlmConfig {
  const toggle = env.CIRCLE_MATCH_LLM_COMMENT?.trim().toLowerCase();
  const enabled = toggle !== "0" && toggle !== "false";
  const baseUrl = (
    env.CIRCLE_MATCH_COMMENT_BASE_URL ||
    env.DOTA_CLASSIFIER_BASE_URL ||
    DEFAULT_LLM_BASE_URL
  )
    .trim()
    .replace(/\/+$/, "");
  const model = (
    env.CIRCLE_MATCH_COMMENT_MODEL ||
    env.DOTA_CLASSIFIER_MODEL ||
    DEFAULT_LLM_MODEL
  ).trim();
  const apiKey = env.DEEPSEEK_API_KEY?.trim() || "";
  const rawTimeout = Number(env.CIRCLE_MATCH_COMMENT_TIMEOUT_MS);
  const timeoutMs = Number.isInteger(rawTimeout)
    ? Math.min(15_000, Math.max(1_000, rawTimeout))
    : DEFAULT_LLM_TIMEOUT_MS;
  const proxyUrl = env.CIRCLE_MATCH_COMMENT_PROXY_URL?.trim() || "";

  return {
    enabled,
    baseUrl,
    apiKey,
    model,
    timeoutMs,
    proxyUrl,
  };
}

export async function generateCircleMatchComment(
  displayName: string,
  details: CircleMatchDetails,
  constants: Record<string, OpenDotaHeroConstant>,
  context: CircleMatchCommentContext = {},
  options: GenerateCircleMatchCommentOptions = {},
): Promise<CircleMatchCommentResult> {
  const profile = extractCircleMatchProfile(
    displayName,
    details,
    constants,
    context,
  );
  const fallback = buildCircleMatchComment(
    displayName,
    details,
    constants,
    context,
  );
  const config = options.config ?? resolveMatchCommentLlmConfig();
  if (!config.enabled || !config.apiKey || !config.baseUrl || !config.model) {
    return {
      comment: fallback,
      source: "fallback",
      archetype: profile.archetype,
    };
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  const dispatcher = config.proxyUrl
    ? new ProxyAgent({ uri: config.proxyUrl })
    : undefined;
  const recentAvoid = (context.recentComments ?? []).slice(0, RECENT_AVOID_LIMIT);

  try {
    const response = await fetchImpl(`${config.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${config.apiKey}`,
      },
      body: JSON.stringify({
        model: config.model,
        thinking: { type: "disabled" },
        temperature: 0.9,
        max_tokens: 80,
        messages: [
          { role: "system", content: SYSTEM_PROMPT },
          {
            role: "user",
            content: JSON.stringify({
              name: profile.name,
              result: details.win ? "胜" : "负",
              hero: profile.hero,
              kda: profile.kda,
              kills: details.kills,
              deaths: details.deaths,
              assists: details.assists,
              durationMinutes: profile.durationMinutes,
              archetype: profile.archetype,
              streakTier: profile.streakTier,
              intensityHint: profile.intensityHint,
              tags: profile.tags,
              ...(details.heroDamage !== undefined
                ? { heroDamage: details.heroDamage }
                : {}),
              ...(details.towerDamage !== undefined
                ? { towerDamage: details.towerDamage }
                : {}),
              ...(details.goldPerMin !== undefined
                ? { goldPerMin: details.goldPerMin }
                : {}),
              ...(details.teamDamageRank !== undefined
                ? { teamDamageRank: details.teamDamageRank }
                : {}),
              ...(details.teamDeathRank !== undefined
                ? { teamDeathRank: details.teamDeathRank }
                : {}),
              ...(profile.streak.winStreak >= 2
                ? { winStreak: profile.streak.winStreak }
                : {}),
              ...(profile.streak.lossStreak >= 2
                ? { lossStreak: profile.streak.lossStreak }
                : {}),
              ...(profile.streak.brokeLossStreak >= 3
                ? { brokeLossStreak: profile.streak.brokeLossStreak }
                : {}),
              ...(profile.streak.brokeWinStreak >= 5
                ? { brokeWinStreak: profile.streak.brokeWinStreak }
                : {}),
              ...(recentAvoid.length > 0 ? { avoidRecent: recentAvoid } : {}),
            }),
          },
        ],
      }),
      ...(dispatcher ? { dispatcher } : {}),
      signal: AbortSignal.timeout(config.timeoutMs),
    });

    if (!response.ok) {
      options.logger?.warn("circle match comment LLM returned non-OK", {
        status: response.status,
      });
      return {
        comment: fallback,
        source: "fallback",
        archetype: profile.archetype,
      };
    }

    const body = (await response.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const rawContent = body?.choices?.[0]?.message?.content ?? "";
    const validated = normalizeAndValidateMatchComment(
      rawContent,
      details,
      recentAvoid,
    );
    if (!validated) {
      options.logger?.warn("circle match comment LLM output rejected", {
        archetype: profile.archetype,
      });
      return {
        comment: fallback,
        source: "fallback",
        archetype: profile.archetype,
      };
    }

    return {
      comment: validated,
      source: "llm",
      archetype: profile.archetype,
    };
  } catch (error) {
    options.logger?.warn("circle match comment LLM failed; using fallback", {
      error: error instanceof Error ? error.message : String(error),
    });
    return {
      comment: fallback,
      source: "fallback",
      archetype: profile.archetype,
    };
  } finally {
    await dispatcher?.close();
  }
}

function hasWinContradiction(text: string): boolean {
  if (WIN_CONTRADICTION_BASE_PATTERN.test(text)) {
    return true;
  }
  const withoutBreaker = text.replace(WIN_STREAK_BREAKER_PHRASE_PATTERN, "");
  return WIN_LOSS_STREAK_CONTRADICTION_PATTERN.test(withoutBreaker);
}

function canonicalKey(text: string): string {
  return text
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, "")
    .trim();
}

function bigrams(text: string): Set<string> {
  const chars = Array.from(canonicalKey(text));
  const result = new Set<string>();
  if (chars.length <= 1) {
    if (chars[0]) result.add(chars[0]);
    return result;
  }
  for (let index = 0; index < chars.length - 1; index += 1) {
    result.add(`${chars[index]}${chars[index + 1]}`);
  }
  return result;
}

function bigramSimilarity(left: string, right: string): number {
  const a = bigrams(left);
  const b = bigrams(right);
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  for (const gram of a) {
    if (b.has(gram)) intersection += 1;
  }
  return intersection / (a.size + b.size - intersection);
}

function maxBigramSimilarity(
  text: string,
  recentComments: readonly string[],
): number {
  let highest = 0;
  for (const entry of recentComments) {
    const similarity = bigramSimilarity(text, entry);
    if (similarity > highest) highest = similarity;
  }
  return highest;
}
