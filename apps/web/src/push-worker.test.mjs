import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { MessageChannel } from "node:worker_threads";

const origin = "https://eldstad.example";
const messagePath = "/messages/f0b20685-d019-4062-9d36-bc0d2a87b5ed";
const moderationPath = "/?settings=moderation";
const script = readFileSync(new URL("../public/sw.js", import.meta.url), "utf8");

function worker({ windows = [], openWindow } = {}) {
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
      openWindow: async (url) => { opened.push(url); return openWindow?.(url); },
    },
  };
  runInNewContext(script, { self, URL, MessageChannel, setTimeout, clearTimeout });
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
  assert.equal(notifications[0].navigate, origin + messagePath);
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

test("channel message push hides the sender, channel, and content and opens the exact message", async () => {
  const { dispatch, notifications, opened } = worker();
  await dispatch("push", { data: { json: () => ({
    url: messagePath, kind: "channel", author: "Private sender", body: "Private content", channel: "Private channel",
  }) } });
  assert.equal(notifications.length, 1);
  const [notification] = notifications;
  assert.equal(notification.body, "You have a new channel message.");
  assert.equal(notification.tag, "message:" + messagePath);
  assert.deepEqual(Object.keys(notification.data), ["url"]);
  await dispatch("notificationclick", { notification: { ...notification, close() {} } });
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

const notice = (url, close = () => {}) => ({ data: { url }, close });

test("moderation push keeps the report private and opens the queue with one notification tag", async () => {
  const { dispatch, notifications, opened } = worker();
  const payload = { kind: "moderation", url: moderationPath, reporter: "Private name", body: "Private report" };
  await dispatch("push", { data: { json: () => payload } });
  await dispatch("push", { data: { json: () => payload } });
  await dispatch("push", { data: { json: () => ({ ...payload, url: messagePath }) } });
  await dispatch("push", { data: { json: () => ({ ...payload, url: moderationPath + "&report=private" }) } });
  assert.equal(notifications.length, 2);
  const [notification, repeat] = notifications;
  assert.equal(notification.body, "A new moderation report is ready for review.");
  assert.equal(notification.tag, repeat.tag);
  assert.equal(notification.navigate, origin + moderationPath);
  assert.deepEqual(Object.keys(notification.data), ["url"]);
  await dispatch("notificationclick", { notification: notice(notification.data.url) });
  assert.deepEqual(opened, [origin + moderationPath]);
});

test("a moderation alert can open settings without navigating away from the current page", async () => {
  let routed;
  const resumed = {
    url: origin + "/saved",
    focus: async () => resumed,
    postMessage: (data, [port]) => { routed = { ...data }; port.postMessage(true); },
    navigate: async () => assert.fail("An open chat can open moderation without reloading"),
  };
  const existing = worker({ windows: [resumed] });
  await existing.dispatch("notificationclick", { notification: notice(moderationPath) });
  assert.deepEqual(routed, { type: "open-notification-moderation", path: moderationPath });
  assert.deepEqual(existing.opened, []);
});

test("tapping an alert routes inside an open chat without reloading its drafts", async () => {
  let focused = false;
  let routed;
  const resumed = {
    url: origin + "/activity",
    focus: async () => { focused = true; return resumed; },
    postMessage: (data, [port]) => { routed = { ...data }; port.postMessage(true); },
    navigate: async () => assert.fail("An open chat can route without reloading"),
  };
  const existing = worker({ windows: [
    { url: origin + "/reset-password", focus: async () => assert.fail("Do not replace a recovery flow") },
    resumed,
  ] });
  await existing.dispatch("notificationclick", { notification: notice(messagePath) });
  assert.equal(focused, true);
  assert.deepEqual(routed, { type: "open-notification-message", path: messagePath });
  assert.deepEqual(existing.opened, []);
});

test("an open chat still receives the route when the browser refuses to focus it", async () => {
  let received;
  const resumed = {
    url: origin + "/activity",
    focus: async () => { throw new Error("No focus activation"); },
    postMessage: (data, [port]) => { received = data.path; port.postMessage(true); },
    navigate: async () => assert.fail("An open chat can route without reloading"),
  };
  const existing = worker({ windows: [resumed] });
  await existing.dispatch("notificationclick", { notification: notice(messagePath) });
  assert.equal(received, messagePath);
  assert.deepEqual(existing.opened, []);
});

test("an older page without the notification receiver navigates to the exact message", async () => {
  const navigated = [];
  const oldPage = {
    url: origin + "/",
    focus: async () => oldPage,
    navigate: async (url) => { navigated.push(url); return oldPage; },
  };
  const existing = worker({ windows: [oldPage] });
  await existing.dispatch("notificationclick", { notification: notice(messagePath) });
  assert.deepEqual(navigated, [origin + messagePath]);
  assert.deepEqual(existing.opened, []);
});

test("a launch restored to the wrong route is redirected when the browser gives the worker a client", async () => {
  const navigated = [];
  const restored = {
    url: origin + "/",
    focus: async () => restored,
    navigate: async (url) => { navigated.push(url); return restored; },
  };
  const launch = worker({ openWindow: () => restored });
  await launch.dispatch("notificationclick", { notification: notice(messagePath) });
  assert.deepEqual(launch.opened, [origin + messagePath]);
  assert.deepEqual(navigated, [origin + messagePath]);
});

test("a cold notification opens its exact message and rejects cross-origin links", async () => {
  let closed = 0;
  const close = () => { closed += 1; };
  const closedApp = worker();
  await closedApp.dispatch("notificationclick", { notification: notice(messagePath, close) });
  await closedApp.dispatch("notificationclick", { notification: notice("https://other.example" + messagePath, close) });
  assert.deepEqual(closedApp.opened, [origin + messagePath]);
  assert.equal(closed, 2);
});
