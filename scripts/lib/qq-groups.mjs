import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export function qqGroupPrefsPaths(environment = process.env) {
  return [
    environment.DOTA_QQBOT_DATA_DIR
      ? join(resolve(environment.DOTA_QQBOT_DATA_DIR), "model-prefs.json")
      : "",
    environment.QQBOT_DATA_DIR
      ? join(resolve(environment.QQBOT_DATA_DIR), "model-prefs.json")
      : "",
    join(homedir(), ".dsh-qqbot", "model-prefs.json"),
  ].filter(Boolean);
}

export async function loadQqGroupSessions(prefsPaths = qqGroupPrefsPaths()) {
  for (const path of prefsPaths) {
    try {
      const prefs = JSON.parse(await readFile(path, "utf8"));
      const seen = new Set();
      return Object.entries(prefs?.sessionIds || {})
        .map(([sessionKey, sessionId]) => {
          const match = sessionKey.match(/^qqbot:[^:]+:group:(.+)$/);
          if (!match || typeof sessionId !== "string") return undefined;
          const groupOpenid = match[1];
          if (!groupOpenid || seen.has(groupOpenid)) return undefined;
          seen.add(groupOpenid);
          return { groupOpenid, sessionId };
        })
        .filter(Boolean);
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
  }
  return [];
}
