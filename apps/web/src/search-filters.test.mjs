import assert from "node:assert/strict";
import { test } from "node:test";
import { emptySearchFilters, searchRequestFilters } from "./search-filters.ts";

test("search filters omit defaults and compose with author, conversation and files", () => {
  assert.deepEqual(searchRequestFilters(emptySearchFilters), {});
  assert.deepEqual(searchRequestFilters({
    ...emptySearchFilters, authorId: "member", channelId: "channel", hasFile: true,
  }), { authorId: "member", channelId: "channel", hasFile: true });
});

test("week filters use midnight on local Mondays, including across month and year boundaries", () => {
  const now = new Date(2027, 0, 3, 23, 59);
  const current = searchRequestFilters({ ...emptySearchFilters, date: "this-week" }, now);
  const previous = searchRequestFilters({ ...emptySearchFilters, date: "last-week" }, now);
  assert.deepEqual(current, { since: new Date(2026, 11, 28).toISOString(), until: new Date(2027, 0, 4).toISOString() });
  assert.deepEqual(previous, { since: new Date(2026, 11, 21).toISOString(), until: current.since });
});

test("week filters advance by calendar dates across daylight saving changes", () => {
  const result = searchRequestFilters({ ...emptySearchFilters, date: "this-week" }, new Date(2026, 2, 28, 12));
  assert.equal(result.since, new Date(2026, 2, 23).toISOString());
  assert.equal(result.until, new Date(2026, 2, 30).toISOString());
});
