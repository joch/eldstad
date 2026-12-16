import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { json, request, signInDemo } from "./demo-api.mjs";

const choices = [
  { id: "yes", label: "Approve once", style: "primary" },
  { id: "no", label: "Deny", style: "danger" },
];
const deadline = (ms = 60_000) => new Date(Date.now() + ms).toISOString();
const action = ({ messageId }) => `/api/chat/messages/${messageId}/decision`;
const click = (result, cookie, choiceId) => request(action(result), { method: "POST", cookie, body: { choiceId } });

test("private integration decisions bind one authenticated action to one immutable delivery", async (t) => {
  const [owner, member] = await signInDemo();
  const { user } = await json("/api/chat", { cookie: member });
  const { channel } = await json("/api/chat/channels", {
    method: "POST", cookie: owner, body: { name: `desk-${randomUUID().slice(0, 10)}`, visibility: "private" },
  }, 201);
  const scope = `?channelId=${channel.id}`;
  const grant = `/api/chat/channels/${channel.id}/members/${user.id}`;
  assert.equal((await request(grant, { cookie: owner, method: "PUT" })).status, 204);
  const { webhook, url } = await json(`/api/chat/webhooks${scope}`, {
    method: "POST", cookie: owner, body: { name: "Fictional access desk" },
  }, 201);
  const hook = `/api/chat/webhooks/${webhook.id}`;
  t.after(async () => {
    assert.equal((await request(hook + scope, { method: "DELETE", cookie: owner })).status, 204);
  });
  const producer = `/api/integrations/${webhook.id}/decisions`;
  const secret = url.split("/").at(-1);
  const headers = { Authorization: `Bearer ${secret}` };
  const draft = () => ({
    requestId: randomUUID(), text: "Allow one restart of the demo service on violet.test?",
    expiresAt: deadline(), actorId: user.id, choices,
  });
  const create = (body, status = 200) => json(producer, { method: "POST", body, headers }, status);
  const poll = ({ requestId }) => `${producer}/${requestId}`;
  const input = draft();
  assert.equal((await request(producer, { method: "POST", body: input, cookie: owner })).status, 403);
  await create({ ...draft(), choices: [choices[0], choices[0]] }, 400);
  await create({ ...draft(), text: secret }, 400);
  await create({ ...draft(), expiresAt: deadline(-1000) }, 400);
  await create({ ...draft(), expiresAt: deadline(90_000_000) }, 400);
  await create({ ...draft(), actorId: randomUUID() }, 404);
  const [first, retry] = await Promise.all([create(input), create(input)]);
  assert.deepEqual(retry, first);
  assert.equal(first.requestId, input.requestId);
  assert.equal(first.state, "pending");
  assert.equal(first.actorId, null);
  assert.equal(first.choiceId, null);
  assert.deepEqual(await json(poll(first), { headers }), first);
  await create({ ...input, actorId: (await json("/api/chat", { cookie: owner })).user.id }, 409);
  assert.equal((await request(poll(first), { headers: { Authorization: "Bearer " + "x".repeat(43) } })).status, 403);
  await create({ ...input, text: "Different service" }, 409);
  await create({ ...input, expiresAt: deadline(120_000) }, 409);
  await create({ ...input, choices: choices.toReversed() }, 409);

  const snapshot = await json(`/api/chat${scope}`, { cookie: member });
  assert.ok(!JSON.stringify(snapshot).includes(secret));
  assert.ok(!JSON.stringify(snapshot).includes(input.requestId));
  const [message] = snapshot.messages;
  assert.equal(snapshot.messages.length, 1);
  assert.equal(message.id, first.messageId);
  assert.equal(message.body, input.text);
  assert.equal(message.author.id, webhook.id);
  assert.deepEqual(message.decision.choices, choices);
  assert.equal((await json(action(first), { cookie: member })).canDecide, true);
  assert.equal((await json(action(first), { cookie: owner })).canDecide, false);
  assert.equal((await click(first, undefined, "yes")).status, 401);
  assert.equal((await click(first, owner, "yes")).status, 403);
  assert.equal((await click(first, member, "other")).status, 400);

  assert.equal((await request(action(first), {
    method: "POST", cookie: member, body: { choiceId: "yes" }, headers: { Origin: "https://foreign.test" },
  })).status, 403);
  assert.equal((await request(action(first), {
    method: "POST", cookie: owner, body: { choiceId: "yes", actorId: user.id },
  })).status, 400);
  const results = await Promise.all(choices.map(({ id }) => click(first, member, id)));
  assert.deepEqual(results.map(({ status }) => status).sort(), [200, 409]);
  const winner = choices[results.findIndex(({ status }) => status === 200)].id;
  const resolved = await json(poll(first), { headers });
  assert.equal(resolved.choiceId, winner);
  assert.equal(resolved.actorId, user.id);
  assert.equal(resolved.state, "resolved");
  assert.ok(Date.parse(resolved.decidedAt) < Date.parse(input.expiresAt));
  assert.equal((await click(first, member, winner)).status, 409);
  assert.deepEqual(await create(input), resolved);
  const otherDevice = await json(action(first), { cookie: owner });
  assert.equal(otherDevice.choiceId, winner);
  assert.equal(otherDevice.state, "resolved");
  assert.equal(otherDevice.canDecide, false);

  assert.deepEqual(await json(poll(first), { method: "DELETE", headers }), resolved);
  await t.test("live controls and execution history stay on the original delivery", async () => {
    const followup = {
      ...draft(), parentChoiceId: winner, heading: "Demo window", text: "Window open",
      choices: [
        { id: "end", label: "End window", style: "default" },
        { id: "flag", label: "End and flag", style: "danger" },
      ],
    };
    const attach = (parent, body, status = 200) =>
      json(poll(parent) + "/live", { method: "POST", headers, body }, status);
    await attach(first, { ...followup, parentChoiceId: "other" }, 409);
    await attach(first, { ...followup, actorId: (await json("/api/chat", { cookie: owner })).user.id }, 409);
    const [child, retry] = await Promise.all([attach(first, followup), attach(first, followup)]);
    assert.deepEqual(child, retry);
    assert.equal(child.messageId, first.messageId);
    assert.equal(child.requestId, followup.requestId);
    assert.deepEqual(await json(poll(child), { headers }), child);
    await attach(first, { ...followup, text: "Changed" }, 409);
    await attach(first, { ...followup, requestId: randomUUID() }, 409);
    const choose = (target, cookie, requestId, status) => json(action(target), {
      method: "POST", cookie, body: { choiceId: "end", requestId },
    }, status);
    await choose(first, owner, child.requestId, 403);
    await choose(first, member, randomUUID(), 409);
    const event = (body, status = 200) => json(poll(child) + "/events", { method: "POST", headers, body }, status);
    const start = { eventId: randomUUID(), stage: "start", text: "echo '<script>'" };
    const exit = { ...start, stage: "exit", text: "Exit 0" };
    const failure = { eventId: randomUUID(), stage: "launch-error", text: "Missing executable" };
    await event(exit, 409);
    for (const text of [secret, "x".repeat(2001), "spoof\u202e"]) await event({ ...start, text }, 400);
    assert.deepEqual(await Promise.all([event(start), event(start)]), [{ ok: true }, { ok: true }]);
    await event({ ...start, text: "Changed" }, 409);
    await event(failure);
    assert.equal((await json(poll(child), { method: "DELETE", headers })).state, "revoked");
    await choose(first, member, child.requestId, 409);
    await event({ ...start, eventId: randomUUID() }, 409);
    await event(exit);
    await event(exit);
    await create({ ...draft(), requestId: child.requestId }, 409);
    await attach(first, { ...followup, requestId: first.requestId }, 409);
    await event({ ...exit, text: "Changed" }, 409);
    const { messages } = await json("/api/chat" + scope, { cookie: member });
    assert.equal(messages.length, 1);
    assert.equal(messages[0].body, input.text);
    assert.equal(messages[0].decision.choiceId, winner);
    const { live } = messages[0].decision;
    assert.equal(live.requestId, child.requestId);
    assert.equal(live.text, followup.text);
    assert.equal(live.state, "revoked");
    assert.deepEqual(live.events, [start, failure, exit]);
    assert.deepEqual(await json(poll(first), { headers }), resolved);

    const second = await create(draft());
    assert.equal((await click(second, member, winner)).status, 200);
    const next = await attach(second, { ...followup, requestId: randomUUID() });
    await choose(second, member, child.requestId, 409);
    const updated = await choose(second, member, next.requestId, 200);
    assert.equal(updated.choiceId, winner);
    assert.equal(updated.live.choiceId, "end");
    await choose(second, member, next.requestId, 409);
    assert.equal((await json(poll(next), { headers })).choiceId, "end");
  });

  const formatted = { ...draft(), heading: "Review draft", text: "**Owner** Mira\n\n```\n  draft < 2\n```" };
  for (const heading of ["", " ", "two\nlines", "x".repeat(121), secret, null, 123]) {
    await create({ ...formatted, heading }, 400);
  }
  const rich = await create(formatted);
  assert.deepEqual(await create(formatted), rich);
  await create({ ...formatted, heading: "Changed" }, 409);
  await create({ ...input, heading: "Added later" }, 409);
  const history = await json(`/api/chat${scope}`, { cookie: member });
  const posted = history.messages.find(item => item.id === rich.messageId);
  assert.equal(posted.decision.heading, formatted.heading);
  assert.equal(posted.body, formatted.text);
  assert.equal((await json(action(rich), { cookie: member })).heading, formatted.heading);
  assert.equal((await click(rich, member, "no")).status, 200);
  assert.equal((await json(action(rich), { cookie: member })).heading, formatted.heading);

  const revoked = await create(draft());
  assert.equal((await json(poll(revoked), { method: "DELETE", headers })).state, "revoked");
  assert.equal((await click(revoked, member, "yes")).status, 409);
  assert.equal((await json(action(revoked), { cookie: member })).state, "revoked");

  const expiring = await create({ ...draft(), expiresAt: deadline(1500) });
  await delay(1600);
  assert.equal((await click(expiring, member, "yes")).status, 409);
  assert.equal((await json(poll(expiring), { headers })).state, "expired");
  assert.equal((await json(action(expiring), { cookie: member })).state, "expired");

  const inaccessible = await create(draft());
  assert.equal((await request(grant, { cookie: owner, method: "DELETE" })).status, 204);
  assert.equal((await request(action(inaccessible), { cookie: member })).status, 404);
  assert.equal((await click(inaccessible, member, "yes")).status, 404);
  assert.equal((await json(poll(inaccessible), { headers })).choiceId, null);

  assert.equal((await request(grant, { cookie: owner, method: "PUT" })).status, 204);
  const rotated = await create(draft());
  await json(`${hook}/rotate${scope}`, { method: "POST", cookie: owner, body: {} });
  assert.equal((await request(poll(first), { headers })).status, 403);
  assert.equal((await click(rotated, member, "yes")).status, 409);
  assert.equal((await json(action(rotated), { cookie: member })).state, "revoked");
});
