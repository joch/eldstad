import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { json, request, signInDemo } from "./demo-api.mjs";

async function deliver(url, body, { type, key, status = 200, result = "ok" } = {}) {
  const response = await request(url, { method: "POST", body, type, key });
  assert.equal(response.status, status);
  assert.match(response.headers.get("content-type") ?? "", /^text\/plain/);
  assert.equal(await response.text(), result);
}

test("Slack webhooks are post-only, idempotent, threadable, and can be retired independently", async () => {
  const settings = "/api/chat/webhooks";
  const [owner, member] = await signInDemo();
  assert.equal((await request(settings)).status, 401);
  assert.equal((await request(settings, { cookie: member })).status, 403);
  assert.equal((await request(settings, { method: "POST", cookie: member, body: { name: "Denied" } })).status, 403);
  assert.equal((await json("/api/chat", { cookie: owner })).channel.canManageWebhooks, true);
  assert.equal((await json("/api/chat", { cookie: member })).channel.canManageWebhooks, false);

  const suffix = randomUUID();
  const name = `Deploys ${suffix}`;
  const create = (sender) => json(settings, { method: "POST", cookie: owner, body: { name: sender } }, 201);
  const issued = await create(name);
  const other = await create(`Monitor ${suffix}`);
  const { webhooks } = await json(settings, { cookie: owner });
  assert.deepEqual(webhooks.find((item) => item.id === issued.webhook.id), issued.webhook);
  assert.ok(webhooks.every((item) => !("url" in item) && !("secret" in item)));
  assert.equal((await request(issued.url)).status, 404);

  const key = `ci-run:${suffix}`;
  const body = {
    text: `Staging build ${suffix}`,
    channel: "#ignored-channel",
    username: "Ignored name",
    blocks: [
      { type: "header", text: { type: "plain_text", text: "Deployed to staging" } },
      { type: "section", text: { type: "mrkdwn", text: "*iOS* check pending" } },
      { type: "actions", elements: [{ type: "button", text: { type: "plain_text", text: "Build log" }, url: "https://example.test/build" }] },
    ],
  };
  await Promise.all([deliver(issued.url, body, { key }), deliver(issued.url, body, { key })]);
  await deliver(issued.url, { ...body, text: "Different build" }, { key, status: 409, result: "idempotency_conflict" });
  await deliver(issued.url, { ...body, thread_ts: "1795444800.000001" }, { status: 400, result: "invalid_payload" });
  await deliver(issued.url, "{broken", { status: 400, result: "invalid_payload" });
  await deliver(issued.url, { text: " " }, { status: 400, result: "no_text" });
  await deliver(issued.url, { text: "A".repeat(50_000) }, { status: 413, result: "msg_too_long" });

  const messages = (await json("/api/chat", { cookie: member })).messages;
  const posts = messages.filter((message) => message.author.id === issued.webhook.id);
  assert.equal(posts.length, 1);
  const [post] = posts;
  assert.deepEqual(post.author, { id: issued.webhook.id, name, kind: "integration" });
  assert.equal(post.threadId, null);
  assert.ok(post.slack.cards.some((card) => card.parts.some((part) => part.type === "link" && part.href === "https://example.test/build")));

  const reply = await json("/api/chat/messages", {
    method: "POST", cookie: member,
    body: { body: "Checking the deploy now.", idempotencyKey: randomUUID(), threadId: post.id },
  });
  assert.equal(reply.message.threadId, post.id);

  const rotatePath = `${settings}/${issued.webhook.id}/rotate`;
  assert.equal((await request(rotatePath, { method: "POST", cookie: member, body: {} })).status, 403);
  const replacement = await json(rotatePath, { method: "POST", cookie: owner, body: {} });
  assert.ok(replacement.url !== issued.url);
  assert.equal(replacement.webhook.id, issued.webhook.id);
  assert.ok(replacement.webhook.rotatedAt);
  await deliver(issued.url, body, { key, status: 403, result: "invalid_token" });
  await deliver(replacement.url, body, { key });

  const legacy = new URLSearchParams({ payload: JSON.stringify({
    attachments: [{ title: `Alert ${suffix}`, text: "*Firing*", color: "danger" }],
  }) }).toString();
  await deliver(other.url, legacy, { type: "application/x-www-form-urlencoded" });
  await deliver(other.url, legacy, { type: "application/x-www-form-urlencoded" });
  const refreshed = (await json("/api/chat", { cookie: owner })).messages;
  assert.equal(refreshed.filter((message) => message.author.id === issued.webhook.id).length, 1);
  assert.equal(refreshed.filter((message) => message.author.id === other.webhook.id).length, 2);

  const deletePath = `${settings}/${issued.webhook.id}`;
  assert.equal((await request(deletePath, { method: "DELETE" })).status, 401);
  assert.equal((await request(deletePath, { method: "DELETE", cookie: member })).status, 403);
  assert.equal((await request(`${settings}/${randomUUID()}`, { method: "DELETE", cookie: owner })).status, 404);
  const deleted = await request(deletePath, { method: "DELETE", cookie: owner });
  assert.equal(deleted.status, 204);
  assert.equal(await deleted.text(), "");
  assert.equal((await request(deletePath, { method: "DELETE", cookie: owner })).status, 204);
  assert.equal((await request(rotatePath, { method: "POST", cookie: owner, body: {} })).status, 404);
  await deliver(replacement.url, body, { key, status: 403, result: "invalid_token" });
  await deliver(other.url, legacy, { type: "application/x-www-form-urlencoded" });

  const available = (await json(settings, { cookie: owner })).webhooks;
  assert.ok(!available.some((item) => item.id === issued.webhook.id));
  assert.ok(available.some((item) => item.id === other.webhook.id));
  const history = (await json("/api/chat", { cookie: member })).messages;
  assert.deepEqual(history.find((message) => message.id === post.id), post);
  assert.ok(history.some((message) => message.id === reply.message.id && message.threadId === post.id));
});
