import { randomBytes, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { maxWorkspaceInviteDays, maxWorkspaceInviteJoins, type WorkspaceInvite, type WorkspaceInviteLink, type WorkspaceSignupMode } from "@eldstad/protocol";
import { sql } from "kysely";
import type { Database } from "./database-schema.js";
import { RequestError } from "./request-error.js";
import { admitsSignupEmail } from "./signup-domains.js";
import { workspaceForRole } from "./store-access.js";
import { announceWorkspaceJoin, joinAnnouncementChannels } from "./store-join-announcements.js";
import { digestSecret, signInState } from "./store-sign-in.js";

export type WorkspaceAccount = { name: string; email: string; passwordHash: string };
export type ExternalWorkspaceAccount = { name: string; email: string; providerId: string; subject: string; revision?: string };
export type WorkspaceIdentity = WorkspaceAccount | ExternalWorkspaceAccount;

type InviteRecord = { id: string; email: string; created_at: Date; expires_at: Date };
type InviteLinkRecord = { id: string; created_at: Date; expires_at: Date; max_joins: number; join_count: number; revoked_at: Date | null };

export const workspaceInvitePattern = /^eld_inv_[A-Za-z0-9_-]{43}$/;
const workspaceInviteLinkPattern = /^eld_link_[A-Za-z0-9_-]{43}$/;
const workspaceSignupVerificationPattern = /^eld_verify_[A-Za-z0-9_-]{43}$/;

export const guestInvitePattern = /^eld_guest_[A-Za-z0-9_-]{43}$/;
export const guestVerificationPattern = /^eld_guest_verify_[A-Za-z0-9_-]{43}$/;

const WORKSPACE_SIGNUP_ISSUANCE_LIMIT = 100;
const workspaceSmtpInviteLimit = 20;
const recipientSmtpInviteLimit = 3;

export function workspaceInviteOf(row: InviteRecord): WorkspaceInvite {
  return { id: row.id, email: row.email, createdAt: row.created_at.toISOString(), expiresAt: row.expires_at.toISOString() };
}

export function invitationUnavailable(): RequestError {
  return new RequestError(404, "This invitation is unavailable or has expired.");
}

async function activeWorkspaceInvite(database: Database, token: string, email?: string) {
  if (!workspaceInvitePattern.test(token)) return undefined;
  const query = database.selectFrom("workspace_invites as invite")
    .innerJoin("workspaces as workspace", "workspace.id", "invite.workspace_id")
    .select(["invite.id", "invite.workspace_id"])
    .where("workspace.demo", "=", false)
    .where("invite.secret_digest", "=", digestSecret(token))
    .where("invite.expires_at", ">", sql<Date>`clock_timestamp()`);
  return (email === undefined ? query : query.where("invite.email", "=", email)).executeTakeFirst();
}

export function activeGuestInvites(database: Database) {
  return database.selectFrom("channel_guest_invites as invite")
    .where("invite.secret_digest", "is not", null).where("invite.revoked_at", "is", null)
    .where("invite.expires_at", ">", sql<Date>`clock_timestamp()`);
}

export function activeGuestInvitation(database: Database, token: string, verified = false) {
  let query = activeGuestInvites(database)
    .innerJoin("channels as channel", "channel.id", "invite.channel_id")
    .innerJoin("workspaces as workspace", "workspace.id", "channel.workspace_id")
    .select(["invite.id", "invite.email", "channel.id as channelId", "channel.name", "channel.workspace_id", "channel.event_sequence"])
    .where("channel.visibility", "=", "private").where("channel.archived_at", "is", null).where("workspace.community_mode", "=", false);
  if (verified) query = query.where("invite.verification_expires_at", ">", sql<Date>`clock_timestamp()`);
  return query.where(verified ? "invite.verification_digest" : "invite.secret_digest", "=", digestSecret(token)).executeTakeFirst();
}

function workspaceInviteLinkOf(row: InviteLinkRecord): WorkspaceInviteLink {
  return { id: row.id, createdAt: row.created_at.toISOString(), expiresAt: row.expires_at.toISOString(),
    maxJoins: row.max_joins, joinCount: row.join_count, revokedAt: row.revoked_at?.toISOString() ?? null };
}

async function activeWorkspaceInviteLink(database: Database, token: string) {
  if (!workspaceInviteLinkPattern.test(token)) return undefined;
  return database.selectFrom("workspace_invite_links as link")
    .innerJoin("workspaces as workspace", "workspace.id", "link.workspace_id")
    .select(["link.id", "link.workspace_id"]).where("workspace.demo", "=", false)
    .where("workspace.default_channel_id", "is not", null).where("link.secret_digest", "=", digestSecret(token))
    .where("link.revoked_at", "is", null).where("link.expires_at", ">", sql<Date>`clock_timestamp()`)
    .whereRef("link.join_count", "<", "link.max_joins").executeTakeFirst();
}

async function redeemWorkspaceInviteLink(database: Database, workspaceId: string, linkId: string) {
  return database.updateTable("workspace_invite_links").set({ join_count: sql<number>`join_count + 1` })
    .where("workspace_id", "=", workspaceId).where("id", "=", linkId)
    .where("revoked_at", "is", null).where("expires_at", ">", sql<Date>`clock_timestamp()`)
    .whereRef("join_count", "<", "max_joins").returning("id").executeTakeFirst();
}

function signupUnavailable(): RequestError {
  return new RequestError(404, "This verification link is unavailable or has expired.");
}

export class SignupDomainError extends RequestError {
  constructor() {
    super(403, "Use an email address from an approved domain, or ask for an email invitation.");
  }
}

async function selfSignupWorkspace(database: Database, token?: string, lock = false) {
  const link = token === undefined ? undefined : await activeWorkspaceInviteLink(database, token);
  if (token !== undefined && !link) return undefined;
  const eligible = database.selectFrom("workspaces").select(["id", "name", "signup_mode", "signup_domains"])
    .where("demo", "=", false).where("default_channel_id", "is not", null);
  const query = link ? eligible.where("id", "=", link.workspace_id) : eligible.where("signup_mode", "!=", "invite");
  const workspace = await (lock ? query.forUpdate() : query).executeTakeFirst();
  // Invite links can expire or be exhausted while waiting on the workspace lock.
  if (!workspace || (lock && token !== undefined && !await activeWorkspaceInviteLink(database, token))) return undefined;
  return { workspace, link };
}

async function activeWorkspaceSignupVerification(database: Database, token: string) {
  if (!workspaceSignupVerificationPattern.test(token)) return undefined;
  const verification = await database.selectFrom("workspace_signup_verifications as verification")
    .innerJoin("workspaces as workspace", "workspace.id", "verification.workspace_id")
    .leftJoin("workspace_invite_links as link", (join) => join
      .onRef("link.workspace_id", "=", "verification.workspace_id").onRef("link.id", "=", "verification.invite_link_id"))
    .select(["verification.workspace_id", "verification.email", "verification.invite_link_id", "workspace.signup_mode", "workspace.signup_domains"])
    .where("verification.secret_digest", "=", digestSecret(token)).where("verification.expires_at", ">", sql<Date>`clock_timestamp()`)
    .where("workspace.demo", "=", false).where("workspace.default_channel_id", "is not", null)
    .where((eb) => eb.or([
      eb.and([eb("verification.invite_link_id", "is", null), eb("workspace.signup_mode", "!=", "invite")]),
      eb.and([eb("link.revoked_at", "is", null), eb("link.expires_at", ">", sql<Date>`clock_timestamp()`),
        eb("link.join_count", "<", eb.ref("link.max_joins"))]),
    ])).executeTakeFirst();
  return verification && admitsSignupEmail(verification.signup_mode, verification.signup_domains, verification.email) ? verification : undefined;
}

export async function setupWorkspace(database: Database, input: WorkspaceAccount & { workspaceName: string }): Promise<void> {
  await database.transaction().execute(async (transaction) => {
    const installation = await transaction.selectFrom("installation").select("id").forUpdate().executeTakeFirstOrThrow();
    if (await transaction.selectFrom("workspaces").select("id").executeTakeFirst()) {
      throw new RequestError(409, "This installation already has a workspace.");
    }
    const ownerId = await createWorkspaceAccount(transaction, input);
    if (!ownerId) throw new RequestError(409, "An account already exists for this email.");
    const workspace = await transaction.insertInto("workspaces")
      .values({ installation_id: installation.id, slug: "eldstad", name: input.workspaceName })
      .returning("id").executeTakeFirstOrThrow();
    const channel = await transaction.insertInto("channels")
      .values({ workspace_id: workspace.id, name: "general" })
      .returning("id").executeTakeFirstOrThrow();
    await transaction.updateTable("workspaces").set({ default_channel_id: channel.id }).where("id", "=", workspace.id).executeTakeFirst();
    await transaction.insertInto("workspace_members").values({ workspace_id: workspace.id, user_id: ownerId, role: "owner" }).execute();
    await transaction.insertInto("channel_members").values({ channel_id: channel.id, user_id: ownerId, role: "owner" }).execute();
  });
}

export async function canAcceptWorkspaceInvite(database: Database, token: string, email: string): Promise<boolean> {
  return Boolean(await activeWorkspaceInvite(database, token, email.toLowerCase()));
}

export async function hasOpenWorkspaceSignup(database: Database): Promise<boolean> {
  return Boolean(await selfSignupWorkspace(database));
}

export async function requireWorkspaceSignupEmail(database: Database, email: string, token?: string): Promise<void> {
  const signup = await selfSignupWorkspace(database, token);
  if (!signup) throw token === undefined ? new RequestError(404, "This workspace requires an invitation.") : invitationUnavailable();
  const { signup_mode, signup_domains } = signup.workspace;
  if (!admitsSignupEmail(signup_mode, signup_domains, email)) throw new SignupDomainError();
}

export async function canUseWorkspaceInviteLink(database: Database, token: string): Promise<boolean> {
  return Boolean(await activeWorkspaceInviteLink(database, token));
}

export async function communityInviteWorkspace(database: Database, token: string): Promise<string | undefined> {
  const invite = workspaceInvitePattern.test(token) ? await activeWorkspaceInvite(database, token)
    : workspaceSignupVerificationPattern.test(token) ? await activeWorkspaceSignupVerification(database, token)
    : await activeWorkspaceInviteLink(database, token);
  return invite?.workspace_id;
}

export async function canJoinWithExternalIdentity(database: Database, token?: string): Promise<boolean> {
  if (token === undefined) return hasOpenWorkspaceSignup(database);
  if (guestInvitePattern.test(token)) return Boolean(await activeGuestInvitation(database, token));
  if (workspaceInvitePattern.test(token)) return Boolean(await activeWorkspaceInvite(database, token));
  return canUseWorkspaceInviteLink(database, token);
}

export async function hasGoogleAccount(database: Database, userId: string): Promise<boolean> {
  return Boolean(await database.selectFrom("account").select("id").where("userId", "=", userId)
    .where("providerId", "=", "google").executeTakeFirst());
}

export async function previewExternalSignup(database: Database, input: ExternalWorkspaceAccount) {
  const signup = await selfSignupWorkspace(database);
  if (!signup) throw invitationUnavailable();
  const { workspace } = signup;
  if (!admitsSignupEmail(workspace.signup_mode, workspace.signup_domains, input.email)) throw new SignupDomainError();
  await ensureSignupMethod(database, workspace.id, input);
  const existing = await database.selectFrom("user").select("id").where("email", "=", input.email).executeTakeFirst();
  if (existing) throw invitationUnavailable();
  return { id: workspace.id, name: workspace.name };
}

export async function joinWorkspaceWithExternalIdentity(database: Database, input: ExternalWorkspaceAccount, token?: string, expectedWorkspaceId?: string): Promise<string> {
  return database.transaction().execute(async (transaction) => {
    const signup = await selfSignupWorkspace(transaction, token, true);
    if (!signup || (expectedWorkspaceId && signup.workspace.id !== expectedWorkspaceId)) throw invitationUnavailable();
    const { workspace, link } = signup;
    if (!admitsSignupEmail(workspace.signup_mode, workspace.signup_domains, input.email)) throw new SignupDomainError();
    await ensureSignupMethod(transaction, workspace.id, input);

    const userId = await createWorkspaceMemberAccount(transaction, workspace.id, input, true);
    if (!userId) throw invitationUnavailable();
    if (link && !await redeemWorkspaceInviteLink(transaction, workspace.id, link.id)) throw invitationUnavailable();
    return userId;
  });
}

export async function ensureSignupMethod(database: Database, workspaceId: string, external?: ExternalWorkspaceAccount): Promise<void> {
  const oidc = await database.selectFrom("workspace_company_oidc").select(["required", "revision", "id", "tested_by"])
    .where("workspace_id", "=", workspaceId).executeTakeFirst();
  const method = external?.revision ? "companySso" : external ? "google" : "password";
  const allowed = (await signInState(database, workspaceId))?.sign_in_methods.includes(method);
  if (external?.revision) {
    if (!allowed || !oidc || oidc.id !== external.providerId || oidc.revision !== external.revision || !oidc.tested_by) throw invitationUnavailable();
  } else if (oidc?.required) throw new RequestError(403, "This workspace requires company sign-in.");
  else if (!allowed) throw new RequestError(403, "This sign-in method is disabled for the workspace.");
}

export async function issueWorkspaceSignupVerification(database: Database, email: string, inviteToken?: string): Promise<string | undefined> {
  const address = email.toLowerCase();
  return database.transaction().execute(async (transaction) => {
    const signup = await selfSignupWorkspace(transaction, inviteToken, true);
    if (!signup) return undefined;
    const { workspace, link } = signup;
    if (!admitsSignupEmail(workspace.signup_mode, workspace.signup_domains, address)) return undefined;
    const companyOidc = await transaction.selectFrom("workspace_company_oidc").select("required")
      .where("workspace_id", "=", workspace.id).executeTakeFirst();
    if (companyOidc?.required || !(await signInState(transaction, workspace.id))?.sign_in_methods.includes("password")) return undefined;
    const existingAccount = await transaction.selectFrom("user").select("id").where("email", "=", address).executeTakeFirst();
    if (existingAccount) return undefined;

    const cooldown = sql<Date>`clock_timestamp() - interval '5 minutes'`;
    const recentlyIssued = transaction.selectFrom("workspace_signup_verifications").select("email")
      .where("workspace_id", "=", workspace.id).where("issued_at", ">", cooldown);
    if (await recentlyIssued.where("email", "=", address).executeTakeFirst()
      || await recentlyIssued.offset(WORKSPACE_SIGNUP_ISSUANCE_LIMIT - 1).limit(1).executeTakeFirst()) return undefined;

    await transaction.deleteFrom("workspace_signup_verifications").where("workspace_id", "=", workspace.id)
      .where("expires_at", "<=", sql<Date>`clock_timestamp()`).execute();
    const token = `eld_verify_${randomBytes(32).toString("base64url")}`;
    const challenge = { invite_link_id: link ? link.id : null, secret_digest: digestSecret(token),
      issued_at: sql<Date>`clock_timestamp()`, expires_at: sql<Date>`clock_timestamp() + interval '30 minutes'` };
    await transaction.insertInto("workspace_signup_verifications")
      .values({ workspace_id: workspace.id, email: address, ...challenge })
      .onConflict((conflict) => conflict.columns(["workspace_id", "email"]).doUpdateSet(challenge)).execute();
    return token;
  });
}

export async function cancelWorkspaceSignupVerification(database: Database, token: string): Promise<void> {
  if (!workspaceSignupVerificationPattern.test(token)) return;
  // Keep the issuance timestamp so a failed delivery still counts toward the rate limits.
  await database.updateTable("workspace_signup_verifications").set({ secret_digest: null })
    .where("secret_digest", "=", digestSecret(token)).execute();
}

export async function canFinishWorkspaceSignup(database: Database, token: string): Promise<boolean> {
  return Boolean(await activeWorkspaceSignupVerification(database, token));
}

export async function finishWorkspaceSignup(database: Database, input: { token: string; name: string; passwordHash: string }): Promise<{ email: string }> {
  return database.transaction().execute(async (transaction) => {
    const matchingVerification = await activeWorkspaceSignupVerification(transaction, input.token);
    if (!matchingVerification) throw signupUnavailable();
    // All workspace membership, joining policy, and invite-link mutations acquire this lock first.
    const workspace = await transaction.selectFrom("workspaces").select("id")
      .where("id", "=", matchingVerification.workspace_id).where("demo", "=", false).forUpdate().executeTakeFirst();
    if (!workspace) throw signupUnavailable();
    await ensureSignupMethod(transaction, workspace.id);
    const verification = await activeWorkspaceSignupVerification(transaction, input.token);
    if (!verification) throw signupUnavailable();

    const userId = await createWorkspaceMemberAccount(transaction, workspace.id, { ...input, email: verification.email }, true);
    if (!userId) throw signupUnavailable();
    if (verification.invite_link_id && !await redeemWorkspaceInviteLink(transaction, workspace.id, verification.invite_link_id)) {
      throw signupUnavailable();
    }
    const consumed = await transaction.updateTable("workspace_signup_verifications").set({ secret_digest: null })
      .where("workspace_id", "=", workspace.id).where("secret_digest", "=", digestSecret(input.token))
      .where("expires_at", ">", sql<Date>`clock_timestamp()`).returning("email").executeTakeFirst();
    if (!consumed) throw signupUnavailable();
    return { email: consumed.email };
  });
}

export async function acceptWorkspaceInvite(database: Database, input: WorkspaceIdentity & { token: string }): Promise<string> {
  const email = input.email.toLowerCase();
  if (!workspaceInvitePattern.test(input.token)) throw invitationUnavailable();
  return database.transaction().execute(async (transaction) => {
    const matchingInvite = await activeWorkspaceInvite(transaction, input.token, email);
    if (!matchingInvite) throw invitationUnavailable();
    const workspace = await transaction.selectFrom("workspaces").select(["id", "default_channel_id"])
      .where("id", "=", matchingInvite.workspace_id).where("demo", "=", false).forUpdate().executeTakeFirst();
    if (!workspace?.default_channel_id) throw invitationUnavailable();
    const external = "providerId" in input ? input : undefined;
    await ensureSignupMethod(transaction, workspace.id, external);
    const invite = await activeWorkspaceInvite(transaction, input.token, email);
    if (!invite) throw invitationUnavailable();

    const userId = await createWorkspaceMemberAccount(transaction, workspace.id, input, Boolean(external));
    if (!userId) throw invitationUnavailable();
    const redeemed = await transaction.updateTable("workspace_invites")
      .set({ secret_digest: null, accepted_at: sql<Date>`clock_timestamp()`, accepted_by: userId })
      .where("id", "=", invite.id).where("expires_at", ">", sql<Date>`clock_timestamp()`)
      .returning("id").executeTakeFirst();
    if (!redeemed) throw invitationUnavailable();
    return userId;
  });
}

async function createWorkspaceMemberAccount(database: Database, workspaceId: string, input: WorkspaceIdentity, emailVerified = false): Promise<string | undefined> {
  // Callers must acquire the workspace lock before this acquires channel locks.
  const channels = await database.selectFrom("channels").select("id")
    .where("workspace_id", "=", workspaceId).where("visibility", "=", "workspace").orderBy("id").forUpdate().execute();
  const userId = await createWorkspaceAccount(database, input, emailVerified);
  if (!userId) return undefined;
  await database.insertInto("workspace_members").values({ workspace_id: workspaceId, user_id: userId, role: "member" }).execute();
  if (channels.length) {
    await database.insertInto("channel_members").values(channels.map(({ id }) => ({ channel_id: id, user_id: userId }))).execute();
  }
  await announceWorkspaceJoin(database, workspaceId, userId, input.name);
  return userId;
}

export async function createWorkspaceAccount(database: Database, input: WorkspaceIdentity, emailVerified = false): Promise<string | undefined> {
  const id = randomUUID();
  const row = await database.insertInto("user").values({ id, name: input.name, email: input.email.toLowerCase(), emailVerified })
    .onConflict((conflict) => conflict.column("email").doNothing()).returning("id").executeTakeFirst();
  if (!row) return undefined;
  // The provider identity, workspace membership, and invite redemption commit together.
  const identity = "providerId" in input
    ? { providerId: input.providerId, accountId: input.subject, password: null }
    : { providerId: "credential", accountId: id, password: input.passwordHash };
  const account = await database.insertInto("account").values({ id: randomUUID(), userId: id, ...identity })
    .onConflict((conflict) => conflict.columns(["providerId", "accountId"]).doNothing()).returning("id").executeTakeFirst();
  if (!account) throw invitationUnavailable();
  return id;
}

export async function createWorkspaceInvite(database: Database, userId: string, email: string, reserveSmtp: boolean) {
  const normalizedEmail = email.toLowerCase();
  return database.transaction().execute(async (transaction) => {
    const { id: workspaceId } = await workspaceForRole(transaction, userId, "admin", { lock: true });
    const existingUser = await transaction.selectFrom("user").select("id").where("email", "=", normalizedEmail).executeTakeFirst();
    if (existingUser) throw new RequestError(409, "An account already exists for this email.");
    const openInvite = await transaction.selectFrom("workspace_invites").select("id")
      .where("workspace_id", "=", workspaceId).where("email", "=", normalizedEmail).where("secret_digest", "is not", null)
      .where("expires_at", ">", sql<Date>`clock_timestamp()`).executeTakeFirst();
    if (openInvite) throw new RequestError(409, "There is already a pending invitation for this email.");
    let smtpReserved = false;
    if (reserveSmtp) {
      // Invitation creation already holds the workspace lock, so concurrent requests share these limits.
      const attempts = await transaction.selectFrom("workspace_invites").select("email")
        .where("workspace_id", "=", workspaceId)
        .where("smtp_attempted_at", ">", sql<Date>`clock_timestamp() - interval '24 hours'`)
        .limit(workspaceSmtpInviteLimit).execute();
      smtpReserved = attempts.length < workspaceSmtpInviteLimit
        && attempts.filter((attempt) => attempt.email === normalizedEmail).length < recipientSmtpInviteLimit;
    }
    const token = `eld_inv_${randomBytes(32).toString("base64url")}`;
    const invite = await transaction.insertInto("workspace_invites").values({
      workspace_id: workspaceId, email: normalizedEmail, secret_digest: digestSecret(token), created_by: userId,
      ...(smtpReserved && { smtp_attempted_at: sql<Date>`clock_timestamp()` }),
    }).returning(["id", "email", "created_at", "expires_at"]).executeTakeFirstOrThrow();
    return { invite: workspaceInviteOf(invite), token, workspaceId, smtpReserved };
  });
}

export async function cancelWorkspaceInvite(database: Database, userId: string, inviteId: string): Promise<void> {
  await database.transaction().execute(async (transaction) => {
    const { id: workspaceId } = await workspaceForRole(transaction, userId, "admin", { lock: true });
    const invite = await transaction.updateTable("workspace_invites")
      .set({ secret_digest: null, cancelled_at: sql<Date>`coalesce(cancelled_at, clock_timestamp())` })
      .where("workspace_id", "=", workspaceId).where("id", "=", inviteId).where("accepted_at", "is", null)
      .returning("id").executeTakeFirst();
    if (!invite) throw invitationUnavailable();
  });
}

export async function getWorkspaceJoining(database: Database, userId: string) {
  return database.transaction().setIsolationLevel("repeatable read").execute(async (transaction) => {
    const workspace = await workspaceForRole(transaction, userId, "admin");
    const links = await transaction.selectFrom("workspace_invite_links")
      .select(["id", "created_at", "expires_at", "max_joins", "join_count", "revoked_at"])
      .where("workspace_id", "=", workspace.id).orderBy("created_at", "desc").orderBy("id").execute();
    const channels = await joinAnnouncementChannels(transaction, workspace.id).orderBy("channel.name").orderBy("channel.id").execute();
    return { mode: workspace.signup_mode, canChangeMode: workspace.role === "owner", links: links.map(workspaceInviteLinkOf),
      joinAnnouncements: { channelId: workspace.join_announcement_channel_id, channels },
      ...(workspace.signup_domains.length > 0 && { allowedDomains: workspace.signup_domains }) };
  });
}

export async function updateWorkspaceJoining(database: Database, userId: string, mode: WorkspaceSignupMode, allowedDomains?: string[]): Promise<void> {
  await database.transaction().execute(async (transaction) => {
    const workspace = await workspaceForRole(transaction, userId, "owner", { lock: true });
    const domains = allowedDomains ?? workspace.signup_domains;
    if (mode === "domains" && domains.length === 0) throw new RequestError(400, "Enter at least one approved email domain.");
    if (workspace.signup_mode === mode && isDeepStrictEqual(workspace.signup_domains, domains)) return;
    await transaction.updateTable("workspaces").set({ signup_mode: mode, signup_domains: domains }).where("id", "=", workspace.id).execute();
    if (mode === "invite") {
      // Turning off open sign-up also invalidates any unused open sign-up verification links.
      await transaction.updateTable("workspace_signup_verifications").set({ secret_digest: null })
        .where("workspace_id", "=", workspace.id).where("invite_link_id", "is", null).execute();
    }
  });
}

export async function createWorkspaceInviteLink(database: Database, userId: string, { expiresInDays, maxJoins }: { expiresInDays: number; maxJoins: number }):
  Promise<{ link: WorkspaceInviteLink; token: string }> {
  if (!Number.isInteger(expiresInDays) || expiresInDays < 1 || expiresInDays > maxWorkspaceInviteDays
    || !Number.isInteger(maxJoins) || maxJoins < 1 || maxJoins > maxWorkspaceInviteJoins) {
    throw new RequestError(400, "Enter valid limits for the invite link.");
  }
  return database.transaction().execute(async (transaction) => {
    const { id: workspaceId } = await workspaceForRole(transaction, userId, "admin", { lock: true });
    const token = `eld_link_${randomBytes(32).toString("base64url")}`;
    const link = await transaction.insertInto("workspace_invite_links").values({
      workspace_id: workspaceId, secret_digest: digestSecret(token), created_by: userId,
      expires_at: sql<Date>`clock_timestamp() + ${expiresInDays} * interval '24 hours'`, max_joins: maxJoins,
    }).returning(["id", "created_at", "expires_at", "max_joins", "join_count", "revoked_at"]).executeTakeFirstOrThrow();
    return { link: workspaceInviteLinkOf(link), token };
  });
}

export async function revokeWorkspaceInviteLink(database: Database, userId: string, linkId: string): Promise<void> {
  await database.transaction().execute(async (transaction) => {
    const { id: workspaceId } = await workspaceForRole(transaction, userId, "admin", { lock: true });
    const link = await transaction.updateTable("workspace_invite_links")
      .set({ secret_digest: null, revoked_at: sql<Date>`coalesce(revoked_at, clock_timestamp())` })
      .where("workspace_id", "=", workspaceId).where("id", "=", linkId).returning("id").executeTakeFirst();
    if (!link) throw invitationUnavailable();
  });
}
