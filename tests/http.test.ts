import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "node:http";
import { once } from "node:events";
import { JsonLogger } from "../src/logger.js";
import { OpenDotaHttp } from "../src/dota/http.js";

test("retries transient upstream failures and returns JSON", async () => {
  let calls = 0;
  const server = createServer((request, response) => {
    calls += 1;
    if (request.url?.includes("boom")) {
      response.statusCode = calls === 1 ? 503 : 200;
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ ok: calls > 1 }));
      return;
    }
    response.statusCode = 200;
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ ok: true }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");

  const address = server.address();
  assert.ok(address && typeof address === "object");
  const client = new OpenDotaHttp(
    {
      baseUrl: `http://127.0.0.1:${address.port}`,
      apiKey: "not-used",
      proxyUrl: "",
      proxyUsername: "",
      proxyPassword: "",
      timeoutMs: 5_000,
      maxRetries: 1,
      rateLimitPerMinute: 60,
    },
    new JsonLogger("error"),
  );

  const result = await client.getJson<{ ok: boolean }>("/boom");
  assert.deepEqual(result, { ok: true });
  assert.equal(calls, 2);
  await client.close();
  server.close();
  await once(server, "close");
});
