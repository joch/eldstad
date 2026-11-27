import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { json, request, signInDemo } from "./demo-api.mjs";

test("link previews follow current private-channel membership and message revision", async () => {
  const [owner, member] = await signInDemo();
  const { user } = await json("/api/chat", { cookie: member });
  const { channel } = await json("/api/chat/channels", {
    cookie: owner, method: "POST", body: { name: "preview-" + randomUUID().slice(0, 10), visibility: "private" },
  }, 201);
  const { message } = await json("/api/chat/messages?channelId=" + channel.id, {
    cookie: owner, method: "POST",
    body: { body: "Skip https://example.org/?view=full", threadId: null, idempotencyKey: randomUUID() },
  });
  const channelPath = "/api/chat/channels/" + channel.id;
  const messagePath = channelPath + "/messages/" + message.id;
  const memberPath = channelPath + "/members/" + user.id;
  const preview = messagePath + "/link-preview/";
  assert.equal((await request(preview + "0")).status, 401);
  assert.equal((await request(preview + "0", { cookie: member })).status, 404);
  assert.deepEqual(await json(preview + "0", { cookie: owner }), { preview: null });
  assert.equal((await request(preview + "0/image", { cookie: owner })).status, 404);

  assert.equal((await request(memberPath, { cookie: owner, method: "PUT" })).status, 204);
  assert.deepEqual(await json(preview + "0", { cookie: member }), { preview: null });
  await json(messagePath, { cookie: owner, method: "PATCH", body: { body: "Link removed", expectedVersion: 0 } });
  assert.equal((await request(preview + "0", { cookie: member })).status, 404);
  assert.equal((await request(preview + "0/image", { cookie: member })).status, 404);
  assert.deepEqual(await json(preview + "1", { cookie: member }), { preview: null });

  assert.equal((await request(memberPath, { cookie: owner, method: "DELETE" })).status, 204);
  assert.equal((await request(preview + "1", { cookie: member })).status, 404);
  assert.equal((await request(messagePath, { cookie: owner, method: "DELETE" })).status, 204);
  assert.equal((await request(preview + "1", { cookie: owner })).status, 404);
});
