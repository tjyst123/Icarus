import assert from "node:assert/strict";
import { copyFile, cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const temporary = await mkdtemp(join(tmpdir(), "qq-circle-smoke-"));
const coreRoot = join(temporary, "core");
const circleRoot = join(temporary, "circle-watch");
const reportRoot = join(temporary, "reports");
const qqbotDataRoot = join(temporary, "qqbot-data");
await mkdir(join(coreRoot, "config"), { recursive: true });
await mkdir(qqbotDataRoot, { recursive: true });
await cp(join(root, "dist"), join(coreRoot, "dist"), { recursive: true });
await symlink(join(root, "node_modules"), join(coreRoot, "node_modules"), "junction");
await writeFile(
  join(coreRoot, "config/config.json"),
  JSON.stringify({
    qq: {
      appId: "smoke-app",
      appSecret: "smoke-secret",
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
      timeoutMs: 12_000,
      maxRetries: 0,
      rateLimitPerMinute: 50,
      cache: {
        directory: join(temporary, "cache"),
        playerTtlSeconds: 900,
        recentMatchesTtlSeconds: 300,
        matchTtlSeconds: 86_400,
        heroesTtlSeconds: 86_400,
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
      timeoutMs: 30_000,
    },
    server: {
      logLevel: "info",
      logFile: "",
      healthFile: join(temporary, "health.json"),
    },
  }),
);
process.env.DOTA_AGENT_ROOT = coreRoot;
process.env.DOTA_REPORT_DIR = reportRoot;
process.env.DOTA_CIRCLE_WATCH_DIR = circleRoot;
process.env.QQBOT_DATA_DIR = qqbotDataRoot;
process.env.QQBOT_MASTER_OPENIDS = "master-openid";
process.env.QQBOT_MASTER_QQ_IDS = "100000000";
process.env.DEEPSEEK_API_KEY = "smoke-key";
process.env.CIRCLE_REVIEW_BASE_URL = "https://review.example.test";
process.env.HTTPS_PROXY = "";
process.env.HTTP_PROXY = "";
process.env.ALL_PROXY = "";
let intentClassifierCalls = 0;
let circleClassifierCalls = 0;
let circleClassifierRequest;
let circleJokeCalls = 0;
const circleJokePrompts = [];
const classifier = createServer((request, response) => {
  let body = "";
  request.setEncoding("utf8");
  request.on("data", (chunk) => {
    body += chunk;
  });
  request.on("end", () => {
    const requestBody = JSON.parse(body || "{}");
    const system = requestBody?.messages?.[0]?.content || "";
    const userPrompt = String(requestBody?.messages?.[1]?.content || "");
    const jokeRequest = String(system).includes("Writing Humorous Content");
    const intentRequest = String(system).includes("圈榜");
    if (jokeRequest) {
      circleJokeCalls += 1;
      circleJokePrompts.push(userPrompt);
    } else if (intentRequest) {
      intentClassifierCalls += 1;
    } else {
      circleClassifierCalls += 1;
      circleClassifierRequest = requestBody;
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(
      JSON.stringify({
        choices: [
          {
            message: {
              content: JSON.stringify(
                jokeRequest
                  ? userPrompt.includes("Produce 8 genuinely different")
                    ? {
                        candidates: [
                          {
                            domain: "买活",
                            filter: "Irony",
                            hinge: "开大买活",
                            joke: "圈哥一开大就买活，队友问他为什么不等人齐。圈哥：“我在给对面制造人数优势。”",
                          },
                          {
                            domain: "补刀",
                            filter: "Character",
                            hinge: "补刀攒解释",
                            joke: "圈哥补刀不如辅助，队友问他在攒什么。圈哥：“攒一个解释。”",
                          },
                        ],
                      }
                    : userPrompt.includes("买活") &&
                        userPrompt.includes("Recent jokes to avoid:")
                      ? {
                          domain: "补刀",
                          filter: "Character",
                          hinge: "补刀攒解释",
                          joke: "圈哥补刀不如辅助，队友问他在攒什么。圈哥：“攒一个解释。”",
                        }
                      : {
                          domain: "买活",
                          filter: "Irony",
                          hinge: "开大买活",
                          joke: "圈哥一开大就买活，队友问他为什么不等人齐。圈哥：“我在给对面制造人数优势。”",
                        }
                  : intentRequest
                  ? { in_scope: true }
                  : {
                      related: true,
                      stance: "black",
                      score: 72,
                      reason: "明确在贬低圈哥",
                    },
              ),
            },
          },
        ],
      }),
    );
  });
});
await new Promise((resolve) => classifier.listen(0, "127.0.0.1", resolve));
const classifierAddress = classifier.address();
process.env.DOTA_CLASSIFIER_BASE_URL = `http://127.0.0.1:${classifierAddress.port}`;
await writeFile(
  join(qqbotDataRoot, "model-prefs.json"),
  JSON.stringify({
    overrides: {},
    presets: {},
    sessionIds: {
      "qqbot:smoke-app:c2c:smoke-user": "smoke-session",
      "qqbot:smoke-app:group:smoke-group-stable": "smoke-session",
    },
  }),
);

const cleanups = [];
let verifyStore;
try {
  const { CircleWatchStore } = await import(
    pathToFileURL(join(root, "dist/src/analysis/sqlite-store.js")).href
  );
  const store = new CircleWatchStore({ directory: circleRoot });
  const now = Date.now();
  const records = [
    ["u-white-a", "阿白", "white", 92, "夸圈哥稳"],
    ["u-white-a", "阿白", "white", 61, "继续维护圈哥"],
    ["u-white-b", "小白", "white", 84, "圈哥这波很亮眼"],
    ["u-white-c", "复读白", "white", 99, "夸圈哥稳"],
    ["u-black-a", "老黑", "black", -96, "嘲讽圈哥"],
    ["u-black-a", "老黑", "black", -73, "继续上强度"],
    ["u-black-b", "路人黑", "black", -55, "负面评价"],
    ["u-black-c", "复读黑", "black", -99, "嘲讽圈哥"],
    ["u-neutral-a", "中立甲", "neutral", 0, "只是提到圈哥"],
    ["u-unrelated", "路过乙", "unrelated", 0, "朋友圈讨论"],
  ];
  for (const [senderId, senderName, stance, score, reason] of records) {
    await store.recordOpinion({
      messageId: `smoke-${senderId}-${score}`,
      groupKey: "smoke-group-stable",
      senderId,
      senderName,
      content: reason,
      context: [],
      stance,
      score,
      reason,
      analyzedAt: new Date(now).toISOString(),
    });
  }
  store.close();

  const plugin = await import(
    `${pathToFileURL(join(root, "dsh-plugin/index.mjs")).href}?smoke=${Date.now()}`
  );
  assert.equal(
    await plugin.resolveCircleGroupKey("smoke-session"),
    "smoke-group-stable",
  );
  const tools = new Map();
  let groupMessageIngress;
  let preStep;
  plugin.apply({
    tools: {
      register(tool) {
        tools.set(tool.name, tool);
        return () => {};
      },
    },
    on(event, listener) {
      if (event === "qqbot/group-message") groupMessageIngress = listener;
      if (event === "agent/pre-step") preStep = listener;
      return () => {};
    },
    effect(callback) {
      const cleanup = callback();
      if (typeof cleanup === "function") cleanups.push(cleanup);
    },
  });
  const input = (id, text) => ({
    id,
    groupOpenid: "smoke-group-stable",
    senderId: "user-chat",
    senderName: "群友",
    content: text,
    timestamp: new Date(now).toISOString(),
    mentioned: false,
    rawEventType: "GROUP_MESSAGE_CREATE",
    attachments: [],
  });
  let continued = 0;
  const next = async () => {
    continued += 1;
  };
  await groupMessageIngress(input("chat-1", "随便聊聊"), next);
  await groupMessageIngress(input("chat-2", "圈哥真菜"), next);
  assert.equal(continued, 2);
  let rankingGateEntered = false;
  await preStep(
    {
      messages: [
        {
          content: [
            {
              type: "text",
              text: "[群友 (user-chat)] 帮我看上周圈榜 (@you)",
            },
          ],
        },
      ],
      step: 1,
      turn: 1,
      agent: { session: { header: { id: "smoke-session" } } },
    },
    async () => {
      rankingGateEntered = true;
      return { kind: "enter", messages: [] };
    },
  );
  assert.equal(rankingGateEntered, true);
  let jokeGateEntered = false;
  await preStep(
    {
      messages: [
        {
          content: [
            {
              type: "text",
              text: "[群友 (user-chat)] 讲个圈哥的笑话 (@you)",
            },
          ],
        },
      ],
      step: 1,
      turn: 1,
      agent: { session: { header: { id: "smoke-session" } } },
    },
    async () => {
      jokeGateEntered = true;
      return { kind: "enter", messages: [] };
    },
  );
  assert.equal(jokeGateEntered, true);
  assert.equal(intentClassifierCalls, 0);
  let reviewGateEntered = false;
  await preStep(
    {
      messages: [
        {
          content: [
            {
              type: "text",
              text: "[群友 (user-chat)] 圈评 (@you)",
            },
          ],
        },
      ],
      step: 1,
      turn: 1,
      agent: { session: { header: { id: "smoke-session" } } },
    },
    async () => {
      reviewGateEntered = true;
      return { kind: "enter", messages: [] };
    },
  );
  assert.equal(reviewGateEntered, true);
  const intentCallsBefore = intentClassifierCalls;
  let semanticCircleEntered = false;
  await preStep(
    {
      messages: [
        {
          content: [
            {
              type: "text",
              text: "[群友 (user-chat)] 大家之前觉得圈友表现如何 (@you)",
            },
          ],
        },
      ],
      step: 1,
      turn: 1,
      agent: { session: { header: { id: "classifier-session" } } },
    },
    async () => {
      semanticCircleEntered = true;
      return { kind: "enter", messages: [] };
    },
  );
  assert.equal(semanticCircleEntered, true);
  assert.equal(intentClassifierCalls, intentCallsBefore + 1);
  verifyStore = new CircleWatchStore({ directory: circleRoot });
  const cachedMessages = await verifyStore.listCachedMessages();
  assert.equal(cachedMessages.length, 2);
  assert.equal(cachedMessages[0]?.groupKey, "smoke-group-stable");
  assert.equal(cachedMessages[0]?.sentAt, now);
  let aggregateBoard;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    aggregateBoard = await verifyStore.board(
      "week",
      "smoke-group-stable",
    );
    if (aggregateBoard.blackCount >= 5) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(aggregateBoard.blackCount, 5);
  assert.equal(aggregateBoard.black.length, 4);
  assert.equal(await verifyStore.listPending().then((items) => items.length), 0);
  const callsBeforeBotMention = circleClassifierCalls;
  await groupMessageIngress(
    {
      ...input("at-bot-opinion", "圈哥这波真的太菜了"),
      mentioned: true,
      rawEventType: "GROUP_AT_MESSAGE_CREATE",
    },
    next,
  );
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(circleClassifierCalls, callsBeforeBotMention);
  assert.equal((await verifyStore.listCachedMessages()).length, 2);
  const callsBeforeReviewKeyword = circleClassifierCalls;
  await groupMessageIngress(input("review-keyword", "圈评"), next);
  await groupMessageIngress(input("joke-keyword", "来个圈哥笑话"), next);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(circleClassifierCalls, callsBeforeReviewKeyword);
  assert.equal((await verifyStore.listCachedMessages()).length, 4);
  assert.match(
    String(circleClassifierRequest?.messages?.[0]?.content),
    /总榜 Top 10/,
  );
  const anchorPayload = JSON.parse(
    String(circleClassifierRequest?.messages?.[1]?.content),
  );
  assert.equal(anchorPayload.scoring_anchors.white.length, 3);
  assert.equal(anchorPayload.scoring_anchors.black.length, 3);
  assert.equal(
    anchorPayload.scoring_anchors.white.some((anchor) => anchor.score === 92),
    true,
  );
  assert.equal(
    anchorPayload.scoring_anchors.black.some((anchor) => anchor.score === -96),
    true,
  );
  const result = await tools.get("dota_circle_rankings").execute(
    { period: "week" },
    {
      agent: { session: { header: { id: "smoke-session" } } },
      concludeTurn() {},
    },
  );
  assert.match(result.markdown, /# 圈周榜/);
  assert.match(result.markdown, /周期内：圈黑 5 条 · 圈白 4 条 · 7 人参与/);
  assert.doesNotMatch(result.markdown, /复读白|复读黑/);
  assert.match(result.markdown, /圈黑：老黑（2 条）/);
  assert.match(result.markdown, /圈白：阿白（2 条）/);
  assert.match(
    result.followup,
    /^别只看榜，来“圈评”打几分。多人评分取平均，没人打分才用 Agent 分。一起把圈榜打准：https:\/\/review\.example\.test\/r\//,
  );
  assert.equal((await readFile(result.path)).subarray(1, 4).toString("ascii"), "PNG");
  const allTime = await tools.get("dota_circle_rankings").execute(
    { period: "all" },
    {
      agent: { session: { header: { id: "smoke-session" } } },
      concludeTurn() {},
    },
  );
  assert.equal(allTime.title, "圈总榜");
  assert.match(allTime.markdown, /全部历史/);
  assert.equal(
    (await readFile(allTime.path)).subarray(1, 4).toString("ascii"),
    "PNG",
  );
  const previousWeek = await tools.get("dota_circle_rankings").execute(
    { period: "week", period_offset: "previous" },
    {
      agent: { session: { header: { id: "smoke-session" } } },
      concludeTurn() {},
    },
  );
  assert.equal(previousWeek.title, "圈周榜");
  assert.equal(
    (await readFile(previousWeek.path)).subarray(1, 4).toString("ascii"),
    "PNG",
  );
  const jokeTool = tools.get("dota_circle_joke");
  assert.equal(jokeTool.timeoutMs, 45_000);
  const joke = await jokeTool.execute(
    { period: "week" },
    {
      agent: { session: { header: { id: "smoke-session" } } },
    },
  );
  assert.equal(joke.hasData, true);
  assert.match(joke.joke, /圈哥/);
  assert.doesNotMatch(joke.joke, /圈黑 Top|圈白 Top|\d+ 分|素材核心/);
  assert.equal(circleJokeCalls, 2);
  const repeatedJoke = await jokeTool.execute(
    { period: "week" },
    {
      agent: { session: { header: { id: "smoke-session" } } },
    },
  );
  assert.equal(repeatedJoke.hasData, true);
  assert.notEqual(repeatedJoke.joke, joke.joke);
  assert.equal(circleJokeCalls, 4);
  const generationPrompts = circleJokePrompts.filter((prompt) =>
    prompt.includes("Produce 8 genuinely different"),
  );
  const editPrompts = circleJokePrompts.filter((prompt) =>
    prompt.includes("Choose the single strongest candidate"),
  );
  assert.equal(generationPrompts.length, 2);
  assert.equal(editPrompts.length, 2);
  assert.match(generationPrompts[1], /Do not reuse the opening, anchor/);
  assert.match(generationPrompts[1], /Recent Dota behavior domains/);
  assert.match(generationPrompts[1], /no more than 2 may use being caught/);
  assert.match(editPrompts[0], /Material JSON/);
  assert.match(editPrompts[1], /Last two domains to avoid/);
  const nextYearFallback = await jokeTool.execute(
    { _reference_now: Date.parse("2027-01-01T01:00:00.000Z") },
    {
      agent: { session: { header: { id: "smoke-session" } } },
    },
  );
  assert.equal(nextYearFallback.hasData, true);
  assert.equal(nextYearFallback.period, "all");
  const jokeHistoryFile = JSON.parse(
    await readFile(join(circleRoot, "joke-history.json"), "utf8"),
  );
  assert.equal(jokeHistoryFile.groups["smoke-group-stable"]?.length >= 2, true);
  assert.equal(
    typeof jokeHistoryFile.groups["smoke-group-stable"]?.[0]?.domain,
    "string",
  );
  const deliveryCalls = [];
  let bridgedConcluded = false;
  globalThis[Symbol.for("qq-dota.group-delivery")] = {
    async sendImageAndFollowup(groupOpenid, localPath, followup) {
      deliveryCalls.push({ groupOpenid, localPath, followup });
    },
  };
  const bridgedRanking = await tools.get("dota_circle_rankings").execute(
    { period: "week" },
    {
      agent: { session: { header: { id: "smoke-session" } } },
      concludeTurn() {
        bridgedConcluded = true;
      },
    },
  );
  assert.equal(bridgedConcluded, true);
  assert.equal(deliveryCalls.length, 1);
  assert.equal(deliveryCalls[0]?.groupOpenid, "smoke-group-stable");
  assert.equal(deliveryCalls[0]?.localPath, bridgedRanking.path);
  assert.equal(deliveryCalls[0]?.followup, bridgedRanking.followup);
  delete globalThis[Symbol.for("qq-dota.group-delivery")];

  const reviewLink = await tools
    .get("dota_circle_review_link")
    .execute(
      {},
      { agent: { session: { header: { id: "smoke-session" } } } },
    );
  assert.match(
    reviewLink.url,
    /^https:\/\/review\.example\.test\/r\/[A-Za-z0-9_-]{32}$/,
  );
  assert.match(reviewLink.markdown, /网页内完成/);
  await copyFile(result.path, join(root, "circle-ranking-preview.png"));
  verifyStore.close();
  console.log(JSON.stringify({ path: result.path, markdown: result.markdown }));
} finally {
  delete globalThis[Symbol.for("qq-dota.group-delivery")];
  for (const cleanup of cleanups.reverse()) cleanup();
  await new Promise((resolve) => classifier.close(resolve));
  verifyStore?.close();
  await rm(temporary, { recursive: true, force: true });
}
