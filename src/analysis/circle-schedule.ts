import {
  CIRCLE_WATCH_DEFAULT_TIME_ZONE,
  circlePeriodBounds,
  type CircleRankingPeriod,
} from "./circle-watch.js";

export interface CircleCalendarParts {
  year: number;
  month: number;
  day: number;
  weekday: number;
}

export function circleCalendarParts(
  now: number,
  timeZone = CIRCLE_WATCH_DEFAULT_TIME_ZONE,
): CircleCalendarParts {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    weekday: "short",
  });
  const values = Object.fromEntries(
    formatter
      .formatToParts(new Date(now))
      .filter((part) => part.type !== "literal")
      .map((part) => [part.type, part.value]),
  );
  const weekdays: Record<string, number> = {
    Sun: 0,
    Mon: 1,
    Tue: 2,
    Wed: 3,
    Thu: 4,
    Fri: 5,
    Sat: 6,
  };
  return {
    year: Number(values.year),
    month: Number(values.month),
    day: Number(values.day),
    weekday: weekdays[String(values.weekday)] ?? 0,
  };
}

/**
 * Returns reports due on the local calendar day. The scheduled report runs on
 * the first day of a week, month, or year and summarizes the prior period.
 */
export function dueCirclePeriods(
  now: number,
  timeZone = CIRCLE_WATCH_DEFAULT_TIME_ZONE,
): CircleRankingPeriod[] {
  const parts = circleCalendarParts(now, timeZone);
  const periods: CircleRankingPeriod[] = [];
  if (parts.month === 1 && parts.day === 1) periods.push("year");
  if (parts.day === 1) periods.push("month");
  if (parts.weekday === 1) periods.push("week");
  return periods;
}

export function circleDeliveryKey(
  period: CircleRankingPeriod,
  now: number,
  timeZone = CIRCLE_WATCH_DEFAULT_TIME_ZONE,
): string {
  const parts = circleCalendarParts(now, timeZone);
  const date = [
    parts.year,
    String(parts.month).padStart(2, "0"),
    String(parts.day).padStart(2, "0"),
  ].join("-");
  return `${period}:${date}`;
}

export function previousPeriodReference(
  period: CircleRankingPeriod,
  now: number,
  timeZone = CIRCLE_WATCH_DEFAULT_TIME_ZONE,
): number {
  return circlePeriodBounds(period, now, timeZone).startAt - 1;
}
