import { createHash, createHmac } from "node:crypto";
import type { ChannelPeople, ChatMessage, ChatUser, FederationChannel, FederationPending, SendMessageInput } from "@eldstad/protocol";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Pool, PoolClient } from "pg";
import { ManagedFederationError, type ManagedFederationTransport } from "./managed-federation-transport.js";
import { includeSelectedAgentMessage } from "./agent-conversation.js";
import { personalAgentContextLimit, personalAgentMessageLimit, RequestError, type PersonalAgentChannelContext } from "./store.js";

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const inviteToken = /^[A-Za-z0-9_-]{43}$/;
const unavailable = () => new RequestError(404, "This shared channel is unavailable.");
const maxResponseBytes = 16 * 1024 * 1024;
const rejectedMessage = "The channel’s home rejected this message.";
const delayedMessage = "The channel’s home could not confirm delivery.";

type JoinedChannel = {
  id: string;
  relationship_id: string | null;
  home_origin: string;
  home_channel_id: string;
  invite_digest: string;
  name: string;
  description: string;
  home_workspace_name: string;
};
type WorkspaceIdentity = { id: string; name: string; installation_id: string };
type AuthorizedChannel = JoinedChannel & {
  installation_id: string;
  grant_id: string | null;
  subject_id: string | null;
  peer_installation_id: string | null;
};
type Outgoing = JoinedChannel & {
  grant_id: string | null;
  peer_installation_id: string | null;
  delivery_id: string;
  author_id: string;
  author_name: string;
  idempotency_key: string;
  body: string;
  thread_id: string | null;
};
type AccessEndedCode = "federation_access_ended" | "federation_share_ended";
type OnAccessEnded = (relationshipId: string, grantId: string, code: AccessEndedCode) => Promise<void>;

type HomeChannel = { channel: Pick<FederationChannel, "id" | "name" | "description" | "canPost">; workspaceName: string; origin: string };

class PeerError extends Error {
  constructor(readonly status: number, readonly resourceUnavailable = false, readonly code?: string) {
    super("The shared channel's home instance could not complete the request.");
  }
}

export function parseFederationPeers(configured: string | undefined, local: boolean): ReadonlySet<string> {
  return new Set((configured ?? "").split(",").map((entry) => entry.trim()).filter(Boolean).map((entry) => {
    const url = new URL(entry);
    const loopback = local && url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if ((!loopback && url.protocol !== "https:") || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
      throw new Error("ELDSTAD_FEDERATION_PEERS requires comma-separated HTTPS origins. Local instances may use loopback HTTP.");
    }
    return url.origin;
  }));
}

function inviteOf(input: string, peers: ReadonlySet<string>) {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    throw new RequestError(400, "Paste the full shared channel invite link.");
  }
  const token = url.hash.slice(1);
  if (url.pathname !== "/share" || url.search || url.username || url.password || !inviteToken.test(token)) {
    throw new RequestError(400, "Paste the full shared channel invite link.");
  }
  if (!peers.has(url.origin)) throw new RequestError(403, "This workspace has not enabled connections to that Eldstad instance.");
  return { origin: url.origin, token };
}

function channelOf(row: JoinedChannel): FederationChannel {
  return { id: row.id, name: row.name, description: row.description, origin: row.home_origin, workspaceName: row.home_workspace_name };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isHomeChannel(value: unknown, expectedOrigin: string): value is HomeChannel & Record<string, unknown> {
  return isRecord(value) && value.origin === expectedOrigin && typeof value.workspaceName === "string" && value.workspaceName.length <= 120
    && isRecord(value.channel) && typeof value.channel.id === "string" && uuid.test(value.channel.id)
    && typeof value.channel.name === "string" && /^[a-z0-9-]{1,60}$/.test(value.channel.name)
    && typeof value.channel.description === "string" && Array.from(value.channel.description).length <= 240
    && (value.channel.canPost === undefined || typeof value.channel.canPost === "boolean");
}

function isHomeMessage(value: unknown): value is ChatMessage {
  return isRecord(value) && typeof value.id === "string" && uuid.test(value.id)
    && typeof value.body === "string" && Array.from(value.body).length <= 8000
    && typeof value.createdAt === "string" && Number.isFinite(Date.parse(value.createdAt))
    && (value.editedAt === undefined || (typeof value.editedAt === "string" && Number.isFinite(Date.parse(value.editedAt))))
    && (value.deleted === undefined || (value.deleted === true && value.body === "" && value.threadId === null))
    && Number.isSafeInteger(value.sequence)
    && (value.threadId === null || (typeof value.threadId === "string" && uuid.test(value.threadId)))
    && isRecord(value.author) && typeof value.author.id === "string" && typeof value.author.name === "string"
    && (value.author.workspaceName === undefined || typeof value.author.workspaceName === "string");
}

async function readJson(response: Response): Promise<unknown> {
  if (!response.body || !response.headers.get("content-type")?.startsWith("application/json")) return undefined;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxResponseBytes) throw new Error("The remote response is too large.");
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks, size).toString("utf8"));
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

class FederationPeer {
  constructor(private readonly pool: Pool, private readonly peers: ReadonlySet<string>, private readonly secret: string,
    private readonly managed?: ManagedFederationTransport, private readonly onAccessEnded?: OnAccessEnded) {}

  private accessToken(inviteDigest: string): string {
    return createHmac("sha256", this.secret).update("eldstad-federation-access:").update(inviteDigest).digest("base64url");
  }

  private async request(origin: string, path: string, body?: unknown, credential?: string): Promise<unknown> {
    if (!this.peers.has(origin)) throw new PeerError(503);
    const headers = new Headers({ Accept: "application/json" });
    if (body !== undefined) headers.set("Content-Type", "application/json");
    if (credential) headers.set("Authorization", `Bearer ${credential}`);
    try {
      const response = await fetch(new URL(path, origin), {
        method: body === undefined ? "GET" : "POST", headers, redirect: "error",
        body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(3_000),
      });
      const data = await readJson(response);
      if (!response.ok) throw new PeerError(response.status,
        response.status === 404 && isRecord(data) && data.message === "Resource unavailable.",
        isRecord(data) && typeof data.code === "string" ? data.code : undefined);
      return data;
    } catch (error) {
      if (error instanceof PeerError) throw error;
      throw new PeerError(503);
    }
  }

  private async managedRequest(channel: AuthorizedChannel | Outgoing, path: string, body: unknown) {
    if (!this.managed || !channel.peer_installation_id) throw new PeerError(503);
    try {
      return await this.managed.request({ id: channel.peer_installation_id, origin: channel.home_origin }, path, body);
    } catch (error) {
      if (error instanceof ManagedFederationError) throw new PeerError(error.status, false, error.code);
      throw error;
    }
  }

  private async ended(error: unknown, item: { relationship_id: string | null; grant_id: string | null }) {
    if (!(error instanceof PeerError) || error.status !== 404 || !item.relationship_id || !item.grant_id
      || (error.code !== "federation_access_ended" && error.code !== "federation_share_ended")) return false;
    await this.onAccessEnded?.(item.relationship_id, item.grant_id, error.code);
    return true;
  }

  private async workspace(userId: string) {
    const { rows } = await this.pool.query<WorkspaceIdentity>(
      `select w.id, w.name, w.installation_id
       from workspace_members m join workspaces w on w.id = m.workspace_id
       where m.user_id = $1 and m.role = 'owner' and m.revoked_at is null and not w.community_mode`, [userId]);
    return rows[0];
  }

  async list(userId: string) {
    const workspace = await this.workspace(userId);
    const { rows } = await this.pool.query<JoinedChannel>(
      `select j.* from joined_channels j join joined_channel_access a on a.joined_channel_id = j.id
       where a.user_id = $1 order by j.name, j.id`, [userId]);
    return { channels: rows.map(channelOf), canJoin: Boolean(workspace && this.peers.size) };
  }

  async join(userId: string, url: string) {
    const workspace = await this.workspace(userId);
    if (!workspace) throw new RequestError(403, "Only workspace owners can accept shared channel invites.");
    const { origin, token } = inviteOf(url, this.peers);
    const digest = createHash("sha256").update(token).digest("hex");
    const existing = await this.pool.query<JoinedChannel>(
      `select * from joined_channels
       where relationship_id is null and workspace_id = $1 and owner_id = $2 and home_origin = $3 and invite_digest = $4 and revoked_at is null`,
      [workspace.id, userId, origin, digest]);
    if (existing.rows[0]) return channelOf(existing.rows[0]);

    let result: unknown;
    try {
      result = await this.request(origin, "/api/federation/redeem", {
        token, peerId: workspace.installation_id, peerName: workspace.name, accessToken: this.accessToken(digest),
      });
    } catch (error) {
      if (error instanceof PeerError && [400, 403, 404, 409, 410].includes(error.status)) {
        throw new RequestError(404, "This shared channel invite is unavailable.");
      }
      throw new RequestError(503, "Could not reach the channel’s home instance. Try again.");
    }
    if (!isHomeChannel(result, origin)) throw new RequestError(502, "The channel’s home instance returned invalid details.");

    const { rows } = await this.pool.query<JoinedChannel>(
      `insert into joined_channels (workspace_id, owner_id, home_origin, home_channel_id, invite_digest, name, description, home_workspace_name)
       select w.id, $2, $3, $4, $5, $6, $7, $8 from workspaces w where w.id = $1 and not w.community_mode for share
       on conflict (workspace_id, home_origin, invite_digest) do update set invite_digest = excluded.invite_digest
       where joined_channels.relationship_id is null and joined_channels.owner_id = excluded.owner_id and joined_channels.revoked_at is null
       returning *`,
      [workspace.id, userId, origin, result.channel.id, digest, result.channel.name, result.channel.description, result.workspaceName]);
    if (!rows[0]) throw new RequestError(404, "This shared channel invite is unavailable.");
    return channelOf(rows[0]);
  }

  private async joined(userId: string, id: string, db: Pool | PoolClient = this.pool) {
    const { rows } = await db.query<AuthorizedChannel>(
      `select j.*, w.installation_id, a.grant_id, a.subject_id, a.peer_installation_id
       from joined_channels j join joined_channel_access a on a.joined_channel_id = j.id
       join workspaces w on w.id = j.workspace_id where j.id = $1 and a.user_id = $2 and not w.community_mode`, [id, userId]);
    if (!rows[0]) throw unavailable();
    return rows[0];
  }

  private async recheck(userId: string, previous: AuthorizedChannel) {
    const current = await this.joined(userId, previous.id);
    if (current.grant_id !== previous.grant_id) throw unavailable();
    return current;
  }

  private async withAccess<T>(userId: string, id: string, act: (db: PoolClient, joined: AuthorizedChannel) => Promise<T>) {
    const client = await this.pool.connect();
    try {
      await client.query("begin");
      await client.query(`select w.id from workspaces w join joined_channels j on j.workspace_id = w.id
        where j.id = $1 for share of w`, [id]);
      const result = await act(client, await this.joined(userId, id, client));
      await client.query("commit");
      return result;
    } catch (error) {
      await client.query("rollback").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  private async pending(joined: AuthorizedChannel, userId: string) {
    const { rows } = await this.pool.query<FederationPending>(
      `select idempotency_key as "idempotencyKey", body, thread_id as "threadId", status,
        case when status = 'rejected' then error end as error,
        status = 'pending' and bool_or(status = 'pending' and error is not null) over (order by id) as delayed
       from shared_channel_outbox where joined_channel_id = $1 and author_id = $2 and grant_id is not distinct from $3::uuid
         and status <> 'sent' order by id`, [joined.id, userId, joined.grant_id]);
    return rows;
  }

  async people({ id: userId, name, avatarId }: ChatUser, id: string): Promise<ChannelPeople> {
    const joined = await this.joined(userId, id);
    if (!joined.relationship_id) return { people: [{ id: userId, name, ...(avatarId && { avatarId }), role: "member" }] };
    const snapshot = await this.snapshot(userId, id, joined);
    if (snapshot.offline || !snapshot.people) throw new RequestError(503, "The shared channel’s home is unavailable.");
    return { people: snapshot.people };
  }

  async snapshot(userId: string, id: string, joined?: AuthorizedChannel) {
    joined ??= await this.joined(userId, id);
    let result: unknown;
    try {
      result = joined.relationship_id
        ? await this.managedRequest(joined, `/api/federation/v2/remote/${joined.relationship_id}`, { grantId: joined.grant_id })
        : await this.request(joined.home_origin, `/api/federation/remote/${joined.home_channel_id}`, undefined, this.accessToken(joined.invite_digest));
    } catch (error) {
      if (error instanceof PeerError && error.resourceUnavailable) {
        await this.pool.query("update joined_channels set revoked_at = now() where id = $1 and revoked_at is null", [id]);
        throw unavailable();
      }
      if (await this.ended(error, joined)) throw unavailable();
      const pending = await this.pending(joined, userId);
      await this.recheck(userId, joined);
      return { channel: channelOf(joined), messages: [], pending, offline: true as const };
    }
    if (!isRecord(result) || !isHomeChannel(result, joined.home_origin) || result.channel.id !== joined.home_channel_id
        || !Array.isArray(result.messages) || !result.messages.every(isHomeMessage)) {
      throw new RequestError(502, "The channel’s home instance returned an invalid conversation.");
    }
    const ownAuthor = `${joined.installation_id}:${joined.subject_id ?? userId}`;
    let people: ChannelPeople["people"] | undefined;
    if (joined.relationship_id) {
      if (!Array.isArray(result.people)) throw new RequestError(502, "The channel’s home returned an invalid participant list.");
      const { rows } = await this.pool.query<{ subject_id: string; user_id: string }>(
        "select subject_id, user_id from joined_channel_access where joined_channel_id = $1 and grant_id is not null", [id]);
      const locals = new Map(rows.map(({ subject_id, user_id }) => [`${joined.installation_id}:${subject_id}`, user_id]));
      const localPrefix = `${joined.installation_id}:`;
      people = [];
      for (const person of result.people) {
        if (!isRecord(person) || typeof person.id !== "string" || typeof person.name !== "string"
          || typeof person.workspaceName !== "string" || person.role !== "member") {
          throw new RequestError(502, "The channel’s home returned an invalid participant list.");
        }
        if (person.id.startsWith(localPrefix)) {
          const localId = locals.get(person.id);
          if (localId) people.push({ id: localId, name: person.name, role: "member" });
        } else {
          people.push({ id: person.id, name: person.name, workspaceName: person.workspaceName, role: "member" });
        }
      }
    }
    const messages = result.messages.map((message): ChatMessage => ({
      id: message.id, body: message.body, createdAt: message.createdAt, sequence: message.sequence, threadId: message.threadId,
      ...(message.editedAt && { editedAt: message.editedAt }),
      ...(message.deleted && { deleted: true as const }),
      author: message.author.id === ownAuthor ? { id: userId, name: message.author.name }
        : { id: message.author.id, name: message.author.name, workspaceName: message.author.workspaceName },
    }));
    const { name, description, canPost } = result.channel;
    const { workspaceName } = result;
    if (name !== joined.name || description !== joined.description || workspaceName !== joined.home_workspace_name) {
      // Cache home metadata for the directory and offline view without overwriting a concurrent refresh.
      await this.pool.query(
        `update joined_channels j set name = $3, description = $4, home_workspace_name = $5
         where j.id = $1 and j.revoked_at is null
           and j.name = $6 and j.description = $7 and j.home_workspace_name = $8
           and exists (select 1 from joined_channel_access a where a.joined_channel_id = j.id
             and a.user_id = $2 and a.grant_id is not distinct from $9::uuid)`,
        [id, userId, name, description, workspaceName, joined.name, joined.description, joined.home_workspace_name, joined.grant_id],
      );
    }
    const pending = await this.pending(joined, userId);
    const current = await this.recheck(userId, joined);
    return { channel: { ...channelOf(current), ...(canPost === false && { canPost }) }, messages, pending, ...(people && { people }) };
  }

  async personalAgentContext(userId: string, id: string, threadId?: string, sourceIds?: string[], selectedMessageId?: string): Promise<PersonalAgentChannelContext> {
    const snapshot = await this.snapshot(userId, id);
    if (snapshot.offline) throw new RequestError(503, "The shared channel’s home is unavailable.");
    const label = `#${snapshot.channel.name}`;
    // The home's snapshot enforces the active sharing boundary, including the visibility of reply roots.
    const root = threadId && snapshot.messages.find((message) => message.id === threadId && message.threadId === null);
    if (threadId && !root) throw unavailable();
    const selected = selectedMessageId && threadId ? snapshot.messages.find((message) => message.id === selectedMessageId
      && (message.id === threadId || message.threadId === threadId) && !message.deleted && !message.handoff) : undefined;
    if (selectedMessageId && !selected) throw unavailable();
    const eligible = (message: ChatMessage) => !message.deleted && !message.handoff
      && (sourceIds ? sourceIds.includes(message.id) : message.body || message.id === selectedMessageId);
    const limit = sourceIds?.length ?? (threadId ? personalAgentContextLimit - 1 : personalAgentContextLimit);
    const replies = snapshot.messages.filter((message) => message.threadId === (threadId ?? null) && eligible(message)).slice(-limit);
    const rows = includeSelectedAgentMessage(replies, selected?.threadId && eligible(selected) ? selected : undefined, limit);
    if (root && eligible(root)) rows.unshift(root);
    const path = `/shared/${encodeURIComponent(id)}`;
    return {
      label,
      messages: rows.map(({ id: messageId, author, body, createdAt, threadId: rootId }) => ({
        id: messageId,
        author: author.name,
        body: body.slice(0, personalAgentMessageLimit),
        createdAt,
        href: path + (rootId ? `/threads/${rootId}` : "") + `?message=${messageId}`,
      })),
    };
  }

  async queue(user: ChatUser, id: string, input: SendMessageInput) {
    return this.withAccess(user.id, id, async (db, joined) => {
      const args = [id, user.id, input.idempotencyKey, joined.grant_id];
      const inserted = await db.query(
        `insert into shared_channel_outbox (joined_channel_id, author_id, idempotency_key, grant_id, author_name, body, thread_id)
         values ($1,$2,$3,$4,$5,$6,$7) on conflict do nothing returning id`, [...args, user.name, input.body, input.threadId]);
      if (inserted.rowCount) return { pending: true };
      const { rows: [send] } = await db.query<{ status: string; body: string; thread_id: string | null; error: string | null }>(
        `select status, body, thread_id, error from shared_channel_outbox where joined_channel_id = $1 and author_id = $2
         and idempotency_key = $3 and grant_id is not distinct from $4::uuid`, args);
      if (send?.body !== input.body || send.thread_id !== input.threadId) {
        throw new RequestError(409, "This send ID is already associated with another message.");
      }
      if (send.status === "rejected") throw new RequestError(422, send.error ?? rejectedMessage);
      return { pending: send.status === "pending" };
    });
  }

  async retry(userId: string, id: string, idempotencyKey: string): Promise<{ pending: boolean }> {
    return this.withAccess(userId, id, async (db, joined) => {
      const { rows: [target] } = await db.query<{ status: string; error: string | null }>(
        `with target as (
           select id, status, error from shared_channel_outbox
           where joined_channel_id = $1 and author_id = $2 and idempotency_key = $3 and grant_id is not distinct from $4::uuid
         ), rescheduled as (
           update shared_channel_outbox o set next_attempt_at = now() from target
           where target.status = 'pending' and o.joined_channel_id = $1 and o.author_id = $2
             and o.grant_id is not distinct from $4::uuid and o.id <= target.id and o.status = 'pending' and o.next_attempt_at > now()
         ) select status, error from target`, [id, userId, idempotencyKey, joined.grant_id]);
      if (!target) throw unavailable();
      if (target.status === "rejected") throw new RequestError(422, target.error ?? rejectedMessage);
      return { pending: target.status === "pending" };
    });
  }

  // Commit the attempt before contacting the home. If its acknowledgement is lost across
  // removal or a process restart, the control plane can reconcile this exact grant/send.
  private async claimDelivery(): Promise<Outgoing | "stale" | undefined> {
    const db = await this.pool.connect();
    try {
      await db.query("begin");
      const { rows: [candidate] } = await db.query<{ id: string; workspace_id: string }>(
        `select o.id, j.workspace_id from shared_channel_outbox o join joined_channels j on j.id = o.joined_channel_id
         where o.status = 'pending' and o.next_attempt_at <= now()
           and not exists (select 1 from shared_channel_outbox earlier
             where earlier.joined_channel_id = o.joined_channel_id and earlier.grant_id is not distinct from o.grant_id
               and earlier.status = 'pending' and earlier.id < o.id)
         order by o.id limit 1`);
      let item: Outgoing | "stale" | undefined;
      if (candidate) {
        // Role changes and managed federation mutations take this lock first, then change access and the outbox.
        await db.query("select id from workspaces where id = $1 for share", [candidate.workspace_id]);
        const { rows: [delivery] } = await db.query<Outgoing & { authorized: boolean }>(
          `select j.*, o.id as delivery_id, o.author_id, o.author_name, o.idempotency_key, o.body, o.thread_id, o.grant_id,
             a.peer_installation_id, a.joined_channel_id is not null as authorized
           from shared_channel_outbox o join joined_channels j on j.id = o.joined_channel_id
           left join joined_channel_access a on a.joined_channel_id = j.id and a.user_id = o.author_id
             and a.grant_id is not distinct from o.grant_id
           where o.id = $1 and o.status = 'pending' and o.next_attempt_at <= now() for update of o skip locked`, [candidate.id]);
        if (delivery?.authorized) {
          await db.query(`update shared_channel_outbox set dispatched_at = coalesce(dispatched_at, clock_timestamp()),
            next_attempt_at = clock_timestamp() + interval '15 seconds' where id = $1`, [delivery.delivery_id]);
          item = delivery;
        } else if (delivery) {
          await db.query("update shared_channel_outbox set status = 'rejected', error = 'Access ended.' where id = $1", [delivery.delivery_id]);
          item = "stale";
        }
      }
      await db.query("commit");
      return item;
    } catch (error) {
      await db.query("rollback").catch(() => {});
      throw error;
    } finally {
      db.release();
    }
  }

  async deliverOne(): Promise<boolean> {
    const item = await this.claimDelivery();
    if (!item) return false;
    if (item === "stale") return true;
    const input = { idempotencyKey: item.idempotency_key, body: item.body, threadId: item.thread_id };
    try {
      const result = item.relationship_id
        ? await this.managedRequest(item, `/api/federation/v2/remote/${item.relationship_id}/messages`,
          { ...input, grantId: item.grant_id })
        : await this.request(item.home_origin, `/api/federation/remote/${item.home_channel_id}/messages`,
          { ...input, author: { id: item.author_id, name: item.author_name } }, this.accessToken(item.invite_digest));
      if (!isRecord(result) || !isHomeMessage(result.message)) throw new PeerError(503);
      await this.pool.query("update shared_channel_outbox set status = 'sent', error = null where id = $1", [item.delivery_id]);
    } catch (error) {
      if (!(error instanceof PeerError)) throw error;
      const shareEnded = error.status === 404 && (error.resourceUnavailable || error.code === "federation_share_ended");
      const accessEnded = error.status === 404 && error.code === "federation_access_ended";
      const postingRestricted = error.status === 403 && error.code === "federation_channel_posting_restricted";
      if (shareEnded || accessEnded || postingRestricted || [400, 409, 422].includes(error.status)) {
        await this.ended(error, item);
        const reason = shareEnded ? "The channel is no longer shared." : accessEnded ? "Access ended."
          : postingRestricted ? "Only moderators can post to this channel."
          : error.status === 422 ? "That thread is unavailable." : rejectedMessage;
        await this.pool.query("update shared_channel_outbox set status = 'rejected', error = $2 where id = $1 and status = 'pending'",
          [item.delivery_id, reason]);
        if (error.resourceUnavailable) await this.pool.query(
          "update joined_channels set revoked_at = now() where id = $1 and relationship_id is null and revoked_at is null", [item.id]);
      } else {
        await this.pool.query(`update shared_channel_outbox set error = $2, next_attempt_at = clock_timestamp() + interval '3 seconds'
          where id = $1 and status = 'pending'`, [item.delivery_id, delayedMessage]);
      }
    }
    return true;
  }
}

const uuidSchema = { type: "string", format: "uuid" };
const aliasParams = { type: "object", required: ["id"], properties: { id: uuidSchema } };
const retryParams = {
  type: "object", required: ["id", "idempotencyKey"], properties: { id: uuidSchema, idempotencyKey: uuidSchema },
};
const messageBody = {
  type: "object", additionalProperties: false, required: ["body", "threadId", "idempotencyKey"],
  properties: {
    idempotencyKey: uuidSchema, threadId: { anyOf: [uuidSchema, { type: "null" }] },
    body: { type: "string", minLength: 1, maxLength: 8000 },
  },
};

export function registerFederationPeer(
  app: FastifyInstance,
  pool: Pool,
  options: { peers: ReadonlySet<string>; secret: string; managed?: ManagedFederationTransport; onAccessEnded?: OnAccessEnded },
  requireUser: (request: FastifyRequest) => Promise<ChatUser>,
) {
  const peer = new FederationPeer(pool, options.peers, options.secret, options.managed, options.onAccessEnded);
  let worker: Promise<void> | undefined;
  let stopping = false;

  function wake() {
    if (worker || stopping) return;
    worker = (async () => {
      for (let count = 0; count < 10 && !stopping && await peer.deliverOne(); count += 1) {
        // Drain available sends without waiting for the next tick.
      }
    })().catch(() => app.log.error("Shared channel delivery will retry.")).finally(() => { worker = undefined; });
  }

  if (options.peers.size || options.managed?.peers.length) {
    const schedule = setInterval(wake, 1_500);
    schedule.unref();
    app.addHook("preClose", async () => {
      stopping = true;
      clearInterval(schedule);
      await worker;
    });
  }

  app.get("/api/federation/channels", async (request) => peer.list((await requireUser(request)).id));
  app.post<{ Body: { url: string } }>("/api/federation/channels", {
    schema: { body: { type: "object", required: ["url"], additionalProperties: false, properties: { url: { type: "string", maxLength: 2048 } } } },
  }, async (request, reply) => {
    const channel = await peer.join((await requireUser(request)).id, request.body.url);
    return reply.code(201).send({ channel });
  });
  app.get<{ Params: { id: string } }>("/api/federation/channels/:id", { schema: { params: aliasParams } }, async (request) =>
    peer.snapshot((await requireUser(request)).id, request.params.id));
  app.get<{ Params: { id: string } }>("/api/federation/channels/:id/people", { schema: { params: aliasParams } }, async (request) =>
    peer.people(await requireUser(request), request.params.id));
  app.post<{ Params: { id: string }; Body: SendMessageInput }>("/api/federation/channels/:id/messages", {
    schema: { params: aliasParams, body: messageBody },
  }, async (request, reply) => {
    const user = await requireUser(request);
    const body = request.body.body.trim();
    if (!body || body.includes("\u0000")) throw new RequestError(400, "Enter a valid message.");
    const sent = await peer.queue(user, request.params.id, {
      body, idempotencyKey: request.body.idempotencyKey.toLowerCase(), threadId: request.body.threadId?.toLowerCase() ?? null,
    });
    wake();
    return reply.code(sent.pending ? 202 : 200).send(sent);
  });
  app.post<{ Params: { id: string; idempotencyKey: string } }>("/api/federation/channels/:id/messages/:idempotencyKey/retry", {
    schema: { params: retryParams },
  }, async (request, reply) => {
    const { id } = await requireUser(request);
    const result = await peer.retry(id, request.params.id.toLowerCase(), request.params.idempotencyKey.toLowerCase());
    if (result.pending) wake();
    return reply.code(result.pending ? 202 : 200).send(result);
  });
  return { personalAgentContext: (userId: string, id: string, threadId?: string, sourceIds?: string[], selectedMessageId?: string) =>
    peer.personalAgentContext(userId, id, threadId, sourceIds, selectedMessageId) };
}
