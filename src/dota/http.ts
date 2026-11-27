import { fetch, ProxyAgent, type Dispatcher } from "undici";
import type { JsonLogger } from "../logger.js";

export class OpenDotaError extends Error {
  override readonly name = "OpenDotaError";

  constructor(
    message: string,
    readonly status: number | undefined,
    readonly retryable: boolean,
  ) {
    super(message);
  }
}

export interface OpenDotaHttpOptions {
  baseUrl: string;
  apiKey: string;
  proxyUrl: string;
  proxyUsername: string;
  proxyPassword: string;
  timeoutMs: number;
  maxRetries: number;
  rateLimitPerMinute: number;
}

export class OpenDotaHttp {
  private readonly dispatcher: Dispatcher | undefined;
  private readonly requestTimes: number[] = [];
  private consecutiveFailures = 0;
  private circuitOpenUntil = 0;

  constructor(
    private readonly options: OpenDotaHttpOptions,
    private readonly logger: JsonLogger,
  ) {
    if (options.proxyUrl) {
      const proxyOptions: { uri: string; token?: string } = { uri: options.proxyUrl };
      if (options.proxyUsername || options.proxyPassword) {
        const credentials = Buffer.from(
          `${options.proxyUsername}:${options.proxyPassword}`,
          "utf8",
        ).toString("base64");
        proxyOptions.token = `Basic ${credentials}`;
      }
      this.dispatcher = new ProxyAgent(proxyOptions);
    }
  }

  async getJson<T>(
    path: string,
    query: Record<string, string | number | boolean | undefined> = {},
  ): Promise<T> {
    return this.requestJson<T>("GET", path, undefined, query);
  }

  async getAbsoluteJson<T>(
    url: string,
    query: Record<string, string | number | boolean | undefined> = {},
  ): Promise<T> {
    return this.requestJson<T>("GET", url, undefined, query, true, false);
  }

  async postJson<T>(
    path: string,
    body: unknown = {},
  ): Promise<T> {
    return this.requestJson<T>("POST", path, body);
  }

  async close(): Promise<void> {
    await this.dispatcher?.close();
  }

  private async requestJson<T>(
    method: "GET" | "POST",
    path: string,
    body?: unknown,
    query: Record<string, string | number | boolean | undefined> = {},
    absoluteUrl = false,
    includeApiKey = true,
  ): Promise<T> {
    const url = absoluteUrl
      ? new URL(path)
      : new URL(`${this.options.baseUrl}${path.startsWith("/") ? path : `/${path}`}`);
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined) {
        url.searchParams.set(key, String(value));
      }
    }
    if (includeApiKey && this.options.apiKey) {
      url.searchParams.set("api_key", this.options.apiKey);
    }

    let lastError: unknown;
    for (let attempt = 0; attempt <= this.options.maxRetries; attempt += 1) {
      await this.waitForRateLimit();
      await this.assertCircuitClosed();

      try {
        const response = await fetch(url, {
          method,
          ...(body === undefined
            ? {}
            : {
                headers: { "content-type": "application/json" },
                body: JSON.stringify(body),
              }),
          ...(this.dispatcher ? { dispatcher: this.dispatcher } : {}),
          signal: AbortSignal.timeout(this.options.timeoutMs),
        });

        const text = await response.text();
        if (!response.ok) {
          const retryable = response.status === 429 || response.status >= 500;
          this.recordFailure(retryable);
          throw new OpenDotaError(
            parseErrorMessage(text, response.status),
            response.status,
            retryable,
          );
        }

        this.consecutiveFailures = 0;
        if (!text.trim()) {
          return {} as T;
        }
        return JSON.parse(text) as T;
      } catch (error) {
        lastError = error;
        const normalized = normalizeUpstreamError(error);
        const shouldRetry =
          attempt < this.options.maxRetries &&
          (normalized.retryable || normalized.status === undefined);
        if (!shouldRetry) {
          throw normalized;
        }

        const delayMs = Math.min(8_000, 500 * 2 ** attempt) + Math.floor(Math.random() * 250);
        this.logger.warn("OpenDota 请求失败，准备重试", {
          attempt: attempt + 1,
          delayMs,
          status: normalized.status,
        });
        await sleep(delayMs);
      }
    }

    throw normalizeUpstreamError(lastError);
  }

  private async waitForRateLimit(): Promise<void> {
    while (true) {
      const now = Date.now();
      while (this.requestTimes.length > 0 && this.requestTimes[0]! <= now - 60_000) {
        this.requestTimes.shift();
      }
      if (this.requestTimes.length < this.options.rateLimitPerMinute) {
        this.requestTimes.push(now);
        return;
      }
      const waitMs = Math.max(50, this.requestTimes[0]! + 60_000 - now + 5);
      await sleep(waitMs);
    }
  }

  private async assertCircuitClosed(): Promise<void> {
    const remaining = this.circuitOpenUntil - Date.now();
    if (remaining > 0) {
      throw new OpenDotaError("OpenDota 暂时不可用，请稍后再试", undefined, true);
    }
  }

  private recordFailure(retryable: boolean): void {
    this.consecutiveFailures += 1;
    if (retryable && this.consecutiveFailures >= 5) {
      this.circuitOpenUntil = Date.now() + 30_000;
    }
  }
}

function parseErrorMessage(body: string, status: number): string {
  if (status === 404) {
    return "未找到对应的 OpenDota 数据";
  }
  if (status === 429) {
    return "OpenDota 请求频率已达到上限";
  }
  try {
    const parsed = JSON.parse(body) as { error?: unknown; message?: unknown };
    const message = parsed.error ?? parsed.message;
    if (typeof message === "string" && message.trim()) {
      return sanitizeUpstreamMessage(message);
    }
  } catch {
    // Fall through to a generic status message.
  }
  return `OpenDota 请求失败（HTTP ${status}）`;
}

function normalizeUpstreamError(error: unknown): OpenDotaError {
  if (error instanceof OpenDotaError) {
    return error;
  }
  if (error instanceof Error && error.name === "TimeoutError") {
    return new OpenDotaError("OpenDota 请求超时", undefined, true);
  }
  if (error instanceof Error) {
    return new OpenDotaError(sanitizeUpstreamMessage(error.message), undefined, true);
  }
  return new OpenDotaError("OpenDota 网络请求失败", undefined, true);
}

function sanitizeUpstreamMessage(message: string): string {
  return message.replace(/(?:api_key|key)=([^&\s]+)/gi, "$1=[redacted]").slice(0, 300);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
