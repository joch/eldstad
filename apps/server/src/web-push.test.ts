import assert from "node:assert/strict";
import test from "node:test";
import { generateVAPIDKeys } from "web-push";
import { deliverNextPush, readPushConfig, validatePushEndpoint } from "./web-push.js";

test("Web Push accepts only supported browser provider endpoints", () => {
  const allowed = [
    "https://web.push.apple.com/QJ_public-test-subscription",
    "https://updates.push.services.mozilla.com/wpush/v2/public-test-subscription",
    "https://fcm.googleapis.com/wp/public:test-subscription",
    "https://fcm.googleapis.com/fcm/send/public:test-subscription",
  ];
  for (const endpoint of allowed) assert.equal(validatePushEndpoint(endpoint), endpoint);

  for (const endpoint of [
    "https://example.test/wp/public-subscription",
    "http://fcm.googleapis.com/wp/public-subscription",
    "https://127.0.0.1/wp/public-subscription",
    "https://fcm.googleapis.com.example.test/wp/public-subscription",
    "https://fcm.googleapis.com:8000/wp/public-subscription",
    "https://fcm.googleapis.com/wp/public-subscription?x=1",
    "https://fcm.googleapis.com/wp/public-subscription#fragment",
    "https://fcm.googleapis.com/wp/public-subscription/extra",
    "https://fcm.googleapis.com/api/other",
    "https://person@fcm.googleapis.com/wp/public-subscription",
    "https://fcm.googleapis.com/wp/",
  ]) assert.equal(validatePushEndpoint(endpoint), undefined);
});

test("Web Push is disabled by default and requires a matching VAPID key pair", () => {
  const { publicKey, privateKey } = generateVAPIDKeys();
  assert.equal(readPushConfig({}), undefined);
  const configured = {
    ELDSTAD_PUSH_PUBLIC_KEY: publicKey,
    ELDSTAD_PUSH_PRIVATE_KEY: privateKey,
    ELDSTAD_PUSH_SUBJECT: "mailto:admin@example.test",
  };
  assert.deepEqual(readPushConfig(configured), { publicKey, privateKey, subject: configured.ELDSTAD_PUSH_SUBJECT });
  assert.throws(() => readPushConfig({ ELDSTAD_PUSH_PUBLIC_KEY: publicKey }), /Set all three/);
  assert.throws(() => readPushConfig({ ...configured, ELDSTAD_PUSH_PRIVATE_KEY: generateVAPIDKeys().privateKey }), /matching/);
  assert.throws(() => readPushConfig({ ...configured, ELDSTAD_PUSH_SUBJECT: "https://localhost" }), /public HTTPS/);
});

test("Web Push gives the browser an exact destination and keeps the legacy payload readable", async () => {
  const origin = "https://eldstad.example";
  const job = {
    id: "41cf32c4-834b-42b4-9391-ca5981168c9f", message_id: "fd9e5554-7b1e-4e17-bd88-9ede8277a702",
    subscription_id: "subscription", native_subscription_id: null, binding_id: "binding", attempts: 1,
  };
  const path = "/messages/" + job.message_id;
  const subscription = { endpoint: "https://web.push.apple.com/test", keys: { p256dh: "key", auth: "auth" } };
  for (const [kind, body] of [
    ["mention", "You were mentioned."],
    ["direct", "You have a new direct message."],
    ["thread", "New reply in a thread you follow."],
    ["channel", "You have a new channel message."],
  ] as const) {
    let payload: unknown;
    const delivered = await deliverNextPush({
      claimPush: async () => job,
      authorizedPush: async () => ({ subscription, kind }),
      finishPush: async () => {},
    }, async (_subscription, data) => {
      payload = JSON.parse(data);
      return "done";
    }, origin, new AbortController().signal);
    assert.equal(delivered, true);
    assert.deepEqual(payload, {
      url: path,
      ...(kind !== "mention" && { kind }),
      web_push: 8030,
      notification: { title: "Eldstad", body, navigate: origin + path, icon: origin + "/icons/icon-192.png", tag: "message:" + path },
    });
  }
});

test("moderation Web Push links to the queue without carrying report details", async () => {
  const origin = "https://eldstad.example";
  const path = "/?settings=moderation";
  const job = { id: "41cf32c4-834b-42b4-9391-ca5981168c9f", message_id: null,
    subscription_id: "subscription", native_subscription_id: null, binding_id: "binding", attempts: 1 };
  const subscription = { endpoint: "https://web.push.apple.com/test", keys: { p256dh: "key", auth: "auth" } };
  const delivered = await deliverNextPush({
    claimPush: async () => job,
    authorizedPush: async () => ({ subscription, kind: "moderation" }),
    finishPush: async () => {},
  }, async (device, payload, topic) => {
    assert.deepEqual(device, subscription);
    assert.equal(topic, "moderation-queue");
    assert.deepEqual(JSON.parse(payload), {
      url: path,
      kind: "moderation",
      web_push: 8030,
      notification: {
        title: "Eldstad", body: "A new moderation report is ready for review.",
        navigate: origin + path, icon: origin + "/icons/icon-192.png", tag: "moderation-queue",
      },
    });
    return "done";
  }, origin, new AbortController().signal);
  assert.equal(delivered, true);
});

test("native push sends authorized mentions and channel messages with the verified iOS routing fields", async () => {
  const origin = "https://eldstad.example";
  const job = {
    id: "41cf32c4-834b-42b4-9391-ca5981168c9f", message_id: "fd9e5554-7b1e-4e17-bd88-9ede8277a702",
    subscription_id: null, native_subscription_id: "native", binding_id: "binding", attempts: 1,
  };
  const token = "ab".repeat(32);
  const signal = new AbortController().signal;
  for (const kind of ["mention", "channel", "direct", "thread", "moderation"] as const) {
    const body = kind === "mention" ? "You were mentioned."
      : kind === "channel" ? "You have a new channel message." : undefined;
    let deliveries = 0;
    const processed = await deliverNextPush({
      claimPush: async () => job,
      authorizedPush: async () => ({ subscription: { token }, kind }),
      finishPush: async (_job, outcome) => assert.equal(outcome, body ? "gone" : "done"),
    }, async () => assert.fail("Native devices cannot receive Web Push"), origin, signal,
    async (deviceToken, payload, id, abort) => {
      deliveries++;
      assert.equal(deviceToken, token);
      assert.equal(id, job.id);
      assert.equal(abort, signal);
      assert.deepEqual(JSON.parse(payload), {
        aps: { alert: { title: "Eldstad", body }, sound: "default", "mutable-content": 1 },
        origin,
        path: `/messages/${job.message_id}`,
        readReference: job.id,
      });
      return "gone";
    });
    assert.equal(processed, true);
    assert.equal(deliveries, body ? 1 : 0);
  }
});
