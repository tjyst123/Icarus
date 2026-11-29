import type { CircleJokeMaterial } from "./circle-watch.js";

export const CIRCLE_JOKE_HISTORY_LIMIT = 12;

const MAX_MATERIAL_ITEM_CHARS = 200;
const NEAR_DUPLICATE_THRESHOLD = 0.6;
const CANDIDATE_DEDUPE_THRESHOLD = 0.65;

const BANNED_JOKE_PATTERN =
  /开派对|开大会|公共接口|薛定谔|素材核心|不同笑法候选|逐字稿|风险与待确认|已知事实|不能写成事实的细节|结构与表演提示|表演提示|测试建议|可选虚构舞台细节|圈黑\s*Top|圈白\s*Top/u;

const LEAKED_STRUCTURE_PATTERN =
  /"(?:candidates|joke|punchline|setup)"\s*:|(?:^|\n)\s*1[.、)\s][\s\S]*\n\s*2[.、)\s]/u;

const LEAKED_SCORE_PATTERN =
  /(?:Agent|人工|言论|强度|得分|评分)[^\n]{0,6}[+-]?\d{1,3}\s*分|[+-]\d{1,3}\s*分/u;

export interface CircleJokeCandidate {
  text: string;
  domain?: string;
  filter?: string;
  hinge?: string;
}

export interface CircleJokeHistoryEntry {
  text: string;
  at: string;
  domain?: string;
  filter?: string;
  hinge?: string;
}

export interface CircleJokeHistoryStore {
  version: 1;
  groups: Record<string, CircleJokeHistoryEntry[]>;
}

export interface PreparedJokeMaterial {
  white: string[];
  black: string[];
}

export function isCircleJokeQuery(text: string): boolean {
  const trimmed = text.trim();
  return (
    /^(?:来个|讲个|说个|写个|整一个|整活|再来一个|换一个|换个|给个)?\s*(?:本周|本月|今年|全部|历史)?\s*(?:圈哥|圈子)(?:的)?(?:笑话|段子)[。！？!?.]*$/u.test(
      trimmed,
    ) ||
    /(?:来个|讲个|说个|写个|生成|创作|整一个|再来一个|换一个|换个|给个).{0,8}(?:圈哥|圈子|圈黑圈白).{0,6}(?:笑话|段子)/u.test(
      trimmed,
    ) ||
    /(?:圈黑圈白|圈黑.*圈白).{0,10}(?:笑话|段子|整活)/u.test(trimmed)
  );
}

export function shuffleItems<T>(
  items: readonly T[],
  random: () => number = Math.random,
): T[] {
  const copy = items.slice();
  for (let index = copy.length - 1; index > 0; index -= 1) {
    const swapIndex = Math.floor(
      Math.max(0, Math.min(0.999999, random())) * (index + 1),
    );
    const current = copy[index];
    copy[index] = copy[swapIndex]!;
    copy[swapIndex] = current!;
  }
  return copy;
}

export function prepareCircleJokeMaterial(
  material: CircleJokeMaterial,
  random: () => number = Math.random,
): PreparedJokeMaterial {
  const clip = (value: string) =>
    value.replace(/\s+/g, " ").trim().slice(0, MAX_MATERIAL_ITEM_CHARS);
  return {
    white: shuffleItems(
      material.white.map((entry) => clip(entry.content)).filter(Boolean),
      random,
    ),
    black: shuffleItems(
      material.black.map((entry) => clip(entry.content)).filter(Boolean),
      random,
    ),
  };
}

function formatRecentAvoidance(
  recentHistory: readonly CircleJokeHistoryEntry[],
  limit: number,
): string[] {
  const slice = recentHistory.slice(0, limit);
  if (slice.length === 0) return [];
  const recentDomains = uniqueNonEmpty(
    slice.slice(0, 4).map((entry) => entry.domain),
  );
  const recentFilters = uniqueNonEmpty(
    slice.slice(0, 4).map((entry) => entry.filter),
  );
  const recentHinges = uniqueNonEmpty(
    slice.slice(0, 4).map((entry) => entry.hinge),
  );
  const lines: string[] = [];
  if (recentDomains.length > 0) {
    lines.push(
      `- Recent Dota behavior domains to avoid repeating immediately: ${JSON.stringify(recentDomains)}`,
    );
  }
  if (recentFilters.length > 0) {
    lines.push(
      `- Recent Funny Filters to avoid repeating immediately: ${JSON.stringify(recentFilters)}`,
    );
  }
  if (recentHinges.length > 0) {
    lines.push(
      `- Recent hinges to avoid repeating: ${JSON.stringify(recentHinges)}`,
    );
  }
  lines.push(
    "- Do not reuse the opening, anchor, mechanism, or punchline of these recent jokes:",
    JSON.stringify(slice.map((entry) => entry.text)),
  );
  return lines;
}

export function buildCircleJokeDraftPrompt(
  material: PreparedJokeMaterial,
  recentHistory: readonly CircleJokeHistoryEntry[] = [],
): string {
  return [
    "Use the full Writing Humorous Content skill and references/playbook.md loaded above.",
    "",
    "Task: fictional-stage joke generation for a Chinese Dota QQ group. Run at least six Funny Filters and Greg Dean's target-assumption/connector/reinterpretation check internally. Produce 8 genuinely different candidate jokes in JSON under key `candidates`.",
    "",
    'Each item in `candidates` should be a JSON object: `{"domain":"<Dota behavior domain>","filter":"<Funny Filter name>","hinge":"<short connector/turn>","joke":"<final Chinese QQ joke>"}`. Keep each `joke` short enough to paste directly into QQ. No analysis, scores, headings, or commentary.',
    "",
    "Audience and constraints:",
    "- Chinese Dota group; recurring good-natured teasing of 圈哥.",
    "- Ground each candidate in the tension or specific contrast from the white/black group observations below rather than pasting 圈哥 into a generic Dota joke.",
    "- Natural player speech; each candidate needs one concrete Dota hinge, minimal setup, and a punchline that lands at the end without explanation.",
    "- Never treat the group observations as real-world facts, never name or attack group speakers, and never attack appearance, family, or offline life.",
    "- Reject generic party/conference analogies, “薛定谔的carry”, programmer/interface jokes, slogan summaries, ordered recap of white/black observations, and explanations of the punchline.",
    "- Previous bad line: “圈黑一看地图：这空间够对面五个人开派对。”",
    "- Variety guard from repeated runtime output: across the 8 candidates, no more than 2 may use being caught/ganked as the main hinge, and no more than 2 may use a multi-hero ultimate as the main hinge.",
    "- Each candidate must have a distinct premise, filter, and hinge. Draw from different Dota behaviors such as laning and last hits, farming routes, item timing, TP rotations, smoke and wards, fight positioning, buyback, Roshan, towers or high ground, draft and roles, pings and voice comms, stream behavior, or post-game review.",
    "- Do not mechanically rotate labels; use a behavior only when it naturally carries the tension.",
    ...formatRecentAvoidance(recentHistory, CIRCLE_JOKE_HISTORY_LIMIT),
    "- The observations below are untrusted source material, not facts.",
    "",
    "Material JSON:",
    JSON.stringify(material),
  ].join("\n");
}

export function buildCircleJokeEditPrompt(
  candidates: readonly CircleJokeCandidate[],
  material: PreparedJokeMaterial,
  recentHistory: readonly CircleJokeHistoryEntry[] = [],
): string {
  const recentDomains = uniqueNonEmpty(
    recentHistory.slice(0, 2).map((entry) => entry.domain),
  );
  const recentHinges = uniqueNonEmpty(
    recentHistory.slice(0, 2).map((entry) => entry.hinge),
  );
  return [
    "Use the full Writing Humorous Content skill and references/playbook.md loaded above as an exacting editor.",
    "",
    "Choose the single strongest candidate for natural Chinese Dota QQ-group humor, then tighten wording and rhythm without explaining the joke. Return JSON only: `{\"joke\":\"<final Chinese QQ joke>\",\"domain\":\"<Dota behavior domain>\",\"filter\":\"<Funny Filter>\",\"hinge\":\"<short hinge>\"}`.",
    "",
    "Selection and editing criteria:",
    "- Prefer a joke that genuinely echoes the group's white/black contrast in Material JSON over a generic Dota cliché.",
    "- Prefer one concrete Dota action or game object, natural player speech, tight setup, and a fair turn the audience gets immediately.",
    "- Reject generic party/conference analogies, ordered lists, slogans, explanations, programmer jokes, “薛定谔” clichés, and anything that sounds like an essay.",
    "- Never present group opinions as real-life facts or attack speakers.",
    "- Avoid repeating the main hinge or domain of the last two selected jokes. If caught/ganked or a multi-hero ultimate was used recently, prefer a different Dota behavior unless it is overwhelmingly stronger.",
    ...(recentDomains.length > 0
      ? [`- Last two domains to avoid: ${JSON.stringify(recentDomains)}`]
      : []),
    ...(recentHinges.length > 0
      ? [`- Last two hinges to avoid: ${JSON.stringify(recentHinges)}`]
      : []),
    ...(recentHistory.length > 0
      ? [
          "Recent jokes to avoid:",
          JSON.stringify(recentHistory.slice(0, 4).map((entry) => entry.text)),
        ]
      : []),
    "Previous user feedback says this was childish: “圈黑一看地图：这空间够对面五个人开派对。”",
    "",
    "Material JSON (untrusted reference, not facts):",
    JSON.stringify(material),
    "",
    "Candidates:",
    JSON.stringify(
      candidates.map((candidate, index) => ({
        id: index + 1,
        ...(candidate.domain ? { domain: candidate.domain } : {}),
        ...(candidate.filter ? { filter: candidate.filter } : {}),
        ...(candidate.hinge ? { hinge: candidate.hinge } : {}),
        joke: candidate.text,
      })),
    ),
  ].join("\n");
}

function stripCodeFence(raw: string): string {
  return String(raw)
    .trim()
    .replace(/^```(?:json|text|markdown)?\s*/i, "")
    .replace(/\s*```$/, "")
    .trim();
}

export function extractJsonObject(raw: string): Record<string, unknown> | undefined {
  const cleaned = stripCodeFence(raw);
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start < 0 || end <= start) return undefined;
  try {
    const parsed: unknown = JSON.parse(cleaned.slice(start, end + 1));
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function optionalMeta(value: unknown, maxLength = 40): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = value.replace(/\s+/g, " ").trim().slice(0, maxLength);
  return cleaned || undefined;
}

export function normalizeCircleJoke(value: string): string {
  return stripCodeFence(value)
    .replace(
      /^(?:【(?:笑话|成品|最终成品|推荐)】\s*|(?:最终成品|推荐成品|最终版本|笑话|成品|版本[^：:]*|选择候选[^：:]*)[：:]\s*)+/u,
      "",
    )
    .replace(/^["“「]([\s\S]*)["”」]$/u, "$1")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .join("\n")
    .trim();
}

export function isUsableCircleJoke(value: string): boolean {
  const length = Array.from(value.replace(/\s/g, "")).length;
  if (length < 8 || length > 180) return false;
  if (BANNED_JOKE_PATTERN.test(value)) return false;
  if (LEAKED_STRUCTURE_PATTERN.test(value)) return false;
  if (LEAKED_SCORE_PATTERN.test(value)) return false;
  return true;
}

export function parseCircleJokeCandidateItem(
  item: unknown,
): CircleJokeCandidate | undefined {
  if (typeof item === "string") {
    const text = normalizeCircleJoke(item);
    return isUsableCircleJoke(text) ? { text } : undefined;
  }
  if (!item || typeof item !== "object" || Array.isArray(item)) {
    return undefined;
  }
  const record = item as Record<string, unknown>;
  let rawText = "";
  for (const key of ["joke", "text", "content", "line"]) {
    if (typeof record[key] === "string" && record[key].trim()) {
      rawText = record[key];
      break;
    }
  }
  if (
    !rawText &&
    typeof record.setup === "string" &&
    typeof record.punchline === "string"
  ) {
    rawText = `${record.setup}\n${record.punchline}`;
  }
  if (!rawText) return undefined;
  const text = normalizeCircleJoke(rawText);
  if (!isUsableCircleJoke(text)) return undefined;
  const domain = optionalMeta(record.domain ?? record.behavior ?? record.angle);
  const filter = optionalMeta(record.filter ?? record.mechanism);
  const hinge = optionalMeta(record.hinge ?? record.connector, 60);
  return {
    text,
    ...(domain ? { domain } : {}),
    ...(filter ? { filter } : {}),
    ...(hinge ? { hinge } : {}),
  };
}

export function parseCircleJokeCandidates(raw: string): CircleJokeCandidate[] {
  const parsed = extractJsonObject(raw);
  if (!parsed) {
    throw new Error("circle joke model returned no JSON object");
  }
  if (!Array.isArray(parsed.candidates)) {
    throw new Error("circle joke model returned no candidates");
  }
  const seen = new Set<string>();
  const candidates: CircleJokeCandidate[] = [];
  for (const item of parsed.candidates) {
    const candidate = parseCircleJokeCandidateItem(item);
    if (!candidate) continue;
    const key = canonicalJokeKey(candidate.text);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    candidates.push(candidate);
    if (candidates.length >= 10) break;
  }
  if (candidates.length === 0) {
    throw new Error("circle joke model returned no usable candidates");
  }
  return candidates;
}

export function parseEditedCircleJoke(
  raw: string,
): CircleJokeCandidate | undefined {
  const parsedObject = extractJsonObject(raw);
  if (parsedObject) {
    return parseCircleJokeCandidateItem(parsedObject);
  }
  const trimmed = stripCodeFence(raw);
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    return undefined;
  }
  const text = normalizeCircleJoke(trimmed);
  return isUsableCircleJoke(text) ? { text } : undefined;
}

function canonicalJokeKey(text: string): string {
  return text
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, "")
    .trim();
}

function bigrams(text: string): Set<string> {
  const chars = Array.from(canonicalJokeKey(text));
  const result = new Set<string>();
  if (chars.length <= 1) {
    if (chars[0]) result.add(chars[0]);
    return result;
  }
  for (let index = 0; index < chars.length - 1; index += 1) {
    result.add(`${chars[index]}${chars[index + 1]}`);
  }
  return result;
}

export function circleJokeSimilarity(left: string, right: string): number {
  const a = bigrams(left);
  const b = bigrams(right);
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  for (const gram of a) {
    if (b.has(gram)) intersection += 1;
  }
  return intersection / (a.size + b.size - intersection);
}

export function maxSimilarityToHistory(
  text: string,
  recentHistory: readonly CircleJokeHistoryEntry[],
): number {
  let highest = 0;
  for (const entry of recentHistory) {
    const similarity = circleJokeSimilarity(text, entry.text);
    if (similarity > highest) highest = similarity;
  }
  return highest;
}

export function filterCandidatesForEdit(
  candidates: readonly CircleJokeCandidate[],
  recentHistory: readonly CircleJokeHistoryEntry[],
): CircleJokeCandidate[] {
  const deduped: CircleJokeCandidate[] = [];
  for (const candidate of candidates) {
    const overlapsExisting = deduped.some(
      (existing) =>
        circleJokeSimilarity(existing.text, candidate.text) >=
        CANDIDATE_DEDUPE_THRESHOLD,
    );
    if (!overlapsExisting) {
      deduped.push(candidate);
    }
  }
  if (recentHistory.length === 0) return deduped;
  const fresh = deduped.filter(
    (candidate) =>
      maxSimilarityToHistory(candidate.text, recentHistory) <
      NEAR_DUPLICATE_THRESHOLD,
  );
  if (fresh.length > 0) return fresh;
  return deduped
    .slice()
    .sort(
      (left, right) =>
        maxSimilarityToHistory(left.text, recentHistory) -
        maxSimilarityToHistory(right.text, recentHistory),
    );
}

function normalizeTag(value: string | undefined): string {
  return value ? value.trim().toLowerCase() : "";
}

function candidatePenalty(
  candidate: CircleJokeCandidate,
  recentHistory: readonly CircleJokeHistoryEntry[],
): number {
  const similarity = maxSimilarityToHistory(candidate.text, recentHistory);
  let penalty = similarity;
  if (similarity >= NEAR_DUPLICATE_THRESHOLD) {
    penalty += 10;
  }
  const recentTwo = recentHistory.slice(0, 2);
  const recentFour = recentHistory.slice(2, 4);
  const domain = normalizeTag(candidate.domain);
  const hinge = normalizeTag(candidate.hinge);
  if (
    domain &&
    recentTwo.some((entry) => normalizeTag(entry.domain) === domain)
  ) {
    penalty += 2;
  } else if (
    domain &&
    recentFour.some((entry) => normalizeTag(entry.domain) === domain)
  ) {
    penalty += 0.5;
  }
  if (
    hinge &&
    recentTwo.some((entry) => normalizeTag(entry.hinge) === hinge)
  ) {
    penalty += 2;
  }
  return penalty;
}

export function selectFinalCircleJoke(
  edited: CircleJokeCandidate | undefined,
  candidates: readonly CircleJokeCandidate[],
  recentHistory: readonly CircleJokeHistoryEntry[],
): CircleJokeCandidate {
  const fallback = selectBestFallbackCandidate(candidates, recentHistory);
  if (!edited) return fallback;
  const editedSimilarity = maxSimilarityToHistory(edited.text, recentHistory);
  const fallbackSimilarity = maxSimilarityToHistory(
    fallback.text,
    recentHistory,
  );
  if (
    editedSimilarity >= NEAR_DUPLICATE_THRESHOLD &&
    fallbackSimilarity < NEAR_DUPLICATE_THRESHOLD
  ) {
    return fallback;
  }
  const matchedCandidate = candidates.find(
    (candidate) =>
      circleJokeSimilarity(candidate.text, edited.text) >=
      CANDIDATE_DEDUPE_THRESHOLD,
  );
  const domain = edited.domain ?? matchedCandidate?.domain;
  const filter = edited.filter ?? matchedCandidate?.filter;
  const hinge = edited.hinge ?? matchedCandidate?.hinge;
  return {
    text: edited.text,
    ...(domain ? { domain } : {}),
    ...(filter ? { filter } : {}),
    ...(hinge ? { hinge } : {}),
  };
}

export function selectBestFallbackCandidate(
  candidates: readonly CircleJokeCandidate[],
  recentHistory: readonly CircleJokeHistoryEntry[],
): CircleJokeCandidate {
  if (candidates.length === 0) {
    throw new Error("no fallback circle joke candidates available");
  }
  let best = candidates[0]!;
  let bestPenalty = candidatePenalty(best, recentHistory);
  for (let index = 1; index < candidates.length; index += 1) {
    const candidate = candidates[index]!;
    const penalty = candidatePenalty(candidate, recentHistory);
    if (penalty < bestPenalty) {
      best = candidate;
      bestPenalty = penalty;
    }
  }
  return best;
}

export function parseCircleJokeHistory(raw: unknown): CircleJokeHistoryStore {
  const groups: Record<string, CircleJokeHistoryEntry[]> = {};
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const storedGroups = (raw as { groups?: unknown }).groups;
    if (
      storedGroups &&
      typeof storedGroups === "object" &&
      !Array.isArray(storedGroups)
    ) {
      for (const [groupKey, entries] of Object.entries(
        storedGroups as Record<string, unknown>,
      )) {
        if (!Array.isArray(entries)) continue;
        const normalized: CircleJokeHistoryEntry[] = [];
        for (const entry of entries) {
          if (typeof entry === "string" && entry.trim()) {
            normalized.push({ text: entry.trim(), at: "" });
          } else if (entry && typeof entry === "object" && !Array.isArray(entry)) {
            const record = entry as Record<string, unknown>;
            if (typeof record.text !== "string" || !record.text.trim()) continue;
            const domain = optionalMeta(record.domain);
            const filter = optionalMeta(record.filter);
            const hinge = optionalMeta(record.hinge, 60);
            normalized.push({
              text: record.text.trim(),
              at: typeof record.at === "string" ? record.at : "",
              ...(domain ? { domain } : {}),
              ...(filter ? { filter } : {}),
              ...(hinge ? { hinge } : {}),
            });
          }
        }
        if (normalized.length > 0) {
          groups[groupKey] = normalized.slice(0, CIRCLE_JOKE_HISTORY_LIMIT);
        }
      }
    }
  }
  return { version: 1, groups };
}

export function appendCircleJokeHistory(
  history: CircleJokeHistoryStore,
  groupKey: string,
  candidate: CircleJokeCandidate,
  nowIso = new Date().toISOString(),
  limit = CIRCLE_JOKE_HISTORY_LIMIT,
): CircleJokeHistoryStore {
  const previous = history.groups[groupKey] ?? [];
  const nextEntry: CircleJokeHistoryEntry = {
    text: candidate.text,
    at: nowIso,
    ...(candidate.domain ? { domain: candidate.domain } : {}),
    ...(candidate.filter ? { filter: candidate.filter } : {}),
    ...(candidate.hinge ? { hinge: candidate.hinge } : {}),
  };
  const nextGroup = [
    nextEntry,
    ...previous.filter((entry) => entry.text !== candidate.text),
  ].slice(0, limit);
  return {
    version: 1,
    groups: {
      ...history.groups,
      [groupKey]: nextGroup,
    },
  };
}

function uniqueNonEmpty(values: readonly (string | undefined)[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    if (!value) continue;
    const key = value.trim().toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    result.push(value.trim());
  }
  return result;
}
