import assert from "node:assert/strict";
import test from "node:test";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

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
      "export async function bootstrapGateway(ctx) {\n" +
        "    setupMiddlewares(bot, config, manager, logger);\n" +
        "    // ── 入站：经过中间件链后的消息交给 dsh agent ──\n" +
        "}\n",
    );
    await writeFile(
      join(gateway, "middleware-setup.js"),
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
    assert.match(middleware, /dshCtx\.waterfall\('qqbot\/group-message'/);
    assert.match(middleware, /circle watch ingress message/);
    assert.match(sdkBot, /qq-dota\.circle-watch\.ingest/);
    assert.match(middleware, /await next\(\);/);
    assert.ok(
      middleware.indexOf("qqbot/group-message") <
        middleware.indexOf("bot.use(mention);"),
      "circle ingest must run before the mention gate",
    );

    await run(process.execPath, [script, "--package", directory, "--check"]);
    await run(process.execPath, [script, "--package", directory]);
    const backup = await readFile(
      join(gateway, "middleware-setup.js.circle-ingest.bak"),
      "utf8",
    );
    assert.doesNotMatch(backup, /qqbot\/group-message/);
  } finally {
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
