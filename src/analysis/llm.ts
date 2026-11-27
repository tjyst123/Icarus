import { fetch, ProxyAgent } from "undici";
import type { LlmConfig } from "../config.js";
import type { JsonLogger } from "../logger.js";

export class NarrativeEnhancer {
  private readonly dispatcher: ProxyAgent | undefined;

  constructor(
    private readonly config: LlmConfig,
    private readonly logger: JsonLogger,
  ) {
    if (config.enabled && config.proxyUrl) {
      this.dispatcher = new ProxyAgent({ uri: config.proxyUrl });
    }
  }

  async enhance(question: string, facts: string, fallback: string): Promise<string> {
    if (!this.config.enabled || !this.config.baseUrl || !this.config.apiKey || !this.config.model) {
      return fallback;
    }

    try {
      const response = await fetch(`${this.config.baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${this.config.apiKey}`,
        },
        body: JSON.stringify({
          model: this.config.model,
          thinking: { type: this.config.thinking },
          temperature: 0.2,
          messages: [
            {
              role: "system",
              content:
                "你是 Dota 2 数据分析助手。只能解释用户提供的结构化事实，禁止补造缺失数据、胜率、MMR或比赛事件。回答简洁、使用中文，并保留数据时间和样本量。",
            },
            {
              role: "user",
              content: `用户问题：${question}\n\n服务端事实：\n${facts}`,
            },
          ],
        }),
        ...(this.dispatcher ? { dispatcher: this.dispatcher } : {}),
        signal: AbortSignal.timeout(this.config.timeoutMs),
      });

      if (!response.ok) {
        this.logger.warn("LLM 请求失败，使用本地分析", { status: response.status });
        return fallback;
      }
      const body = (await response.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      const content = body.choices?.[0]?.message?.content?.trim();
      return content ? content.slice(0, 5_000) : fallback;
    } catch (error) {
      this.logger.warn("LLM 请求异常，使用本地分析", {
        error: error instanceof Error ? error.message : String(error),
      });
      return fallback;
    }
  }
}
