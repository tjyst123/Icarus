import { readFileSync } from "node:fs";
import { resolve } from "node:path";

export interface QqConfig {
  appId: string;
  appSecret: string;
  transport: "websocket";
  groupAllowlist: string[];
  requireMention: boolean;
  markdownSupport: boolean;
}

export interface OpenDotaConfig {
  baseUrl: string;
  apiKey: string;
  proxyUrl: string;
  proxyUsername: string;
  proxyPassword: string;
  timeoutMs: number;
  maxRetries: number;
  rateLimitPerMinute: number;
  cache: {
    directory: string;
    playerTtlSeconds: number;
    recentMatchesTtlSeconds: number;
    matchTtlSeconds: number;
    heroesTtlSeconds: number;
  };
}

export interface LlmConfig {
  enabled: boolean;
  baseUrl: string;
  apiKey: string;
  model: string;
  thinking: "enabled" | "disabled";
  proxyUrl: string;
  timeoutMs: number;
}

export interface ServerConfig {
  logLevel: "debug" | "info" | "warn" | "error";
  logFile: string;
  healthFile: string;
}

export interface AppConfig {
  qq: QqConfig;
  openDota: OpenDotaConfig;
  analysis: {
    recentMatchLimit: number;
  };
  llm: LlmConfig;
  server: ServerConfig;
}

export class ConfigError extends Error {
  override readonly name = "ConfigError";
}

export interface LoadConfigOptions {
  requireQqCredentials?: boolean;
}

export function loadConfig(
  filePath = process.env.CONFIG_PATH || resolve(process.cwd(), "config/config.json"),
  options: LoadConfigOptions = {},
): AppConfig {
  const absolutePath = resolve(filePath);
  let raw: unknown;

  try {
    raw = JSON.parse(readFileSync(absolutePath, "utf8"));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new ConfigError(`无法读取配置 ${absolutePath}: ${message}`);
  }

  return parseConfig(raw, options);
}

export function parseConfig(raw: unknown, options: LoadConfigOptions = {}): AppConfig {
  const root = expectObject(raw, "配置根节点");
  const qq = expectObject(root.qq, "qq");
  const openDota = expectObject(root.openDota, "openDota");
  const cache = expectObject(openDota.cache, "openDota.cache");
  const analysis = expectObject(root.analysis, "analysis");
  const llm = expectObject(root.llm, "llm");
  const server = expectObject(root.server, "server");

  const appId = stringValue(qq, "appId", true);
  const appSecret = stringValue(qq, "appSecret", true);
  if (options.requireQqCredentials !== false && (!appId || !appSecret)) {
    throw new ConfigError("qq.appId 和 qq.appSecret 必须填写");
  }

  const transport = stringValue(qq, "transport", true);
  if (transport !== "websocket") {
    throw new ConfigError("qq.transport 当前仅支持 websocket");
  }

  const groupAllowlist = stringArray(qq.groupAllowlist, "qq.groupAllowlist");
  const baseUrl = stringValue(openDota, "baseUrl", true);
  const proxyUrl = stringValue(openDota, "proxyUrl", true);
  validateUrl(baseUrl, "openDota.baseUrl");
  if (proxyUrl) {
    validateProxyUrl(proxyUrl);
  }

  const llmBaseUrl = stringValue(llm, "baseUrl", true);
  const llmProxyUrl = stringValue(llm, "proxyUrl", true);
  const llmThinking = stringValue(llm, "thinking", true) || "disabled";
  if (llmBaseUrl) {
    validateUrl(llmBaseUrl, "llm.baseUrl");
  }
  if (llmProxyUrl) {
    validateProxyUrl(llmProxyUrl);
  }
  if (llmThinking !== "enabled" && llmThinking !== "disabled") {
    throw new ConfigError("llm.thinking 必须是 enabled 或 disabled");
  }

  const logLevel = stringValue(server, "logLevel", true);
  if (!["debug", "info", "warn", "error"].includes(logLevel)) {
    throw new ConfigError("server.logLevel 必须是 debug、info、warn 或 error");
  }

  return {
    qq: {
      appId,
      appSecret,
      transport,
      groupAllowlist,
      requireMention: booleanValue(qq, "requireMention"),
      markdownSupport: optionalBooleanValue(qq, "markdownSupport", true),
    },
    openDota: {
      baseUrl: baseUrl.replace(/\/+$/, ""),
      apiKey: stringValue(openDota, "apiKey", true),
      proxyUrl,
      proxyUsername: stringValue(openDota, "proxyUsername", true),
      proxyPassword: stringValue(openDota, "proxyPassword", true),
      timeoutMs: integerValue(openDota, "timeoutMs", 1_000, 120_000),
      maxRetries: integerValue(openDota, "maxRetries", 0, 8),
      rateLimitPerMinute: integerValue(openDota, "rateLimitPerMinute", 1, 10_000),
      cache: {
        directory: stringValue(cache, "directory", true),
        playerTtlSeconds: integerValue(cache, "playerTtlSeconds", 0, 31_536_000),
        recentMatchesTtlSeconds: integerValue(cache, "recentMatchesTtlSeconds", 0, 31_536_000),
        matchTtlSeconds: integerValue(cache, "matchTtlSeconds", 0, 31_536_000),
        heroesTtlSeconds: integerValue(cache, "heroesTtlSeconds", 0, 31_536_000),
      },
    },
    analysis: {
      recentMatchLimit: integerValue(analysis, "recentMatchLimit", 1, 50),
    },
    llm: {
      enabled: booleanValue(llm, "enabled"),
      baseUrl: llmBaseUrl.replace(/\/+$/, ""),
      apiKey: stringValue(llm, "apiKey", true),
      model: stringValue(llm, "model", true),
      thinking: llmThinking,
      proxyUrl: llmProxyUrl,
      timeoutMs: integerValue(llm, "timeoutMs", 1_000, 120_000),
    },
    server: {
      logLevel: logLevel as ServerConfig["logLevel"],
      logFile: stringValue(server, "logFile", true),
      healthFile: stringValue(server, "healthFile", true),
    },
  };
}

function expectObject(value: unknown, name: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ConfigError(`${name} 必须是对象`);
  }
  return value as Record<string, unknown>;
}

function stringValue(object: Record<string, unknown>, key: string, allowEmpty: boolean): string {
  const value = object[key];
  if (typeof value !== "string") {
    throw new ConfigError(`${key} 必须是字符串`);
  }
  const normalized = value.trim();
  if (!allowEmpty && !normalized) {
    throw new ConfigError(`${key} 不能为空`);
  }
  return normalized;
}

function booleanValue(object: Record<string, unknown>, key: string): boolean {
  const value = object[key];
  if (typeof value !== "boolean") {
    throw new ConfigError(`${key} 必须是布尔值`);
  }
  return value;
}

function optionalBooleanValue(
  object: Record<string, unknown>,
  key: string,
  fallback: boolean,
): boolean {
  const value = object[key];
  if (value === undefined) {
    return fallback;
  }
  if (typeof value !== "boolean") {
    throw new ConfigError(`${key} 必须是布尔值`);
  }
  return value;
}

function integerValue(
  object: Record<string, unknown>,
  key: string,
  minimum: number,
  maximum: number,
): number {
  const value = object[key];
  if (!Number.isInteger(value) || (value as number) < minimum || (value as number) > maximum) {
    throw new ConfigError(`${key} 必须是 ${minimum} 到 ${maximum} 之间的整数`);
  }
  return value as number;
}

function stringArray(value: unknown, name: string): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new ConfigError(`${name} 必须是字符串数组`);
  }
  return value.map((item) => (item as string).trim()).filter(Boolean);
}

function validateUrl(value: string, name: string): void {
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      throw new Error();
    }
  } catch {
    throw new ConfigError(`${name} 必须是有效的 HTTP(S) URL`);
  }
}

function validateProxyUrl(value: string): void {
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      throw new Error();
    }
  } catch {
    throw new ConfigError("代理地址必须是 HTTP(S) URL，例如 http://127.0.0.1:7890");
  }
}
