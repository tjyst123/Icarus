import assert from "node:assert/strict";
import test from "node:test";
import { ConfigError, parseConfig } from "../src/config.js";

const valid = {
  qq: {
    appId: "123",
    appSecret: "secret",
    transport: "websocket",
    groupAllowlist: [],
    requireMention: true,
    markdownSupport: true,
  },
  openDota: {
    baseUrl: "https://api.opendota.com/api",
    apiKey: "",
    proxyUrl: "",
    proxyUsername: "",
    proxyPassword: "",
    timeoutMs: 12000,
    maxRetries: 2,
    rateLimitPerMinute: 50,
    cache: {
      directory: "data/cache",
      playerTtlSeconds: 900,
      recentMatchesTtlSeconds: 300,
      matchTtlSeconds: 86400,
      heroesTtlSeconds: 86400,
    },
  },
  analysis: { recentMatchLimit: 20 },
  llm: {
    enabled: false,
    baseUrl: "",
    apiKey: "",
    model: "",
    thinking: "disabled",
    proxyUrl: "",
    timeoutMs: 30000,
  },
  server: { logLevel: "info", logFile: "", healthFile: "data/health.json" },
};

test("parses a valid configuration", () => {
  const config = parseConfig(valid);
  assert.equal(config.qq.appId, "123");
  assert.equal(config.qq.markdownSupport, true);
  assert.equal(config.openDota.rateLimitPerMinute, 50);
});

test("rejects missing credentials and unsupported proxy protocols", () => {
  assert.throws(
    () =>
      parseConfig({
        ...valid,
        qq: { ...valid.qq, appSecret: "" },
      }),
    ConfigError,
  );
  assert.throws(
    () =>
      parseConfig({
        ...valid,
        openDota: { ...valid.openDota, proxyUrl: "socks5://127.0.0.1:7891" },
      }),
    /HTTP\(S\)/,
  );
});
