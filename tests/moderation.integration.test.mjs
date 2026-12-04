import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

const url = process.env.ELDSTAD_MODERATION_TEST_URL;
const setupToken = process.env.ELDSTAD_MODERATION_TEST_SETUP_TOKEN;
const reports = "/api/workspace/reports";
const queue = "/api/workspace/moderation/reports";
const members = "/api/workspace/members";
const chat = "/api/chat";
const channelPath = (id) => `${chat}/channels/${id}`;
const messagePath = (channelId, id) => `${channelPath(channelId)}/messages/${id}`;

test("moderation protects report evidence, audits actions, and limits abuse", {
  skip: !url && !setupToken && "Configure a fresh disposable loopback moderation workspace.",
  timeout: 45_000,
}, async (t) => {
  assert.ok(url && setupToken, "both moderation test variables are required");
  const base = new URL(url);
  assert.match(base.protocol, /^https?:$/);
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(base.hostname));
  assert.equal(base.href, `${base.origin}/`);

  async function request(path, { method = "GET", cookie, body, fileName } = {}) {
    const target = new URL(path, base);
    assert.equal(target.origin, base.origin);
    return fetch(target, {
      method, redirect: "error", signal: AbortSignal.timeout(7_000),
      headers: {
        Origin: base.origin,
        ...(cookie && { Cookie: cookie }),
        ...(body !== undefined && { "Content-Type": fileName ? "application/octet-stream" : "application/json" }),
        ...(fileName && { "X-Eldstad-Filename": encodeURIComponent(fileName) }),
      },
      body: body === undefined || fileName ? body : JSON.stringify(body),
    });
  }
  async function expect(path, options, status = 200) {
    const response = await request(path, options);
    if (response.status !== status) assert.fail(`${options?.method ?? "GET"} ${path}: expected ${status}, received ${response.status} ${await response.text()}`);
    return response;
  }
  const json = async (path, options, status) => (await expect(path, options, status)).json();
  const account = (name, alias) => ({ name, email: `${alias}@example.test`, password: randomBytes(32).toString("base64url") });
  const post = (cookie, body) => ({ cookie, method: "POST", body });
  const submit = (person, target, reason = "Please review this.") => post(person?.cookie, { reason, target });
  const messageTarget = (channelId, messageId) => ({ kind: "message", channelId, messageId });
  const profileTarget = (memberId) => ({ kind: "profile", memberId });
  const decide = (person, action, reason = "Evidence reviewed.") => post(person.cookie, { action, reason });
  const reviewPath = (id) => `${queue}/${id}`;
  const decisionPath = (id) => `${reviewPath(id)}/resolve`;
  async function signIn({ email, password }) {
    const path = "/api/auth/sign-in/email";
    const options = post(undefined, { email, password });
    let response = await request(path, options);
    if (response.status === 429) {
      const seconds = Number(response.headers.get("X-Retry-After") ?? 10);
      assert.ok(Number.isFinite(seconds) && seconds >= 0 && seconds <= 10);
      await response.body?.cancel();
      await delay(seconds * 1_000 + 100);
      response = await request(path, options);
    }
    if (response.status !== 200) assert.fail(`POST ${path}: expected 200, received ${response.status} ${await response.text()}`);
    const cookie = response.headers.getSetCookie().map((value) => value.split(";", 1)[0]).join("; ");
    assert.ok(cookie);
    await response.body?.cancel();
    return { cookie, ...(await json("/api/session", { cookie })).user };
  }
  async function send(person, channelId, body, fields = {}) {
    return (await json(`${chat}/messages?channelId=${channelId}`, post(person.cookie, {
      body, threadId: null, idempotencyKey: randomUUID(), ...fields,
    }))).message;
  }

  const session = await json("/api/session");
  assert.equal(session.demo, false);
  assert.equal(session.setupRequired, true, "use a fresh disposable workspace");
  const ownerAccount = account("Community owner", "owner");
  await expect("/api/workspace/setup", post(undefined, { ...ownerAccount, token: setupToken, workspaceName: "Moderation integration" }), 201);
  const owner = await signIn(ownerAccount);
  async function join(person) {
    const { url: link } = await json("/api/workspace/invites", post(owner.cookie, { email: person.email }), 201);
    await expect("/api/workspace/join", post(undefined, { ...person, token: new URL(link).hash.slice(1) }), 201);
    return signIn(person);
  }
  const reporter = await join(account("Reporting member", "reporter"));
  const author = await join(account("Reported member", "author"));
  const moderator = await join(account("Community moderator", "moderator"));
  await json(`${members}/${moderator.id}/role`, { cookie: owner.cookie, method: "PATCH", body: { role: "admin" } });
  const pendingReports = async (person) => (await json(`${chat}/activity/summary`, person)).openModerationReports;
  const pushConfig = (person) => json("/api/push/config", person);
  const updatePush = (person, body, status = 204) => expect("/api/push/preferences", { ...person, method: "PATCH", body }, status);
  assert.equal(await pendingReports(moderator), 0);
  assert.equal(await pendingReports(reporter), undefined);
  assert.equal((await pushConfig(moderator)).moderationReports, false);
  assert.equal((await pushConfig(reporter)).moderationReports, undefined);
  await updatePush(reporter, { moderationReports: true }, 403);
  await updatePush(moderator, {}, 400);
  await updatePush(moderator, { moderationReports: true });
  assert.equal((await pushConfig(moderator)).followedThreads, false);
  await updatePush(moderator, { followedThreads: true });
  assert.equal((await pushConfig(moderator)).moderationReports, true);
  await updatePush(moderator, { moderationReports: false });
  assert.equal((await pushConfig(moderator)).followedThreads, true);

  const { channel: privateRoom } = await json(`${chat}/channels`, post(author.cookie, { name: "private-evidence", visibility: "private" }), 201);
  const privateMessage = await send(author, privateRoom.id, "A private room message");
  await expect(reports, submit(reporter, messageTarget(privateRoom.id, privateMessage.id)), 404);
  await expect(reports, submit(undefined, profileTarget(author.id)), 401);
  await expect(reports, submit(reporter, profileTarget(reporter.id)), 404);
  await expect(reports, submit(reporter, profileTarget(author.id), " \n "), 400);
  await expect(queue, undefined, 401);
  await expect(queue, reporter, 403);

  await t.test("direct deletion follows current workspace roles and channel access", async () => {
    const { channel } = await json(`${chat}/channels`, post(author.cookie, { name: "staff-deletion", visibility: "private" }), 201);
    const message = await send(author, channel.id, "A post for direct moderation");
    const remove = (person, id, status) => expect(messagePath(channel.id, id), { ...person, method: "DELETE" }, status);
    await remove(owner, message.id, 404);
    await remove(moderator, message.id, 404);
    for (const person of [moderator, reporter]) {
      await expect(`${channelPath(channel.id)}/members/${person.id}`, { ...author, method: "PUT" }, 204);
    }
    await remove(reporter, message.id, 404);
    await expect(messagePath(channel.id, message.id), {
      ...moderator, method: "PATCH", body: { body: "An edit by someone else", expectedVersion: 0 },
    }, 404);
    await remove(moderator, message.id, 204);
    await remove(moderator, message.id, 204);
    const after = await json(`${chat}?channelId=${channel.id}`, reporter);
    assert.ok(!after.messages.some(({ id }) => id === message.id));

    const next = await send(reporter, channel.id, "A member's post in a private channel");
    await remove(author, next.id, 404);
    const setModeratorRole = (role) => json(`${members}/${moderator.id}/role`, {
      cookie: owner.cookie, method: "PATCH", body: { role },
    });
    await setModeratorRole("member");
    try {
      await remove(moderator, next.id, 404);
    } finally {
      await setModeratorRole("admin");
    }
    await remove(reporter, next.id, 204);
  });

  await t.test("staff posting privileges still require channel access", async (postingTest) => {
    const { channel } = await json(`${chat}/channels`, post(author.cookie, { name: "staff-posting", visibility: "private" }), 201);
    const roomPath = channelPath(channel.id);
    postingTest.after(() => expect(roomPath, { ...author, method: "DELETE", body: { name: channel.name } }, 204));
    const conversation = `${chat}?channelId=${channel.id}`;
    const policy = { name: channel.name, description: "Staff announcements", postingPolicy: "moderators" };
    const setPolicy = (person, body = policy) => ({ ...person, method: "PATCH", body });
    assert.equal((await json(roomPath, setPolicy(author))).channel.canPost, true);
    await send(author, channel.id, "A moderator-only channel post by the channel owner.");

    for (const staff of [owner, moderator]) {
      await expect(conversation, staff, 404);
      await expect(`${chat}/messages?channelId=${channel.id}`, post(staff.cookie, {
        body: "A post without channel access", threadId: null, idempotencyKey: randomUUID(),
      }), 404);
      await expect(`${roomPath}/members/${staff.id}`, { ...author, method: "PUT" }, 204);
      const { channel: staffView } = await json(conversation, staff);
      assert.equal(staffView.canPost, true);
      assert.equal(staffView.canManageSettings, false);
      await expect(roomPath, setPolicy(staff, { ...policy, postingPolicy: "everyone" }), 403);
      await send(staff, channel.id, "A post by workspace staff with channel access.");
    }
  });

  await t.test("message evidence gives staff no surrounding visibility and hiding uses normal deletion", async () => {
    const { channel: dm } = await json(`${chat}/direct-messages`, post(reporter.cookie, { userId: author.id }));
    const fileId = randomUUID();
    const filePath = `${channelPath(dm.id)}/attachments/${fileId}`;
    await json(filePath, {
      cookie: author.cookie, method: "PUT", body: Buffer.from("private file bytes"), fileName: "private-evidence.txt",
    });
    const root = await send(author, dm.id, "moderationfixture abusive direct message", { attachmentIds: [fileId] });
    const reply = await send(reporter, dm.id, "reporter-only surrounding chat", { threadId: root.id });
    const target = messageTarget(dm.id, root.id);
    await expect(`${chat}?channelId=${dm.id}`, moderator, 404);
    await expect(reports, submit(moderator, target), 404);
    await expect(reports, submit(author, target), 404);
    await expect(reports, submit(reporter, messageTarget(privateRoom.id, root.id)), 404);
    await expect(messagePath(dm.id, root.id), { ...reporter, method: "DELETE" }, 404);
    await json(`${messagePath(dm.id, root.id)}/saved`, { ...reporter, method: "PUT", body: { saved: true } });
    const first = submit(reporter, target, "Please review this direct message.");
    const outcomes = await Promise.all([json(reports, first, 201), json(reports, first, 201)]);
    assert.deepEqual(outcomes[0], outcomes[1]);
    const { id } = outcomes[0];
    const staffQueue = await expect(queue, moderator);
    assert.match(staffQueue.headers.get("cache-control"), /no-store/);
    const { reports: open } = await staffQueue.json();
    assert.equal(open.length, 1);
    assert.equal(await pendingReports(moderator), 1);
    assert.equal(await pendingReports(reporter), undefined);
    assert.deepEqual(open[0].target, {
      kind: "message", member: { id: author.id, name: author.name },
      message: { id: root.id, body: root.body, createdAt: root.createdAt, hasAttachments: true, canHide: true },
    });
    assert.deepEqual(open[0].reporter, { id: reporter.id, name: reporter.name });
    assert.equal(open[0].canRevokeMember, true);
    assert.equal(open[0].reason, "Please review this direct message.");
    assert.doesNotMatch(JSON.stringify(open), /surrounding chat|private-evidence.txt/);
    await expect(reviewPath(id), undefined, 401);
    await expect(reviewPath(id), reporter, 403);
    await expect(reviewPath(randomUUID()), moderator, 404);
    const review = await expect(reviewPath(id), moderator);
    assert.match(review.headers.get("cache-control"), /no-store/);
    assert.deepEqual(await review.json(), { report: open[0], posts: [] });
    assert.equal((await json(`${queue}?before=${id}`, moderator)).reports.length, 0);
    await expect(decisionPath(id), decide(reporter, "hide_message"), 403);
    await expect(decisionPath(id), decide(moderator, "hide_message", " "), 400);
    const hidden = decide(moderator, "hide_message", "Targeted harassment");
    const resolutions = await Promise.all([json(decisionPath(id), hidden), json(decisionPath(id), hidden)]);
    assert.deepEqual(resolutions[0], resolutions[1], "retrying the same decision is idempotent");
    const { report } = resolutions[0];
    assert.deepEqual(report.resolution, {
      action: "hide_message", reason: "Targeted harassment", resolvedAt: report.resolution.resolvedAt,
      moderator: { id: moderator.id, name: moderator.name },
    });
    assert.equal(report.target.message.canHide, false);
    assert.equal(report.target.message.body, root.body, "restricted evidence survives deletion");
    assert.equal(report.canRevokeMember, false);
    await expect(decisionPath(id), decide(owner, "dismiss"), 409);
    assert.equal((await json(queue, owner)).reports.length, 0);
    assert.equal(await pendingReports(owner), 0);
    assert.deepEqual((await json(`${queue}?status=resolved`, owner)).reports, [report]);
    assert.deepEqual((await json(reviewPath(id), owner)).report, report);
    const messages = (await json(`${chat}?channelId=${dm.id}`, reporter)).messages;
    assert.deepEqual(messages.map(({ id }) => id), [root.id, reply.id]);
    assert.equal(messages[0].deleted, true);
    assert.equal(messages[0].body, "");
    assert.deepEqual((await json(`${chat}/saved-messages`, reporter)).messages, []);
    assert.deepEqual((await json(`${chat}/search?q=moderationfixture`, reporter)).results, []);
    await expect(filePath, reporter, 404);
    await expect(`${chat}?channelId=${dm.id}`, moderator, 404);
  });

  await t.test("profile reports, role scope, unavailable evidence, and reporter limits", async (profileTest) => {
    await expect(`${channelPath(privateRoom.id)}/members/${reporter.id}`, { ...author, method: "PUT" }, 204);
    const { id: deletedId } = await json(reports, submit(reporter, messageTarget(privateRoom.id, privateMessage.id)), 201);
    await expect(messagePath(privateRoom.id, privateMessage.id), { ...author, method: "DELETE" }, 204);
    await expect(decisionPath(deletedId), decide(moderator, "hide_message"), 409);
    await expect(decisionPath(deletedId), decide(moderator, "hide_message_and_revoke_member"), 409);
    await expect(chat, author);
    const deleted = (await json(queue, moderator)).reports.find(({ id }) => id === deletedId);
    assert.equal(deleted.target.message.canHide, false);
    assert.equal((await json(reviewPath(deletedId), moderator)).reportedChannelName, undefined);
    await json(decisionPath(deletedId), decide(moderator, "resolve"));

    const details = { title: "Moderator", team: "Test group", about: "Reported profile text", phone: "", email: "profile-contact@example.test" };
    await json("/api/profile/details", { ...author, method: "PUT", body: details });
    const { id: authorReport } = await json(reports, submit(reporter, profileTarget(author.id)), 201);
    await json("/api/profile/details", { ...author, method: "PUT", body: { ...details, about: "Changed after report" } });
    const { id: moderatorReport } = await json(reports, submit(reporter, profileTarget(moderator.id)), 201);
    const { id: ownerReport } = await json(reports, submit(reporter, profileTarget(owner.id)), 201);
    const visibleToModerator = (await json(queue, moderator)).reports;
    assert.ok(visibleToModerator.some(({ id }) => id === ownerReport));
    assert.ok(!visibleToModerator.some(({ id }) => id === moderatorReport));
    const profile = visibleToModerator.find(({ id }) => id === authorReport);
    assert.deepEqual(profile.target.profile, { title: details.title, team: details.team, about: details.about });
    assert.ok(!JSON.stringify(profile).includes(details.email));
    assert.equal(profile.canRevokeMember, true);
    assert.equal(visibleToModerator.find(({ id }) => id === ownerReport).canRevokeMember, false);
    assert.ok(!(await json(queue, owner)).reports.some(({ id }) => id === ownerReport));
    await expect(decisionPath(moderatorReport), decide(moderator, "dismiss"), 404);
    await expect(decisionPath(ownerReport), decide(moderator, "revoke_member"), 403);
    await expect(decisionPath(authorReport), decide(moderator, "hide_message"), 400);
    await expect(decisionPath(authorReport), decide(moderator, "hide_message_and_revoke_member"), 400);
    assert.equal((await json(decisionPath(ownerReport), decide(moderator, "dismiss"))).report.resolution.action, "dismiss");
    assert.equal(await pendingReports(moderator), 1, "a report about the moderator is excluded");
    assert.equal(await pendingReports(owner), 2);
    const { id: anotherOwnerReport } = await json(reports, submit(reporter, profileTarget(owner.id), "New issue since the last report."), 201);
    assert.notEqual(anotherOwnerReport, ownerReport, "a resolved report does not prevent reporting again");
    assert.ok((await json(queue, owner)).reports.find(({ id }) => id === moderatorReport).canRevokeMember);

    const { channel } = await json(chat, owner);
    const channelId = channel.id;
    await profileTest.test("review context follows room access, never includes direct messages, and pages by post", async () => {
      await expect(reviewPath(moderatorReport), moderator, 404);
      await expect(reviewPath(ownerReport), owner, 404);
      await expect(`${reviewPath(authorReport)}?before=invalid`, moderator, 400);

      const publicPosts = [];
      for (let index = 0; index < 16; index++) {
        publicPosts.push(await send(author, channelId, `Reasonable room post ${index}`));
      }
      const deletedPost = await send(author, channelId, "A deleted workspace post");
      await expect(messagePath(channelId, deletedPost.id), { ...author, method: "DELETE" }, 204);
      await send(reporter, channelId, "A different member's post");
      const privatePost = await send(author, privateRoom.id, "A post in a private room");
      const { channel: dm } = await json(`${chat}/direct-messages`, post(moderator.cookie, { userId: author.id }));
      const directPost = await send(author, dm.id, "A direct message visible to the reviewer");
      await expect(`${chat}?channelId=${dm.id}`, moderator);

      const firstPage = await json(reviewPath(authorReport), moderator);
      assert.equal(firstPage.report.id, authorReport);
      assert.deepEqual(firstPage.posts, publicPosts.slice(1).reverse().map(({ id, body, createdAt }) =>
        ({ id, body, createdAt, channelId, channelName: channel.name })));
      assert.equal(firstPage.nextCursor, publicPosts[1].id);
      await expect(messagePath(channelId, firstPage.nextCursor), { ...author, method: "DELETE" }, 204);
      const older = await json(`${reviewPath(authorReport)}?before=${firstPage.nextCursor}`, moderator);
      assert.deepEqual(older.posts.map(({ id }) => id), [publicPosts[0].id]);
      assert.equal(older.nextCursor, undefined);
      assert.deepEqual((await json(`${reviewPath(authorReport)}?before=${directPost.id}`, moderator)).posts, []);

      const markPrivateMembership = `${channelPath(privateRoom.id)}/members/${moderator.id}`;
      await expect(markPrivateMembership, { ...author, method: "PUT" }, 204);
      const { posts } = await json(reviewPath(authorReport), moderator);
      assert.equal(posts[0].id, privatePost.id);
      assert.equal(posts[0].channelName, privateRoom.name);
      const archive = (archived) => json(`${channelPath(privateRoom.id)}/archive`, { ...author, method: "PATCH", body: { archived } });
      await archive(true);
      await expect(`${chat}?channelId=${privateRoom.id}`, moderator);
      assert.equal((await json(reviewPath(authorReport), moderator)).posts[0].id, privatePost.id);
      await archive(false);
      await expect(markPrivateMembership, { ...author, method: "DELETE" }, 204);
      assert.deepEqual((await json(`${reviewPath(authorReport)}?before=${privatePost.id}`, moderator)).posts, []);
      assert.ok(!(await json(reviewPath(authorReport), moderator)).posts.some(({ id }) => id === privatePost.id));
    });

    const targets = [];
    for (let index = 0; index < 8; index++) {
      targets.push(messageTarget(channelId, (await send(author, channelId, `Report quota message ${index}`)).id));
    }
    const results = await Promise.all(targets.map((target) => request(reports, submit(reporter, target))));
    assert.deepEqual(results.map(({ status }) => status).sort(), [201, 201, 201, 201, 429, 429, 429, 429]);
    await Promise.all(results.map(({ body }) => body.cancel()));
    assert.equal((await json(reports, submit(reporter, profileTarget(author.id)), 201)).id, authorReport, "retries do not spend the report budget");
    const { report: revoked } = await json(decisionPath(authorReport), decide(moderator, "revoke_member", "Repeated harassment"));
    assert.equal(revoked.resolution.action, "revoke_member");
    assert.equal(revoked.resolution.reason, "Repeated harassment");
    assert.equal(revoked.resolution.moderator.id, moderator.id);
    await expect(chat, author, 401);
    const after = (await json(members, owner)).members.find(({ id }) => id === author.id);
    assert.ok(after.revokedAt);

    const combinedMessage = await send(moderator, channelId, "Repeated abuse from a moderator");
    const { id: combinedReport } = await json(reports, submit(owner, messageTarget(channelId, combinedMessage.id)), 201);
    const combinedReview = await json(reviewPath(combinedReport), owner);
    assert.equal(combinedReview.report.target.message.id, combinedMessage.id);
    assert.equal(combinedReview.reportedChannelName, channel.name);
    assert.ok(!combinedReview.posts.some(({ id }) => id === combinedMessage.id));
    const combined = decide(owner, "hide_message_and_revoke_member", "Both actions are required");
    const { report: combinedResult } = await json(decisionPath(combinedReport), combined);
    assert.equal(combinedResult.resolution.action, combined.body.action);
    assert.equal(combinedResult.resolution.reason, combined.body.reason);
    await expect(chat, moderator, 401);
    assert.ok(!(await json(chat, owner)).messages.some(({ id }) => id === combinedMessage.id));
  });
});
