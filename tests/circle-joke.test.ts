import assert from "node:assert/strict";
import test from "node:test";
import {
  appendCircleJokeHistory,
  buildCircleJokeDraftPrompt,
  buildCircleJokeEditPrompt,
  circleJokeSimilarity,
  filterCandidatesForEdit,
  isCircleJokeQuery,
  isUsableCircleJoke,
  normalizeCircleJoke,
  parseCircleJokeCandidates,
  parseCircleJokeHistory,
  parseEditedCircleJoke,
  prepareCircleJokeMaterial,
  selectBestFallbackCandidate,
  selectFinalCircleJoke,
  type CircleJokeCandidate,
  type CircleJokeHistoryEntry,
} from "../src/analysis/circle-joke.js";
import type { CircleJokeMaterial } from "../src/analysis/circle-watch.js";

test("detects circle joke commands without swallowing ordinary opinions", () => {
  assert.equal(isCircleJokeQuery("圈哥笑话"), true);
  assert.equal(isCircleJokeQuery("来个圈哥笑话"), true);
  assert.equal(isCircleJokeQuery("讲个圈哥的笑话"), true);
  assert.equal(isCircleJokeQuery("写个本周圈哥段子"), true);
  assert.equal(isCircleJokeQuery("根据本周圈黑圈白 Top 10 来个圈哥笑话"), true);
  assert.equal(isCircleJokeQuery("换个圈子段子"), true);

  assert.equal(isCircleJokeQuery("圈哥打得像个笑话"), false);
  assert.equal(isCircleJokeQuery("圈哥这波操作简直是个笑话"), false);
  assert.equal(isCircleJokeQuery("圈哥今天太强了"), false);
});

test("parses structured, fenced, and legacy candidate formats safely", () => {
  const fenced = [
    "```json",
    JSON.stringify({
      candidates: [
        {
          domain: "补刀",
          filter: "Misplaced Focus",
          hinge: "补刀不如辅助",
          joke: "最终成品：圈哥补刀不如辅助，队友问他在攒什么。圈哥：“攒一个解释。”",
        },
        {
          setup: "圈哥刚买活就冲进肉山坑",
          punchline: "队友问视野呢，他说我靠直觉给对面探雾。",
        },
        "圈黑一看地图：这空间够对面五个人开派对。",
        "已知事实：圈哥喜欢刷钱。",
        "圈哥这波得 -85 分，太离谱了。",
        "1. 第一条笑话\n2. 第二条笑话",
        "太短",
      ],
    }),
    "```",
  ].join("\n");

  const parsed = parseCircleJokeCandidates(fenced);
  assert.equal(parsed.length, 2);
  assert.deepEqual(parsed[0], {
    text: "圈哥补刀不如辅助，队友问他在攒什么。圈哥：“攒一个解释。”",
    domain: "补刀",
    filter: "Misplaced Focus",
    hinge: "补刀不如辅助",
  });
  assert.equal(
    parsed[1]?.text,
    "圈哥刚买活就冲进肉山坑\n队友问视野呢，他说我靠直觉给对面探雾。",
  );
});

test("parses fenced JSON and plain text from the editor while rejecting leaked JSON", () => {
  const fencedEdited = parseEditedCircleJoke(
    '```json\n{"joke":"【成品】圈哥二十分钟狂战还没出，语音里倒先把队友出装复盘完了。","domain":"出装节奏","filter":"Irony","hinge":"出装复盘"}\n```',
  );
  assert.deepEqual(fencedEdited, {
    text: "圈哥二十分钟狂战还没出，语音里倒先把队友出装复盘完了。",
    domain: "出装节奏",
    filter: "Irony",
    hinge: "出装复盘",
  });

  const plainEdited = parseEditedCircleJoke(
    "推荐成品：“圈哥喊大家别急着上高，结果自己先交买活去清远古。”",
  );
  assert.equal(
    plainEdited?.text,
    "圈哥喊大家别急着上高，结果自己先交买活去清远古。",
  );

  assert.equal(parseEditedCircleJoke('{"broken": true}'), undefined);
  assert.equal(
    isUsableCircleJoke("圈哥二十分钟狂战还没出，语音里先把队友出装复盘完了。"),
    true,
  );
  assert.equal(
    isUsableCircleJoke('{"joke":"圈哥补刀不如辅助，队友问他在攒什么。"}'),
    false,
  );
  assert.equal(
    normalizeCircleJoke("【笑话】最终成品：圈哥这波很稳。"),
    "圈哥这波很稳。",
  );
});

test("filters near-duplicate candidates and avoids repeating recent domains on fallback", () => {
  const recent: CircleJokeHistoryEntry[] = [
    {
      text: "圈哥一开大就买活，队友问他为什么不等人齐。圈哥：“我在给对面制造人数优势。”",
      at: "2026-11-29T08:00:00.000Z",
      domain: "买活",
      filter: "Irony",
      hinge: "开大买活",
    },
    {
      text: "圈哥中路被抓三次后发信号让辅助做视野，其实河道眼早就亮着。",
      at: "2026-11-29T07:00:00.000Z",
      domain: "视野",
      filter: "Misplaced Focus",
      hinge: "河道眼",
    },
  ];
  const candidates: CircleJokeCandidate[] = [
    {
      text: "圈哥一开大就买活，队友问为什么不等人齐。圈哥：“我在给对面制造人数优势。”",
      domain: "买活",
      filter: "Irony",
      hinge: "开大买活",
    },
    {
      text: "圈哥买活冲下路抢兵线，队友还在泉水读秒。",
      domain: "买活",
      filter: "Hyperbole",
      hinge: "买活抢线",
    },
    {
      text: "圈哥补刀不如辅助，队友问他在攒什么。圈哥：“攒一个赛后解释。”",
      domain: "补刀",
      filter: "Character",
      hinge: "补刀攒解释",
    },
  ];

  assert.ok(circleJokeSimilarity(candidates[0]!.text, recent[0]!.text) > 0.7);

  const filtered = filterCandidatesForEdit(candidates, recent);
  assert.equal(filtered.length, 2);
  assert.equal(filtered[0]?.domain, "买活");
  assert.equal(filtered[1]?.domain, "补刀");

  const fallback = selectBestFallbackCandidate(filtered, recent);
  assert.equal(fallback.domain, "补刀");

  const selectedWhenEditorRepeats = selectFinalCircleJoke(
    { text: candidates[0]!.text, domain: "买活" },
    filtered,
    recent,
  );
  assert.equal(selectedWhenEditorRepeats.domain, "补刀");
});

test("shuffles Top 10 material and includes material and recent metadata in prompts", () => {
  const sample: CircleJokeMaterial = {
    period: "year",
    startAt: 0,
    endAt: 1,
    white: [
      {
        rank: 1,
        senderId: "u1",
        senderName: "白1",
        content: "圈哥团战拉扯极强",
        messageAt: 1,
      },
      {
        rank: 2,
        senderId: "u2",
        senderName: "白2",
        content: "圈哥对线稳如老狗",
        messageAt: 2,
      },
    ],
    black: [
      {
        rank: 1,
        senderId: "u3",
        senderName: "黑1",
        content: "圈哥又去刷野不管高地",
        messageAt: 3,
      },
      {
        rank: 2,
        senderId: "u4",
        senderName: "黑2",
        content: "圈哥出装永远慢半拍",
        messageAt: 4,
      },
    ],
  };

  const prepared = prepareCircleJokeMaterial(sample, () => 0);
  assert.deepEqual(prepared.white, ["圈哥对线稳如老狗", "圈哥团战拉扯极强"]);
  assert.deepEqual(prepared.black, ["圈哥出装永远慢半拍", "圈哥又去刷野不管高地"]);

  const history = appendCircleJokeHistory(
    parseCircleJokeHistory({
      version: 1,
      groups: {
        g1: ["旧格式字符串笑话"],
      },
    }),
    "g1",
    {
      text: "圈哥在肉山坑外犹豫了十秒，最后决定先回泉水补瓶子。",
      domain: "肉山",
      filter: "Misplaced Focus",
      hinge: "肉山回泉水",
    },
    "2026-11-29T09:00:00.000Z",
  );
  const recent = history.groups.g1 ?? [];
  assert.equal(recent.length, 2);
  assert.equal(recent[1]?.text, "旧格式字符串笑话");

  const draftPrompt = buildCircleJokeDraftPrompt(prepared, recent);
  assert.match(draftPrompt, /Recent Dota behavior domains/);
  assert.match(draftPrompt, /肉山/);
  assert.match(draftPrompt, /圈哥对线稳如老狗/);

  const editPrompt = buildCircleJokeEditPrompt(
    [
      {
        text: "圈哥补刀不如辅助，队友问他在攒什么。圈哥：“攒一个解释。”",
        domain: "补刀",
        filter: "Character",
        hinge: "补刀攒解释",
      },
    ],
    prepared,
    recent,
  );
  assert.match(editPrompt, /Material JSON/);
  assert.match(editPrompt, /圈哥出装永远慢半拍/);
  assert.match(editPrompt, /Last two domains to avoid/);
});
