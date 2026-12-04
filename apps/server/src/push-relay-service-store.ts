import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";

type InstanceStatus = "pending" | "connected" | "disconnected";
type Outcome = "done" | "gone" | "retry";
type Attempt = { kind: Outcome } | {
  kind: "send"; token: string; workspaceId: string; appleId: string; claimId: string;
};
type Registration = {
  id: string; instance_id: string; workspace_id: string; ticket_hash: Buffer; token_hash: Buffer;
  encrypted_token: Buffer; active: boolean; expires_at: Date; generation: string;
};

const tables = "eldstad_push_relay";
const pairingLifetime = "5 minutes";
const pendingLifetime = "10 minutes";
const registrationLifetime = "30 days";

export class RelayError extends Error {
  constructor(readonly statusCode: number, message: string) { super(message); }
}

const unavailable = () => new RelayError(404, "Registration or enrollment not found.");
const limited = () => new RelayError(429, "Push relay limit reached. Try again later.");
const digest = (value: string) => createHash("sha256").update(value).digest();
const randomSecret = () => randomBytes(32).toString("base64url");

export class PushRelayStore {
  private readonly encryptionKey: Buffer;
  private readonly tokenHashKey: Buffer;
  constructor(private readonly pool: Pool, storageKey: Buffer) {
    this.encryptionKey = createHmac("sha256", storageKey).update("eldstad push relay token envelope").digest();
    this.tokenHashKey = createHmac("sha256", storageKey).update("eldstad push relay token index").digest();
  }

  private async transaction<T>(operation: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query("begin");
      const result = await operation(client);
      await client.query("commit");
      return result;
    } catch (error) {
      await client.query("rollback").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async initialize(): Promise<void> {
    await this.transaction(async (client) => {
      await client.query("select pg_advisory_xact_lock(45081, 2)");
      await client.query(`
        create schema if not exists ${tables};
        create table if not exists ${tables}.instances (
          id uuid primary key,
          origin text not null,
          credential_hash bytea not null,
          status text not null check (status in ('pending', 'connected', 'disconnected')),
          updated_at timestamptz not null default now()
        );
        create table if not exists ${tables}.pairings (
          ticket_hash bytea primary key,
          instance_id uuid not null references ${tables}.instances(id) on delete cascade,
          expires_at timestamptz not null
        );
        create index if not exists relay_pairings_instance on ${tables}.pairings(instance_id);
        create index if not exists relay_pairings_expiry on ${tables}.pairings(expires_at);
        create table if not exists ${tables}.registrations (
          id uuid primary key,
          generation bigint generated always as identity,
          instance_id uuid not null references ${tables}.instances(id) on delete cascade,
          workspace_id uuid not null,
          ticket_hash bytea not null,
          revoke_hash bytea not null,
          token_hash bytea not null,
          encrypted_token bytea not null,
          active boolean not null default false,
          expires_at timestamptz not null
        );
        create index if not exists relay_registrations_instance on ${tables}.registrations(instance_id);
        create index if not exists relay_registrations_expiry on ${tables}.registrations(expires_at);
        create unique index if not exists relay_active_workspace
          on ${tables}.registrations(instance_id, workspace_id) where active;
        create table if not exists ${tables}.deliveries (
          registration_id uuid not null references ${tables}.registrations(id) on delete cascade,
          event_id uuid not null,
          reference uuid not null,
          apple_id uuid not null,
          claim_id uuid,
          claimed_until timestamptz,
          outcome text check (outcome in ('done', 'gone')),
          expires_at timestamptz not null,
          primary key (registration_id, event_id)
        );
        create index if not exists relay_deliveries_expiry on ${tables}.deliveries(expires_at);
        create table if not exists ${tables}.quotas (
          bucket text not null,
          minute timestamptz not null,
          count integer not null,
          primary key (bucket, minute)
        );
        create index if not exists relay_quotas_minute on ${tables}.quotas(minute);
      `);
    });
  }

  async ready(): Promise<void> { await this.pool.query("select 1"); }

  async prune(): Promise<void> {
    // Keep each sweep in its own transaction so housekeeping never holds locks across tables.
    await this.pool.query(`delete from ${tables}.pairings where expires_at <= now()`);
    await this.pool.query(`delete from ${tables}.deliveries where expires_at <= now()`);
    await this.pool.query(`delete from ${tables}.registrations where expires_at <= now()`);
    await this.pool.query(`delete from ${tables}.quotas where minute < now() - interval '1 hour'`);
    await this.pool.query(`
      delete from ${tables}.instances where
        (status = 'pending' and updated_at < now() - interval '7 days')
        or (status = 'disconnected' and updated_at < now() - interval '30 days')
    `);
  }

  private async consume(client: PoolClient, bucket: string, limit: number): Promise<void> {
    const result = await client.query(`
      insert into ${tables}.quotas(bucket, minute, count) values ($1, date_trunc('minute', now()), 1)
      on conflict (bucket, minute) do update set count = quotas.count + 1
      where quotas.count < $2 returning count
    `, [bucket, limit]);
    if (!result.rowCount) throw limited();
  }

  private async instance(client: PoolClient, id: string, credential: string, connected = false): Promise<InstanceStatus> {
    const { rows } = await client.query<{ status: InstanceStatus }>(`
      select status from ${tables}.instances where id = $1 and credential_hash = $2 for update
    `, [id, digest(credential)]);
    if (!rows[0]) throw unavailable();
    if (connected && rows[0].status !== "connected") throw new RelayError(403, "Instance is not connected.");
    return rows[0].status;
  }

  async enroll(id: string, credential: string, origin: string): Promise<InstanceStatus> {
    return this.transaction(async (client) => {
      const hash = digest(credential);
      const existing = (await client.query<{ status: InstanceStatus; origin: string }>(`
        select status, origin from ${tables}.instances where id = $1 and credential_hash = $2
      `, [id, hash])).rows[0];
      if (existing) {
        if (existing.origin !== origin) throw new RelayError(409, "Instance origin changed.");
        return existing.status;
      }

      await this.consume(client, "enroll", 30);
      const pending = await client.query(`select id from ${tables}.instances where status = 'pending' limit 1000`);
      if (pending.rowCount === 1000) throw limited();
      await client.query(`
        insert into ${tables}.instances(id, origin, credential_hash, status) values ($1, $2, $3, 'pending')
        on conflict (id) do nothing
      `, [id, origin, hash]);
      const registered = (await client.query<{ status: InstanceStatus; origin: string }>(`
        select status, origin from ${tables}.instances where id = $1 and credential_hash = $2
      `, [id, hash])).rows[0];
      if (!registered) throw unavailable();
      if (registered.origin !== origin) throw new RelayError(409, "Instance origin changed.");
      return registered.status;
    });
  }

  status(id: string, credential: string): Promise<InstanceStatus> {
    return this.transaction((client) => this.instance(client, id, credential));
  }

  async pendingEnrollments() {
    const result = await this.pool.query<{ instanceId: string; origin: string; requestedAt: Date }>(`
      select id as "instanceId", origin, updated_at as "requestedAt"
      from ${tables}.instances where status = 'pending' order by updated_at limit 100
    `);
    return result.rows;
  }

  async approve(id: string): Promise<InstanceStatus> {
    const result = await this.pool.query(`
      update ${tables}.instances set status = 'connected', updated_at = now()
      where id = $1 and status in ('pending', 'connected')
    `, [id]);
    if (!result.rowCount) throw unavailable();
    return "connected";
  }

  async disconnect(id: string, credential?: string): Promise<InstanceStatus> {
    return this.transaction<InstanceStatus>(async (client) => {
      if (credential) await this.instance(client, id, credential);
      const result = await client.query(`
        update ${tables}.instances set status = 'disconnected', updated_at = now() where id = $1
      `, [id]);
      if (!result.rowCount) throw unavailable();
      await client.query(`delete from ${tables}.pairings where instance_id = $1`, [id]);
      await client.query(`delete from ${tables}.registrations where instance_id = $1`, [id]);
      return "disconnected";
    });
  }

  async makePairing(id: string, credential: string): Promise<{ ticket: string; expiresAt: string }> {
    const ticket = randomSecret();
    return this.transaction(async (client) => {
      await this.instance(client, id, credential, true);
      await this.consume(client, "pairings", 1000);
      await this.consume(client, `pairings:${id}`, 30);
      const { rows } = await client.query<{ expires_at: Date }>(`
        insert into ${tables}.pairings(ticket_hash, instance_id, expires_at) values ($1, $2, now() + $3::interval)
        returning expires_at
      `, [digest(ticket), id, pairingLifetime]);
      return { ticket, expiresAt: rows[0].expires_at.toISOString() };
    });
  }

  private encryptToken(id: string, token: string): Buffer {
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.encryptionKey, nonce);
    cipher.setAAD(Buffer.from(id));
    return Buffer.concat([nonce, cipher.update(token, "ascii"), cipher.final(), cipher.getAuthTag()]);
  }

  private decryptToken(id: string, envelope: Buffer): string {
    const decipher = createDecipheriv("aes-256-gcm", this.encryptionKey, envelope.subarray(0, 12));
    decipher.setAAD(Buffer.from(id));
    decipher.setAuthTag(envelope.subarray(-16));
    return Buffer.concat([decipher.update(envelope.subarray(12, -16)), decipher.final()]).toString("ascii");
  }

  async redeem(ticket: string, token: string, workspaceId: string): Promise<{ registrationId: string; revokeToken: string }> {
    const hash = digest(ticket);
    const registrationId = randomUUID();
    const revokeToken = randomSecret();
    return this.transaction(async (client) => {
      // Take locks in the same order as disconnect, before consuming the one-use ticket.
      const { rows } = await client.query<{ id: string }>(`
        select instance.id from ${tables}.pairings as pairing
        join ${tables}.instances as instance on instance.id = pairing.instance_id
        where pairing.ticket_hash = $1 and pairing.expires_at > now() and instance.status = 'connected'
        for update of instance
      `, [hash]);
      if (!rows[0]) throw unavailable();
      const consumed = await client.query(`delete from ${tables}.pairings where ticket_hash = $1`, [hash]);
      if (!consumed.rowCount) throw unavailable();
      const tokenHash = createHmac("sha256", this.tokenHashKey).update(token).digest();
      await client.query(`
        insert into ${tables}.registrations(id, instance_id, workspace_id, ticket_hash, revoke_hash, token_hash, encrypted_token, expires_at)
        values ($1, $2, $3, $4, $5, $6, $7, now() + $8::interval)
      `, [registrationId, rows[0].id, workspaceId, hash, digest(revokeToken), tokenHash,
        this.encryptToken(registrationId, token), pendingLifetime]);
      return { registrationId, revokeToken };
    });
  }

  async activate(id: string, credential: string, registrationId: string, ticket: string, workspaceId: string): Promise<void> {
    await this.transaction(async (client) => {
      await this.instance(client, id, credential, true);
      const { rows } = await client.query<Pick<Registration, "active" | "generation">>(`
        select active, generation from ${tables}.registrations where instance_id = $1 and id = $2
          and ticket_hash = $3 and workspace_id = $4 and expires_at > now() for update
      `, [id, registrationId, digest(ticket), workspaceId]);
      if (!rows[0]) throw unavailable();
      if (rows[0].active) return;
      await client.query(`
        delete from ${tables}.registrations where instance_id = $1 and active and expires_at <= now()
      `, [id]);
      const current = (await client.query<{ generation: string }>(`
        select generation from ${tables}.registrations where instance_id = $1 and workspace_id = $2 and active
      `, [id, workspaceId])).rows[0];
      if (current && BigInt(current.generation) > BigInt(rows[0].generation)) throw unavailable();
      if (!current) {
        const devices = await client.query(`select id from ${tables}.registrations where instance_id = $1 and active limit 2000`, [id]);
        if (devices.rowCount === 2000) throw limited();
      }
      await client.query(`
        delete from ${tables}.registrations where instance_id = $1 and workspace_id = $2 and generation < $3
      `, [id, workspaceId, rows[0].generation]);
      await client.query(`update ${tables}.registrations set active = true, expires_at = now() + $2::interval where id = $1`,
        [registrationId, registrationLifetime]);
    });
  }

  async revokeByDevice(registrationId: string, revokeToken: string): Promise<void> {
    await this.pool.query(`delete from ${tables}.registrations where id = $1 and revoke_hash = $2`, [registrationId, digest(revokeToken)]);
  }

  async revokeByInstance(id: string, credential: string, registrationId: string): Promise<void> {
    await this.transaction(async (client) => {
      await this.instance(client, id, credential);
      await client.query(`delete from ${tables}.registrations where instance_id = $1 and id = $2`, [id, registrationId]);
    });
  }

  async reserveDelivery(id: string, credential: string, event: {
    registrationId: string; eventId: string; reference: string; expiresAt: Date;
  }): Promise<Attempt> {
    return this.transaction(async (client) => {
      await this.instance(client, id, credential, true);
      const { registrationId, eventId, reference, expiresAt } = event;
      const now = Date.now();
      if (expiresAt.getTime() <= now) return { kind: "done" };
      if (expiresAt.getTime() > now + 16 * 60_000) throw new RelayError(400, "Notification expires too far in the future.");
      const active = (await client.query<Pick<Registration, "workspace_id" | "token_hash" | "encrypted_token">>(`
        select workspace_id, token_hash, encrypted_token from ${tables}.registrations
        where instance_id = $1 and id = $2 and active and expires_at > now() for update
      `, [id, registrationId])).rows[0];
      if (!active) return { kind: "gone" };
      const request = (await client.query<{
        reference: string; expires_at: Date; claimed_until: Date | null; outcome: Outcome | null; apple_id: string;
      }>(`
        select reference, expires_at, claimed_until, outcome, apple_id from ${tables}.deliveries
        where registration_id = $1 and event_id = $2
      `, [registrationId, eventId])).rows[0];
      if (request && (request.reference !== reference || request.expires_at.getTime() !== expiresAt.getTime())) {
        throw new RelayError(409, "Delivery event was already used.");
      }
      if (request?.outcome) return { kind: request.outcome };
      if (request?.claimed_until && request.claimed_until.getTime() > now) return { kind: "retry" };

      await this.consume(client, `send:${id}`, 300);
      await this.consume(client, `device:${active.token_hash.toString("hex")}`, 20);
      await this.consume(client, "send", 6000);
      const claimId = randomUUID();
      const appleId = request?.apple_id ?? randomUUID();
      await client.query(`
        insert into ${tables}.deliveries(registration_id, event_id, reference, apple_id, claim_id, claimed_until, expires_at)
        values ($1, $2, $3, $4, $5, now() + interval '10 seconds', $6)
        on conflict (registration_id, event_id) do update set claim_id = excluded.claim_id, claimed_until = excluded.claimed_until
      `, [registrationId, eventId, reference, appleId, claimId, expiresAt]);
      return { kind: "send", workspaceId: active.workspace_id, token: this.decryptToken(registrationId, active.encrypted_token), appleId, claimId };
    });
  }

  async finishDelivery(registrationId: string, eventId: string, claimId: string, outcome: Outcome): Promise<void> {
    await this.transaction(async (client) => {
      // Match reserve's registration-before-delivery lock order.
      await client.query(`select id from ${tables}.registrations where id = $1 for update`, [registrationId]);
      const result = await client.query(`
        update ${tables}.deliveries set outcome = $4, claim_id = null, claimed_until = null
        where registration_id = $1 and event_id = $2 and claim_id = $3
      `, [registrationId, eventId, claimId, outcome === "retry" ? null : outcome]);
      if (result.rowCount && outcome === "gone") {
        await client.query(`delete from ${tables}.registrations where id = $1`, [registrationId]);
      }
    });
  }
}
