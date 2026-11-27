import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { ProxyAgent, fetch } from "undici";

const configPath = process.env.CONFIG_PATH || resolve(process.cwd(), "config/config.json");
const config = JSON.parse(readFileSync(configPath, "utf8"));
const result = {
  qqToken: false,
  qqExpiresIn: 0,
  deepSeek: false,
  deepSeekStatus: 0,
  openDota: false,
  openDotaStatus: 0,
};

try {
  const qqResponse = await fetch("https://api.bot.qq.com/app/getAppAccessToken", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      appId: config.qq.appId,
      clientSecret: config.qq.appSecret,
    }),
    signal: AbortSignal.timeout(15_000),
  });
  const qqBody = await qqResponse.json();
  result.qqToken = qqResponse.ok && typeof qqBody.access_token === "string" && qqBody.access_token.length > 0;
  result.qqExpiresIn = Number(qqBody.expires_in || 0);

  const proxyUrl = config.openDota.proxyUrl || config.llm.proxyUrl;
  const dispatcher = proxyUrl ? new ProxyAgent({ uri: proxyUrl }) : undefined;
  try {
    const deepSeekResponse = await fetch(`${config.llm.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${config.llm.apiKey}`,
      },
      body: JSON.stringify({
        model: config.llm.model,
        thinking: { type: config.llm.thinking },
        messages: [{ role: "user", content: "只回复 OK" }],
        stream: false,
      }),
      ...(dispatcher ? { dispatcher } : {}),
      signal: AbortSignal.timeout(30_000),
    });
    result.deepSeekStatus = deepSeekResponse.status;
    result.deepSeek = deepSeekResponse.ok;

    const openDotaResponse = await fetch("https://api.opendota.com/api/players/70388657", {
      ...(dispatcher ? { dispatcher } : {}),
      signal: AbortSignal.timeout(15_000),
    });
    result.openDotaStatus = openDotaResponse.status;
    result.openDota = openDotaResponse.ok;
  } finally {
    await dispatcher?.close();
  }
} catch (error) {
  result.error = error instanceof Error ? error.name : "UnknownError";
}

console.log(JSON.stringify(result));
if (!result.qqToken || !result.deepSeek || !result.openDota) {
  process.exitCode = 1;
}
