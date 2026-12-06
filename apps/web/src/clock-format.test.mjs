import assert from "node:assert/strict";
import { test } from "node:test";
import { createTimeFormatters, localCalendarDays, parseTimeFormat, relativeCalendarDay } from "./clock-format.ts";

test("system follows the browser locale and unknown stored values fall back to it", () => {
  assert.equal(parseTimeFormat(null), "system");
  assert.equal(parseTimeFormat("bad-value"), "system");
  const instant = new Date("2026-11-27T16:05:00Z");
  for (const locale of ["en-US", "en-GB"]) {
    const expected = new Intl.DateTimeFormat(locale, { timeZone: "UTC", hour: "2-digit", minute: "2-digit" });
    assert.equal(createTimeFormatters("system", locale, "UTC").time.format(instant), expected.format(instant));
  }
});

test("explicit hour cycles apply to both time and date-time labels with 00:00 at midnight", () => {
  const midnight = new Date("2026-11-27T00:00:00Z");
  const afternoon = new Date("2026-11-27T16:05:00Z");
  const twelve = createTimeFormatters("12-hour", "en-GB", "UTC");
  const twentyFour = createTimeFormatters("24-hour", "en-US", "UTC");
  assert.equal(twelve.time.resolvedOptions().hourCycle, "h12");
  assert.equal(twelve.dateTime.resolvedOptions().hourCycle, "h12");
  assert.ok(twelve.time.formatToParts(afternoon).some(({ type }) => type === "dayPeriod"));
  assert.equal(twentyFour.time.format(midnight), "00:00");
  assert.equal(twentyFour.dateTime.resolvedOptions().hourCycle, "h23");
  assert.equal(twentyFour.time.format(afternoon), "16:05");
});

test("changing the hour cycle keeps the time zone and calendar date", () => {
  const nearMidnight = new Date("2026-11-27T23:05:00Z");
  const stockholm = createTimeFormatters("24-hour", "en-GB", "Europe/Stockholm");
  const utc = createTimeFormatters("24-hour", "en-GB", "UTC");
  assert.equal(stockholm.time.format(nearMidnight), "00:05");
  assert.match(stockholm.date.format(nearMidnight), /28 Nov/);
  assert.equal(utc.time.format(nearMidnight), "23:05");
  assert.match(utc.date.format(nearMidnight), /27 Nov/);
});

test("recognizes today and yesterday by the viewer's calendar around midnight and DST", (t) => {
  const previousZone = process.env.TZ;
  process.env.TZ = "Europe/Stockholm";
  t.after(() => {
    if (previousZone === undefined) delete process.env.TZ;
    else process.env.TZ = previousZone;
  });
  const label = (value, now) => relativeCalendarDay(new Date(value).toDateString(), localCalendarDays(new Date(now)));

  const spring = "2026-03-29T22:30:00Z";
  assert.equal(label("2026-03-29T22:05:00Z", spring), 0);
  assert.equal(label("2026-03-29T21:59:00Z", spring), -1);
  assert.equal(label("2026-03-28T22:40:00Z", spring), undefined);

  const fall = "2026-10-25T23:15:00Z";
  assert.equal(label("2026-10-24T22:05:00Z", fall), -1);
  assert.equal(label("2026-10-24T21:59:00Z", fall), undefined);
  assert.equal(label("2026-12-31T22:59:00Z", "2026-12-31T23:05:00Z"), -1);
  assert.equal(label("2027-01-01T23:00:00Z", "2026-12-31T23:05:00Z"), undefined);
});

test("today and yesterday follow the browser locale", () => {
  const english = createTimeFormatters("system", "en-GB", "Europe/Stockholm");
  const swedish = createTimeFormatters("system", "sv-SE", "Europe/Stockholm");
  assert.equal(english.relativeDate(0), "Today");
  assert.equal(english.relativeDate(-1), "Yesterday");
  assert.equal(swedish.relativeDate(0), "I dag");
  assert.equal(swedish.relativeDate(-1), "I går");
});
