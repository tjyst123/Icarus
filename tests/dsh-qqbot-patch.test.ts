import assert from "node:assert/strict";
import test from "node:test";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";

const run = promisify(execFile);
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const script = join(root, "scripts/patch-dsh-qqbot.mjs");

test("patches reviewed dsh-qqbot ingress and verifies it idempotently", async () => {
  const directory = await mkdtemp(join(tmpdir(), "dsh-qqbot-patch-"));
  const gateway = join(directory, "lib/gateway");
  const sdkRoot = join(
    directory,
    "node_modules/@tencent-connect/qqbot-nodejs",
  );
  await mkdir(gateway, { recursive: true });
  await mkdir(join(sdkRoot, "dist"), { recursive: true });
  try {
    await writeFile(
      join(directory, "package.json"),
      JSON.stringify({ name: "@tencent-connect/dsh-qqbot", version: "0.5.5" }),
    );
    await writeFile(
      join(gateway, "bootstrap.js"),
      "export async function bootstrapGateway(ctx, deps) {\n" +
        "    const { bot, config, manager, logger, setupMiddlewares, resolveReplyTarget, sendResolvedMarkdown, DeliverablesDeliverer, ReplyLimiter, handleInbound } = deps;\n" +
        "    setupMiddlewares(bot, config, manager, logger);\n" +
        "    // ── 入站：经过中间件链后的消息交给 dsh agent ──\n" +
        "    bot.on('message', async (mCtx) => {\n" +
        "        const msg = mCtx.message;\n" +
        "        await handleInbound(mCtx, manager, config, logger);\n" +
        "    });\n" +
        "    const replyLimiter = new ReplyLimiter({ limit: 4 });\n" +
        "    const sender = {\n" +
        "        sendMarkdown: (target, content, opts) => sendResolvedMarkdown(bot, resolveReplyTarget(target, replyLimiter, true), content, opts),\n" +
        "    };\n" +
        "    const mediaSender = {\n" +
        "        sendImage: (target, source) => bot.sendImage(resolveReplyTarget(target, replyLimiter, false), source),\n" +
        "    };\n" +
        "    const deliverablesDeliverer = new DeliverablesDeliverer(sender, mediaSender, config, logger);\n" +
        "    return { sender, deliverablesDeliverer };\n" +
        "}\n",
    );
    await writeFile(
      join(gateway, "middleware-setup.js"),
      "const mention = async (_ctx, next) => next();\n" +
        "export function setupMiddlewares(bot, config, manager, logger) {\n" +
        "    // 4. 群历史缓冲 — 放在门控之前，确保所有消息（含未 @bot）都计入上下文\n" +
        "    bot.use(mention);\n" +
        "}\n",
    );
    await writeFile(
      join(sdkRoot, "package.json"),
      JSON.stringify({
        name: "@tencent-connect/qqbot-nodejs",
        version: "1.0.6",
      }),
    );
    await writeFile(
      join(sdkRoot, "dist/QQBot.js"),
      "export class QQBot {\n" +
        "    async handleInboundMessage(raw) {\n" +
        "        const augmented = { ...raw, replyTarget };\n" +
        "        return augmented;\n" +
        "    }\n" +
        "}\n",
    );

    await run(process.execPath, [script, "--package", directory]);
    const [bootstrap, middleware, sdkBot] = await Promise.all([
      readFile(join(gateway, "bootstrap.js"), "utf8"),
      readFile(join(gateway, "middleware-setup.js"), "utf8"),
      readFile(join(sdkRoot, "dist/QQBot.js"), "utf8"),
    ]);
    assert.match(bootstrap, /setupMiddlewares\(bot, config, manager, logger, ctx\)/);
    assert.match(bootstrap, /qq group gateway event/);
    assert.match(bootstrap, /\[qq-dota-mention-ack\]/);
    assert.match(bootstrap, /\[qq-dota-reply-mention-track\]/);
    assert.match(bootstrap, /\[qq-dota-reply-mention-sender\]/);
    assert.match(bootstrap, /\[qq-dota-reply-mention-deliver\]/);
    assert.match(bootstrap, /已经接收到消息，正在处理，请稍后/);
    assert.ok(
      bootstrap.indexOf("[qq-dota-mention-ack]") <
        bootstrap.indexOf("await handleInbound(mCtx, manager, config, logger);"),
      "mention ack must run before handleInbound",
    );
    assert.ok(
      bootstrap.indexOf("[qq-dota-reply-mention-track]") <
        bootstrap.indexOf("await handleInbound(mCtx, manager, config, logger);"),
      "mention tracking must run before handleInbound",
    );
    assert.match(middleware, /dshCtx\.waterfall\('qqbot\/group-message'/);
    assert.match(middleware, /circle watch ingress message/);
    assert.match(middleware, /\[qq-dota-ignore-at-all\]/);
    assert.match(middleware, /mention\?\.scope === 'all'/);
    assert.match(middleware, /ctx\.stop\('mention-all'\)/);
    assert.match(sdkBot, /qq-dota\.circle-watch\.ingest/);
    assert.match(middleware, /await next\(\);/);
    assert.ok(
      middleware.indexOf("[qq-dota-ignore-at-all]") <
        middleware.indexOf("qqbot/group-message"),
      "mention-all guard must run before circle ingress",
    );
    assert.ok(
      middleware.indexOf("qqbot/group-message") <
        middleware.indexOf("bot.use(mention);"),
      "circle ingest must run before the mention gate",
    );

    const { setupMiddlewares } = await import(
      `${pathToFileURL(join(gateway, "middleware-setup.js")).href}?test=${Date.now()}`
    );
    const middlewareChain: Array<
      (ctx: any, next: () => Promise<void>) => Promise<void>
    > = [];
    setupMiddlewares(
      {
        use: (handler: (typeof middlewareChain)[number]) =>
          middlewareChain.push(handler),
      },
      {},
      {},
      { info() {}, warn() {} },
      { waterfall: async () => undefined },
    );
    assert.ok(middlewareChain.length >= 2);

    let mentionAllNext = false;
    let mentionAllStop = "";
    await middlewareChain[0]!(
      {
        message: {
          kind: "group",
          messageId: "all-message",
          content: "看这个",
          mentions: [{ scope: "all" }, { scope: "single", is_you: true }],
        },
        stop(reason: string) {
          mentionAllStop = reason;
        },
      },
      async () => {
        mentionAllNext = true;
      },
    );
    assert.equal(mentionAllNext, false);
    assert.equal(mentionAllStop, "mention-all");

    let textualMentionAllNext = false;
    let textualMentionAllStop = "";
    await middlewareChain[0]!(
      {
        message: {
          kind: "group",
          messageId: "textual-all-message",
          content: "@全体成员 看这个",
          mentions: [],
        },
        stop(reason: string) {
          textualMentionAllStop = reason;
        },
      },
      async () => {
        textualMentionAllNext = true;
      },
    );
    assert.equal(textualMentionAllNext, false);
    assert.equal(textualMentionAllStop, "mention-all");

    let singleMentionNext = false;
    await middlewareChain[0]!(
      {
        message: {
          kind: "group",
          messageId: "single-message",
          content: "<@bot> 帮我看看",
          mentions: [{ scope: "single", is_you: true }],
        },
        stop() {},
      },
      async () => {
        singleMentionNext = true;
      },
    );
    assert.equal(singleMentionNext, true);

    const { bootstrapGateway } = await import(
      `${pathToFileURL(join(gateway, "bootstrap.js")).href}?test=${Date.now()}`
    );
    const messageListeners: Array<(mCtx: any) => Promise<void>> = [];
    const callOrder: string[] = [];
    let failNextSendText = false;
    let failNextImage = false;
    const warnings: string[] = [];
    let activeSender: any;
    let activeDeliverer: any;
    class MockReplyLimiter {}
    class MockDeliverablesDeliverer {
      sender: any;
      mediaBot: any;
      constructor(sender: any, mediaBot: any) {
        this.sender = sender;
        this.mediaBot = mediaBot;
      }
      async deliver(record: any, files: any[]) {
        if (failNextImage) {
          failNextImage = false;
          await this.sender.sendMarkdown(
            record.replyTarget,
            `📎 已生成文件（未能直接发送）：\n- ${files[0].path}`,
          );
          return;
        }
        await this.mediaBot.sendImage(record.replyTarget, {
          localPath: files[0].path,
        });
      }
    }
    const gw = await bootstrapGateway(
      {},
      {
        bot: {
          on(event: string, listener: (mCtx: any) => Promise<void>) {
            if (event === "message") messageListeners.push(listener);
          },
          async sendText(target: any, content: string) {
            if (failNextSendText) {
              failNextSendText = false;
              throw new Error("temporary network error");
            }
            callOrder.push(`ack:${target.scope}:${target.msgId}:${content}`);
          },
          async sendImage(target: any, source: any) {
            callOrder.push(
              `image:${target.scope}:${target.msgId}:${source.localPath}`,
            );
          },
        },
        config: {},
        manager: {},
        logger: {
          info() {},
          warn(message: string) {
            warnings.push(message);
          },
        },
        setupMiddlewares() {},
        resolveReplyTarget(target: any) {
          return target;
        },
        async sendResolvedMarkdown(_bot: any, target: any, content: string) {
          callOrder.push(`md:${target.scope}:${target.msgId}:${content}`);
        },
        DeliverablesDeliverer: MockDeliverablesDeliverer,
        ReplyLimiter: MockReplyLimiter,
        async handleInbound(mCtx: any) {
          callOrder.push(`inbound:${mCtx.message.messageId}`);
        },
      },
    );
    activeSender = gw.sender;
    activeDeliverer = gw.deliverablesDeliverer;
    assert.equal(messageListeners.length, 1);

    // 1. Group @bot + multi-chunk text reply -> ack has NO @, first chunk gets @, second does not
    await messageListeners[0]!({
      message: {
        kind: "group",
        messageId: "group-at-1",
        senderId: "user-1",
        rawEventType: "GROUP_AT_MESSAGE_CREATE",
        mentions: [{ scope: "single", is_you: true }],
      },
      state: { mention: { wasMentioned: true } },
      replyTarget: { scope: "group", targetId: "g1", msgId: "group-at-1" },
    });
    await activeSender.sendMarkdown(
      { scope: "group", targetId: "g1", msgId: "group-at-1" },
      "第一段",
    );
    await activeSender.sendMarkdown(
      { scope: "group", targetId: "g1", msgId: "group-at-1" },
      "第二段",
    );
    assert.deepEqual(callOrder, [
      "ack:group:group-at-1:已经接收到消息，正在处理，请稍后",
      "inbound:group-at-1",
      'md:group:group-at-1:<qqbot-at-user id="user-1" />\n第一段',
      "md:group:group-at-1:第二段",
    ]);

    // 2. Group @bot + pure image deliverable -> image first, then standalone @
    callOrder.length = 0;
    await messageListeners[0]!({
      message: {
        kind: "group",
        messageId: "group-at-img",
        senderId: "user-2",
        rawEventType: "GROUP_AT_MESSAGE_CREATE",
        mentions: [{ scope: "single", is_you: true }],
      },
      state: { mention: { wasMentioned: true } },
      replyTarget: { scope: "group", targetId: "g1", msgId: "group-at-img" },
    });
    await activeDeliverer.deliver(
      {
        replyTarget: { scope: "group", targetId: "g1", msgId: "group-at-img" },
      },
      [{ path: "/tmp/report.png" }],
    );
    assert.deepEqual(callOrder, [
      "ack:group:group-at-img:已经接收到消息，正在处理，请稍后",
      "inbound:group-at-img",
      "image:group:group-at-img:/tmp/report.png",
      'md:group:group-at-img:<qqbot-at-user id="user-2" />',
    ]);

    // 3. Group @bot + failed image deliverable fallback -> fallback text gets @ once, no extra @
    callOrder.length = 0;
    failNextImage = true;
    await messageListeners[0]!({
      message: {
        kind: "group",
        messageId: "group-at-img-fail",
        senderId: "user-2b",
        rawEventType: "GROUP_AT_MESSAGE_CREATE",
        mentions: [{ scope: "single", is_you: true }],
      },
      state: { mention: { wasMentioned: true } },
      replyTarget: {
        scope: "group",
        targetId: "g1",
        msgId: "group-at-img-fail",
      },
    });
    await activeDeliverer.deliver(
      {
        replyTarget: {
          scope: "group",
          targetId: "g1",
          msgId: "group-at-img-fail",
        },
      },
      [{ path: "/tmp/missing.png" }],
    );
    assert.deepEqual(callOrder, [
      "ack:group:group-at-img-fail:已经接收到消息，正在处理，请稍后",
      "inbound:group-at-img-fail",
      'md:group:group-at-img-fail:<qqbot-at-user id="user-2b" />\n📎 已生成文件（未能直接发送）：\n- /tmp/missing.png',
    ]);

    // 4. Group @bot + circle ranking bridge (image + followup) -> image first, followup gets @
    callOrder.length = 0;
    await messageListeners[0]!({
      message: {
        kind: "group",
        messageId: "group-at-rank",
        senderId: "user-3",
        rawEventType: "GROUP_AT_MESSAGE_CREATE",
        mentions: [{ scope: "single", is_you: true }],
      },
      state: { mention: { wasMentioned: true } },
      replyTarget: { scope: "group", targetId: "g1", msgId: "group-at-rank" },
    });
    const bridge = (globalThis as Record<symbol, any>)[
      Symbol.for("qq-dota.group-delivery")
    ];
    await bridge.sendImageAndFollowup("g1", "/tmp/circle.png", "圈评链接文本");
    assert.deepEqual(callOrder, [
      "ack:group:group-at-rank:已经接收到消息，正在处理，请稍后",
      "inbound:group-at-rank",
      "image:group:group-at-rank:/tmp/circle.png",
      'md:group:group-at-rank:<qqbot-at-user id="user-3" />\n圈评链接文本',
    ]);

    // 5. C2C message -> no ack, no @
    callOrder.length = 0;
    await messageListeners[0]!({
      message: {
        kind: "c2c",
        messageId: "c2c-1",
        senderId: "c2c-user",
        rawEventType: "C2C_MESSAGE_CREATE",
      },
      state: {},
      replyTarget: { scope: "c2c", targetId: "u1", msgId: "c2c-1" },
    });
    await activeSender.sendMarkdown(
      { scope: "c2c", targetId: "u1", msgId: "c2c-1" },
      "私聊回复",
    );
    assert.deepEqual(callOrder, [
      "inbound:c2c-1",
      "md:c2c:c2c-1:私聊回复",
    ]);

    // 6. Ack send failure does not block handleInbound
    callOrder.length = 0;
    failNextSendText = true;
    await messageListeners[0]!({
      message: {
        kind: "group",
        messageId: "group-at-2",
        senderId: "user-4",
        rawEventType: "GROUP_AT_MESSAGE_CREATE",
      },
      state: { mention: { wasMentioned: true } },
      replyTarget: { scope: "group", targetId: "g1", msgId: "group-at-2" },
    });
    assert.deepEqual(callOrder, ["inbound:group-at-2"]);
    assert.equal(warnings.length, 1);

    await run(process.execPath, [script, "--package", directory, "--check"]);
    await run(process.execPath, [script, "--package", directory]);
    const backup = await readFile(
      join(gateway, "middleware-setup.js.circle-ingest.bak"),
      "utf8",
    );
    assert.doesNotMatch(backup, /qqbot\/group-message/);
  } finally {
    delete (globalThis as Record<symbol, unknown>)[
      Symbol.for("qq-dota.group-delivery")
    ];
    await rm(directory, { recursive: true, force: true });
  }
});

test("keeps the production mention gate enabled", async () => {
  const profile = await readFile(
    join(root, "dsh-profile/cordis.patch.yml"),
    "utf8",
  );
  assert.match(profile, /^ {4}requireMention: true$/m);
});

test("documents automatic notifications, mention-all silence and master apologies", async () => {
  const profile = await readFile(
    join(root, "dsh-profile/cordis.patch.yml"),
    "utf8",
  );
  assert.match(profile, /UID `4875349` 开播/);
  assert.match(profile, /圈哥每完成一场公开的排位或普通匹配 Dota 2 对局后/);
  assert.match(profile, /@全体成员/);
  assert.match(profile, /只回复一句简短认错/);
  assert.equal(
    profile.match(/只回复一句简短认错/g)?.length,
    2,
    "group and direct prompts must both include the apology rule",
  );
  assert.equal(
    profile.match(/圈哥每完成一场公开的排位或普通匹配 Dota 2 对局后/g)
      ?.length,
    2,
    "group and direct prompts must both include match notifications",
  );
  assert.equal(
    profile.match(/如果新比赛详情暂时不可用/g)?.length,
    2,
    "group and direct prompts must both include pending match notices",
  );
  assert.equal(
    profile.match(/完整战绩末尾会按胜负自动附加一句轻微阴阳怪气的短评/g)
      ?.length,
    2,
    "group and direct prompts must both include match comments",
  );
});
