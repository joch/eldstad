import assert from "node:assert/strict";
import { test } from "node:test";
import type { PersonalAgentTaskInput } from "@eldstad/protocol";
import { nextTaskRun, taskScheduleInput } from "./personal-agent-task-clock.js";

const daily: PersonalAgentTaskInput = {
  name: "Release roundup",
  instructions: "Summarize new releases.",
  recurrence: "daily",
  time: "09:00",
  timeZone: "Europe/Stockholm",
  notify: false,
};

function next(after: string, changes: Partial<PersonalAgentTaskInput> = {}) {
  return nextTaskRun({ ...daily, ...changes }, new Date(after))?.toISOString();
}

test("scheduled task input requires a calendar date or weekday when appropriate", () => {
  const channelId = "550E8400-E29B-41D4-A716-446655440000";
  const valid = { ...daily, recurrence: "weekly", weekday: 0, name: "  Release roundup ", channelId };
  assert.deepEqual(taskScheduleInput.parse(valid), { ...valid, name: daily.name, channelId: channelId.toLowerCase() });
  for (const invalid of [
    { recurrence: "weekly" }, { recurrence: "weekly", weekday: 7 }, { recurrence: "weekly", weekday: 2.5 },
    { recurrence: "once" }, { recurrence: "once", date: "2026-02-29" }, { time: "24:00" }, { time: "09:00:00" },
    { timeZone: "America/Somewhere" }, { timeZone: "+01:00" }, { instructions: "foo\u0000bar" }, { name: "  " },
  ]) {
    assert.equal(taskScheduleInput.safeParse({ ...daily, ...invalid }).success, false, JSON.stringify(invalid));
  }
});

test("next task run is strictly after the supplied time and uses the task's time zone", () => {
  assert.equal(next("2026-11-26T07:59:59.999Z"), "2026-11-26T08:00:00.000Z");
  assert.equal(next("2026-11-26T08:00:00Z"), "2026-11-27T08:00:00.000Z");
  assert.equal(next("2026-11-27T08:15:00Z", { recurrence: "weekdays" }), "2026-11-30T08:00:00.000Z");
  assert.equal(next("2026-12-31T20:00:00Z", { recurrence: "weekly", weekday: 0 }), "2027-01-03T08:00:00.000Z");
  assert.equal(next("2026-11-26T07:00:00Z", { timeZone: "Asia/Kolkata" }), "2026-11-27T03:30:00.000Z");
  assert.equal(next("2026-11-26T07:00:00Z", { timeZone: "Asia/Kathmandu" }), "2026-11-27T03:15:00.000Z");
});

test("a one-off task yields only its selected instant", () => {
  const once: Partial<PersonalAgentTaskInput> = { recurrence: "once", date: "2026-11-27", time: "00:10", timeZone: "Asia/Kolkata" };
  assert.equal(next("2026-11-26T18:30:00Z", once), "2026-11-26T18:40:00.000Z");
  assert.equal(next("2026-11-26T18:40:00Z", once), undefined);
});

test("an on-demand workflow has no automatic occurrence", () => {
  const input = taskScheduleInput.parse({ ...daily, recurrence: "manual" });
  assert.equal(nextTaskRun(input, new Date("2026-11-26T08:00:00Z")), undefined);
});

test("a nonexistent wall time advances by the DST gap", () => {
  const spring = { time: "02:30" };
  assert.equal(next("2026-03-28T15:00:00Z", spring), "2026-03-29T01:30:00.000Z");
  assert.equal(next("2026-03-29T01:30:00Z", spring), "2026-03-30T00:30:00.000Z");
  assert.equal(next("2026-10-03T12:00:00Z", { timeZone: "Australia/Lord_Howe", time: "02:15" }), "2026-10-03T15:45:00.000Z");
});

test("an ambiguous wall time runs only at its earlier occurrence", () => {
  const autumn = { time: "02:30" };
  assert.equal(next("2026-10-24T15:00:00Z", autumn), "2026-10-25T00:30:00.000Z");
  assert.equal(next("2026-10-25T00:45:00Z", autumn), "2026-10-26T01:30:00.000Z");
  assert.equal(next("2026-10-25T00:45:00Z", { ...autumn, recurrence: "once", date: "2026-10-25" }), undefined);
});

test("a skipped local date preserves its shifted weekly occurrence", () => {
  assert.equal(next("2011-12-30T16:00:00Z", { recurrence: "weekly", weekday: 5, time: "08:00", timeZone: "Pacific/Apia" }),
    "2011-12-30T18:00:00.000Z");
});
