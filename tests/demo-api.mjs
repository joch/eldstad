import assert from "node:assert/strict";

const baseUrl = new URL(process.env.ELDSTAD_TEST_URL ?? "http://localhost:4178");
assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(baseUrl.hostname));

export function request(path, { method = "GET", body, cookie, type = "application/json", key, headers = {} } = {}) {
  const url = new URL(path, baseUrl);
  assert.ok(url.origin === baseUrl.origin, "test destinations must stay on the same demo");
  return fetch(url, {
    method,
    signal: AbortSignal.timeout(5_000),
    headers: {
      ...(body !== undefined && { "Content-Type": type }),
      ...(!url.pathname.startsWith("/api/hooks/") && { Origin: baseUrl.origin }),
      ...(cookie && { Cookie: cookie }),
      ...(key && { "Idempotency-Key": key }),
      ...headers,
    },
    body: body === undefined || typeof body === "string" || body instanceof Uint8Array ? body : JSON.stringify(body),
  });
}

export async function json(path, options, status = 200) {
  const response = await request(path, options);
  assert.equal(response.status, status, `${options?.method ?? "GET"} ${path}`);
  return response.json();
}

export function assertActivitySummary(inbox, summary) {
  const unreadScheduledRunIds = inbox.scheduledTasks.filter(({ unread }) => unread).map(({ runId }) => runId).sort();
  const unreadCount = inbox.threads.filter(({ unreadCount }) => unreadCount > 0).length
    + inbox.mentions.filter(({ unread }) => unread).length
    + inbox.handoffs.filter(({ unread }) => unread).length + unreadScheduledRunIds.length;
  assert.deepEqual({ ...summary, unreadScheduledRunIds: [...summary.unreadScheduledRunIds].sort() },
    { unreadCount, unreadScheduledRunIds });
}

export async function activity(cookie) {
  const inbox = await json("/api/chat/activity", { cookie });
  assertActivitySummary(inbox, await json("/api/chat/activity/summary", { cookie }));
  return inbox;
}

async function signIn(email) {
  const response = await request("/api/auth/sign-in/email", {
    method: "POST", body: { email, password: "eldstad-demo-password" },
  });
  assert.equal(response.status, 200, `sign in as ${email}`);
  const cookie = response.headers.getSetCookie().map((value) => value.split(";", 1)[0]).join("; ");
  assert.ok(cookie);
  return cookie;
}

let demoSessions;
export function signInDemo() {
  demoSessions ??= Promise.all([signIn("johnny@example.test"), signIn("nora@example.test")]);
  return demoSessions;
}
