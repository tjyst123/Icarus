import assert from "node:assert/strict";
import test from "node:test";
import {
  circleCalendarParts,
  circleDeliveryKey,
  dueCirclePeriods,
  previousPeriodReference,
} from "../src/analysis/circle-schedule.js";
import { circlePeriodBounds } from "../src/analysis/circle-watch.js";

test("schedules reports on Monday, month first, and year first", () => {
  const monday = Date.parse("2026-11-30T04:00:00.000Z");
  const monthFirst = Date.parse("2026-12-01T04:00:00.000Z");
  const yearFirst = Date.parse("2027-01-01T04:00:00.000Z");

  assert.deepEqual(circleCalendarParts(monday), {
    year: 2026,
    month: 11,
    day: 30,
    weekday: 1,
  });
  assert.deepEqual(dueCirclePeriods(monday), ["week"]);
  assert.deepEqual(dueCirclePeriods(monthFirst), ["month"]);
  assert.deepEqual(dueCirclePeriods(yearFirst), ["year", "month"]);
  assert.deepEqual(circleDeliveryKey("week", monday), "week:2026-11-30");
});

test("scheduled reports summarize the period that just ended", () => {
  const monday = Date.parse("2026-11-30T04:00:00.000Z");
  const previousWeek = previousPeriodReference("week", monday);
  const currentWeek = circlePeriodBounds("week", monday);
  const priorWeek = circlePeriodBounds("week", previousWeek);

  assert.ok(previousWeek < currentWeek.startAt);
  assert.equal(currentWeek.startAt, Date.parse("2026-11-29T16:00:00.000Z"));
  assert.equal(priorWeek.startAt, Date.parse("2026-11-22T16:00:00.000Z"));
});
