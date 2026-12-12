import assert from "node:assert/strict";
import { createECDH, randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { connect, migrate } from "../apps/server/dist/store.js";
import { deliverNextPush } from "../apps/server/dist/web-push.js";

const databaseUrl = process.env.ELDSTAD_MODERATION_PUSH_TEST_DATABASE_URL;
const origin = "https://eldstad.example";

function testDevice() {
  return {
    endpoint: "https://fcm.googleapis.com/wp/" + randomUUID(),
    keys: {
      p256dh: createECDH("prime256v1").generateKeys().toString("base64url"),
      auth: randomBytes(16).toString("base64url"),
    },
  };
}

test("moderation push queues only eligible staff and rechecks recipients and open reports at delivery", {
  skip: !databaseUrl && "Set ELDSTAD_MODERATION_PUSH_TEST_DATABASE_URL to an empty disposable loopback PostgreSQL database.",
}, async (t) => {
  const url = new URL(databaseUrl);
  assert.match(url.protocol, /^postgres(?:ql)?:$/u);
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(url.hostname), "Use a disposable loopback database.");
  const { pool, store } = connect(databaseUrl, undefined, true);
  const disabled = connect(databaseUrl).store;
  t.after(() => Promise.all([store.close(), disabled.close()]));
  const { rows: [namespace] } = await pool.query("select to_regclass('public.installation') as installation");
  assert.equal(namespace.installation, null, "Use an empty database.");
  await migrate(pool);

  const account = (name) => ({ name, email: `${name.toLowerCase()}@example.test`, passwordHash: "unused-test-password-hash" });
  const ownerAccount = account("Owner");
  await store.setupWorkspace({ ...ownerAccount, workspaceName: "Community moderation alerts" });
  const { rows: [{ id: ownerId }] } = await pool.query('select id from "user" where email = $1', [ownerAccount.email]);
  const owner = { ...ownerAccount, id: ownerId };
  async function join(name) {
    const person = account(name);
    const { token } = await store.createWorkspaceInvite(owner.id, person.email);
    return { ...person, id: await store.acceptWorkspaceInvite({ ...person, token }) };
  }
  const admin = await join("Admin");
  const reporter = await join("Reporter");
  const member = await join("Member");
  await store.updateWorkspaceMemberRole(owner.id, admin.id, "admin");

  const ownerDevice = testDevice();
  const adminDevice = testDevice();
  await store.subscribePush(owner.id, ownerDevice);
  await store.subscribePush(admin.id, adminDevice);
  await store.subscribePush(member.id, testDevice());
  const countJobs = async () => (await pool.query("select count(*)::int as count from mention_push_jobs")).rows[0].count;
  const reportOn = (person, storage = store) => storage.createModerationReport(reporter, {
    target: { kind: "profile", memberId: person.id }, reason: "The private moderation reason.",
  });
  const resolve = (moderator, report) => store.resolveModerationReport(moderator, report.id, { action: "resolve", reason: "Reviewed" });
  const optIn = (person, enabled) => store.setPushPreferences(person.id, { moderationReports: enabled });
  const deliveries = [];
  const deliver = () => deliverNextPush(store, async (subscription, payload) => {
    deliveries.push({ subscription, payload });
    return "done";
  }, origin, new AbortController().signal);

  const oldReport = await reportOn(member);
  assert.equal(await countJobs(), 0, "existing device subscriptions alone do not opt anyone in");
  await resolve(owner, oldReport);
  await optIn(owner, true);
  await store.setPushPreferences(owner.id, { defaultChannelMode: "muted" });
  await optIn(admin, true);
  await assert.rejects(optIn(member, true), { statusCode: 403 });

  const duplicates = await Promise.all([reportOn(admin), reportOn(admin)]);
  assert.deepEqual(duplicates[0], duplicates[1]);
  assert.equal(await countJobs(), 1, "duplicate reports queue once and the target admin is excluded");
  assert.equal(await deliver(), true);
  assert.equal(await countJobs(), 0);
  assert.equal(deliveries.length, 1);
  assert.deepEqual(deliveries[0].subscription, ownerDevice, "muting channels leaves moderation alerts enabled");
  assert.equal(JSON.parse(deliveries[0].payload).url, "/?settings=moderation");
  assert.ok(!deliveries[0].payload.includes(duplicates[0].id));
  assert.ok(!deliveries[0].payload.includes(reporter.id));
  assert.doesNotMatch(deliveries[0].payload, /private moderation reason/);

  const ownerReport = await reportOn(owner);
  assert.equal(await countJobs(), 1, "only the admin is eligible for a report about the owner");
  await optIn(admin, false);
  assert.equal(await deliver(), true);
  assert.equal(deliveries.length, 1, "opting out suppresses a pending alert");
  await resolve(admin, ownerReport);
  await optIn(admin, true);

  const roleChangeReport = await reportOn(owner);
  await store.updateWorkspaceMemberRole(owner.id, admin.id, "member");
  assert.equal(await deliver(), true);
  assert.equal(deliveries.length, 1, "an alert queued before a demotion is suppressed");
  await store.updateWorkspaceMemberRole(owner.id, admin.id, "admin");
  await resolve(admin, roleChangeReport);

  const resolvedReport = await reportOn(member);
  assert.equal(await countJobs(), 2);
  await resolve(owner, resolvedReport);
  assert.equal(await deliver(), true);
  assert.equal(await deliver(), true);
  assert.equal(deliveries.length, 1, "reports resolved before delivery suppress all pending alerts");

  const rebindReport = await reportOn(owner);
  await store.subscribePush(member.id, adminDevice);
  assert.equal(await deliver(), true);
  assert.equal(deliveries.length, 1, "a rebound device cannot receive a pending alert");
  await resolve(admin, rebindReport);

  await reportOn(member, disabled);
  assert.equal(await countJobs(), 0, "disabled Web Push does not schedule moderation alerts");
});
