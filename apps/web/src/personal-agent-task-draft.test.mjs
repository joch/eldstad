import assert from "node:assert/strict";
import test from "node:test";
import { choosePersonalTaskSource, proposePersonalAgentTask } from "./personal-agent-task-draft.ts";

const timeZone = "Europe/Stockholm";
const channels = [{ name: "sales", id: "sales-id" }, { name: "releases", id: "releases-id" }];
const propose = (question, now) => proposePersonalAgentTask(question, channels, timeZone, now);

test("a cadence-first request produces editable task fields", () => {
  assert.deepEqual(propose("Every weekday at 09:00, summarize new posts in #Sales."), {
    name: "#sales summary",
    instructions: "Summarize new posts in #Sales.",
    recurrence: "weekdays",
    time: "09:00",
    timeZone,
    channelId: "sales-id",
    notify: true,
  });
  const weekly = propose("Every Tuesday at 6:30 pm: compare notes in #sales and #releases.");
  assert.equal(weekly.recurrence, "weekly");
  assert.equal(weekly.weekday, 2);
  assert.equal(weekly.time, "18:30");
  assert.equal(weekly.channelId, choosePersonalTaskSource);
  assert.equal(propose("Every day at 09:00, summarize #unknown.").channelId, choosePersonalTaskSource);
  const once = propose("Tomorrow at 9am, summarize new posts in #sales.",
    new Date("2026-11-26T23:20:00Z"));
  assert.equal(once.recurrence, "once");
  assert.equal(once.date, "2026-11-28");
});

test("ordinary questions, questions about cadences, and invalid times are sent as chat", () => {
  for (const question of [
    "Does the service run every weekday at 09:00?",
    "Every Monday at 9, who leads the standup?",
    "What happened yesterday in #sales?",
    "Every day at 25:00, summarize new posts.",
  ]) assert.equal(propose(question), undefined, question);
});
