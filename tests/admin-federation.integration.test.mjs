import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer, request as forwardRequest } from "node:http";
import { createRequire } from "node:module";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

// Configure two fresh, mutually trusted loopback installations with setup tokens.
const homeUrl = process.env.ELDSTAD_ADMIN_FEDERATION_HOME_URL;
const peerUrl = process.env.ELDSTAD_ADMIN_FEDERATION_PEER_URL;
// Optional: the host's upstream listener behind a relay on HOME_URL, and the peer's wire credential.
const homeTarget = process.env.ELDSTAD_ADMIN_FEDERATION_HOME_TARGET;
const peerSecret = process.env.ELDSTAD_ADMIN_FEDERATION_PEER_SECRET;
// Optional: a second listener on the host test database with a different configured peer origin.
const mismatchHomeUrl = process.env.ELDSTAD_ADMIN_FEDERATION_MISMATCH_HOME_URL;
// Optional: the disposable host database for exercising replacement of an expired legacy invitation.
const homeDatabaseUrl = process.env.ELDSTAD_ADMIN_FEDERATION_HOME_DATABASE_URL;
const api = "/api/federation";
const management = `${api}/management`;
const invitations = `${api}/invitations`;
const mounts = `${api}/channels`;
const chat = "/api/chat";
const channels = `${chat}/channels`;
const post = (cookie, body) => ({ method: "POST", cookie, body });
const messageInput = (body, threadId = null) => ({ body, threadId, idempotencyKey: randomUUID() });

function loopbackOrigin(input) {
  const base = new URL(input);
  assert.ok(["http:", "https:"].includes(base.protocol));
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(base.hostname), "use disposable loopback installations");
  assert.ok(base.pathname === "/" && !base.search && !base.hash && !base.username && !base.password);
  return base.origin;
}

function client(input) {
  const origin = loopbackOrigin(input);

  async function expect(path, { method = "GET", cookie, body, headers, wire = false } = {}, status = 200) {
    const url = new URL(path, origin);
    assert.equal(url.origin, origin);
    const response = await fetch(url, {
      method,
      redirect: "error",
      signal: AbortSignal.timeout(8_000),
      headers: {
        ...(!wire && { Origin: origin }),
        ...(cookie && { Cookie: cookie }),
        ...(body !== undefined && { "Content-Type": "application/json" }),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const accepted = Array.isArray(status) ? status.includes(response.status) : response.status === status;
    assert.ok(accepted, `${method} ${url.pathname} on ${origin}: expected ${status}, got ${response.status}`);
    return response;
  }

  const json = async (path, options, status) => (await expect(path, options, status)).json();

  async function signIn({ email, password }) {
    const path = "/api/auth/sign-in/email";
    const options = post(undefined, { email, password });
    let response = await expect(path, options, [200, 429]);
    if (response.status === 429) {
      const retryAfter = Number(response.headers.get("retry-after")) || 10;
      await response.body?.cancel();
      await delay((retryAfter + 1) * 1_000);
      response = await expect(path, options);
    }
    const cookie = response.headers.getSetCookie().map((entry) => entry.split(";", 1)[0]).join("; ");
    assert.ok(cookie, "sign-in issues a session cookie");
    const { user } = await json("/api/session", { cookie });
    return { ...user, cookie };
  }

  return { origin, expect, json, signIn };
}

async function setupWorkspace(instance, token, workspaceName) {
  const { demo, setupRequired } = await instance.json("/api/session");
  assert.ok(!demo && setupRequired && token, `${workspaceName} needs a fresh non-demo installation and setup token`);
  const account = (name) => ({ name, email: `user-${randomUUID()}@example.test`, password: randomBytes(32).toString("base64url") });
  const ownerAccount = account(`${workspaceName} owner`);
  await instance.expect("/api/workspace/setup", post(undefined, { ...ownerAccount, workspaceName, token }), 201);
  const owner = await instance.signIn(ownerAccount);

  async function addMember(name, role = "member") {
    const person = account(name);
    const { url } = await instance.json("/api/workspace/invites", post(owner.cookie, { email: person.email }), 201);
    await instance.expect("/api/workspace/join", post(undefined, { ...person, token: new URL(url).hash.slice(1) }), 201);
    const member = await instance.signIn(person);
    if (role !== "member") await instance.expect(`/api/workspace/members/${member.id}/role`, {
      method: "PATCH", cookie: owner.cookie, body: { role },
    });
    return member;
  }

  return { owner, addMember, workspaceName };
}

async function eventually(read, check, message) {
  const deadline = performance.now() + 12_000;
  while (performance.now() < deadline) {
    const value = await read();
    if (check(value)) return value;
    await delay(150);
  }
  assert.fail(message);
}

async function seedExpiredLegacyShare(t, { installationId, workspaceId, channelId }) {
  const database = new URL(homeDatabaseUrl);
  assert.ok(["postgres:", "postgresql:"].includes(database.protocol));
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(database.hostname), "use a disposable loopback host database");
  assert.ok(database.pathname.length > 1 && !database.search && !database.hash, "use a direct database URL without connection overrides");
  const requireServer = createRequire(new URL("../apps/server/package.json", import.meta.url));
  const { Pool } = requireServer("pg");
  const pool = new Pool({ connectionString: database.href, connectionTimeoutMillis: 3_000 });
  t.after(() => pool.end());

  const legacyId = randomUUID();
  const { rows: seeded } = await pool.query(`insert into channel_shares (id, channel_id, invite_digest, expires_at)
    select $1, c.id, $2, clock_timestamp() - interval '1 minute'
    from channels c join workspaces w on w.id = c.workspace_id
    where c.id = $3 and c.visibility = 'private' and w.id = $4 and w.installation_id = $5 and not w.demo
    returning id`, [legacyId, randomBytes(32).toString("hex"), channelId, workspaceId, installationId]);
  assert.deepEqual(seeded, [{ id: legacyId }], "the database must contain the exact private channel just created through the fixture API");

  return async (managedId, peerId) => {
    const { rows } = await pool.query(`select id, managed, invite_digest is null as invite_cleared,
      revoked_at is not null as revoked, peer_id from channel_shares
      where channel_id = $1 and id in ($2, $3) order by managed`, [channelId, legacyId, managedId]);
    assert.deepEqual(rows, [
      { id: legacyId, managed: false, invite_cleared: true, revoked: true, peer_id: null },
      { id: managedId, managed: true, invite_cleared: false, revoked: false, peer_id: peerId },
    ]);
  };
}

async function deliveryRelay(publicOrigin, upstreamInput) {
  const upstream = loopbackOrigin(upstreamInput);
  const publicUrl = new URL(publicOrigin);
  assert.equal(publicUrl.protocol, "http:");
  assert.equal(new URL(upstream).protocol, "http:");
  assert.notEqual(upstream, publicOrigin);
  let fault;
  let blocked = 0;
  let lostAcknowledgements = 0;
  let refusedGrant;
  let refusedRemovals = 0;
  let denySnapshot = false;
  const confirmedRemovals = new Set();
  const receipts = [];
  const relay = createServer(async (incoming, outgoing) => {
    const path = incoming.url;
    if (!path?.startsWith("/") || path.startsWith("//")) {
      outgoing.writeHead(400).end();
      return;
    }
    const send = incoming.method === "POST" && /^\/api\/federation\/v2\/remote\/[a-f0-9-]+\/messages$/.test(path);
    const sendFault = send && (incoming.headers["x-eldstad-installation"] ? fault : undefined);
    if (sendFault === "offline") {
      blocked += 1;
      incoming.resume();
      outgoing.writeHead(503).end();
      return;
    }
    if (denySnapshot && incoming.method === "POST" && /^\/api\/federation\/v2\/remote\/[a-f0-9-]+$/.test(path)) {
      incoming.resume();
      outgoing.writeHead(404, { "Content-Type": "application/json" });
      outgoing.end(JSON.stringify({ code: "federation_share_ended" }));
      return;
    }
    const control = incoming.method === "POST" && path === `${api}/v2/control`;
    let requestBody;
    let command;
    if (control) {
      try {
        const chunks = [];
        for await (const chunk of incoming) chunks.push(chunk);
        requestBody = Buffer.concat(chunks);
        command = JSON.parse(requestBody);
      } catch {
        outgoing.writeHead(400).end();
        return;
      }
    }
    if (refusedGrant && command?.kind === "remove" && command.grantId === refusedGrant) {
      refusedRemovals += 1;
      const denied = refusedRemovals % 2 === 1;
      outgoing.writeHead(denied ? 404 : 200, { "Content-Type": "application/json" });
      outgoing.end(JSON.stringify(denied ? { code: "federation_access_ended" } : {}));
      return;
    }
    const request = forwardRequest(upstream + path, { method: incoming.method, headers: incoming.headers }, (response) => {
      const status = response.statusCode ?? 502;
      if (sendFault === "lost acknowledgement" && status >= 200 && status < 300) {
        response.once("end", () => {
          lostAcknowledgements += 1;
          outgoing.writeHead(503).end();
        });
        response.resume();
        return;
      }
      if (command?.kind === "remove" && status === 204) confirmedRemovals.add(command.grantId);
      if (command?.kind === "receipt" && status === 200) {
        const responseBody = [];
        response.on("data", (chunk) => responseBody.push(chunk));
        response.once("end", () => {
          const { committed } = JSON.parse(Buffer.concat(responseBody));
          receipts.push({
            grantId: command.grantId, sendId: command.sendId, relationshipId: command.relationshipId, committed,
            installationId: incoming.headers["x-eldstad-installation"],
            authenticated: /^Bearer [A-Za-z0-9_-]{43}$/.test(incoming.headers.authorization ?? ""),
          });
        });
      }
      outgoing.writeHead(status, response.headers);
      response.pipe(outgoing);
    });
    request.on("error", () => {
      if (outgoing.headersSent) outgoing.destroy();
      else outgoing.writeHead(502).end();
    });
    outgoing.once("close", () => request.destroy());
    if (requestBody) request.end(requestBody);
    else incoming.pipe(request);
  });
  await new Promise((resolve, reject) => {
    relay.once("error", reject);
    relay.listen(Number(publicUrl.port), publicUrl.hostname.replace(/^\[|\]$/g, ""), resolve);
  });
  return {
    setFault: (next) => { fault = next; },
    blocked: () => blocked,
    lostAcknowledgements: () => lostAcknowledgements,
    refuseRemoval: (grantId) => { refusedGrant = grantId; },
    denySnapshot: (denied) => { denySnapshot = denied; },
    refusedRemovals: () => refusedRemovals,
    confirmedRemoval: (grantId) => confirmedRemovals.has(grantId),
    receipts: (sendId) => receipts.filter((receipt) => receipt.sendId === sendId),
    close: () => new Promise((resolve) => {
      relay.close(resolve);
      relay.closeAllConnections();
    }),
  };
}

test("approved channel federation gives case access only to named, active participants", {
  skip: !homeUrl && !peerUrl ? "Set two loopback admin federation test origins." : false,
  timeout: 90_000,
}, async (t) => {
  assert.ok(homeUrl && peerUrl, "configure both admin federation test origins");
  const home = client(homeUrl);
  const peer = client(peerUrl);
  assert.notEqual(home.origin, peer.origin);
  const relay = homeTarget ? await deliveryRelay(home.origin, homeTarget) : undefined;
  t.after(() => relay?.close());

  const [hosting, receiving] = await Promise.all([
    setupWorkspace(home, process.env.ELDSTAD_ADMIN_FEDERATION_HOME_SETUP_TOKEN, "Support host"),
    setupWorkspace(peer, process.env.ELDSTAD_ADMIN_FEDERATION_PEER_SETUP_TOKEN, "Support partner"),
  ]);
  const hostMember = await hosting.addMember("Host team member");
  const hostAdmin = await hosting.addMember("Host workspace admin", "admin");
  const partnerAdmin = await receiving.addMember("Partner admin", "admin");
  const reporter = await receiving.addMember("Partner case reporter");
  const collaborator = await receiving.addMember("Partner case collaborator");
  const hostCookie = hosting.owner.cookie;
  const adminCookie = partnerAdmin.cookie;
  const hostManagement = () => home.json(management, { cookie: hostCookie });
  const peerManagement = () => peer.json(management, { cookie: adminCookie });
  const [hostConfig, peerConfig] = await Promise.all([hostManagement(), peerManagement()]);
  assert.notEqual(hostConfig.installationId, peerConfig.installationId);
  assert.ok(hostConfig.peers.some(({ id, origin }) => id === peerConfig.installationId && origin === peer.origin));
  assert.ok(peerConfig.peers.some(({ id, origin }) => id === hostConfig.installationId && origin === home.origin));
  await home.expect(management, { cookie: hostMember.cookie }, 403);
  await peer.expect(management, { cookie: reporter.cookie }, 403);

  const channelName = "partner-support";
  const channelDescription = "A shared place to open support cases";
  const { channel: shared } = await home.json(channels, post(hostCookie, {
    name: channelName, description: channelDescription, visibility: "private",
  }), 201);
  const { channel: workspaceWide } = await home.json(channels, post(hostCookie, {
    name: "team-wide", visibility: "workspace",
  }), 201);
  const { channel: privateTriage } = await home.json(channels, post(hostCookie, {
    name: "internal-triage", visibility: "private",
  }), 201);
  const postHost = async (channelId, body, threadId = null) => (await home.json(`${chat}/messages?channelId=${channelId}`,
    post(hostCookie, messageInput(body, threadId)))).message;
  const hostChatPath = `${chat}?channelId=${shared.id}`;
  const hostSnapshot = () => home.json(hostChatPath, { cookie: hostCookie });
  const ordinaryMemberPath = `${channels}/${shared.id}/members/${hostMember.id}`;
  const addOrdinaryMember = () => home.expect(ordinaryMemberPath, { method: "PUT", cookie: hostCookie }, 409);
  const beforeProposal = await postHost(shared.id, "An internal thread from before the share was proposed.");
  const triage = await postHost(privateTriage.id, "Internal triage and customer context.");
  const proposePath = `${channels}/${shared.id}/federation`;
  const proposal = { peerId: peerConfig.installationId, memberIds: [hosting.owner.id] };
  await home.expect(`${channels}/${workspaceWide.id}/federation`, post(hostCookie, proposal), 404);
  await home.expect(proposePath, post(hostMember.cookie, proposal), 403);
  await home.expect(proposePath, post(hostCookie, { ...proposal, memberIds: [] }), 409);
  const verifyLegacyReplacement = homeDatabaseUrl ? await seedExpiredLegacyShare(t, {
    installationId: hostConfig.installationId,
    workspaceId: (await hostSnapshot()).workspace.id,
    channelId: shared.id,
  }) : undefined;
  await home.expect(proposePath, post(hostCookie, proposal), 204);
  await addOrdinaryMember();

  const { relationships } = await hostManagement();
  const hostShare = relationships.find(({ channelId }) => channelId === shared.id);
  assert.ok(hostShare);
  assert.equal(hostShare.side, "host");
  assert.equal(hostShare.state, "pending");
  assert.equal(hostShare.channelName, channelName);
  const findShare = ({ relationships }) => relationships.find(({ id }) => id === hostShare.id);
  const waitShare = (read, state) => eventually(async () => findShare(await read()),
    (share) => share?.state === state, `the relationship reaches ${state}`);
  const partnerShare = await waitShare(peerManagement, "pending");
  assert.equal(partnerShare.side, "partner");
  assert.equal(partnerShare.channelId, undefined);
  assert.equal(partnerShare.channelName, channelName);
  assert.equal(partnerShare.channelDescription, channelDescription);
  assert.equal(partnerShare.peerName, hosting.workspaceName);
  assert.deepEqual(partnerShare.members, []);
  const relationshipPath = `${api}/relationships/${hostShare.id}`;
  const decisionPath = `${relationshipPath}/decision`;
  const membersPath = `${relationshipPath}/members`;
  const listInvitations = async (person, instance = peer) => (await instance.json(invitations, { cookie: person.cookie })).invitations;
  const listMounts = async (person) => (await peer.json(mounts, { cookie: person.cookie })).channels;
  const approve = { decision: "approve" };

  assert.deepEqual(await listMounts(reporter), []);
  await peer.expect(decisionPath, post(reporter.cookie, approve), 403);
  await peer.expect(membersPath, post(adminCookie, { userId: reporter.id }), 404);
  const pendingRoot = await postHost(shared.id, "An internal thread while the share awaited approval.");
  await peer.expect(decisionPath, post(adminCookie, approve), 204);
  await waitShare(hostManagement, "active");
  await waitShare(peerManagement, "active");
  await verifyLegacyReplacement?.(hostShare.id, peerConfig.installationId);
  const hiddenReply = await postHost(shared.id, "A new reply to a pre-approval root.", pendingRoot.id);
  const sharedRoot = await postHost(shared.id, "Published support guidance from the host.");
  assert.deepEqual(await listMounts(partnerAdmin), [], "approving a share confers no chat access");
  assert.deepEqual(await listMounts(receiving.owner), [], "workspace ownership confers no chat access");

  const addPartner = (person, cookie = adminCookie, status = 204) => peer.expect(membersPath, post(cookie, { userId: person.id }), status);
  const waitInvitation = async (person, instance = peer) => (await eventually(() => listInvitations(person, instance),
    (rows) => rows.some(({ channelName: name, state }) => name === channelName && state === "invited"),
    `${person.name} receives the named invitation`)).find(({ channelName: name, state }) => name === channelName && state === "invited");
  const answerInvitation = (person, id, decision, status = 204, instance = peer) => instance.expect(`${invitations}/${id}`,
    post(person.cookie, { decision }), status);
  const waitMount = async (person) => (await eventually(() => listMounts(person),
    (rows) => rows.some(({ name }) => name === channelName), `${person.name} gains a mount after accepting`))
    .find(({ name }) => name === channelName);
  const remove = (instance, cookie, grantId, status = 204) => instance.expect(`${membersPath}/${grantId}`, { method: "DELETE", cookie }, status);

  await addOrdinaryMember();
  await home.expect(hostChatPath, { cookie: hostMember.cookie }, 404);
  await home.expect(hostChatPath, { cookie: hostAdmin.cookie }, 404);
  const hostAdminShare = async () => findShare(await home.json(management, { cookie: hostAdmin.cookie }));
  assert.equal((await hostAdminShare()).canInvite, false);
  for (const person of [hostAdmin, hostMember]) {
    await home.expect(membersPath, post(hostAdmin.cookie, { userId: person.id }), 403);
    assert.deepEqual(await listInvitations(person, home), []);
  }
  await home.expect(membersPath, post(hostCookie, { userId: hostAdmin.id }), 204);
  const adminInvite = await waitInvitation(hostAdmin, home);
  await answerInvitation(hostAdmin, adminInvite.id, "accept", 204, home);
  assert.equal((await hostAdminShare()).canInvite, true);
  await home.expect(membersPath, post(hostAdmin.cookie, { userId: hostMember.id }), 204);
  const staleInvite = await waitInvitation(hostMember, home);
  await remove(home, hostCookie, adminInvite.id);
  assert.equal((await hostAdminShare()).canInvite, false);
  assert.deepEqual(await listInvitations(hostMember, home), []);
  await answerInvitation(hostMember, staleInvite.id, "accept", 404, home);
  await remove(home, hostCookie, staleInvite.id);

  await home.expect(membersPath, post(hostCookie, { userId: hostMember.id }), 204);
  const hostInvite = await waitInvitation(hostMember, home);
  assert.equal(hostInvite.side, "host");
  await home.expect(hostChatPath, { cookie: hostMember.cookie }, 404);
  await answerInvitation(hostMember, hostInvite.id, "accept", 204, home);
  const admittedHost = await home.json(hostChatPath, { cookie: hostMember.cookie });
  assert.ok(admittedHost.messages.some(({ id }) => id === beforeProposal.id));
  await home.expect(ordinaryMemberPath, { method: "DELETE", cookie: hostCookie }, 409);
  await remove(home, hostCookie, hostInvite.id);
  await home.expect(hostChatPath, { cookie: hostMember.cookie }, 404);

  await addPartner(reporter, reporter.cookie, 403);
  await addPartner(reporter);
  const reporterInvite = await waitInvitation(reporter);
  assert.equal(reporterInvite.workspaceName, hosting.workspaceName);
  assert.equal(reporterInvite.channelDescription, channelDescription);
  assert.ok(Date.parse(reporterInvite.expiresAt) > Date.now());
  assert.deepEqual(await listInvitations(partnerAdmin), []);
  assert.deepEqual(await listInvitations(collaborator), []);
  assert.deepEqual(await listMounts(reporter), [], "an invitation alone confers no chat access");
  await answerInvitation(collaborator, reporterInvite.id, "accept", 404);
  await answerInvitation(receiving.owner, reporterInvite.id, "accept", 404);
  await answerInvitation(reporter, reporterInvite.id, "accept");
  const mounted = await waitMount(reporter);
  const mountPath = `${mounts}/${mounted.id}`;
  const peerSnapshot = (person) => peer.json(mountPath, { cookie: person.cookie });
  const peerSend = (person, input, status = 202) => peer.expect(`${mountPath}/messages`, post(person.cookie, input), status);
  const reporterGrant = reporterInvite.id;
  const activeReporter = (share) => share?.members.some(({ id, state }) => id === reporterGrant && state === "active");
  const [hostRoster, partnerRoster] = await Promise.all([
    eventually(async () => findShare(await hostManagement()), activeReporter, "the host sees the active partner grant"),
    eventually(async () => findShare(await peerManagement()), activeReporter, "the partner sees its active reporter"),
  ]);
  const hostReporterGrant = hostRoster.members.find(({ id }) => id === reporterGrant);
  assert.equal(hostReporterGrant.name, reporter.name);
  assert.equal(hostReporterGrant.side, "partner");
  assert.equal(hostReporterGrant.userId, undefined);
  assert.equal(partnerRoster.members.find(({ id }) => id === reporterGrant).userId, reporter.id);
  await remove(home, hostCookie, reporterGrant, [403, 404]);
  for (const excluded of [partnerAdmin, receiving.owner, collaborator]) {
    await peer.expect(mountPath, { cookie: excluded.cookie }, 404);
    await peerSend(excluded, messageInput("A user without a grant cannot create a case."), 404);
  }

  const firstSnapshot = await peerSnapshot(reporter);
  assert.deepEqual(firstSnapshot.messages.map(({ id }) => id), [sharedRoot.id]);
  for (const hidden of [beforeProposal, pendingRoot, hiddenReply, triage]) {
    assert.ok(!firstSnapshot.messages.some(({ id }) => id === hidden.id));
  }
  if (mismatchHomeUrl) {
    assert.ok(peerSecret, "the mismatched host listener test requires the peer credential");
    const mismatchedHost = client(mismatchHomeUrl);
    assert.notEqual(mismatchedHost.origin, home.origin);
    const wire = (body) => ({
      method: "POST", body, wire: true,
      headers: { Authorization: `Bearer ${peerSecret}`, "X-Eldstad-Installation": peerConfig.installationId },
    });
    const readPath = `${api}/v2/remote/${hostShare.id}`;
    const controlPath = `${api}/v2/control`;
    const readGrant = wire({ grantId: reporterGrant });
    const receipt = wire({ kind: "receipt", relationshipId: hostShare.id, grantId: reporterGrant, sendId: randomUUID() });
    assert.equal((await mismatchedHost.json(readPath, readGrant, 503)).code, "federation_peer_mismatch");
    assert.equal((await mismatchedHost.json(controlPath, receipt, 503)).code, "federation_peer_mismatch");
    assert.equal((await home.json(readPath, readGrant)).channel.id, shared.id);
    assert.deepEqual(await home.json(controlPath, receipt), { committed: false });
    assert.ok(activeReporter(findShare(await hostManagement())), "the original host still recognizes the active grant");
  }
  const rejected = messageInput("A partner cannot reply to a root that never entered the share.", pendingRoot.id);
  await peerSend(reporter, rejected);
  await eventually(() => peerSnapshot(reporter), ({ pending }) => pending.some(({ idempotencyKey, status }) =>
    idempotencyKey === rejected.idempotencyKey && status === "rejected"), "the hidden root stays unavailable to partner writes");

  const caseInput = messageInput("Case: our import needs help.");
  assert.deepEqual(await (await peerSend(reporter, caseInput)).json(), { pending: true });
  const hostCase = (await eventually(hostSnapshot, ({ messages }) => messages.some(({ body }) => body === caseInput.body),
    "the host receives the reporter's case")).messages.find(({ body }) => body === caseInput.body);
  assert.equal(hostCase.threadId, null);
  assert.equal(hostCase.author.name, reporter.name);
  assert.equal(hostCase.author.workspaceName, receiving.workspaceName);
  assert.ok(!("email" in hostCase.author));
  const publicUpdate = await postHost(shared.id, "We are investigating the import.", hostCase.id);

  await addPartner(collaborator);
  const declinedInvite = await waitInvitation(collaborator);
  await answerInvitation(collaborator, declinedInvite.id, "decline");
  assert.deepEqual(await listMounts(collaborator), []);
  await addPartner(collaborator);
  const collaboratorInvite = await waitInvitation(collaborator);
  assert.notEqual(collaboratorInvite.id, declinedInvite.id);
  await answerInvitation(collaborator, collaboratorInvite.id, "accept");
  assert.equal((await waitMount(collaborator)).id, mounted.id);
  assert.deepEqual((await peerSnapshot(collaborator)).messages.map(({ id }) => id), [sharedRoot.id, hostCase.id, publicUpdate.id],
    "a late joiner sees existing shared cases, including public updates");
  const partnerReply = messageInput("I can share a sample import.", hostCase.id);
  await peerSend(collaborator, partnerReply);
  const afterReply = await eventually(hostSnapshot, ({ messages }) => messages.some(({ body }) => body === partnerReply.body),
    "the host receives the collaborator's reply");
  const reply = afterReply.messages.find(({ body }) => body === partnerReply.body);
  assert.equal(reply.threadId, hostCase.id);
  assert.equal(reply.author.name, collaborator.name);
  assert.notEqual(reply.author.id, hostCase.author.id);

  const queued = messageInput("A queued reply from the revoked grant must never be delivered.", hostCase.id);
  if (relay) {
    relay.setFault("offline");
    await peerSend(reporter, queued);
    await eventually(relay.blocked, (count) => count > 0, "the queued reply actually reached the offline link");
    assert.ok((await peerSnapshot(reporter)).pending.some(({ idempotencyKey }) => idempotencyKey === queued.idempotencyKey));
  }
  await remove(peer, reporter.cookie, reporterGrant, 403);
  relay?.refuseRemoval(reporterGrant);
  await remove(peer, adminCookie, reporterGrant);
  if (relay) {
    await eventually(relay.refusedRemovals, (count) => count >= 2, "the partner retries after an unconfirmed removal");
    relay.denySnapshot(true);
    await peer.expect(mountPath, { cookie: collaborator.cookie }, 404);
    relay.denySnapshot(false);
    const pendingRemoval = findShare(await peerManagement()).members.find(({ id }) => id === reporterGrant);
    assert.equal(pendingRemoval.state, "removing");
    assert.ok(activeReporter(findShare(await hostManagement())), "the host grant stays active until the removal reaches it");
    assert.equal(relay.confirmedRemoval(reporterGrant), false);
    relay.refuseRemoval(undefined);
    await eventually(() => relay.confirmedRemoval(reporterGrant), Boolean, "the host returns a 204 for the delivered removal");
  }
  const removedReporter = (share) => share?.members.some(({ id, state }) => id === reporterGrant && state === "removed");
  await eventually(async () => findShare(await hostManagement()), removedReporter, "membership revocation reaches the host");
  await eventually(async () => findShare(await peerManagement()), removedReporter, "the partner confirms membership revocation");
  assert.deepEqual(await listMounts(reporter), []);
  await peer.expect(mountPath, { cookie: reporter.cookie }, 404);
  await peerSend(reporter, messageInput("An ended grant cannot start a case."), 404);
  assert.ok((await peerSnapshot(collaborator)).messages.some(({ id }) => id === hostCase.id), "other participants retain access and shared history");

  await addPartner(reporter);
  const replacement = await waitInvitation(reporter);
  assert.notEqual(replacement.id, reporterGrant);
  await answerInvitation(reporter, replacement.id, "accept");
  assert.equal((await waitMount(reporter)).id, mounted.id);
  relay?.setFault(undefined);
  if (peerSecret) {
    const wirePath = `${api}/v2/remote/${hostShare.id}/messages`;
    await home.expect(wirePath, post(undefined, { ...queued, grantId: replacement.id }), 404);
    const lateReply = await home.json(wirePath, {
      method: "POST", body: { ...queued, grantId: reporterGrant },
      headers: { Authorization: `Bearer ${peerSecret}`, "X-Eldstad-Installation": peerConfig.installationId },
    }, 404);
    assert.equal(lateReply.code, "federation_access_ended");
  }
  const fresh = messageInput("A new reply after an explicit re-invitation.", hostCase.id);
  await peerSend(reporter, fresh);
  const afterNewGrant = await eventually(hostSnapshot, ({ messages }) => messages.some(({ body }) => body === fresh.body),
    "an active new grant can deliver after the old grant was removed");
  assert.ok(!afterNewGrant.messages.some(({ body }) => body === queued.body));
  if (relay) await peer.expect(`${mountPath}/messages/${queued.idempotencyKey}/retry`, { method: "POST", cookie: reporter.cookie }, [404, 422]);

  if (relay) {
    const accepted = messageInput("The host accepts this reply before its acknowledgement is lost.", hostCase.id);
    relay.setFault("lost acknowledgement");
    await peerSend(collaborator, accepted);
    await eventually(relay.lostAcknowledgements, (count) => count > 0, "the relay discards a successful message response");
    await eventually(() => peerSnapshot(collaborator), ({ pending }) => pending.some(({ idempotencyKey, status, delayed }) =>
      idempotencyKey === accepted.idempotencyKey && status === "pending" && delayed), "the partner still considers the accepted reply pending");
    const committedBeforeRemoval = (await hostSnapshot()).messages.filter(({ body }) => body === accepted.body);
    assert.equal(committedBeforeRemoval.length, 1);
    assert.equal(committedBeforeRemoval[0].threadId, hostCase.id);
    assert.deepEqual(relay.receipts(accepted.idempotencyKey), []);
    await remove(peer, adminCookie, collaboratorInvite.id);
    const confirmations = await eventually(() => relay.receipts(accepted.idempotencyKey), (rows) => rows.length > 0,
      "the partner checks the outcome of the already dispatched send after revocation");
    assert.deepEqual(confirmations, [{
      grantId: collaboratorInvite.id,
      sendId: accepted.idempotencyKey,
      relationshipId: hostShare.id,
      committed: true,
      installationId: peerConfig.installationId,
      authenticated: true,
    }]);
    relay.setFault(undefined);
    await peer.expect(mountPath, { cookie: collaborator.cookie }, 404);
    assert.deepEqual((await hostSnapshot()).messages.filter(({ body }) => body === accepted.body).map(({ id }) => id),
      [committedBeforeRemoval[0].id], "the receipt preserves the original commit without duplicating the reply");
    assert.ok((await peerSnapshot(reporter)).messages.some(({ id }) => id === committedBeforeRemoval[0].id));
  }

  await peer.expect(decisionPath, post(collaborator.cookie, { decision: "disconnect" }), 403);
  await peer.expect(decisionPath, post(adminCookie, { decision: "disconnect" }), 204);
  await waitShare(peerManagement, "disconnected");
  await waitShare(hostManagement, "disconnected");
  assert.deepEqual(await listMounts(collaborator), []);
  assert.deepEqual(await listMounts(reporter), []);
  await peer.expect(mountPath, { cookie: collaborator.cookie }, 404);
  await peerSend(reporter, messageInput("An ended share cannot start a case."), 404);
  assert.ok((await hostSnapshot()).messages.some(({ id }) => id === hostCase.id), "disconnecting keeps the host's case history");
});
