import assert from "node:assert/strict";
import { test } from "node:test";
import { watchReconnectNotice } from "./reconnect-notice.ts";

function observe(t, { hidden = false, online = true } = {}) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const page = Object.assign(new EventTarget(), { hidden });
  const browser = Object.assign(new EventTarget(), { navigator: { onLine: online } });
  let notice;
  const stop = watchReconnectNotice((next) => { notice = next; }, page, browser);
  return {
    current: () => notice,
    tick: (ms) => t.mock.timers.tick(ms),
    visible(value) {
      page.hidden = !value;
      page.dispatchEvent(new Event("visibilitychange"));
    },
    online(value) {
      browser.navigator.onLine = value;
      browser.dispatchEvent(new Event(value ? "online" : "offline"));
    },
    stop,
  };
}

test("recovery during the grace period cancels both notices", (t) => {
  const reconnect = observe(t);
  reconnect.tick(1_199);
  assert.equal(reconnect.current(), undefined);
  reconnect.stop();
  reconnect.tick(6_000);
  assert.equal(reconnect.current(), undefined);
});

test("a visible interruption progresses from silent to compact to the banner", (t) => {
  const reconnect = observe(t);
  assert.equal(reconnect.current(), undefined);
  reconnect.tick(1_200);
  assert.equal(reconnect.current(), "connecting");
  reconnect.tick(4_799);
  assert.equal(reconnect.current(), "connecting");
  reconnect.tick(1);
  assert.equal(reconnect.current(), "reconnecting");
  reconnect.stop();
});

test("time spent in the background does not use up the foreground grace period", (t) => {
  const reconnect = observe(t, { hidden: true });
  reconnect.tick(60_000);
  assert.equal(reconnect.current(), undefined);
  reconnect.visible(true);
  reconnect.tick(1_200);
  assert.equal(reconnect.current(), "connecting");
  reconnect.visible(false);
  reconnect.tick(60_000);
  assert.equal(reconnect.current(), undefined);
  reconnect.visible(true);
  assert.equal(reconnect.current(), undefined);
  reconnect.stop();
});

test("confirmed offline bypasses the delay and keeps the banner until recovery", (t) => {
  const reconnect = observe(t);
  reconnect.tick(1_199);
  reconnect.online(false);
  assert.equal(reconnect.current(), "offline");
  reconnect.online(true);
  assert.equal(reconnect.current(), "reconnecting");
  reconnect.tick(6_000);
  assert.equal(reconnect.current(), "reconnecting");
  reconnect.stop();
  reconnect.online(false);
  assert.equal(reconnect.current(), "reconnecting");
});

test("going offline in the background shows Offline on return", (t) => {
  const reconnect = observe(t, { hidden: true, online: false });
  assert.equal(reconnect.current(), undefined);
  reconnect.visible(true);
  assert.equal(reconnect.current(), "offline");
  reconnect.stop();
});
