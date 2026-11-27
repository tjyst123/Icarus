import { loadConfig } from "../dist/src/config.js";
import { JsonLogger } from "../dist/src/logger.js";
import { OpenDotaClient } from "../dist/src/dota/client.js";
import { NarrativeEnhancer } from "../dist/src/analysis/llm.js";
import { DotaAgent } from "../dist/src/agent.js";
import { parseCommand } from "../dist/src/commands.js";

const config = loadConfig();
const logger = new JsonLogger("warn");
const data = new OpenDotaClient(config, logger);
const enhancer = new NarrativeEnhancer(config.llm, logger);
const agent = new DotaAgent(config, data, logger, enhancer);

try {
  await data.initialize();
  const command = parseCommand("账号 70388657 5");
  const response = await agent.execute(command, "简要分析这个账号最近五局的表现");
  console.log(JSON.stringify({
    ok: response.messages.length > 0,
    query: response.query,
    messageCount: response.messages.length,
    preview: response.messages[0]?.slice(0, 600) ?? "",
  }, null, 2));
} finally {
  await data.close();
}
