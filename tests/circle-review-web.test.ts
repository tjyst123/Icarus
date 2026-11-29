import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { CircleWatchStore } from "../src/analysis/sqlite-store.js";
import { startCircleReviewServer } from "../src/web/circle-review-server.js";

test("serves nickname login, period review pages and averaged scores", async () => {
  const directory = await mkdtemp(join(tmpdir(), "qq-circle-web-"));
  const now = Date.parse("2026-11-28T10:00:00.000Z");
  const store = new CircleWatchStore({ directory, now: () => now });
  const records = [
    ["web-black", "black-user", "圈黑群友", "圈哥这波真的不行", "black", -72],
    ["web-white", "white-user", "圈白群友", "圈哥这波太稳了", "white", 68],
    ["web-neutral", "neutral-user", "中立群友", "圈哥这波不好说", "neutral", 0],
  ] as const;
  for (const [messageId, senderId, senderName, content, stance, score] of records) {
    await store.recordOpinion({
      messageId,
      groupKey: "group-web",
      senderId,
      senderName,
      content,
      context: [],
      stance,
      score,
      reason: "网页评审测试",
      messageAt: now,
      analyzedAt: new Date(now).toISOString(),
    });
  }
  const invite = await store.createReviewInvite("group-web");
  const running = await startCircleReviewServer({
    directory,
    host: "127.0.0.1",
    port: 0,
    now: () => now,
    staticDir: resolve(process.cwd(), "web/circle-review"),
  });
  const address = running.server.address();
  assert.ok(address && typeof address === "object");
  const origin = `http://127.0.0.1:${address.port}`;

  try {
    const page = await fetch(`${origin}/r/${invite.token}`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /设置你的评审昵称/);
    assert.equal(page.headers.get("x-frame-options"), "DENY");

    const invalid = await fetch(`${origin}/r/invalid-token-value-123456`);
    assert.equal(invalid.status, 404);
    assert.equal((await fetch(`${origin}/api/session`)).status, 401);

    const firstJoin = await joinReview(
      origin,
      invite.token,
      "甲评审",
    );
    assert.equal(firstJoin.status, 200);
    assert.match(
      firstJoin.headers.get("set-cookie") ?? "",
      /HttpOnly; Path=\/; SameSite=Lax/,
    );
    const firstCookie = cookieFrom(firstJoin);
    const duplicate = await joinReview(origin, invite.token, "甲评审");
    assert.equal(duplicate.status, 409);

    const session = await fetch(`${origin}/api/session`, {
      headers: { cookie: firstCookie },
    });
    assert.deepEqual(await session.json(), {
      reviewerLabel: "甲评审",
      privacyNote: "昵称仅用于区分群内评审身份；页面不会展示 QQ OpenID。",
    });

    const reviewsResponse = await fetch(
      `${origin}/api/reviews?period=week&offset=current`,
      { headers: { cookie: firstCookie } },
    );
    assert.equal(reviewsResponse.status, 200);
    const reviews = (await reviewsResponse.json()) as {
      totals: Record<string, number>;
      reviewedByMe: number;
      entries: Array<{
        reviewCode: string;
        content: string;
        boardStance: string;
      }>;
    };
    assert.deepEqual(reviews.totals, {
      black: 1,
      white: 1,
      neutral: 1,
    });
    assert.equal(reviews.entries.length, 3);
    assert.equal(reviews.reviewedByMe, 0);
    assert.doesNotMatch(JSON.stringify(reviews), /group-web/);
    const white = reviews.entries.find(
      (entry) => entry.boardStance === "white",
    );
    assert.ok(white);

    const firstScore = await rate(
      origin,
      firstCookie,
      white.reviewCode,
      30,
    );
    assert.equal(firstScore.status, 200);
    const firstBody = (await firstScore.json()) as {
      actualScore: number;
      manualCount: number;
      myScore: number;
    };
    assert.equal(firstBody.actualScore, 30);
    assert.equal(firstBody.manualCount, 1);
    assert.equal(firstBody.myScore, 30);

    const secondJoin = await joinReview(origin, invite.token, "乙评审");
    assert.equal(secondJoin.status, 200);
    const secondCookie = cookieFrom(secondJoin);
    const secondScore = await rate(
      origin,
      secondCookie,
      white.reviewCode,
      70,
    );
    const secondBody = (await secondScore.json()) as {
      actualScore: number;
      manualAverage: number;
      manualCount: number;
    };
    assert.equal(secondBody.actualScore, 50);
    assert.equal(secondBody.manualAverage, 50);
    assert.equal(secondBody.manualCount, 2);

    const refreshed = await fetch(
      `${origin}/api/reviews?period=week&offset=current`,
      { headers: { cookie: firstCookie } },
    );
    const refreshedBody = (await refreshed.json()) as {
      reviewedByMe: number;
      entries: Array<{
        reviewCode: string;
        actualScore: number;
        myScore?: number;
      }>;
    };
    assert.equal(refreshedBody.reviewedByMe, 1);
    const refreshedWhite = refreshedBody.entries.find(
      (entry) => entry.reviewCode === white.reviewCode,
    );
    assert.equal(refreshedWhite?.actualScore, 50);
    assert.equal(refreshedWhite?.myScore, 30);

    const health = await fetch(`${origin}/health`);
    assert.deepEqual(await health.json(), { ok: true });

    const crossSite = await fetch(`${origin}/api/join`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "sec-fetch-site": "cross-site",
      },
      body: JSON.stringify({
        inviteToken: invite.token,
        nickname: "跨站用户",
      }),
    });
    assert.equal(crossSite.status, 403);
  } finally {
    store.close();
    await running.close();
    await rm(directory, { recursive: true, force: true });
  }
});

async function joinReview(origin: string, inviteToken: string, nickname: string) {
  return fetch(`${origin}/api/join`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ inviteToken, nickname }),
  });
}

async function rate(
  origin: string,
  cookie: string,
  reviewCode: string,
  score: number,
) {
  return fetch(`${origin}/api/scores`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      cookie,
    },
    body: JSON.stringify({
      period: "week",
      offset: "current",
      reviewCode,
      score,
    }),
  });
}

function cookieFrom(response: Response): string {
  const raw = response.headers.get("set-cookie");
  assert.ok(raw);
  return raw.split(";")[0] ?? "";
}
