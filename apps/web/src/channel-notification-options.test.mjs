import assert from "node:assert/strict";
import { test } from "node:test";
import { defaultNotificationHint } from "./channel-notification-options.ts";

test("the standard default explains when followed replies add alerts", () => {
  assert.match(defaultNotificationHint(null, true), /followed threads\.$/);
  assert.match(defaultNotificationHint(null, false), /Personal and role mentions/);
  assert.match(defaultNotificationHint(null, undefined), /Personal and role mentions/);
});

test("explicit defaults describe the selected policy regardless of the followed-thread switch", () => {
  for (const followed of [true, false, undefined]) {
    assert.match(defaultNotificationHint("all", followed), /webhook posts/);
    assert.match(defaultNotificationHint("mentions", followed), /mentions you or one of your roles/);
    assert.match(defaultNotificationHint("muted", followed), /Activity and unread badges stay on/);
  }
});
