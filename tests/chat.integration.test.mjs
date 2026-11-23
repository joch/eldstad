import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";

const baseUrl = new URL(process.env.ELDSTAD_TEST_URL ?? "http://localhost:4178");
const password = "eldstad-demo-password";

// This suite writes messages only to the supplied loopback demo.
assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(baseUrl.hostname));

async function request(path, { method = "GET", body, cookie, signal, headers = {} } = {}) {
  return fetch(new URL(path, baseUrl), {
    method,
    signal: signal ?? AbortSignal.timeout(5_000),
    headers: {
      ...(body !== undefined && { "Content-Type": "application/json", Origin: baseUrl.origin }),
      ...(cookie && { Cookie: cookie }),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function json(path, options, status = 200) {
  const response = await request(path, options);
  assert.equal(response.status, status, `${options?.method ?? "GET"} ${path}`);
  return response.json();
}

async function signIn(email) {
  const response = await request("/api/auth/sign-in/email", {
    method: "POST",
    body: { email, password },
  });
  assert.equal(response.status, 200, `sign in as ${email}`);
  const cookie = response.headers.getSetCookie().map((value) => value.split(";", 1)[0]).join("; ");
  assert.ok(cookie);
  return cookie;
}

async function nextEvent(response) {
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") ?? "", /^text\/event-stream/);
  const stream = response.body.pipeThrough(new TextDecoderStream());
  const reader = stream.getReader();
  let buffered = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      assert.ok(!done, "the stream closed before replaying a change");
      buffered += value;
      const frames = buffered.split(/\r?\n\r?\n/);
      buffered = frames.pop();
      for (const frame of frames) {
        const data = frame.split(/\r?\n/).find((line) => line.startsWith("data:"));
        if (data) return JSON.parse(data.slice(5));
      }
    }
  } finally {
    await reader.cancel();
  }
}

test("two demo accounts can catch up, retry a send, and read channel and thread independently", async () => {
  const api = "/api/chat";
  const messagesUrl = `${api}/messages`;
  const readUrl = `${api}/read`;
  assert.equal((await request("/healthz")).status, 200);
  assert.equal((await request(api)).status, 401);
  assert.equal((await request(`${api}/events?after=0`)).status, 401);

  const [johnny, nora] = await Promise.all([
    signIn("johnny@example.test"),
    signIn("nora@example.test"),
  ]);
  const initial = await json(api, { cookie: nora });
  const johnnySession = await json("/api/session", { cookie: johnny });
  assert.equal(initial.user.email, "nora@example.test");
  assert.equal(johnnySession.user.email, "johnny@example.test");
  assert.notEqual(johnnySession.user.id, initial.user.id);

  const input = {
    idempotencyKey: randomUUID(),
    body: "Staging deployed. Can you check sign-in?",
    threadId: null,
  };
  const send = (body) => json(messagesUrl, { method: "POST", cookie: johnny, body });
  const [first, retried] = await Promise.all([send(input), send(input)]);
  const root = first.message;
  assert.equal(retried.message.id, root.id);
  assert.equal(retried.message.sequence, root.sequence);
  assert.equal(root.author.id, johnnySession.user.id);
  assert.equal((await request(messagesUrl, {
    method: "POST", cookie: johnny, body: { ...input, body: "Changed payload" },
  })).status, 409);

  const { message: reply } = await send({
    idempotencyKey: randomUUID(), body: "The sign-in check is ready.", threadId: root.id,
  });
  assert.ok(reply.sequence > root.sequence);
  assert.equal(reply.threadId, root.id);

  const replay = await request(`${api}/events?after=${initial.cursor}`, { cookie: nora });
  assert.ok((await nextEvent(replay)).cursor > initial.cursor);
  const caughtUp = await json(api, { cookie: nora });
  assert.equal(caughtUp.messages.filter((message) => message.id === root.id).length, 1);
  assert.ok(caughtUp.messages.some((message) => message.id === reply.id && message.threadId === root.id));

  const mark = (body) => json(readUrl, { method: "POST", cookie: nora, body });
  assert.equal((await mark({ threadId: null, through: root.sequence })).through, root.sequence);
  const channelRead = await json(api, { cookie: nora });
  assert.equal(channelRead.readPositions[initial.channel.id], root.sequence);
  assert.equal(channelRead.readPositions[root.id] ?? 0, 0);
  assert.equal((await mark({ threadId: root.id, through: reply.sequence })).through, reply.sequence);
  assert.equal((await mark({ threadId: null, through: root.sequence })).through, root.sequence);
  const allRead = await json(api, { cookie: nora });
  assert.equal(allRead.readPositions[root.id], reply.sequence);
  assert.equal(allRead.readPositions[initial.channel.id], root.sequence);
});
