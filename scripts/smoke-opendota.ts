import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseConfig } from "../src/config.js";
import { JsonLogger } from "../src/logger.js";
import { OpenDotaClient } from "../src/dota/client.js";
import { renderAccountAnalysis } from "../src/analysis/account.js";
import { renderMatchAnalysis } from "../src/analysis/match.js";

const configPath = process.env.CONFIG_PATH || resolve(process.cwd(), "config/config.json");
const config = parseConfig(
  JSON.parse(readFileSync(configPath, "utf8")),
  { requireQqCredentials: false },
);

const environmentProxy =
  process.env.OPENDOTA_PROXY_URL || process.env.HTTPS_PROXY || process.env.HTTP_PROXY || "";
if (environmentProxy) {
  config.openDota.proxyUrl = environmentProxy;
}

const accountId = Number(process.env.OPENDOTA_TEST_ACCOUNT_ID || 70388657);
const matchId = Number(process.env.OPENDOTA_TEST_MATCH_ID || 9102627872);
const logger = new JsonLogger("warn");
const data = new OpenDotaClient(config, logger);

try {
  await data.initialize();
  const [player, winLoss, recent, heroes, heroConstants] = await Promise.all([
    data.getPlayer(accountId),
    data.getWinLoss(accountId),
    data.getRecentMatches(accountId, 10),
    data.getPlayerHeroes(accountId),
    data.getHeroConstants(),
  ]);
  const accountOutput = renderAccountAnalysis({
    accountId,
    steamId64: (BigInt(accountId) + 76_561_197_960_265_728n).toString(),
    requestedLimit: 10,
    player,
    winLoss,
    recent,
    heroPerformance: heroes,
    heroConstants,
  });

  const match = await data.getMatch(matchId);
  const matchOutput = renderMatchAnalysis({ match, heroConstants });
  if (process.env.SMOKE_FULL === "1") {
    console.log(accountOutput);
    console.log("\n---\n");
    console.log(matchOutput);
  } else {
    console.log(JSON.stringify({
      ok: true,
      accountId,
      matchId,
      accountSummary: accountOutput.split("\n").slice(0, 5),
      matchSummary: matchOutput.split("\n").slice(0, 5),
    }, null, 2));
  }
} finally {
  await data.close();
}
