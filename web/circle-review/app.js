const state = {
  period: "week",
  offset: "current",
  stance: "all",
  search: "",
  unratedOnly: false,
  sort: "agent",
  entries: [],
  totals: { black: 0, white: 0, neutral: 0 },
  startAt: 0,
  endAt: 0,
  loading: false,
  queue: [],
  queueIndex: 0,
  queueScore: 0,
};

const elements = {
  app: document.querySelector("#app"),
  accessState: document.querySelector("#access-state"),
  accessHelp: document.querySelector("#access-help"),
  joinForm: document.querySelector("#join-form"),
  joinError: document.querySelector("#join-error"),
  nicknameInput: document.querySelector("#nickname-input"),
  reviewerLabel: document.querySelector("#reviewer-label"),
  privacyNote: document.querySelector("#privacy-note"),
  periodControl: document.querySelector("#period-control"),
  stanceControl: document.querySelector("#stance-control"),
  previousPeriod: document.querySelector("#previous-period"),
  searchInput: document.querySelector("#search-input"),
  unratedOnly: document.querySelector("#unrated-only"),
  sortSelect: document.querySelector("#sort-select"),
  statPeriod: document.querySelector("#stat-period"),
  statTotal: document.querySelector("#stat-total"),
  statReviewed: document.querySelector("#stat-reviewed"),
  statPending: document.querySelector("#stat-pending"),
  listTitle: document.querySelector("#list-title"),
  listMeta: document.querySelector("#list-meta"),
  loadingState: document.querySelector("#loading-state"),
  emptyState: document.querySelector("#empty-state"),
  errorState: document.querySelector("#error-state"),
  errorMessage: document.querySelector("#error-message"),
  retryButton: document.querySelector("#retry-button"),
  reviewGrid: document.querySelector("#review-grid"),
  startQueue: document.querySelector("#start-queue"),
  queueModal: document.querySelector("#queue-modal"),
  queueContent: document.querySelector("#queue-content"),
  queueEmpty: document.querySelector("#queue-empty"),
  queuePosition: document.querySelector("#queue-position"),
  queueProgressBar: document.querySelector("#queue-progress-bar"),
  queueSave: document.querySelector("#queue-save"),
  toast: document.querySelector("#toast"),
};

const PERIOD_LABELS = {
  week: "本周",
  month: "本月",
  year: "今年",
  all: "全部历史",
};

const STANCE_LABELS = {
  black: "圈黑",
  white: "圈白",
  neutral: "中立",
  unrelated: "无关",
};

const QUEUE_SCORES = [
  [-90, "强黑"],
  [-60, "圈黑"],
  [-30, "偏黑"],
  [0, "中立"],
  [30, "偏白"],
  [60, "圈白"],
  [90, "强白"],
];

let toastTimer;

async function initialize() {
  const response = await fetch("/api/session", {
    headers: { accept: "application/json" },
  });
  if (!response.ok) {
    elements.accessState.hidden = false;
    const inviteMatch = window.location.pathname.match(
      /^\/r\/([A-Za-z0-9_-]{20,})$/,
    );
    if (inviteMatch) {
      elements.joinForm.hidden = false;
      elements.accessHelp.textContent =
        "这是群专属评审入口。设置昵称后，本浏览器会保留你的评审身份。";
      elements.nicknameInput.focus();
    }
    return;
  }
  const session = await response.json();
  elements.reviewerLabel.textContent = session.reviewerLabel;
  elements.privacyNote.textContent = session.privacyNote;
  elements.app.hidden = false;
  await loadReviews();
}

async function joinReview(event) {
  event.preventDefault();
  const inviteMatch = window.location.pathname.match(
    /^\/r\/([A-Za-z0-9_-]{20,})$/,
  );
  if (!inviteMatch) return;
  const submit = elements.joinForm.querySelector('button[type="submit"]');
  submit.disabled = true;
  elements.joinError.hidden = true;
  try {
    const response = await fetch("/api/join", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify({
        inviteToken: inviteMatch[1],
        nickname: elements.nicknameInput.value,
      }),
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(body.error || "无法进入评审");
    }
    window.location.replace("/review");
  } catch (error) {
    elements.joinError.textContent =
      error instanceof Error ? error.message : String(error);
    elements.joinError.hidden = false;
  } finally {
    submit.disabled = false;
  }
}

async function loadReviews() {
  state.loading = true;
  showLoading();
  try {
    const params = new URLSearchParams({
      period: state.period,
      offset: state.offset,
    });
    const response = await fetch(`/api/reviews?${params}`, {
      headers: { accept: "application/json" },
    });
    if (response.status === 401) {
      elements.app.hidden = true;
      elements.accessState.hidden = false;
      return;
    }
    if (!response.ok) {
      const body = await response.json().catch(() => ({}));
      throw new Error(body.error || "评审数据加载失败");
    }
    const data = await response.json();
    state.entries = data.entries;
    state.totals = data.totals;
    state.startAt = data.startAt;
    state.endAt = data.endAt;
    render();
  } catch (error) {
    showError(error instanceof Error ? error.message : String(error));
  } finally {
    state.loading = false;
  }
}

function render() {
  elements.loadingState.hidden = true;
  elements.errorState.hidden = true;
  const filtered = filteredEntries();
  const reviewed = state.entries.filter((entry) => entry.myScore !== undefined).length;
  const total = state.entries.length;
  elements.statPeriod.textContent = periodLabel();
  elements.statTotal.textContent = String(total);
  elements.statReviewed.textContent = String(reviewed);
  elements.statPending.textContent = String(Math.max(0, total - reviewed));
  elements.listTitle.textContent = stanceLabel();
  elements.listMeta.textContent = `${formatDate(state.startAt)} 至 ${formatDate(state.endAt)} · 显示 ${filtered.length} / ${total} 条`;
  elements.previousPeriod.disabled = state.period === "all";
  elements.previousPeriod.classList.toggle(
    "active",
    state.offset === "previous" && state.period !== "all",
  );
  elements.previousPeriod.textContent =
    state.offset === "previous" && state.period !== "all"
      ? "回到当前周期"
      : "上一周期";

  elements.reviewGrid.replaceChildren();
  elements.emptyState.hidden = filtered.length > 0;
  elements.reviewGrid.hidden = filtered.length === 0;
  for (const entry of filtered) {
    elements.reviewGrid.append(renderCard(entry));
  }
}

function renderCard(entry) {
  const card = node("article", "review-card");
  card.dataset.stance = entry.stance;

  const top = node("div", "card-topline");
  const badge = node("span", "stance-badge", STANCE_LABELS[entry.stance] || "中立");
  const code = node("span", "review-code", entry.reviewCode);
  top.append(badge, code);

  const content = node("p", "review-content", entry.content);
  const reason = node(
    "p",
    "agent-reason",
    entry.reason ? `Agent 判断：${entry.reason}` : "Agent 未保留判断理由",
  );

  const meta = node("div", "card-meta");
  meta.append(
    node("span", "", entry.senderName),
    node("span", "", formatDateTime(entry.messageAt)),
  );

  const scores = node("div", "card-score-line score-pair");
  const agent = scoreBlock("Agent", formatScore(entry.agentScore), false);
  const actual = scoreBlock(
    entry.manualCount > 0 ? `实际 · ${entry.manualCount} 票` : "实际 · 仅 Agent",
    formatScore(entry.actualScore),
    true,
  );
  scores.append(agent, actual);

  const rangeWrap = node("div", "range-wrap");
  const output = node("output", "", formatScore(initialScore(entry)));
  const range = document.createElement("input");
  range.type = "range";
  range.min = "-100";
  range.max = "100";
  range.step = "5";
  range.value = String(initialScore(entry));
  range.setAttribute("aria-label", `${entry.reviewCode} 人工评分`);
  range.addEventListener("input", () => {
    output.textContent = formatScore(Number(range.value));
  });
  rangeWrap.append(output, range);

  const actions = node("div", "card-actions");
  const marker = node(
    "span",
    "reviewed-mark",
    entry.myScore === undefined ? "尚未提交" : `我的评分 ${formatScore(entry.myScore)}`,
  );
  const save = node("button", "save-button", "保存评分");
  save.type = "button";
  save.addEventListener("click", async () => {
    save.disabled = true;
    try {
      await saveScore(entry, Number(range.value));
      marker.textContent = `我的评分 ${formatScore(Number(range.value))}`;
    } finally {
      save.disabled = false;
    }
  });
  actions.append(marker, save);

  card.append(top, content, reason, meta, scores, rangeWrap, actions);
  return card;
}

function scoreBlock(label, value, accent) {
  const block = node("div", accent ? "actual" : "");
  block.append(node("span", "", label), node("strong", "", value));
  return block;
}

function filteredEntries() {
  const query = state.search.trim().toLocaleLowerCase();
  const filtered = state.entries.filter((entry) => {
    if (state.stance !== "all" && entry.boardStance !== state.stance) {
      return false;
    }
    if (state.unratedOnly && entry.myScore !== undefined) return false;
    if (
      query &&
      ![entry.content, entry.reason, entry.senderName, entry.reviewCode]
        .join(" ")
        .toLocaleLowerCase()
        .includes(query)
    ) {
      return false;
    }
    return true;
  });
  return filtered.sort(sortEntries);
}

function sortEntries(left, right) {
  const order = { black: 0, white: 1, neutral: 2 };
  if (state.sort === "latest") {
    return right.messageAt - left.messageAt;
  }
  if (state.sort === "unrated") {
    return (
      Number(left.myScore !== undefined) - Number(right.myScore !== undefined) ||
      order[left.boardStance] - order[right.boardStance] ||
      compareDirectional(left, right)
    );
  }
  if (state.sort === "actual") {
    return (
      order[left.boardStance] - order[right.boardStance] ||
      compareDirectional(left, right, "actualScore")
    );
  }
  return (
    order[left.boardStance] - order[right.boardStance] ||
    compareDirectional(left, right)
  );
}

function compareDirectional(left, right, key = "agentScore") {
  const direction = left.boardStance === "black" ? 1 : -1;
  return (
    direction * (left[key] - right[key]) ||
    right.messageAt - left.messageAt ||
    left.reviewCode.localeCompare(right.reviewCode, "en")
  );
}

async function saveScore(entry, score) {
  const response = await fetch("/api/scores", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json",
    },
    body: JSON.stringify({
      period: state.period,
      offset: state.offset,
      reviewCode: entry.reviewCode,
      score,
    }),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    showToast(body.error || "评分保存失败", true);
    throw new Error(body.error || "评分保存失败");
  }
  entry.myScore = body.myScore;
  entry.actualScore = body.actualScore;
  entry.manualCount = body.manualCount;
  entry.manualAverage = body.manualAverage;
  showToast(`已保存 ${entry.reviewCode} · ${formatScore(score)}`);
  render();
  return entry;
}

function openQueue() {
  const filtered = filteredEntries();
  state.queue = [
    ...filtered.filter((entry) => entry.myScore === undefined),
    ...filtered.filter((entry) => entry.myScore !== undefined),
  ];
  const firstUnrated = state.queue.findIndex(
    (entry) => entry.myScore === undefined,
  );
  state.queueIndex = firstUnrated >= 0 ? firstUnrated : 0;
  elements.queueModal.hidden = false;
  document.body.style.overflow = "hidden";
  renderQueue();
}

function closeQueue() {
  elements.queueModal.hidden = true;
  document.body.style.overflow = "";
}

function renderQueue() {
  const entry = state.queue[state.queueIndex];
  const finished = !entry;
  elements.queueContent.hidden = finished;
  elements.queueEmpty.hidden = !finished;
  elements.queueSave.disabled = finished;
  if (finished) {
    elements.queuePosition.textContent =
      `${state.queue.length} / ${state.queue.length}`;
    elements.queueProgressBar.style.width = "100%";
    return;
  }

  state.queueScore = initialScore(entry);
  elements.queuePosition.textContent =
    `${state.queueIndex + 1} / ${state.queue.length}`;
  elements.queueProgressBar.style.width =
    `${((state.queueIndex + 1) / state.queue.length) * 100}%`;

  const item = node("article", "queue-item");
  item.dataset.stance = entry.stance;
  const top = node("div", "card-topline");
  top.append(
    node("span", "stance-badge", STANCE_LABELS[entry.stance] || "中立"),
    node("span", "review-code", entry.reviewCode),
  );
  item.append(
    top,
    node("h3", "", entry.content),
    node(
      "p",
      "queue-reason",
      `${entry.senderName} · ${formatDateTime(entry.messageAt)}\n${entry.reason || "Agent 未保留判断理由"}`,
    ),
  );

  const scores = node("div", "queue-scores");
  for (const [score, label] of QUEUE_SCORES) {
    const button = node("button", "", `${label}\n${formatScore(score)}`);
    button.type = "button";
    button.dataset.score = String(score);
    button.classList.toggle("active", score === state.queueScore);
    button.addEventListener("click", () => selectQueueScore(score));
    scores.append(button);
  }

  const readout = node("div", "queue-score-readout");
  const text = node("span", "", "你的评分");
  const output = node("output", "", formatScore(state.queueScore));
  readout.append(text, output);
  elements.queueContent.replaceChildren(item, scores, readout);
}

function selectQueueScore(score) {
  state.queueScore = score;
  elements.queueContent
    .querySelectorAll(".queue-scores button")
    .forEach((button) => {
      button.classList.toggle("active", Number(button.dataset.score) === score);
    });
  const output = elements.queueContent.querySelector(".queue-score-readout output");
  if (output) output.textContent = formatScore(score);
}

async function saveQueueScore() {
  const entry = state.queue[state.queueIndex];
  if (!entry) return;
  elements.queueSave.disabled = true;
  try {
    await saveScore(entry, state.queueScore);
    state.queueIndex += 1;
    renderQueue();
  } finally {
    elements.queueSave.disabled = false;
  }
}

function initialScore(entry) {
  if (entry.myScore !== undefined) return entry.myScore;
  return Math.max(-100, Math.min(100, Math.round(entry.agentScore / 5) * 5));
}

function periodLabel() {
  if (state.period === "all") return "全部历史";
  if (state.offset === "previous") {
    return {
      week: "上周",
      month: "上月",
      year: "去年",
    }[state.period];
  }
  return PERIOD_LABELS[state.period];
}

function stanceLabel() {
  return state.stance === "all"
    ? "全部留存言论"
    : `${STANCE_LABELS[state.stance] || "中立"}评审`;
}

function formatScore(value) {
  const score = Number(value);
  const rendered = Number.isInteger(score) ? String(score) : score.toFixed(1);
  return score > 0 ? `+${rendered}` : rendered;
}

function formatDate(timestamp) {
  if (timestamp === 0) return "全部历史";
  return new Intl.DateTimeFormat("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    timeZone: "Asia/Shanghai",
  }).format(new Date(timestamp));
}

function formatDateTime(timestamp) {
  return new Intl.DateTimeFormat("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
    timeZone: "Asia/Shanghai",
  }).format(new Date(timestamp));
}

function node(tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

function showLoading() {
  elements.loadingState.hidden = false;
  elements.errorState.hidden = true;
  elements.emptyState.hidden = true;
  elements.reviewGrid.hidden = true;
}

function showError(message) {
  elements.loadingState.hidden = true;
  elements.errorState.hidden = false;
  elements.errorMessage.textContent = message;
  elements.reviewGrid.hidden = true;
}

function showToast(message, error = false) {
  window.clearTimeout(toastTimer);
  elements.toast.textContent = message;
  elements.toast.classList.toggle("error", error);
  elements.toast.classList.add("visible");
  toastTimer = window.setTimeout(() => {
    elements.toast.classList.remove("visible");
  }, 2600);
}

elements.periodControl.addEventListener("click", (event) => {
  const button = event.target.closest("button[data-period]");
  if (!button) return;
  state.period = button.dataset.period;
  state.offset = "current";
  elements.periodControl
    .querySelectorAll("button")
    .forEach((item) => item.classList.toggle("active", item === button));
  void loadReviews();
});

elements.stanceControl.addEventListener("click", (event) => {
  const button = event.target.closest("button[data-stance]");
  if (!button) return;
  state.stance = button.dataset.stance;
  elements.stanceControl
    .querySelectorAll("button")
    .forEach((item) => item.classList.toggle("active", item === button));
  render();
});

elements.previousPeriod.addEventListener("click", () => {
  if (state.period === "all") return;
  state.offset = state.offset === "previous" ? "current" : "previous";
  void loadReviews();
});

elements.searchInput.addEventListener("input", () => {
  state.search = elements.searchInput.value;
  render();
});

elements.unratedOnly.addEventListener("change", () => {
  state.unratedOnly = elements.unratedOnly.checked;
  render();
});

elements.sortSelect.addEventListener("change", () => {
  state.sort = elements.sortSelect.value;
  render();
});

elements.retryButton.addEventListener("click", () => {
  void loadReviews();
});

elements.startQueue.addEventListener("click", openQueue);
elements.joinForm.addEventListener("submit", joinReview);
document.querySelectorAll("[data-close-queue]").forEach((button) => {
  button.addEventListener("click", closeQueue);
});
elements.queueSave.addEventListener("click", saveQueueScore);

document.addEventListener("keydown", (event) => {
  if (elements.queueModal.hidden) return;
  if (event.key === "Escape") {
    closeQueue();
    return;
  }
  if (/^[1-7]$/.test(event.key)) {
    const selected = QUEUE_SCORES[Number(event.key) - 1];
    if (selected) selectQueueScore(selected[0]);
    return;
  }
  if (event.key === "Enter" && !elements.queueSave.disabled) {
    event.preventDefault();
    void saveQueueScore();
  }
});

void initialize();
