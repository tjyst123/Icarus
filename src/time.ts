const HONG_KONG_TIME = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Hong_Kong",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

export function formatUnixTime(seconds: number | null | undefined): string {
  if (!seconds || !Number.isFinite(seconds)) {
    return "未知";
  }
  return HONG_KONG_TIME.format(new Date(seconds * 1000));
}

export function formatDate(date: Date): string {
  return HONG_KONG_TIME.format(date);
}

export function formatDuration(seconds: number | null | undefined): string {
  if (!seconds || seconds < 0) {
    return "未知";
  }
  const minutes = Math.floor(seconds / 60);
  const remainder = Math.floor(seconds % 60);
  return `${minutes}分${String(remainder).padStart(2, "0")}秒`;
}

export function formatPercent(value: number, digits = 1): string {
  return `${value.toFixed(digits)}%`;
}
