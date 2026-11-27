import { loadConfig } from "./config.js";
import { JsonLogger, serializeError } from "./logger.js";
import { OpenDotaClient } from "./dota/client.js";
import { NarrativeEnhancer } from "./analysis/llm.js";
import { DotaAgent } from "./agent.js";
import { HealthState } from "./health.js";
import { createQqBot } from "./qq-bot.js";

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = new JsonLogger(config.server.logLevel, config.server.logFile);
  const health = new HealthState(config.server.healthFile);
  const data = new OpenDotaClient(config, logger);
  await data.initialize();

  const enhancer = new NarrativeEnhancer(config.llm, logger);
  const agent = new DotaAgent(config, data, logger, enhancer);
  const { bot } = createQqBot(config, agent, logger, health);
  const controller = new AbortController();

  const shutdown = (signal: string): void => {
    logger.info("收到停止信号", { signal });
    controller.abort();
  };
  process.once("SIGINT", () => shutdown("SIGINT"));
  process.once("SIGTERM", () => shutdown("SIGTERM"));

  try {
    logger.info("启动 QQ Dota Agent", {
      appId: config.qq.appId,
      markdownSupport: config.qq.markdownSupport,
      allowlistSize: config.qq.groupAllowlist.length,
      proxyConfigured: Boolean(config.openDota.proxyUrl),
      llmEnabled: config.llm.enabled,
    });
    await bot.start(controller.signal);
  } catch (error) {
    logger.error("QQ Dota Agent 启动失败", serializeError(error));
    await health.recordError(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  } finally {
    bot.stop();
    await data.close();
    await health.stop();
  }
}

process.on("unhandledRejection", (reason) => {
  console.error(JSON.stringify({ level: "error", message: "unhandledRejection", reason: String(reason) }));
});

process.on("uncaughtException", (error) => {
  console.error(JSON.stringify({ level: "error", message: "uncaughtException", error: serializeError(error) }));
  process.exitCode = 1;
});

void main().catch((error) => {
  console.error(JSON.stringify({
    level: "error",
    message: "启动配置或初始化失败",
    error: serializeError(error),
  }));
  process.exitCode = 1;
});
