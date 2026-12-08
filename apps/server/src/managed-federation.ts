import { createHmac, randomBytes, randomUUID } from "node:crypto";
import type {
  ChatUser, FederationInvitation, FederationManagement, FederationParticipantState,
  FederationRelationshipState, FederationSide, WorkspaceRole,
} from "@eldstad/protocol";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Pool, PoolClient } from "pg";
import {
  ManagedFederationError, federationUuid, requireFederationPeerOrigin, type FederationPeerIdentity, type ManagedFederationTransport,
} from "./managed-federation-transport.js";
import { RequestError, unavailable } from "./request-error.js";

type Workspace = { id: string; installation_id: string; name: string; role: WorkspaceRole; community_mode: boolean };
type Relationship = {
  id: string; workspace_id: string; channel_id: string | null; side: FederationSide; peer_installation_id: string;
  peer_origin: string; peer_name: string; channel_name: string; channel_description: string;
  state: FederationRelationshipState; expires_at: Date; decided_by: string | null; closed_at: Date | null;
};
type Participant = {
  id: string; relationship_id: string; user_id: string | null; subject_id: string; name: string;
  side: FederationSide; state: FederationParticipantState; expires_at: Date; invited_by: string | null;
};
type ControlKind = "propose" | "approve" | "decline" | "disconnect" | "admit" | "remove" | "receipt";
type RelationshipDecision = "approve" | "decline" | "disconnect";
type InviteDecision = "accept" | "decline";
type ControlInput = { relationshipId: string } & (
  | { kind: "propose"; workspaceName: string; channelName: string; channelDescription: string; expiresAt: string }
  | { kind: "approve"; workspaceName: string }
  | { kind: "decline" | "disconnect" }
  | { kind: "admit" | "remove"; grantId: string; subjectId: string; name: string }
  | { kind: "receipt"; grantId: string; sendId: string }
);
type ControlJob = { id: string; relationship_id: string; kind: ControlKind; grant_id: string | null; send_id: string | null };

const channelEnded = "The channel is no longer shared.";
const accessEnded = "Access ended.";
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const wirePath = "/api/federation/v2/control";

function shareEnded() {
  return new ManagedFederationError(404, channelEnded, "federation_share_ended");
}

function memberEnded() {
  return new ManagedFederationError(404, accessEnded, "federation_access_ended");
}

function validName(value: unknown, max: number): value is string {
  return typeof value === "string" && value.trim().length > 0 && Array.from(value).length <= max && !/\p{Cc}/u.test(value);
}

function wireInput(value: unknown): ControlInput {
  if (value && typeof value === "object" && "relationshipId" in value && typeof value.relationshipId === "string"
      && uuid.test(value.relationshipId) && "kind" in value) {
    const relationshipId = value.relationshipId.toLowerCase();
    switch (value.kind) {
      case "propose":
        if ("workspaceName" in value && validName(value.workspaceName, 80)
            && "channelName" in value && typeof value.channelName === "string" && /^[a-z0-9-]{1,60}$/.test(value.channelName)
            && "channelDescription" in value && typeof value.channelDescription === "string" && Array.from(value.channelDescription).length <= 240
            && "expiresAt" in value && typeof value.expiresAt === "string" && Number.isFinite(Date.parse(value.expiresAt))) {
          return { kind: value.kind, relationshipId, workspaceName: value.workspaceName, channelName: value.channelName,
            channelDescription: value.channelDescription, expiresAt: value.expiresAt };
        }
        break;
      case "approve":
        if ("workspaceName" in value && validName(value.workspaceName, 80)) {
          return { kind: value.kind, relationshipId, workspaceName: value.workspaceName };
        }
        break;
      case "decline":
      case "disconnect":
        return { kind: value.kind, relationshipId };
      case "admit":
      case "remove":
        if ("grantId" in value && typeof value.grantId === "string" && uuid.test(value.grantId)
            && "subjectId" in value && typeof value.subjectId === "string" && /^[a-zA-Z0-9_-]{43}$/.test(value.subjectId)
            && "name" in value && validName(value.name, 80)) {
          return { kind: value.kind, relationshipId, grantId: value.grantId.toLowerCase(), subjectId: value.subjectId, name: value.name };
        }
        break;
      case "receipt":
        if ("grantId" in value && typeof value.grantId === "string" && uuid.test(value.grantId)
            && "sendId" in value && typeof value.sendId === "string" && uuid.test(value.sendId)) {
          return { kind: value.kind, relationshipId, grantId: value.grantId.toLowerCase(), sendId: value.sendId.toLowerCase() };
        }
        break;
    }
  }
  throw new RequestError(400, "Invalid federation control request.");
}

async function transact<T>(pool: Pool, run: (db: PoolClient) => Promise<T>): Promise<T> {
  const db = await pool.connect();
  try {
    await db.query("begin");
    const result = await run(db);
    await db.query("commit");
    return result;
  } catch (error) {
    await db.query("rollback").catch(() => {});
    throw error;
  } finally {
    db.release();
  }
}

async function workspace(db: Pool | PoolClient, userId: string, admin: boolean, lock = false): Promise<Workspace> {
  const query = `select w.id, w.installation_id, w.name, w.community_mode, m.role
    from workspaces w join workspace_members m on m.workspace_id = w.id
    where m.user_id = $1 and m.revoked_at is null and not w.demo
      and (not $2::boolean or m.role in ('admin','owner'))`;
  const { rows: [candidate] } = await db.query<Workspace>(query + (lock ? " for update of w" : ""), [userId, admin]);
  const found = lock && candidate ? (await db.query<Workspace>(query, [userId, admin])).rows[0] : candidate;
  if (!found) throw new RequestError(403, admin ? "Only workspace owners and admins can manage federation." : "Active workspace membership is required.");
  return found;
}

async function relationship(db: Pool | PoolClient, workspaceId: string, id: string) {
  const { rows: [row] } = await db.query<Relationship>("select * from federation_relationships where id = $1 and workspace_id = $2",
    [id, workspaceId]);
  return row;
}

async function lockHostChannel(db: PoolClient, share: Relationship) {
  if (share.side === "host" && share.channel_id) await db.query("select id from channels where id = $1 for update", [share.channel_id]);
}

const hostInviterQuery = `select 1 from channel_members cm join channels c on c.id = cm.channel_id
  join workspace_members wm on wm.workspace_id = c.workspace_id and wm.user_id = cm.user_id
  where c.visibility = 'private' and c.archived_at is null and c.direct_user_low is null and c.direct_group_ids is null
    and wm.revoked_at is null and wm.role in ('owner','admin')`;

async function canInviteToHostChannel(db: PoolClient, share: Relationship, userId: string) {
  const result = await db.query(`${hostInviterQuery} and cm.channel_id = $1 and cm.user_id = $2 and c.workspace_id = $3`,
    [share.channel_id, userId, share.workspace_id]);
  return Boolean(result.rowCount);
}

async function enqueue(db: PoolClient, id: string, kind: ControlKind, grantId?: string): Promise<void> {
  await db.query("insert into federation_control_outbox (relationship_id, kind, grant_id) values ($1, $2, $3)",
    [id, kind, grantId ?? null]);
}

async function stopPartnerOutbox(db: PoolClient, relationshipId: string, grantId: string | null, confirmed: boolean): Promise<void> {
  await db.query(`update shared_channel_outbox o set status = 'rejected', error = $3
    from joined_channels j where j.relationship_id = $1 and j.id = o.joined_channel_id
      and ($2::uuid is null or o.grant_id = $2) and o.status = 'pending'`,
  [relationshipId, grantId, grantId ? accessEnded : channelEnded]);
  if (confirmed) await db.query(`insert into federation_control_outbox (relationship_id, kind, grant_id, send_id)
    select $1, 'receipt', o.grant_id, o.idempotency_key
    from shared_channel_outbox o join joined_channels j on j.id = o.joined_channel_id
    where j.relationship_id = $1 and ($2::uuid is null or o.grant_id = $2)
      and o.dispatched_at is not null and o.status = 'rejected' and o.error in ($3, $4)
    on conflict do nothing`, [relationshipId, grantId, accessEnded, channelEnded]);
}

async function recordShareChange(db: PoolClient, channelId: string, shareId: string): Promise<void> {
  await db.query(`with channel as (
    update channels set event_sequence = event_sequence + 1 where id = $1 returning event_sequence
  ) insert into channel_events (channel_id, sequence, kind, subject_id, viewer_id)
    select $1, event_sequence, 'share.updated', $2, null from channel`, [channelId, shareId]);
}

async function closeRelationship(db: PoolClient, share: Relationship, state: "disconnected" | "disconnecting", actor?: string) {
  await db.query(`update federation_relationships set state = $2, closed_at = coalesce(closed_at, clock_timestamp()),
      closed_by = coalesce(closed_by, $3) where id = $1`, [share.id, state, actor ?? null]);
  if (share.side === "host") {
    const result = await db.query(`update channel_shares set revoked_at = clock_timestamp(), access_digest = null, invite_digest = null
      where id = $1 and managed and revoked_at is null`, [share.id]);
    if (result.rowCount && share.channel_id) await recordShareChange(db, share.channel_id, share.id);
  } else {
    await db.query("update joined_channels set revoked_at = clock_timestamp() where relationship_id = $1 and revoked_at is null", [share.id]);
    await stopPartnerOutbox(db, share.id, null, state === "disconnected");
  }
  await db.query(`update federation_participants set state = 'removed', removed_at = clock_timestamp(),
      removed_by = coalesce(removed_by, $2)
    where relationship_id = $1 and state in ('invited','joining','active','removing')`, [share.id, actor ?? null]);
}

export class ManagedFederation {
  constructor(private readonly pool: Pool, private readonly transport: ManagedFederationTransport, private readonly secret: string) {}

  private subject(relationshipId: string, userId: string) {
    return createHmac("sha256", this.secret).update("eldstad-federation-subject:").update(relationshipId).update(":").update(userId).digest("base64url");
  }

  async management(userId: string): Promise<FederationManagement> {
    const local = await workspace(this.pool, userId, true);
    const { rows: shares } = await this.pool.query<Relationship & { closer: string | null; can_invite: boolean }>(`select r.*, u.name as closer,
      coalesce(c.name, r.channel_name) as channel_name, coalesce(c.description, r.channel_description) as channel_description,
      r.state = 'active' and (r.side = 'partner' or exists (
        ${hostInviterQuery} and cm.channel_id = r.channel_id and cm.user_id = $2 and c.workspace_id = r.workspace_id
      )) as can_invite
      from federation_relationships r left join channels c on c.id = r.channel_id and c.workspace_id = r.workspace_id
      left join "user" u on u.id = r.closed_by where r.workspace_id = $1 order by r.created_at desc, r.id`, [local.id, userId]);
    const { rows: participants } = await this.pool.query<Participant & { channel_owner: boolean }>(`select p.*,
      (exists (select 1 from channel_members m where m.channel_id = r.channel_id and m.user_id = p.user_id
        and m.role = 'owner')) as channel_owner
      from federation_participants p join federation_relationships r on r.id = p.relationship_id
      where r.workspace_id = $1 and (p.side = r.side or p.state in ('active','removed')) order by lower(p.name), p.id`, [local.id]);
    const { rows: invitees } = await this.pool.query<{ id: string; name: string; email: string }>(`select u.id, u.name, u.email
      from workspace_members m join "user" u on u.id = m.user_id
      where m.workspace_id = $1 and m.revoked_at is null order by lower(u.name), u.id`, [local.id]);
    return {
      installationId: local.installation_id,
      peers: this.transport.peers.filter(({ id }) => id !== local.installation_id).map(({ id, origin }) => ({ id, origin })),
      invitees,
      relationships: shares.map((share) => ({
        id: share.id, side: share.side, channelId: share.channel_id ?? undefined,
        state: share.state === "pending" && share.expires_at.getTime() <= Date.now() ? "expired" : share.state,
        channelName: share.channel_name, channelDescription: share.channel_description, peerName: share.peer_name,
        peerOrigin: share.peer_origin, expiresAt: share.expires_at.toISOString(), canInvite: share.can_invite,
        ...(share.state === "disconnected" && share.closed_at && {
          closedAt: share.closed_at.toISOString(), closedBy: share.closer ?? share.peer_name,
        }),
        members: participants.filter(({ relationship_id }) => relationship_id === share.id).map((person) => ({
          id: person.id, userId: person.user_id ?? undefined, name: person.name, side: person.side,
          removable: person.user_id !== null && !person.channel_owner && ["invited","joining","active"].includes(person.state),
          state: person.state === "invited" && person.expires_at.getTime() <= Date.now() ? "expired" : person.state,
        })),
      })),
    };
  }

  async propose(userId: string, channelId: string, peerId: string, memberIds: string[]) {
    await transact(this.pool, async (db) => {
      const local = await workspace(db, userId, true, true);
      if (local.community_mode) throw new RequestError(403, "Federation is unavailable in this community.");
      const peer = this.transport.endpoint(peerId);
      if (!peer) throw new RequestError(422, "Select a configured federation peer.");
      if (peerId === local.installation_id) throw new RequestError(422, "Select another workspace.");
      const { rows: [channel] } = await db.query<{ name: string; description: string }>(`select c.name, c.description from channels c
        join channel_members m on m.channel_id = c.id and m.user_id = $3
        where c.id = $1 and c.workspace_id = $2 and c.archived_at is null
          and c.visibility = 'private' and c.kind = 'chat' and c.direct_user_low is null and c.direct_group_ids is null for update of c`, [channelId, local.id, userId]);
      if (!channel) throw unavailable();
      await db.query(`update federation_relationships set state = 'expired'
        where channel_id = $1 and state = 'pending' and expires_at <= clock_timestamp()`, [channelId]);
      const { rows: [blocked] } = await db.query<{ has_share: boolean; has_guests: boolean }>(`select
        (exists (select 1 from channel_shares where channel_id = $1 and revoked_at is null
          and (peer_id is not null or expires_at > clock_timestamp()))
        or exists (select 1 from federation_relationships where channel_id = $1 and state in ('pending','active'))) as has_share,
        (exists (select 1 from guest_channel_access where channel_id = $1 and revoked_at is null)
        or exists (select 1 from channel_guest_invites where channel_id = $1 and revoked_at is null
          and accepted_by is null and expires_at > clock_timestamp())) as has_guests`, [channelId]);
      if (blocked.has_guests) throw new RequestError(409, "Remove channel guests and pending guest invitations before sharing.");
      if (blocked.has_share) throw new RequestError(409, "Disconnect the existing share or withdraw the proposal first.");
      const id = randomUUID();
      await db.query(`insert into federation_relationships (id, workspace_id, side, channel_id,
          peer_installation_id, peer_origin, peer_name, channel_name, channel_description, state, expires_at, created_by)
        values ($1,$2,'host',$3,$4,$5,$5,$6,$7,'pending',clock_timestamp() + interval '48 hours',$8)`,
      [id, local.id, channelId, peerId, peer.origin, channel.name, channel.description, userId]);
      const { rows: roster } = await db.query<{ id: string; name: string }>(`select u.id, u.name from channel_members c
        join workspace_members m on m.workspace_id = $2 and m.user_id = c.user_id and m.revoked_at is null
        join "user" u on u.id = c.user_id where c.channel_id = $1`, [channelId, local.id]);
      const reviewed = new Set(memberIds);
      if (reviewed.size !== roster.length || roster.some(({ id }) => !reviewed.has(id))) {
        throw new RequestError(409, "The channel roster has changed. Review the current members and propose the share again.");
      }
      for (const person of roster) await db.query(`insert into federation_participants (id, relationship_id, user_id, subject_id,
        name, side, state, expires_at, invited_by, accepted_at)
        values ($1,$2,$3,$4,$5,'host','active',clock_timestamp(),$6,clock_timestamp())`,
      [randomUUID(), id, person.id, this.subject(id, person.id), person.name, userId]);
      await enqueue(db, id, "propose");
    });
  }

  async decide(userId: string, id: string, decision: RelationshipDecision) {
    await transact(this.pool, async (db) => {
      const local = await workspace(db, userId, true, true);
      const share = await relationship(db, local.id, id);
      if (!share) throw unavailable();
      await lockHostChannel(db, share);
      if (decision === "disconnect") {
        if (share.state === "disconnecting" || share.state === "disconnected") return;
        if (!["pending", "approving", "active", "declining"].includes(share.state)) throw unavailable();
        if (share.side === "host" && share.state === "pending" && share.expires_at.getTime() <= Date.now()) throw unavailable();
        await closeRelationship(db, share, share.side === "host" ? "disconnected" : "disconnecting", userId);
        await enqueue(db, id, "disconnect");
        return;
      }
      if (share.side !== "partner") throw unavailable();
      const next = decision === "approve" ? "approving" : "declining";
      if (share.state === next || share.state === (decision === "approve" ? "active" : "declined")) return;
      if (share.state !== "pending" || share.expires_at.getTime() <= Date.now()) throw unavailable();
      await db.query(`update federation_relationships set state = $2, decided_by = $3, decided_at = clock_timestamp()
        where id = $1`, [id, next, userId]);
      await enqueue(db, id, decision);
    });
  }

  async invite(userId: string, id: string, invitee: string) {
    await transact(this.pool, async (db) => {
      const local = await workspace(db, userId, true, true);
      const share = await relationship(db, local.id, id);
      if (share?.state !== "active") throw unavailable();
      await lockHostChannel(db, share);
      if (share.side === "host") {
        if (invitee === userId) throw new RequestError(403, "You cannot invite yourself to a host channel.");
        if (!await canInviteToHostChannel(db, share, userId)) {
          throw new RequestError(403, "Only workspace owners and admins who belong to this channel can invite members.");
        }
      }
      const { rows: [person] } = await db.query<{ id: string; name: string }>(`select u.id, u.name from workspace_members m
        join "user" u on u.id = m.user_id where m.workspace_id = $1 and u.id = $2 and m.revoked_at is null`, [local.id, invitee]);
      if (!person) throw unavailable();
      const { rows: [previous] } = await db.query<{ subject_id: string }>(`select subject_id from federation_participants
        where relationship_id = $1 and user_id = $2 order by expires_at desc, id limit 1`, [id, invitee]);
      const subjectId = previous?.subject_id ?? this.subject(id, invitee);
      await db.query(`update federation_participants set state = 'expired'
        where relationship_id = $1 and user_id = $2 and state = 'invited' and expires_at <= clock_timestamp()`, [id, invitee]);
      const result = await db.query(`insert into federation_participants (id, relationship_id, user_id, subject_id, name, side, state, expires_at, invited_by)
        values ($1,$2,$3,$4,$5,$6,'invited',clock_timestamp() + interval '7 days',$7) on conflict do nothing`,
      [randomUUID(), id, invitee, subjectId, person.name, share.side, userId]);
      if (!result.rowCount) throw new RequestError(409, "That person already has an invitation or access. Wait for any pending removal to finish.");
    });
  }

  async invitations(userId: string): Promise<FederationInvitation[]> {
    const local = await workspace(this.pool, userId, false);
    const { rows } = await this.pool.query<FederationInvitation>(`select p.id, p.side, p.state,
      coalesce(c.name,r.channel_name) as "channelName", coalesce(c.description,r.channel_description) as "channelDescription",
      r.peer_name as "workspaceName", p.expires_at as "expiresAt"
      from federation_participants p join federation_relationships r on r.id = p.relationship_id
      left join channels c on c.id = r.channel_id
      where r.workspace_id = $1 and p.user_id = $2 and r.state = 'active'
        and (p.side = 'partner' or (p.invited_by <> p.user_id and exists (
          ${hostInviterQuery} and cm.channel_id = r.channel_id and cm.user_id = p.invited_by and c.workspace_id = r.workspace_id
        )))
        and (p.state = 'joining' or (p.state = 'invited' and p.expires_at > clock_timestamp())) order by p.expires_at, p.id`, [local.id, userId]);
    return rows;
  }

  async respondToInvite(userId: string, grantId: string, decision: InviteDecision) {
    await transact(this.pool, async (db) => {
      const local = await workspace(db, userId, false, true);
      const { rows: [person] } = await db.query<Participant>(`select p.* from federation_participants p
        join federation_relationships r on r.id = p.relationship_id
        where p.id = $1 and p.user_id = $2 and p.side = r.side and r.workspace_id = $3 and r.state = 'active'`, [grantId, userId, local.id]);
      if (!person) throw unavailable();
      if ((decision === "accept" && ["joining", "active"].includes(person.state)) || (decision === "decline" && person.state === "declined")) return;
      if (person.state !== "invited" || person.expires_at.getTime() <= Date.now()) throw unavailable();
      const share = await relationship(db, local.id, person.relationship_id);
      if (!share) throw unavailable();
      await lockHostChannel(db, share);
      if (decision === "decline") {
        await db.query("update federation_participants set state = 'declined' where id = $1", [grantId]);
      } else if (share.side === "host") {
        if (!share.channel_id || !person.invited_by || person.invited_by === userId
            || !await canInviteToHostChannel(db, share, person.invited_by)) throw unavailable();
        await db.query("insert into channel_members (channel_id,user_id) values ($1,$2) on conflict do nothing", [share.channel_id, userId]);
        await db.query("update federation_participants set state = 'active', accepted_at = clock_timestamp() where id = $1", [grantId]);
      } else {
        await db.query("update federation_participants set state = 'joining', accepted_at = clock_timestamp() where id = $1", [grantId]);
        await enqueue(db, share.id, "admit", grantId);
      }
    });
  }

  async remove(userId: string, id: string, grantId: string) {
    await transact(this.pool, async (db) => {
      const local = await workspace(db, userId, true, true);
      const share = await relationship(db, local.id, id);
      if (share?.state !== "active") throw unavailable();
      await lockHostChannel(db, share);
      const { rows: [person] } = await db.query<Participant>(`select * from federation_participants
        where id = $1 and relationship_id = $2 and side = $3 and user_id is not null`, [grantId, id, share.side]);
      if (!person) throw unavailable();
      if (person.state === "removed" || person.state === "removing") return;
      if (!["invited","joining","active"].includes(person.state)) throw unavailable();
      if (share.side === "host" && person.state === "active") {
        const { rows: [native] } = await db.query<{ role: string }>("select role from channel_members where channel_id = $1 and user_id = $2",
          [share.channel_id, person.user_id]);
        if (native?.role === "owner") throw new RequestError(409, "Transfer channel ownership before removing this participant.");
        await db.query("delete from channel_members where channel_id = $1 and user_id = $2", [share.channel_id, person.user_id]);
        await db.query(`update agent_channel_grants set revoked_at = clock_timestamp() where revoked_at is null and channel_id = $1
          and agent_id in (select id from agents where owner_id = $2 and not built_in)`, [share.channel_id, person.user_id]);
      }
      const remoteGrant = share.side === "partner" && person.state !== "invited";
      await db.query(`update federation_participants set state = $2, removed_by = $3, removed_at = clock_timestamp()
        where id = $1`, [grantId, remoteGrant ? "removing" : "removed", userId]);
      if (remoteGrant) {
        await stopPartnerOutbox(db, id, grantId, false);
        await enqueue(db, id, "remove", grantId);
      }
    });
  }

  async receive(peer: FederationPeerIdentity, input: ControlInput): Promise<{ committed: boolean } | { channelId: string } | undefined> {
    return transact(this.pool, async (db) => {
      const { rows: [local] } = await db.query<Workspace>("select * from workspaces where not demo for update");
      if (!local || peer.id === local.installation_id) throw new ManagedFederationError(503, "The workspace is unavailable.");
      if (local.community_mode && input.kind === "propose") throw shareEnded();
      const share = await relationship(db, local.id, input.relationshipId);
      if (share) {
        if (share.peer_installation_id !== peer.id) throw unavailable();
        requireFederationPeerOrigin(share.peer_origin, peer.origin);
      }
      if (input.kind === "propose") {
        if (share?.side === "partner") return;
        if (share || Date.parse(input.expiresAt) <= Date.now() || Date.parse(input.expiresAt) > Date.now() + 49 * 3_600_000) throw shareEnded();
        const tombstone = await db.query(`select 1 from federation_relationship_tombstones where id = $1 and peer_installation_id = $2`,
          [input.relationshipId, peer.id]);
        if (tombstone.rowCount) throw shareEnded();
        await db.query(`insert into federation_relationships (id, workspace_id, side, peer_installation_id, peer_origin, peer_name,
          channel_name, channel_description, state, expires_at) values ($1,$2,'partner',$3,$4,$5,$6,$7,'pending',$8)`,
        [input.relationshipId, local.id, peer.id, peer.origin, input.workspaceName, input.channelName, input.channelDescription, input.expiresAt]);
        return;
      }
      if (!share) {
        if (input.kind !== "disconnect") throw shareEnded();
        await db.query(`insert into federation_relationship_tombstones (id, peer_installation_id) values ($1,$2) on conflict do nothing`,
          [input.relationshipId, peer.id]);
        return;
      }
      await lockHostChannel(db, share);
      if (input.kind === "disconnect") {
        if (share.state !== "disconnected") await closeRelationship(db, share, "disconnected");
        return;
      }
      if (share.side !== "host") throw shareEnded();
      switch (input.kind) {
        case "approve": {
          if (share.state === "active" && share.channel_id) return { channelId: share.channel_id };
          if (share.state !== "pending" || !share.channel_id || share.expires_at.getTime() <= Date.now()) throw shareEnded();
          await db.query(`update channel_shares set invite_digest = null, revoked_at = clock_timestamp()
            where channel_id = $1 and not managed and peer_id is null and revoked_at is null and expires_at <= clock_timestamp()`,
          [share.channel_id]);
          const result = await db.query(`insert into channel_shares (id,channel_id,managed,invite_digest,access_digest,peer_id,peer_name,start_sequence)
            select $1,id,true,$3,$4,$5,$6,event_sequence from channels where id = $2 and archived_at is null on conflict do nothing`,
          [share.id, share.channel_id, randomBytes(32).toString("hex"), randomBytes(32).toString("hex"), peer.id, input.workspaceName]);
          if (!result.rowCount) throw shareEnded();
          await db.query("update federation_relationships set state = 'active', peer_name = $2, decided_at = clock_timestamp() where id = $1",
            [share.id, input.workspaceName]);
          await recordShareChange(db, share.channel_id, share.id);
          return { channelId: share.channel_id };
        }
        case "decline":
          if (share.state !== "pending" && share.state !== "declined") throw shareEnded();
          await db.query("update federation_relationships set state = 'declined', closed_at = coalesce(closed_at, clock_timestamp()) where id = $1", [share.id]);
          return;
        case "receipt": {
          const result = await db.query(`select 1 from messages where channel_share_id = $1 and federation_grant_id = $2 and idempotency_key = $3`,
            [share.id, input.grantId, input.sendId]);
          return { committed: Boolean(result.rowCount) };
        }
        case "admit":
        case "remove": {
          if (share.state !== "active") {
            if (input.kind === "remove") return;
            throw shareEnded();
          }
          const { rows: [current] } = await db.query<Participant>("select * from federation_participants where id = $1", [input.grantId]);
          if (current && (current.relationship_id !== share.id || current.side !== "partner" || current.user_id !== null
              || current.subject_id !== input.subjectId)) throw memberEnded();
          if (input.kind === "remove") {
            if (current) {
              await db.query("update federation_participants set state = 'removed', removed_at = clock_timestamp() where id = $1", [input.grantId]);
            } else {
              await db.query(`insert into federation_participants (id,relationship_id,subject_id,name,side,state,expires_at,removed_at)
                values ($1,$2,$3,$4,'partner','removed',clock_timestamp(),clock_timestamp())`, [input.grantId, share.id, input.subjectId, input.name]);
            }
            return;
          }
          if (current?.state === "active") return;
          if (current) throw memberEnded();
          const inserted = await db.query(`insert into federation_participants (id,relationship_id,subject_id,name,side,state,expires_at,accepted_at)
            values ($1,$2,$3,$4,'partner','active',clock_timestamp(),clock_timestamp()) on conflict do nothing`,
          [input.grantId, share.id, input.subjectId, input.name]);
          if (!inserted.rowCount) throw memberEnded();
          return;
        }
      }
    });
  }

  private async jobInput(job: ControlJob, share: Relationship): Promise<ControlInput | undefined> {
    const relationshipId = share.id;
    switch (job.kind) {
      case "propose":
      case "approve": {
        if (share.state !== (job.kind === "propose" ? "pending" : "approving")) return;
        if (job.kind === "propose" && share.expires_at.getTime() <= Date.now()) return;
        const { rows: [local] } = await this.pool.query<{ name: string }>("select name from workspaces where id = $1", [share.workspace_id]);
        if (!local) return;
        return job.kind === "approve" ? { relationshipId, kind: job.kind, workspaceName: local.name } : {
          relationshipId, kind: job.kind, workspaceName: local.name, channelName: share.channel_name,
          channelDescription: share.channel_description, expiresAt: share.expires_at.toISOString(),
        };
      }
      case "decline":
        if (share.state === "declining") return { relationshipId, kind: job.kind };
        return;
      case "disconnect":
        return { relationshipId, kind: job.kind };
      case "receipt":
        if (job.grant_id && job.send_id) return { relationshipId, kind: job.kind, grantId: job.grant_id, sendId: job.send_id };
        return;
      case "admit":
      case "remove": {
        if (share.state !== "active") return;
        const { rows: [person] } = await this.pool.query<Participant>("select * from federation_participants where id = $1", [job.grant_id]);
        if (person?.state !== (job.kind === "admit" ? "joining" : "removing")) return;
        return { relationshipId, kind: job.kind, grantId: person.id, subjectId: person.subject_id, name: person.name };
      }
    }
  }

  async onAccessEnded(relationshipId: string, grantId: string, code: "federation_share_ended" | "federation_access_ended") {
    await transact(this.pool, async (db) => {
      const { rows: [state] } = await db.query<Relationship>(`select r.* from federation_relationships r
        join workspaces w on w.id = r.workspace_id where r.id = $1 and r.side = 'partner' for update of w`, [relationshipId]);
      if (!state) return;
      const share = await relationship(db, state.workspace_id, relationshipId);
      if (share?.state !== "active") return;
      if (code === "federation_share_ended") {
        const pending = await db.query(`select 1 from federation_participants
          where relationship_id = $1 and state = 'removing' limit 1`, [relationshipId]);
        if (!pending.rowCount) await closeRelationship(db, share, "disconnected");
      } else {
        const endedGrant = await db.query(`update federation_participants set state = 'removed', removed_at = clock_timestamp()
          where relationship_id = $1 and id = $2 and state in ('joining','active')`, [relationshipId, grantId]);
        if (endedGrant.rowCount) await stopPartnerOutbox(db, relationshipId, grantId, true);
      }
    });
  }

  async deliverControl(): Promise<boolean> {
    const { rows: [job] } = await this.pool.query<ControlJob>(`with ready as (
      select id from federation_control_outbox where next_attempt_at <= clock_timestamp()
      order by case when kind in ('disconnect','remove') then 0 else 1 end, id for update skip locked limit 1
    ) update federation_control_outbox o set next_attempt_at = clock_timestamp() + interval '8 seconds'
      from ready where o.id = ready.id returning o.*`);
    if (!job) return false;
    const { rows: [before] } = await this.pool.query<Relationship>("select * from federation_relationships where id = $1", [job.relationship_id]);
    if (!before) return true;
    const input = await this.jobInput(job, before);
    let response: unknown;
    let denied: string | undefined;
    if (input) {
      const revoking = input.kind === "remove" || input.kind === "disconnect";
      try {
        response = await this.transport.request({ id: before.peer_installation_id, origin: before.peer_origin }, wirePath, input);
        // The remote commits revocation before acknowledging it with HTTP 204.
        if (revoking && response !== undefined) return true;
        if (input.kind === "receipt" && !(response && typeof response === "object" && "committed" in response
            && typeof response.committed === "boolean")) return true;
      } catch (error) {
        if (!(error instanceof ManagedFederationError)) throw error;
        if (revoking || (error.code !== "federation_share_ended" && error.code !== "federation_access_ended")) return true;
        denied = error.code;
      }
    }
    await transact(this.pool, async (db) => {
      await db.query("select id from workspaces where id = $1 for update", [before.workspace_id]);
      const current = await relationship(db, before.workspace_id, before.id);
      if (!current) return;
      await lockHostChannel(db, current);
      if (input?.kind === "approve" && current.state === "approving") {
        if (denied) {
          await closeRelationship(db, current, "disconnected");
        } else {
          if (!response || typeof response !== "object" || !("channelId" in response) || typeof response.channelId !== "string"
              || !uuid.test(response.channelId)) return;
          await db.query(`insert into joined_channels (workspace_id,owner_id,home_origin,home_channel_id,invite_digest,name,
            description,home_workspace_name,relationship_id) values ($1,$2,$3,$4,$5::uuid::text,$6,$7,$8,$5)
            on conflict (relationship_id) do nothing`,
          [current.workspace_id, current.decided_by, current.peer_origin, response.channelId, current.id,
            current.channel_name, current.channel_description, current.peer_name]);
          await db.query("update federation_relationships set state = 'active' where id = $1", [current.id]);
        }
      } else if (input?.kind === "decline" && current.state === "declining") {
        await db.query("update federation_relationships set state = 'declined' where id = $1", [current.id]);
      } else if (input?.kind === "disconnect" && current.state === "disconnecting") {
        await closeRelationship(db, current, "disconnected");
      } else if (input?.kind === "admit" && current.state === "active") {
        await db.query("update federation_participants set state = $2 where id = $1 and state = 'joining'",
          [input.grantId, denied ? "removed" : "active"]);
      } else if (input?.kind === "remove") {
        await db.query("update federation_participants set state = 'removed' where id = $1 and state = 'removing'", [input.grantId]);
        await stopPartnerOutbox(db, current.id, input.grantId, true);
      } else if (input?.kind === "receipt" && response && typeof response === "object" && "committed" in response && response.committed === true) {
        await db.query(`update shared_channel_outbox set status = 'sent', error = null
          where grant_id = $1 and idempotency_key = $2 and status = 'rejected'`, [input.grantId, input.sendId]);
      }
      await db.query("delete from federation_control_outbox where id = $1", [job.id]);
    });
    return true;
  }
}

const idParams = { type: "object", required: ["id"], properties: { id: federationUuid } } as const;
const grantParams = { type: "object", required: ["id", "grantId"], properties: { id: federationUuid, grantId: federationUuid } } as const;
const decisionBody = (choices: readonly string[]) => ({
  type: "object", additionalProperties: false, required: ["decision"], properties: { decision: { enum: choices } },
});

export function registerManagedFederation(
  app: FastifyInstance, pool: Pool, transport: ManagedFederationTransport, secret: string,
  requireUser: (request: FastifyRequest) => Promise<ChatUser>,
) {
  const federation = new ManagedFederation(pool, transport, secret);
  let running: Promise<void> | undefined;
  let stopping = false;
  function wake() {
    if (running || stopping || !transport.peers.length) return;
    running = (async () => {
      for (let count = 0; count < 12 && !stopping && await federation.deliverControl(); count += 1) {
        // Leave additional jobs for the next tick.
      }
    })().catch(() => app.log.error("Federation control delivery will retry.")).finally(() => { running = undefined; });
  }
  const timer = transport.peers.length ? setInterval(wake, 1_000) : undefined;
  app.addHook("preClose", async () => {
    stopping = true;
    clearInterval(timer);
    await running;
  });

  app.get("/api/federation/management", async (request) => federation.management((await requireUser(request)).id));
  app.post<{ Params: { id: string }; Body: { peerId: string; memberIds: string[] } }>("/api/chat/channels/:id/federation", {
    schema: { params: idParams, body: { type: "object", additionalProperties: false, required: ["peerId", "memberIds"],
      properties: { peerId: federationUuid, memberIds: { type: "array", uniqueItems: true, items: { type: "string", minLength: 1, maxLength: 128 } } } } },
  }, async (request, reply) => {
    await federation.propose((await requireUser(request)).id, request.params.id.toLowerCase(), request.body.peerId.toLowerCase(), request.body.memberIds);
    wake();
    return reply.code(204).send();
  });
  app.post<{ Params: { id: string }; Body: { decision: RelationshipDecision } }>("/api/federation/relationships/:id/decision", {
    schema: { params: idParams, body: decisionBody(["approve","decline","disconnect"]) },
  }, async (request, reply) => {
    await federation.decide((await requireUser(request)).id, request.params.id.toLowerCase(), request.body.decision);
    wake();
    return reply.code(204).send();
  });
  app.post<{ Params: { id: string }; Body: { userId: string } }>("/api/federation/relationships/:id/members", {
    schema: { params: idParams, body: { type: "object", additionalProperties: false, required: ["userId"],
      properties: { userId: { type: "string", minLength: 1, maxLength: 128 } } } },
  }, async (request, reply) => {
    await federation.invite((await requireUser(request)).id, request.params.id.toLowerCase(), request.body.userId);
    return reply.code(204).send();
  });
  app.delete<{ Params: { id: string; grantId: string } }>("/api/federation/relationships/:id/members/:grantId", {
    schema: { params: grantParams },
  }, async (request, reply) => {
    await federation.remove((await requireUser(request)).id, request.params.id.toLowerCase(), request.params.grantId.toLowerCase());
    wake();
    return reply.code(204).send();
  });
  app.get("/api/federation/invitations", async (request) => ({ invitations: await federation.invitations((await requireUser(request)).id) }));
  app.post<{ Params: { id: string }; Body: { decision: InviteDecision } }>("/api/federation/invitations/:id", {
    schema: { params: idParams, body: decisionBody(["accept","decline"]) },
  }, async (request, reply) => {
    await federation.respondToInvite((await requireUser(request)).id, request.params.id.toLowerCase(), request.body.decision);
    wake();
    return reply.code(204).send();
  });
  app.post(wirePath, async (request, reply) => {
    const result = await federation.receive(transport.authenticate(request), wireInput(request.body));
    return result ?? reply.code(204).send();
  });
  return federation;
}
