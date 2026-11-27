import {
  QQBot,
  accessPolicy,
  contentSanitizer,
  errorHandler,
  mentionGate,
  messageFilter,
  rateLimiter,
} from "@tencent-connect/qqbot-nodejs";
import type { AppConfig } from "./config.js";
import type { JsonLogger } from "./logger.js";
import { parseCommand } from "./commands.js";
import { DotaAgent, userFacingError } from "./agent.js";
import type { HealthState } from "./health.js";

export interface QqBotRuntime {
  bot: QQBot;
}

export function createQqBot(
  config: AppConfig,
  agent: DotaAgent,
  logger: JsonLogger,
  health: HealthState,
): QqBotRuntime {
  const bot = new QQBot({
    appId: config.qq.appId,
    appSecret: config.qq.appSecret,
    markdownSupport: config.qq.markdownSupport,
    logger,
    userAgent: "qq-dota-agent/0.1.0",
    transport: "websocket",
    tokenPrefetch: "sync",
  });

  bot.use(
    errorHandler({
      rethrow: true,
      format: (error) => userFacingError(error),
    }),
  );
  bot.use(messageFilter({ skipSelfEcho: true, dedup: { windowMs: 10_000 } }));
  bot.use(
    contentSanitizer({
      stripBotMention: true,
      stripAllMentions: false,
      collapseWhitespace: true,
    }),
  );
  if (config.qq.groupAllowlist.length > 0) {
    bot.use(
      accessPolicy({
        c2c: { mode: "open" },
        group: {
          mode: "allowlist",
          allow: config.qq.groupAllowlist,
        },
        onBlock: (_ctx, reason) => logger.warn("QQ 消息被访问策略拦截", { reason }),
      }),
    );
  }
  bot.use(
    rateLimiter({
      perSender: { max: 5, windowMs: 60_000 },
      perGroup: { max: 20, windowMs: 60_000 },
      global: { max: 60, windowMs: 60_000 },
      onLimit: async (ctx) => {
        await ctx.bot.sendText(ctx.replyTarget, "请求过于频繁，请稍后再试。");
      },
    }),
  );
  bot.use(
    mentionGate({
      requireMentionInGroup: config.qq.requireMention,
      ignoreOtherMentions: true,
    }),
  );

  bot.on("ready", async () => {
    logger.info("QQ Bot 已连接");
    await health.setConnected();
  });
  bot.on("resumed", () => logger.info("QQ Bot 连接已恢复"));
  bot.on("connection", (state, previous) => {
    logger.debug("QQ Bot 连接状态变化", { state, previous });
  });
  bot.on("disconnected", async ({ code, willReconnect }) => {
    logger.warn("QQ Bot 连接断开", { code, willReconnect });
    await health.recordError(`QQ gateway disconnected: ${code}`);
  });
  bot.on("error", async (error) => {
    logger.error("QQ Bot 运行错误", { error: error.message });
    await health.recordError(error.message);
  });

  bot.on("message", async (_ctx, msg) => {
    if (msg.kind !== "group" && msg.kind !== "c2c") {
      return;
    }
    await health.recordEvent();
    const command = parseCommand(msg.content);
    const acknowledgement = agent.acknowledgement(command);
    if (acknowledgement) {
      await bot.sendText(msg.replyTarget, acknowledgement);
    }

    try {
      const result = await agent.execute(command, msg.content);
      for (const message of result.messages.slice(0, 4)) {
        await bot.sendText(msg.replyTarget, message);
      }
    } catch (error) {
      logger.error("处理 QQ 查询失败", {
        error: error instanceof Error ? error.message : String(error),
        command: command.kind,
      });
      await bot.sendText(msg.replyTarget, userFacingError(error));
    }
  });

  return { bot };
}
