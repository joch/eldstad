import { createHash, randomBytes, randomUUID } from "node:crypto";
import { symmetricDecrypt, symmetricEncrypt } from "better-auth/crypto";
import { sql } from "kysely";
import { DatabaseError } from "pg";
import type { ChatNativePushPreview, NativePushRelayStatus, WorkspaceInviteEmailDelivery, WorkspacePushRelayClaim } from "@eldstad/protocol";
import type { Database } from "./database-schema.js";
import { isLoopback } from "./public-origin.js";
import { RequestError } from "./request-error.js";
import { workspaceForRole } from "./store-access.js";
import { PUSH_SUBSCRIPTION_LIMIT } from "./store-push.js";

type WorkspacePushRelayStatus = NativePushRelayStatus["status"];
type RelayState = "pending" | "connected" | "disconnecting";
type Enrollment = { instance_id: string; workspace_id: string; workspace_origin: string; relay_origin: string;
  credential: string; state: RelayState };
type BrowserSession = { id: string; userId: string };
type Binding = { installationId: string; registrationId: string; workspaceId: string; ticket: string; previewKey?: string };
type RelayOutcome = "done" | "gone" | "retry";

const officialRelayOrigin = "https://dash.eldstad.cloud";
const relayTimeoutMs = 5_000;
const invitationEmailPath = "/workspace-invitation-email";
const relayDown = () => new RequestError(503, "The Eldstad push relay could not be reached. Try again shortly.");
const invalidPairing = () => new RequestError(409, "This notification pairing expired. Start again from Eldstad Alerts.");
const secretPattern = /^[A-Za-z0-9_-]{43}$/;

export function readWorkspacePushRelayUrl(env: NodeJS.ProcessEnv): string | undefined {
  const value = env.ELDSTAD_PUSH_RELAY_URL?.trim();
  const disabled = env.ELDSTAD_DISABLE_DASH?.trim().toLowerCase();
  if (disabled === "true") return;
  if (disabled && disabled !== "false") throw new Error("ELDSTAD_DISABLE_DASH must be true or false.");
  if (!value) return officialRelayOrigin;
  const url = URL.parse(value);
  if (!url || url.href !== `${url.origin}/` || (url.origin !== officialRelayOrigin
      && !(env.NODE_ENV === "test" && isLoopback(url.hostname) && ["http:", "https:"].includes(url.protocol)))) {
    throw new Error("ELDSTAD_PUSH_RELAY_URL must be the official Eldstad push relay origin.");
  }
  return url.origin;
}

export class WorkspacePushRelay {
  private nextCleanup = 0;
  private readonly encryptionKey: string;

  constructor(private readonly db: Database, private readonly relayOrigin: string | undefined,
    private readonly workspaceOrigin: string, workspaceSecret: string,
    private readonly onEnrollment: () => void, private readonly fetcher = fetch) {
    this.encryptionKey = createHash("sha256").update("eldstad-workspace-push-relay-v1\0").update(workspaceSecret).digest("base64url");
  }

  get configured(): boolean {
    return Boolean(this.relayOrigin);
  }

  async hasEnrollment(): Promise<boolean> {
    if (!this.relayOrigin) return false;
    return Boolean(await this.db.selectFrom("workspace_push_relays").select("instance_id")
      .where("workspace_origin", "=", this.workspaceOrigin).where("relay_origin", "=", this.relayOrigin).executeTakeFirst());
  }

  get bindingOrigins() {
    return { workspaceOrigin: this.workspaceOrigin, relayOrigin: this.relayOrigin };
  }

  private sameOrigin(row: Enrollment): boolean {
    return row.workspace_origin === this.workspaceOrigin && row.relay_origin === this.relayOrigin;
  }

  private async request(enrollment: Enrollment, method: string, suffix = "", body?: object, signal?: AbortSignal): Promise<Response> {
    if (!this.relayOrigin || !this.sameOrigin(enrollment)) throw relayDown();
    try {
      const secret = await symmetricDecrypt({ key: this.encryptionKey, data: enrollment.credential });
      const timeout = AbortSignal.timeout(relayTimeoutMs);
      return await this.fetcher(new URL(`/v1/instances/${enrollment.instance_id}${suffix}`, this.relayOrigin), {
        method, redirect: "error", signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        headers: { Authorization: `Bearer ${secret}`, ...(body && { "Content-Type": "application/json" }) },
        ...(body && { body: JSON.stringify(body) }),
      });
    } catch {
      throw relayDown();
    }
  }

  private async body(response: Response): Promise<Record<string, unknown>> {
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw relayDown();
    }
    const value: unknown = await response.json().catch(() => undefined);
    if (!value || typeof value !== "object" || Array.isArray(value)) throw relayDown();
    return value as Record<string, unknown>;
  }

  private async refreshEnrollment(db: Database, row: Enrollment, method: "PUT" | "GET"): Promise<WorkspacePushRelayStatus> {
    const response = await this.request(row, method, "", method === "PUT" ? { origin: this.workspaceOrigin } : undefined);
    if (method === "GET" && response.status === 404) {
      await response.body?.cancel().catch(() => {});
      if (row.state === "pending") return "pending";
      await this.discardEnrollment(db, row.instance_id);
      return "disconnected";
    }
    const status = (await this.body(response)).status;
    if (status !== "pending" && status !== "connected" && status !== "disconnected") throw relayDown();
    if (status === "disconnected") {
      await this.discardEnrollment(db, row.instance_id);
      return status;
    }
    const delay = status === "connected" ? 300 : 30;
    await db.updateTable("workspace_push_relays")
      .set({ state: status, retry_at: sql<Date>`clock_timestamp() + ${delay} * interval '1 second'` })
      .where("instance_id", "=", row.instance_id).where("state", "!=", "disconnecting").execute();
    return status;
  }

  private enrollment(db: Database, workspaceId: string) {
    return db.selectFrom("workspace_push_relays").selectAll().where("workspace_id", "=", workspaceId);
  }

  private connectedEnrollment(db: Database, workspaceId: string) {
    return this.enrollment(db, workspaceId).where("state", "=", "connected")
      .where("workspace_origin", "=", this.workspaceOrigin).where("relay_origin", "=", this.relayOrigin ?? "");
  }

  private async invitationEmailAllowed(row: Enrollment) {
    const response = await this.request(row, "GET", invitationEmailPath);
    if ([403, 404].includes(response.status)) {
      await response.body?.cancel().catch(() => {});
      return false;
    }
    return (await this.body(response)).available === true;
  }

  async invitationEmailAvailable(workspaceId: string): Promise<boolean> {
    if (!this.configured) return false;
    const row = await this.connectedEnrollment(this.db, workspaceId).executeTakeFirst();
    return Boolean(row && await this.invitationEmailAllowed(row).catch(() => false));
  }

  async sendInvitationEmail(workspaceId: string, input: { inviteId: string; email: string; token: string; expiresAt: string }):
    Promise<WorkspaceInviteEmailDelivery> {
    if (!this.configured) return "unavailable";
    try {
      return await this.db.transaction().execute(async (transaction) => {
        // Coordinate with local disconnect while the relay authorizes the send.
        const row = await this.connectedEnrollment(transaction, workspaceId).forShare().executeTakeFirst();
        // Check the gate before transmitting the recipient or link. Dash checks it again on POST.
        if (!row || !await this.invitationEmailAllowed(row)) return "unavailable";
        const response = await this.request(row, "POST", invitationEmailPath, input);
        if (response.ok && (await this.body(response)).outcome === "sent") return "sent";
        await response.body?.cancel().catch(() => {});
        if ([403, 404].includes(response.status)) return "unavailable";
        if (response.status === 429) return "limited";
        return "failed";
      });
    } catch {
      return "failed";
    }
  }

  private async deleteBindings(db: Database, instanceId: string) {
    await db.deleteFrom("native_push_subscriptions").where("relay_instance_id", "=", instanceId).execute();
    await db.deleteFrom("workspace_push_relay_pairings").where("instance_id", "=", instanceId).execute();
  }

  private async discardEnrollment(db: Database, instanceId: string) {
    await this.deleteBindings(db, instanceId);
    await db.deleteFrom("workspace_push_relays").where("instance_id", "=", instanceId).execute();
  }

  async ownerStatus(userId: string): Promise<WorkspacePushRelayStatus> {
    const { id } = await workspaceForRole(this.db, userId, "owner");
    if (!this.relayOrigin) return "unavailable";
    return this.db.transaction().execute(async (transaction) => {
      const row = await this.enrollment(transaction, id).forNoKeyUpdate().executeTakeFirst();
      if (!row || row.state === "disconnecting" || !this.sameOrigin(row)) return "disconnected";
      return this.refreshEnrollment(transaction, row, "GET");
    });
  }

  async enroll(userId: string): Promise<WorkspacePushRelayStatus> {
    const relayOrigin = this.relayOrigin;
    if (!relayOrigin) {
      await workspaceForRole(this.db, userId, "owner");
      return "unavailable";
    }
    // Commit the credential before contacting the relay. The same identity can retry a lost response.
    const workspaceId = await this.db.transaction().execute(async (transaction) => {
      const { id } = await workspaceForRole(transaction, userId, "owner", { lock: true });
      const existing = await this.enrollment(transaction, id).forNoKeyUpdate().executeTakeFirst();
      if (existing && this.sameOrigin(existing)) return id;
      if (existing) await this.discardEnrollment(transaction, existing.instance_id);
      const credential = await symmetricEncrypt({ key: this.encryptionKey, data: randomBytes(32).toString("base64url") });
      await transaction.insertInto("workspace_push_relays").values({
        workspace_id: id, workspace_origin: this.workspaceOrigin, relay_origin: relayOrigin, credential,
      }).onConflict((conflict) => conflict.column("workspace_id").doNothing()).execute();
      return id;
    });
    return this.db.transaction().execute(async (transaction) => {
      const row = await this.enrollment(transaction, workspaceId).forNoKeyUpdate().executeTakeFirst();
      if (!row || row.state === "disconnecting") throw new RequestError(503, "The relay is disconnecting. Try again shortly.");
      return this.refreshEnrollment(transaction, row, "PUT");
    }).finally(this.onEnrollment); // A committed enrollment needs maintenance even when the first PUT fails.
  }

  async dashboardClaim(userId: string): Promise<WorkspacePushRelayClaim> {
    const relayOrigin = this.relayOrigin;
    const status = await this.enroll(userId);
    if (!relayOrigin || status === "unavailable") {
      throw new RequestError(503, "App notification setup is unavailable on this instance.");
    }
    // The dashboard can disconnect an instance before the workspace polls for that change.
    if (status === "disconnected") await this.enroll(userId);
    return this.db.transaction().execute(async (transaction) => {
      const { id } = await workspaceForRole(transaction, userId, "owner", { lock: true });
      const row = await this.enrollment(transaction, id).forNoKeyUpdate().executeTakeFirst();
      if (!row || row.state === "disconnecting" || !this.sameOrigin(row)) {
        throw new RequestError(409, "App notification setup changed. Start again from the workspace.");
      }
      const { code } = await this.body(await this.request(row, "POST", "/dashboard-claim", {}));
      if (typeof code !== "string" || !secretPattern.test(code) || Buffer.from(code, "base64url").toString("base64url") !== code) {
        throw relayDown();
      }
      return { url: new URL(`/claim#${code}`, relayOrigin).href };
    });
  }

  async disconnect(userId: string) {
    await this.db.transaction().execute(async (transaction) => {
      const { id } = await workspaceForRole(transaction, userId, "owner", { lock: true });
      const row = await this.enrollment(transaction, id).forNoKeyUpdate().executeTakeFirst();
      if (!row || !this.configured) return;
      if (!this.sameOrigin(row)) {
        // A restored workspace at a new origin cannot revoke another workspace's enrollment.
        await this.discardEnrollment(transaction, row.instance_id);
        return;
      }
      await transaction.updateTable("workspace_push_relays").set({ state: "disconnecting", retry_at: sql<Date>`clock_timestamp()` })
        .where("instance_id", "=", row.instance_id).execute();
      await this.deleteBindings(transaction, row.instance_id);
    });
  }

  private activeEnrollment(db: Database, userId: string) {
    return db.selectFrom("workspace_push_relays as relay")
      .innerJoin("workspace_members as member", "member.workspace_id", "relay.workspace_id")
      .where("member.user_id", "=", userId).where("member.revoked_at", "is", null)
      .where("relay.workspace_origin", "=", this.workspaceOrigin)
      .where("relay.state", "=", "connected").where("relay.relay_origin", "=", this.relayOrigin ?? "")
      .selectAll("relay");
  }

  async available(userId: string): Promise<boolean> {
    return this.configured && Boolean(await this.activeEnrollment(this.db, userId).executeTakeFirst());
  }

  private async lockSession(db: Database, session: BrowserSession) {
    // Take the account lock before writing a device registration, as in direct APNs and unsubscribe.
    const user = await db.selectFrom("user").select("id").where("id", "=", session.userId).forNoKeyUpdate().executeTakeFirst();
    const active = user && await db.selectFrom("session").select("id").where("id", "=", session.id)
      .where("userId", "=", session.userId).where("expiresAt", ">", sql<Date>`clock_timestamp()`)
      .forKeyShare().executeTakeFirst();
    if (!active) throw new RequestError(401, "Sign in again to enable native notifications.");
  }

  async pair(session: BrowserSession, installationId: string) {
    return this.db.transaction().execute(async (transaction) => {
      await this.lockSession(transaction, session);
      const row = await this.activeEnrollment(transaction, session.userId).forShare("relay").executeTakeFirst();
      if (!row) throw new RequestError(503, "Native push is unavailable on this workspace.");
      const { ticket, expiresAt } = await this.body(await this.request(row, "POST", "/pairings", {}));
      const expires = typeof expiresAt === "string" ? new Date(expiresAt) : undefined;
      if (typeof ticket !== "string" || !secretPattern.test(ticket) || !expires || !Number.isFinite(expires.getTime())
          || expires.getTime() <= Date.now() || expires.getTime() > Date.now() + 10 * 60_000) throw relayDown();
      const values = { installation_id: installationId, ticket_digest: ticketDigest(ticket), instance_id: row.instance_id,
        user_id: session.userId, session_id: session.id, expires_at: expires };
      const saved = await transaction.insertInto("workspace_push_relay_pairings").values(values).onConflict((conflict) =>
        conflict.column("installation_id").doUpdateSet({ ...values, registration_id: null, workspace_slot: null, activated_at: null })
          .where((filter) => filter.or([filter("workspace_push_relay_pairings.user_id", "=", session.userId),
            filter("workspace_push_relay_pairings.expires_at", "<=", sql<Date>`clock_timestamp()`)])))
        .returning("installation_id").executeTakeFirst();
      if (!saved) throw invalidPairing();
      return { ticket, expiresAt: expires.toISOString() };
    });
  }

  private pairing(db: Database, session: BrowserSession, binding: Binding) {
    return db.selectFrom("workspace_push_relay_pairings as pairing")
      .innerJoin("workspace_push_relays as relay", "relay.instance_id", "pairing.instance_id")
      .where("pairing.installation_id", "=", binding.installationId).where("pairing.ticket_digest", "=", ticketDigest(binding.ticket))
      .where("pairing.user_id", "=", session.userId).where("pairing.session_id", "=", session.id)
      .where("pairing.expires_at", ">", sql<Date>`clock_timestamp()`).where("relay.state", "=", "connected")
      .where("relay.workspace_origin", "=", this.workspaceOrigin)
      .where("relay.relay_origin", "=", this.relayOrigin ?? "")
      .where((filter) => filter.or([filter("pairing.registration_id", "is", null),
        filter.and([filter("pairing.registration_id", "=", binding.registrationId), filter("pairing.workspace_slot", "=", binding.workspaceId)])]))
      .selectAll("relay").select("pairing.activated_at").forShare("relay").forUpdate("pairing");
  }

  async activate(session: BrowserSession, binding: Binding) {
    try {
      await this.db.transaction().execute(async (transaction) => {
        const pairing = await this.pairing(transaction, session, binding).executeTakeFirst();
        if (!pairing) throw invalidPairing();
        if (!pairing.activated_at) await transaction.updateTable("workspace_push_relay_pairings")
          .set({ registration_id: binding.registrationId, workspace_slot: binding.workspaceId })
          .where("installation_id", "=", binding.installationId).execute();
      });

      await this.db.transaction().execute(async (transaction) => {
        await this.lockSession(transaction, session);
        const { id: workspaceId } = await workspaceForRole(transaction, session.userId, "member");
        const row = await this.pairing(transaction, session, binding).executeTakeFirst();
        if (!row || row.workspace_id !== workspaceId) throw invalidPairing();
        if (row.activated_at) {
          const installed = await transaction.selectFrom("native_push_subscriptions").select("id")
            .where("installation_id", "=", binding.installationId).where("user_id", "=", session.userId)
            .where("session_id", "=", session.id).where("relay_registration_id", "=", binding.registrationId).executeTakeFirst();
          if (!installed) throw invalidPairing();
          return;
        }
        await transaction.deleteFrom("native_push_subscriptions")
          .where((filter) => filter.or([filter("user_id", "=", session.userId), filter("installation_id", "=", binding.installationId)]))
          .where(({ not, exists, selectFrom, ref }) => not(exists(selectFrom("session").select("id")
            .where("id", "=", ref("native_push_subscriptions.session_id"))
            .where("userId", "=", ref("native_push_subscriptions.user_id")).where("expiresAt", ">", sql<Date>`clock_timestamp()`))))
          .execute();
        const devices = await transaction.selectFrom("native_push_subscriptions").select("installation_id")
          .where("user_id", "=", session.userId).execute();
        if (devices.length >= PUSH_SUBSCRIPTION_LIMIT && !devices.some((device) => device.installation_id === binding.installationId)) {
          throw new RequestError(422, "Disable native notifications on another device before adding this one.");
        }
        const data = { session_id: session.id, token: null, relay_registration_id: binding.registrationId,
          relay_workspace_id: binding.workspaceId, relay_instance_id: row.instance_id,
          preview_key: binding.previewKey ? Buffer.from(binding.previewKey, "base64url") : null };
        const saved = await transaction.insertInto("native_push_subscriptions")
          .values({ ...data, user_id: session.userId, installation_id: binding.installationId })
          .onConflict((conflict) => conflict.column("installation_id").doUpdateSet({
            ...data, binding_id: randomUUID(),
          }).where("native_push_subscriptions.user_id", "=", session.userId))
          .returning("id").executeTakeFirst();
        if (!saved) throw new RequestError(409, "This device is already registered for native notifications.");

        const response = await this.request(row, "POST", `/registrations/${binding.registrationId}/activate`, {
          ticket: binding.ticket, workspaceId: binding.workspaceId,
        });
        await response.body?.cancel().catch(() => {});
        if (response.status !== 204) {
          if ([400, 404, 409, 410].includes(response.status)) throw invalidPairing();
          throw relayDown();
        }
        await transaction.updateTable("workspace_push_relay_pairings")
          .set({ activated_at: sql<Date>`clock_timestamp()` }).where("installation_id", "=", binding.installationId).execute();
      });
    } catch (error) {
      if (error instanceof DatabaseError && error.code === "23505") throw invalidPairing();
      throw error;
    }
  }

  destination(userId: string, reference: string) {
    return this.db.selectFrom("workspace_push_relay_destinations as destination")
      .innerJoin("channel_members as member", (join) => join.onRef("member.channel_id", "=", "destination.channel_id")
        .onRef("member.user_id", "=", "destination.user_id"))
      .innerJoin("messages as target", (join) => join.onRef("target.channel_id", "=", "destination.channel_id")
        .onRef("target.id", "=", "destination.message_id"))
      .where("destination.reference", "=", reference).where("destination.user_id", "=", userId)
      .where("destination.expires_at", ">", sql<Date>`clock_timestamp()`).where("target.deleted_at", "is", null)
      .select(["destination.channel_id", "destination.message_id"]).executeTakeFirst();
  }

  async deliver(instanceId: string, input: { registrationId: string; eventId: string; reference: string; expiresAt: string;
    kind?: "channel"; preview?: ChatNativePushPreview }, signal: AbortSignal): Promise<RelayOutcome> {
    const row = await this.db.selectFrom("workspace_push_relays").selectAll().where("instance_id", "=", instanceId)
      .where("state", "=", "connected").where("relay_origin", "=", this.relayOrigin ?? "")
      .where("workspace_origin", "=", this.workspaceOrigin).executeTakeFirst();
    if (!row) return "done";
    try {
      const response = await this.request(row, "POST", "/deliveries", input, signal);
      const { outcome } = await this.body(response);
      return outcome === "done" || outcome === "gone" ? outcome : "retry";
    } catch {
      return "retry";
    }
  }

  async maintain(signal: AbortSignal) {
    const relayOrigin = this.relayOrigin;
    if (!relayOrigin || signal.aborted || Date.now() < this.nextCleanup) return;
    this.nextCleanup = Date.now() + 5_000;
    await this.db.deleteFrom("workspace_push_relay_pairings").where("expires_at", "<=", sql<Date>`clock_timestamp()`).execute();
    await this.db.deleteFrom("workspace_push_relay_revocations").where("expires_at", "<=", sql<Date>`clock_timestamp()`).execute();
    await this.db.deleteFrom("native_push_subscriptions").where("relay_instance_id", "is not", null)
      .where("session_id", "in", this.db.selectFrom("session").select("id").where("expiresAt", "<=", sql<Date>`clock_timestamp()`)).execute();
    await this.db.transaction().execute(async (transaction) => {
      const row = await transaction.selectFrom("workspace_push_relays").selectAll()
        .where("relay_origin", "=", relayOrigin).where("workspace_origin", "=", this.workspaceOrigin)
        .where("retry_at", "<=", sql<Date>`clock_timestamp()`)
        .orderBy("retry_at").limit(1).forNoKeyUpdate().skipLocked().executeTakeFirst();
      if (!row) return;
      // Preserve the limited retry schedule even during a relay outage.
      await transaction.updateTable("workspace_push_relays").set({ retry_at: sql<Date>`clock_timestamp() + interval '30 seconds'` })
        .where("instance_id", "=", row.instance_id).execute();
      try {
        if (row.state !== "disconnecting") {
          await this.refreshEnrollment(transaction, row, row.state === "pending" ? "PUT" : "GET");
          return;
        }
        const response = await this.request(row, "DELETE", "", undefined, signal);
        await response.body?.cancel().catch(() => {});
        if (response.ok || response.status === 404) {
          await transaction.deleteFrom("workspace_push_relays").where("instance_id", "=", row.instance_id).execute();
        }
      } catch (error) {
        if (!(error instanceof RequestError)) throw error;
      }
    });
    await this.db.transaction().execute(async (transaction) => {
      const due = await transaction.selectFrom("workspace_push_relay_revocations as revocation")
        .innerJoin("workspace_push_relays as relay", "relay.instance_id", "revocation.instance_id")
        .where("revocation.retry_at", "<=", sql<Date>`clock_timestamp()`).where("relay.relay_origin", "=", relayOrigin)
        .where("relay.workspace_origin", "=", this.workspaceOrigin)
        .where("relay.state", "!=", "disconnecting").selectAll("relay").select("revocation.registration_id")
        .orderBy("revocation.retry_at").limit(1).forUpdate("revocation").skipLocked().executeTakeFirst();
      if (!due) return;
      await transaction.updateTable("workspace_push_relay_revocations")
        .set({ retry_at: sql<Date>`clock_timestamp() + interval '30 seconds'` })
        .where("registration_id", "=", due.registration_id).execute();
      let response: Response;
      try {
        response = await this.request(due, "DELETE", `/registrations/${due.registration_id}`, undefined, signal);
      } catch {
        return;
      }
      await response.body?.cancel().catch(() => {});
      if (response.ok || response.status === 404) {
        await transaction.deleteFrom("workspace_push_relay_revocations").where("registration_id", "=", due.registration_id).execute();
      }
    });
  }
}

function ticketDigest(ticket: string) {
  return createHash("sha256").update(ticket).digest();
}
