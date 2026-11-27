import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { json, request, signInDemo } from "./demo-api.mjs";

const detailsPath = "/api/profile/details";
const memberPath = (id) => `/api/profile/members/${encodeURIComponent(id)}`;
const blank = { title: "", team: "", email: "", phone: "", about: "" };
const profileDatabaseUrl = process.env.ELDSTAD_MEMBER_PROFILE_TEST_DATABASE_URL;

test("optional profile fields can be shared with teammates and cleared without changing sign-in details", async () => {
  const [owner, teammate] = await signInDemo();
  const { user } = await json("/api/session", { cookie: owner });
  const { user: other } = await json("/api/session", { cookie: teammate });
  const save = (body, cookie = owner) => ({ method: "PUT", cookie, body });
  const get = (id, cookie) => json(memberPath(id), { cookie });
  const { profile: original } = await get(user.id, owner);
  assert.deepEqual(original, { id: user.id, name: user.name, ...(user.avatarId && { avatarId: user.avatarId }), details: blank });
  assert.equal((await request(memberPath(user.id))).status, 401);
  assert.equal((await request(detailsPath, { method: "PUT", body: blank })).status, 401);
  assert.equal((await request(memberPath(randomUUID()), { cookie: teammate })).status, 404);

  for (const invalid of [
    { title: "No other fields" }, { ...blank, userId: other.id }, { ...blank, phone: null }, { ...blank, email: "invalid" },
    { ...blank, phone: "no digits" }, { ...blank, team: "Name\u0000with NUL" }, { ...blank, about: "x".repeat(501) },
  ]) {
    assert.equal((await request(detailsPath, save(invalid))).status, 400);
  }
  assert.equal((await request(detailsPath, { ...save(blank), headers: { Origin: "https://different.example.test" } })).status, 403);
  const details = {
    title: "Release Engineer", team: "Platform", email: "profile-only@example.test", phone: "+1 (202) 555-0142 ext. 2",
    about: "Ask me about staging.\n\nSecond paragraph stays on a new line.",
  };
  const expected = { ...original, details };
  try {
    const padded = Object.fromEntries(Object.entries(details).map(([key, value]) => [key, `  ${value.replaceAll("\n", "\r\n")}  `]));
    assert.deepEqual(await json(detailsPath, save(padded)), { profile: expected });
    assert.deepEqual(await get(user.id, teammate), { profile: expected });
    assert.deepEqual(await get(user.id, owner), { profile: expected });
    assert.deepEqual((await get(other.id, owner)).profile.details, blank);
    assert.deepEqual((await json("/api/session", { cookie: owner })).user, user);
    const profileResponse = await request(memberPath(user.id), { cookie: teammate });
    assert.equal(profileResponse.status, 200);
    assert.match(profileResponse.headers.get("cache-control") ?? "", /no-store/);
    await profileResponse.body.cancel();

    const { message } = await json("/api/chat/messages", {
      method: "POST", cookie: owner, body: { body: "Profile visibility test", idempotencyKey: randomUUID(), threadId: null },
    });
    const history = await json("/api/chat", { cookie: teammate });
    const { people } = await json("/api/chat/direct-messages/people", { cookie: teammate });
    const { details: _details, ...identity } = original;
    assert.deepEqual(history.messages.find(({ id }) => id === message.id)?.author, identity);
    assert.deepEqual(people.find(({ id }) => id === user.id), identity);
    assert.deepEqual(await json(detailsPath, save(blank)), { profile: original });
    assert.deepEqual(await get(user.id, teammate), { profile: original });
  } finally {
    await json(detailsPath, save(original.details));
  }
});

test("member profile storage requires shared active workspace membership", {
  skip: !profileDatabaseUrl && "Set ELDSTAD_MEMBER_PROFILE_TEST_DATABASE_URL to a fresh disposable PostgreSQL database.",
}, async (t) => {
  const url = new URL(profileDatabaseUrl);
  assert.ok(["postgres:", "postgresql:"].includes(url.protocol) && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname),
    "use a disposable loopback database");
  const { connect, migrate } = await import("../apps/server/dist/store.js");
  const { pool, store } = connect(url.href);
  t.after(() => store.close());
  assert.equal((await pool.query("select to_regclass('public.installation') as table_name")).rows[0].table_name, null, "use an empty database");
  await migrate(pool);
  async function workspace(slug) {
    const { rows } = await pool.query("insert into workspaces (installation_id, slug, name) select id, $1, $1 from installation returning id", [slug]);
    return rows[0].id;
  }
  async function person(name, workspaceId) {
    const id = randomUUID();
    await pool.query('insert into "user" (id,name,email) values ($1,$2,$3)', [id, name, `${name}@example.test`]);
    if (workspaceId) await pool.query("insert into workspace_members (workspace_id,user_id,role) values ($1,$2,'member')", [workspaceId, id]);
    return id;
  }

  const home = await workspace("home");
  const elsewhere = await workspace("elsewhere");
  const author = await person("author", home);
  const teammate = await person("teammate", home);
  const outsider = await person("outsider", elsewhere);
  const guest = await person("guest");
  const { rows: [guestChannel] } = await pool.query("insert into channels (workspace_id,name,visibility) values ($1,'guest-room','private') returning id", [home]);
  await pool.query("insert into guest_channel_access (user_id,channel_id,joined_sequence,read_through) values ($1,$2,0,0)", [guest, guestChannel.id]);
  const details = { ...blank, email: "profile@example.test", phone: "+1 202 555 0142", about: "Release testing." };
  await store.setMemberProfileDetails(author, details);
  assert.deepEqual((await store.getMemberProfile(teammate, author)).details, details);
  for (const viewer of [outsider, guest]) await assert.rejects(store.getMemberProfile(viewer, author), { statusCode: 404 });
  await assert.rejects(store.getMemberProfile(author, guest), { statusCode: 404 });
  await assert.rejects(store.setMemberProfileDetails(guest, details), { statusCode: 401 });

  await pool.query("update workspace_members set revoked_at = clock_timestamp() where workspace_id = $1 and user_id = $2", [home, teammate]);
  await assert.rejects(store.getMemberProfile(teammate, author), { statusCode: 404 });
  await assert.rejects(store.getMemberProfile(author, teammate), { statusCode: 404 });
  await assert.rejects(store.setMemberProfileDetails(teammate, details), { statusCode: 401 });
});
