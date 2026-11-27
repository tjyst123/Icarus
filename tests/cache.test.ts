import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileCache } from "../src/cache.js";

test("stores fresh cache entries and exposes expired entries as stale", async () => {
  const directory = await mkdtemp(join(tmpdir(), "qq-dota-cache-"));
  try {
    const cache = new FileCache(directory);
    await cache.set("player:1", { name: "test" });
    const fresh = await cache.getFresh<{ name: string }>("player:1", 60);
    assert.equal(fresh?.value.name, "test");
    assert.equal(fresh?.stale, false);

    const expired = await cache.getFresh("player:1", 0);
    assert.equal(expired, undefined);
    const stale = await cache.getAny<{ name: string }>("player:1");
    assert.equal(stale?.value.name, "test");
    assert.equal(stale?.stale, true);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
