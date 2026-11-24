import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

const origin = "https://eldstad.example";
const messagePath = "/messages/f0b20685-d019-4062-9d36-bc0d2a87b5ed";
const script = readFileSync(new URL("../public/sw.js", import.meta.url), "utf8");

function worker({ windows = [] } = {}) {
  const handlers = new Map();
  const notifications = [];
  const opened = [];
  const self = {
    location: { origin },
    addEventListener: (type, handler) => handlers.set(type, handler),
    registration: {
      showNotification: async (title, options) => { notifications.push({ title, ...options }); },
    },
    clients: {
      matchAll: async () => windows,
      openWindow: async (url) => { opened.push(url); },
    },
  };
  runInNewContext(script, { self, URL });
  const dispatch = async (type, event) => {
    let completion;
    handlers.get(type)({ ...event, waitUntil: (promise) => { completion = promise; } });
    await completion;
  };
  return { dispatch, notifications, opened };
}

test("a direct mention shows a generic notification and uses a stable message tag", async () => {
  const { dispatch, notifications } = worker();
  await dispatch("push", { data: { json: () => ({ url: messagePath, body: "Private content" }) } });
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].title, "Eldstad");
  assert.equal(notifications[0].body, "You were mentioned.");
  assert.equal(notifications[0].data.url, messagePath);
  assert.ok(notifications[0].tag.includes(messagePath));
});

test("a direct message notification keeps its sender and content private and opens the message", async () => {
  const { dispatch, notifications, opened } = worker();
  await dispatch("push", { data: { json: () => ({
    url: messagePath, kind: "direct", author: "Private sender", body: "Private content",
  }) } });
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].title, "Eldstad");
  assert.equal(notifications[0].body, "You have a new direct message.");
  assert.equal(notifications[0].tag, "message:" + messagePath);
  assert.equal(Object.keys(notifications[0].data).join(","), "url");
  let closed = false;
  await dispatch("notificationclick", { notification: { ...notifications[0], close: () => { closed = true; } } });
  assert.equal(closed, true);
  assert.deepEqual(opened, [origin + messagePath]);
});

test("a followed thread notification opens the exact reply and shares its tag with a mention", async () => {
  const { dispatch, notifications, opened } = worker();
  const payload = { url: messagePath, author: "Private sender", body: "Private content", channel: "Private channel" };
  await dispatch("push", { data: { json: () => ({ ...payload, kind: "thread" }) } });
  await dispatch("push", { data: { json: () => payload } });
  const [thread, mention] = notifications;
  assert.equal(thread.body, "New reply in a thread you follow.");
  assert.equal(thread.tag, mention.tag);
  assert.deepEqual(Object.keys(thread.data), ["url"]);
  await dispatch("notificationclick", { notification: { ...thread, close() {} } });
  assert.deepEqual(opened, [origin + messagePath]);
});

test("the service worker ignores absent, malformed and non-message push destinations", async () => {
  const { dispatch, notifications } = worker();
  await dispatch("push", {});
  await dispatch("push", { data: { json: () => { throw new SyntaxError("invalid data"); } } });
  for (const url of ["/", "//other.example", "/messages/invalid", origin + messagePath, messagePath + "?a=b"]) {
    await dispatch("push", { data: { json: () => ({ url }) } });
  }
  assert.deepEqual(notifications, []);
});

test("tapping a mention focuses the exact open message or opens that message", async () => {
  let focused = false;
  let closed = 0;
  const notice = (url) => ({ data: { url }, close: () => { closed += 1; } });
  const existing = worker({ windows: [
    { url: origin + "/", focus: async () => assert.fail("A different open view should keep its draft") },
    { url: origin + messagePath, focus: async () => { focused = true; return {}; } },
  ] });
  await existing.dispatch("notificationclick", { notification: notice(messagePath) });
  assert.equal(focused, true);
  assert.deepEqual(existing.opened, []);

  const closedApp = worker();
  await closedApp.dispatch("notificationclick", { notification: notice(messagePath) });
  await closedApp.dispatch("notificationclick", { notification: notice("https://other.example" + messagePath) });
  assert.deepEqual(closedApp.opened, [origin + messagePath]);
  assert.equal(closed, 3);
});
