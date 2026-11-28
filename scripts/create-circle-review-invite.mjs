import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const { CircleWatchStore } = await import(
  pathToFileURL(
    resolve(root, "dist/src/analysis/sqlite-store.js"),
  ).href
);

const groupKey = readArgument("--group");
const baseUrl = (
  readArgument("--base-url") ||
  process.env.CIRCLE_REVIEW_BASE_URL ||
  "http://127.0.0.1:8787"
).replace(/\/+$/, "");
const days = Number(readArgument("--days") || "180");
if (!Number.isFinite(days) || days < 1 || days > 3650) {
  throw new Error("--days must be between 1 and 3650");
}

const directory =
  process.env.DOTA_CIRCLE_WATCH_DIR ||
  resolve(process.env.DOTA_AGENT_ROOT || root, "data/circle-watch");
const store = new CircleWatchStore({ directory });
try {
  await store.ready();
  let targetGroup = groupKey;
  if (!targetGroup) {
    const groups = await store.listReviewGroupKeys();
    if (groups.length !== 1) {
      throw new Error(
        `expected exactly one review group, found ${groups.length}; pass --group <group_openid>`,
      );
    }
    targetGroup = groups[0];
  }
  const invite = await store.createReviewInvite(
    targetGroup,
    days * 24 * 60 * 60 * 1000,
  );
  console.log(
    JSON.stringify(
      {
        url: `${baseUrl}/r/${invite.token}`,
        expiresAt: new Date(invite.expiresAt).toISOString(),
      },
      null,
      2,
    ),
  );
} finally {
  store.close();
}

function readArgument(name) {
  const index = process.argv.indexOf(name);
  if (index >= 0) return process.argv[index + 1];
  const prefix = `${name}=`;
  return process.argv.find((argument) => argument.startsWith(prefix))?.slice(
    prefix.length,
  );
}
