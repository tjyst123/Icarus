import assert from "node:assert/strict";
import test from "node:test";
import { parseCommand } from "../src/commands.js";
import { normalizeAccountId, normalizeMatchId } from "../src/dota/ids.js";

test("normalizes account IDs and SteamID64", () => {
  assert.deepEqual(normalizeAccountId("70388657"), {
    accountId: 70388657,
    steamId64: "76561198030654385",
    inputKind: "account_id",
  });
  assert.deepEqual(normalizeAccountId("76561198030654385"), {
    accountId: 70388657,
    steamId64: "76561198030654385",
    inputKind: "steam_id64",
  });
  assert.equal(
    normalizeAccountId("https://steamcommunity.com/profiles/76561198030654385").accountId,
    70388657,
  );
});

test("rejects invalid account and match IDs", () => {
  assert.throws(() => normalizeAccountId("dendi"), /账号 ID/);
  assert.throws(() => normalizeMatchId("0"), /比赛 ID/);
});

test("parses Chinese account command and optional limit", () => {
  assert.deepEqual(parseCommand("账号 70388657 10"), {
    kind: "account",
    accountId: 70388657,
    steamId64: "76561198030654385",
    limit: 10,
  });
});

test("parses match, parse, help and unknown commands", () => {
  assert.deepEqual(parseCommand("比赛 9102627872"), {
    kind: "match",
    matchId: 9_102_627_872,
  });
  assert.deepEqual(parseCommand("解析 9102627872"), {
    kind: "parse",
    matchId: 9_102_627_872,
  });
  assert.equal(parseCommand("帮助").kind, "help");
  assert.equal(parseCommand("天气").kind, "error");
  assert.equal(parseCommand("账号 70388657 100").kind, "error");
});
