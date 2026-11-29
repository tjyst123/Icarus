import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  buildLiveMessage,
  groupsNeedingNotification,
  parseBilibiliLiveDetail,
  parseBilibiliRoomInfo,
  readLiveMonitorState,
  writeLiveMonitorState,
  type LiveMonitorState,
} from "../src/bilibili/live.js";

test("parses the Bilibili room state and builds a safe room URL", () => {
  const status = parseBilibiliRoomInfo(
    {
      roomStatus: 1,
      liveStatus: 0,
      roomid: 26881301,
      title: "  man,\n what can I say  ",
    },
    4875349,
  );

  assert.deepEqual(status, {
    uid: 4875349,
    roomId: 26881301,
    live: false,
    title: "man, what can I say",
    roomUrl: "https://live.bilibili.com/26881301",
    liveTime: null,
    broadcastKey: "26881301:offline",
  });
});

test("rejects malformed Bilibili room responses", () => {
  assert.throws(
    () => parseBilibiliRoomInfo({ liveStatus: 1 }, 4875349),
    /missing live state/,
  );
});

test("requires the current Bilibili broadcast time for live delivery", () => {
  const status = parseBilibiliRoomInfo(
    { roomStatus: 1, liveStatus: 1, roomid: 26881301, title: "旧标题" },
    4875349,
  );
  const live = parseBilibiliLiveDetail(
    status,
    {
      uid: 4875349,
      room_id: 26881301,
      live_status: 1,
      live_time: "2026-11-29 20:00:00",
      title: "Dota 上分",
    },
    4875349,
  );
  assert.equal(live.liveTime, "2026-11-29 20:00:00");
  assert.equal(live.broadcastKey, "26881301:2026-11-29 20:00:00");
  assert.equal(live.title, "Dota 上分");
  assert.throws(
    () =>
      parseBilibiliLiveDetail(
        status,
        {
          uid: 4875349,
          room_id: 26881301,
          live_status: 1,
          live_time: "0000-00-00 00:00:00",
        },
        4875349,
      ),
    /broadcast time/,
  );
});

test("notifies each group once per broadcast", () => {
  const status = {
    ...parseBilibiliLiveDetail(
      parseBilibiliRoomInfo(
        { roomStatus: 1, liveStatus: 1, roomid: 26881301, title: "开播" },
        4875349,
      ),
      {
        uid: 4875349,
        room_id: 26881301,
        live_status: 1,
        live_time: "2026-11-29 20:00:00",
        title: "开播",
      },
      4875349,
    ),
  };
  const state: LiveMonitorState = {
    version: 1,
    deliveries: {
      "group-a": {
        broadcastKey: "26881301:2026-11-28 20:00:00",
        deliveredAt: "2026-11-28T12:00:00.000Z",
        roomUrl: status.roomUrl,
        title: "上一场",
      },
      "group-b": {
        broadcastKey: status.broadcastKey,
        deliveredAt: "2026-11-29T12:00:00.000Z",
        roomUrl: status.roomUrl,
        title: "开播",
      },
    },
  };

  assert.deepEqual(
    groupsNeedingNotification(state, status, [
      "group-a",
      "group-b",
      "group-c",
      "group-a",
    ]),
    ["group-a", "group-c"],
  );
  assert.deepEqual(
    groupsNeedingNotification(state, { ...status, live: false }, ["group-a"]),
    [],
  );
});

test("builds the live notification text", () => {
  const status = {
    ...parseBilibiliLiveDetail(
      parseBilibiliRoomInfo(
        { roomStatus: 1, liveStatus: 1, roomid: 26881301, title: "Dota 上分" },
        4875349,
      ),
      {
        uid: 4875349,
        room_id: 26881301,
        live_status: 1,
        live_time: "2026-11-29 20:00:00",
        title: "Dota 上分",
      },
      4875349,
    ),
  };
  assert.equal(
    buildLiveMessage("圈哥", status),
    "圈哥开播了！\n直播标题：Dota 上分\n直播间：https://live.bilibili.com/26881301",
  );
});

test("persists live delivery state atomically", async () => {
  const directory = await mkdtemp(join(tmpdir(), "icarus-bilibili-live-"));
  const path = join(directory, "nested", "state.json");
  try {
    assert.deepEqual(await readLiveMonitorState(path), {
      version: 1,
      deliveries: {},
    });
    const state: LiveMonitorState = {
      version: 1,
      lastObserved: {
        uid: 4875349,
        live: true,
        roomId: 26881301,
        broadcastKey: "26881301:2026-11-29 20:00:00",
        checkedAt: "2026-11-29T12:00:00.000Z",
      },
      deliveries: {
        "group-a": {
          broadcastKey: "26881301:2026-11-29 20:00:00",
          deliveredAt: "2026-11-29T12:00:01.000Z",
          roomUrl: "https://live.bilibili.com/26881301",
          title: "Dota 上分",
        },
      },
    };
    await writeLiveMonitorState(path, state);
    assert.deepEqual(await readLiveMonitorState(path), state);

    await writeFile(path, "{broken", "utf8");
    await assert.rejects(() => readLiveMonitorState(path));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
