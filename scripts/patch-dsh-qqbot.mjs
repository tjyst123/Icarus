import { copyFile, readFile, realpath, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

const SUPPORTED_VERSION = "0.5.5";
const SUPPORTED_SDK_VERSION = "1.0.6";
const CHECK_ONLY = process.argv.includes("--check");
const packageArgument = readArgument("--package");
if (!packageArgument) {
  throw new Error(
    "usage: node scripts/patch-dsh-qqbot.mjs --package <@tencent-connect/dsh-qqbot> [--check]",
  );
}

const packageRoot = await realpath(resolve(packageArgument));
const packageJson = JSON.parse(
  await readFile(join(packageRoot, "package.json"), "utf8"),
);
if (packageJson.version !== SUPPORTED_VERSION) {
  throw new Error(
    `dsh-qqbot ${packageJson.version} is not reviewed; expected ${SUPPORTED_VERSION}`,
  );
}

const bootstrapPath = join(packageRoot, "lib/gateway/bootstrap.js");
const middlewarePath = join(packageRoot, "lib/gateway/middleware-setup.js");
const sdkRoot = await resolveSdkRoot(packageRoot);
const sdkPackageJson = JSON.parse(
  await readFile(join(sdkRoot, "package.json"), "utf8"),
);
if (sdkPackageJson.version !== SUPPORTED_SDK_VERSION) {
  throw new Error(
    `qqbot-nodejs ${sdkPackageJson.version} is not reviewed; expected ${SUPPORTED_SDK_VERSION}`,
  );
}
const sdkBotPath = join(sdkRoot, "dist/QQBot.js");
const [bootstrap, middleware, sdkBot] = await Promise.all([
  readFile(bootstrapPath, "utf8"),
  readFile(middlewarePath, "utf8"),
  readFile(sdkBotPath, "utf8"),
]);

const patched = {
  bootstrap: patchBootstrap(bootstrap),
  middleware: patchMiddlewares(middleware),
  sdkBot: patchSdkBot(sdkBot),
};

if (CHECK_ONLY) {
  if (
    patched.bootstrap !== bootstrap ||
    patched.middleware !== middleware ||
    patched.sdkBot !== sdkBot
  ) {
    throw new Error("dsh-qqbot circle ingest patch is missing or stale");
  }
  console.log("dsh-qqbot circle ingest patch is applied");
  process.exit(0);
}

if (
  patched.bootstrap === bootstrap &&
  patched.middleware === middleware &&
  patched.sdkBot === sdkBot
) {
  console.log("dsh-qqbot circle ingest patch is already applied");
  process.exit(0);
}

await Promise.all([
  backupOnce(bootstrapPath),
  backupOnce(middlewarePath),
  backupOnce(sdkBotPath),
]);
await Promise.all([
  writeFile(bootstrapPath, patched.bootstrap, "utf8"),
  writeFile(middlewarePath, patched.middleware, "utf8"),
  writeFile(sdkBotPath, patched.sdkBot, "utf8"),
]);
console.log("dsh-qqbot circle ingest patch applied");

function patchBootstrap(source) {
  const marker = "// [qq-dota-circle-ingest]";
  let next = source;
  if (!next.includes(marker)) {
    const before = "setupMiddlewares(bot, config, manager, logger);";
    const after =
      `${marker}\n` +
      "    setupMiddlewares(bot, config, manager, logger, ctx);";
    next = replaceOnce(next, before, after, "bootstrap setupMiddlewares call");
  }

  const rawMarker = "// [qq-dota-circle-ingest-raw]";
  if (!next.includes(rawMarker)) {
    const anchor =
      "    // ── 入站：经过中间件链后的消息交给 dsh agent ──";
    const rawHook = `
    ${rawMarker}
    bot.on('rawEvent', (rawEvent) => {
        const eventType = rawEvent?.eventType;
        if (eventType !== 'GROUP_MESSAGE_CREATE' && eventType !== 'GROUP_AT_MESSAGE_CREATE')
            return;
        const data = rawEvent?.data;
        logger.info(JSON.stringify({
            level: 'info',
            message: 'qq group gateway event',
            meta: {
                eventType,
                messageId: data?.id,
                groupOpenid: data?.group_openid,
                timestamp: data?.timestamp,
            },
        }));
    });
`;
    next = replaceOnce(
      next,
      anchor,
      `${rawHook}\n${anchor}`,
      "bootstrap inbound anchor",
    );
  }

  const ackMarker = "// [qq-dota-mention-ack]";
  if (!next.includes(ackMarker)) {
    const inboundCall =
      "        await handleInbound(mCtx, manager, config, logger);";
    const ackHook = `        ${ackMarker}
        const groupMentioned = msg.kind === 'group' && (
            mCtx.state?.mention?.wasMentioned === true
            || msg.rawEventType === 'GROUP_AT_MESSAGE_CREATE'
            || (Array.isArray(msg.mentions) && msg.mentions.some((mention) => mention?.is_you === true))
        );
        if (groupMentioned) {
            try {
                const ackTarget = resolveReplyTarget(mCtx.replyTarget, replyLimiter, false);
                await bot.sendText(ackTarget, '已经接收到消息，正在处理，请稍后');
            }
            catch (ackErr) {
                logger.warn(\`im-qqbot: group ack failed: \${ackErr instanceof Error ? ackErr.message : String(ackErr)}\`);
            }
        }
${inboundCall}`;
    next = replaceOnce(
      next,
      inboundCall,
      ackHook,
      "bootstrap handleInbound anchor",
    );
  }

  const trackMarker = "// [qq-dota-reply-mention-track]";
  if (!next.includes(trackMarker)) {
    const inboundCall =
      "        await handleInbound(mCtx, manager, config, logger);";
    const trackHook = `        ${trackMarker}
        if (msg.kind === 'group' && mCtx.replyTarget?.targetId && msg.senderId) {
            pendingReplyMentions.set(mCtx.replyTarget.targetId, {
                msgId: mCtx.replyTarget.msgId,
                senderId: msg.senderId,
                mentioned: false,
            });
        }
${inboundCall}`;
    next = replaceOnce(
      next,
      inboundCall,
      trackHook,
      "bootstrap mention track anchor",
    );
  }

  const senderMarker = "// [qq-dota-reply-mention-sender]";
  if (!next.includes(senderMarker)) {
    const limiterLine = "    const replyLimiter = new ReplyLimiter({ limit: 4 });";
    const stateHelpers = `${limiterLine}
    ${senderMarker}
    const pendingReplyMentions = new Map();
    const consumeReplyMention = (target) => {
        if (target?.scope !== 'group' || !target.targetId)
            return undefined;
        const entry = pendingReplyMentions.get(target.targetId);
        if (!entry || entry.mentioned || !entry.senderId)
            return undefined;
        if (target.msgId && entry.msgId && target.msgId !== entry.msgId)
            return undefined;
        entry.mentioned = true;
        return entry.senderId;
    };
    const formatReplyMention = (senderId, content) => (content
        ? \`<qqbot-at-user id="\${senderId}" />\\n\${content}\`
        : \`<qqbot-at-user id="\${senderId}" />\`);`;
    next = replaceOnce(
      next,
      limiterLine,
      stateHelpers,
      "bootstrap replyLimiter anchor",
    );

    const sendMarkdownLine =
      "        sendMarkdown: (target, content, opts) => sendResolvedMarkdown(bot, resolveReplyTarget(target, replyLimiter, true), content, opts),";
    const wrappedSendMarkdown = `        sendMarkdown: (target, content, opts) => {
            const mentionUserId = consumeReplyMention(target);
            const finalContent = mentionUserId
                ? formatReplyMention(mentionUserId, content)
                : content;
            return sendResolvedMarkdown(bot, resolveReplyTarget(target, replyLimiter, true), finalContent, opts);
        },`;
    next = replaceOnce(
      next,
      sendMarkdownLine,
      wrappedSendMarkdown,
      "bootstrap sendMarkdown anchor",
    );
  }

  const deliverMarker = "// [qq-dota-reply-mention-deliver]";
  if (!next.includes(deliverMarker)) {
    const deliverLine =
      "    const deliverablesDeliverer = new DeliverablesDeliverer(sender, mediaSender, config, logger);";
    const deliverHook = `${deliverLine}
    ${deliverMarker}
    const originalDeliver = deliverablesDeliverer.deliver.bind(deliverablesDeliverer);
    deliverablesDeliverer.deliver = async (record, files) => {
        await originalDeliver(record, files);
        const mentionUserId = consumeReplyMention(record?.replyTarget);
        if (mentionUserId) {
            try {
                await sendResolvedMarkdown(
                    bot,
                    resolveReplyTarget(record.replyTarget, replyLimiter, true),
                    formatReplyMention(mentionUserId, ''),
                );
            }
            catch (mentionErr) {
                logger.warn(\`im-qqbot: post-media mention failed: \${mentionErr instanceof Error ? mentionErr.message : String(mentionErr)}\`);
            }
        }
    };
    globalThis[Symbol.for('qq-dota.group-delivery')] = {
        async sendImageAndFollowup(groupOpenid, localPath, followup) {
            const entry = pendingReplyMentions.get(groupOpenid);
            const baseTarget = {
                scope: 'group',
                targetId: groupOpenid,
                ...(entry?.msgId ? { msgId: entry.msgId } : {}),
            };
            await mediaSender.sendImage(baseTarget, { localPath });
            if (followup) {
                try {
                    await sender.sendMarkdown(baseTarget, followup);
                }
                catch (followupErr) {
                    logger.warn(\`im-qqbot: markdown followup failed, falling back to text: \${followupErr instanceof Error ? followupErr.message : String(followupErr)}\`);
                    try {
                        await bot.sendText(resolveReplyTarget(baseTarget, replyLimiter, false), followup);
                    }
                    catch (textErr) {
                        logger.warn(\`im-qqbot: text followup fallback failed: \${textErr instanceof Error ? textErr.message : String(textErr)}\`);
                    }
                }
            }
            else {
                const mentionUserId = consumeReplyMention(baseTarget);
                if (mentionUserId) {
                    try {
                        await sendResolvedMarkdown(
                            bot,
                            resolveReplyTarget(baseTarget, replyLimiter, true),
                            formatReplyMention(mentionUserId, ''),
                        );
                    }
                    catch (mentionErr) {
                        logger.warn(\`im-qqbot: post-image mention failed: \${mentionErr instanceof Error ? mentionErr.message : String(mentionErr)}\`);
                    }
                }
            }
        },
    };`;
    next = replaceOnce(
      next,
      deliverLine,
      deliverHook,
      "bootstrap deliverablesDeliverer anchor",
    );
  }
  return next;
}

function patchMiddlewares(source) {
  const marker = "// [qq-dota-circle-ingest]";
  let next = source;
  if (!next.includes(marker)) {
    next = replaceOnce(
      next,
      "export function setupMiddlewares(bot, config, manager, logger) {",
      `export function setupMiddlewares(bot, config, manager, logger, dshCtx) {\n    ${marker}`,
      "middleware setupMiddlewares signature",
    );
  }

  const existingHookMarker =
    "// Circle watch ingress runs after access control and before the @ mention gate.";
  if (next.includes(existingHookMarker)) {
    if (!next.includes("circle watch ingress message")) {
      next = replaceOnce(
        next,
        "        if (ctx.message.kind === 'group' && ctx.message.groupOpenid) {\n",
        "        if (ctx.message.kind === 'group' && ctx.message.groupOpenid) {\n" +
          "            logger.info(`im-qqbot: circle watch ingress message id=${ctx.message.messageId} type=${ctx.message.rawEventType}`);\n",
        "existing circle watch ingress body",
      );
    }
  } else {
    const insertionPoint =
      "    // 4. 群历史缓冲 — 放在门控之前，确保所有消息（含未 @bot）都计入上下文";
    const hook = `
    // Circle watch ingress runs after access control and before the @ mention gate.
    bot.use(async (ctx, next) => {
        if (ctx.message.kind === 'group' && ctx.message.groupOpenid) {
            logger.info(\`im-qqbot: circle watch ingress message id=\${ctx.message.messageId} type=\${ctx.message.rawEventType}\`);
            const attachments = Array.isArray(ctx.message.attachments)
                ? ctx.message.attachments.map((attachment) => ({
                    content_type: attachment?.content_type,
                    filename: attachment?.filename,
                    size: attachment?.size,
                }))
                : [];
            const mentioned = ctx.message.rawEventType === 'GROUP_AT_MESSAGE_CREATE'
                || (Array.isArray(ctx.message.mentions)
                    && ctx.message.mentions.some((mention) => mention?.is_you === true));
            try {
                await dshCtx.waterfall('qqbot/group-message', {
                    id: ctx.message.messageId,
                    groupOpenid: ctx.message.groupOpenid,
                    senderId: ctx.message.senderId,
                    senderName: messageSenderName(ctx.message),
                    content: ctx.message.content,
                    timestamp: ctx.message.timestamp,
                    mentioned,
                    rawEventType: ctx.message.rawEventType,
                    attachments,
                }, async () => undefined);
            }
            catch (err) {
                logger.warn(\`im-qqbot: circle watch ingress failed: \${err instanceof Error ? err.message : String(err)}\`);
            }
        }
        await next();
    });
`;
    next = replaceOnce(
      next,
      insertionPoint,
      `${hook}\n${insertionPoint}`,
      "middleware insertion point",
    );
  }

  const mentionAllMarker = "// [qq-dota-ignore-at-all]";
  if (!next.includes(mentionAllMarker)) {
    const guardAnchor =
      "    // Circle watch ingress runs after access control and before the @ mention gate.";
    const guard = `
    ${mentionAllMarker}
    bot.use(async (ctx, next) => {
        if (ctx.message.kind !== 'group') {
            return next();
        }
        const mentionsAll = Array.isArray(ctx.message.mentions)
            && ctx.message.mentions.some((mention) => mention?.scope === 'all');
        const content = typeof ctx.message.content === 'string' ? ctx.message.content : '';
        const textualMentionAll = /@全体(?:成员)?|@所有人|<@all>|<@everyone>/i.test(content);
        if (!mentionsAll && !textualMentionAll) {
            return next();
        }
        logger.info(\`im-qqbot: ignore group message mentioning all id=\${ctx.message.messageId}\`);
        ctx.stop('mention-all');
    });
`;
    next = replaceOnce(
      next,
      guardAnchor,
      `${guard}\n${guardAnchor}`,
      "middleware mention-all guard anchor",
    );
  }
  return next;
}

function patchSdkBot(source) {
  const marker = "// [qq-dota-circle-ingest-sdk]";
  if (source.includes(marker)) return source;
  const before = "        const augmented = { ...raw, replyTarget };";
  const after = `${before}
        ${marker}
        const circleIngest = globalThis[Symbol.for('qq-dota.circle-watch.ingest')];
        if (typeof circleIngest === 'function'
            && (raw.rawEventType === 'GROUP_MESSAGE_CREATE'
                || raw.rawEventType === 'GROUP_AT_MESSAGE_CREATE')) {
            try {
                await circleIngest(raw);
            }
            catch (err) {
                this.logger.warn?.(\`[qqbot] circle ingress failed: \${err instanceof Error ? err.message : String(err)}\`);
            }
        }`;
  return replaceOnce(source, before, after, "SDK inbound message anchor");
}

function replaceOnce(source, before, after, label) {
  const first = source.indexOf(before);
  if (first < 0) {
    throw new Error(`${label} was not found in dsh-qqbot ${SUPPORTED_VERSION}`);
  }
  if (source.indexOf(before, first + before.length) >= 0) {
    throw new Error(`${label} matched more than once in dsh-qqbot`);
  }
  return source.slice(0, first) + after + source.slice(first + before.length);
}

async function backupOnce(path) {
  const backup = `${path}.circle-ingest.bak`;
  try {
    await readFile(backup, "utf8");
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
    await copyFile(path, backup);
  }
}

function readArgument(name) {
  const index = process.argv.indexOf(name);
  if (index >= 0) return process.argv[index + 1];
  const prefix = `${name}=`;
  return process.argv.find((argument) => argument.startsWith(prefix))?.slice(
    prefix.length,
  );
}

async function resolveSdkRoot(packageRoot) {
  const candidates = [
    join(packageRoot, "node_modules/@tencent-connect/qqbot-nodejs"),
    join(dirname(packageRoot), "qqbot-nodejs"),
    join(
      dirname(dirname(packageRoot)),
      "@tencent-connect/qqbot-nodejs",
    ),
  ];
  for (const candidate of candidates) {
    try {
      await readFile(join(candidate, "package.json"), "utf8");
      return candidate;
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
  }
  throw new Error("qqbot-nodejs dependency directory was not found");
}
