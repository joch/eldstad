import { createHash, randomBytes, randomUUID } from "node:crypto";
import { hashPassword } from "better-auth/crypto";
import type { WorkspaceRole } from "@eldstad/protocol";
import { sql } from "kysely";
import type { CompanyOidcRecord, Database, PasswordResetSource } from "./database-schema.js";
import { RequestError, unavailable } from "./request-error.js";
import { signInMethodFlags, signInMethods, type SignInCapabilities, type SignInMethod, type SignInMethods } from "./sign-in-methods.js";
import { guestMembership, workspaceForRole } from "./store-access.js";

export type CompanyOidcInput = Pick<CompanyOidcRecord, "issuer" | "name" | "client_id"> & { client_secret?: string };
type CompanyOidcMember = { id: string; role: WorkspaceRole; linked: boolean; hasPassword: boolean; hasPasskey: boolean; hasGoogle: boolean };
type SignInState = { sign_in_methods: SignInMethod[]; providerId: string | null; name: string | null; tested: string | null; required: boolean | null };

export function digestSecret(secret: string): string {
  return createHash("sha256").update(secret).digest("hex");
}

async function lockPasswordResetAccount(database: Database, field: "person.id" | "person.email", value: string) {
  const credentials = database.selectFrom("user as person")
    .innerJoin("account as credential", (join) => join.onRef("credential.userId", "=", "person.id")
      .onRef("credential.accountId", "=", "person.id").on("credential.providerId", "=", "credential"))
    .select(["person.id as user_id", "credential.id as account_id"])
    .where("credential.password", "is not", null).where(field, "=", value);
  const member = await credentials.innerJoin("workspace_members as membership", "membership.user_id", "person.id")
    .innerJoin("workspaces as workspace", "workspace.id", "membership.workspace_id")
    .where("workspace.demo", "=", false).where("membership.revoked_at", "is", null)
    .forUpdate(["membership", "credential"]).executeTakeFirst();
  return member ?? await credentials.innerJoin("guest_channel_access as guest", "guest.user_id", "person.id")
    .innerJoin("channels as channel", "channel.id", "guest.channel_id")
    .innerJoin("workspaces as workspace", "workspace.id", "channel.workspace_id")
    .where("workspace.demo", "=", false).where("guest.revoked_at", "is", null).where("channel.visibility", "=", "private")
    .forUpdate(["guest", "credential"]).executeTakeFirst();
}

function canRequireCompanyOidc(member: CompanyOidcMember, members: CompanyOidcMember[], testedBy: string | null, passkeys: boolean): boolean {
  return member.role === "owner" && member.id !== testedBy && (member.hasPassword || (passkeys && member.hasPasskey))
    && members.some((person) => person.id === testedBy && person.role === "owner" && person.linked)
    && members.every((person) => person.id === member.id || person.linked);
}

function signInPolicy(state: SignInState | undefined, capabilities: SignInCapabilities) {
  return { allowed: signInMethodFlags(state?.sign_in_methods ?? signInMethods),
    available: { password: true, ...capabilities, companySso: Boolean(state?.tested) }, required: Boolean(state?.required) };
}

function memberCanSignIn(member: CompanyOidcMember, methods: SignInMethods): boolean {
  return (methods.password && member.hasPassword) || (methods.passkey && member.hasPasskey)
    || (methods.google && member.hasGoogle) || (methods.companySso && member.linked);
}

export function signInState(database: Database, workspaceId?: string) {
  let query = database.selectFrom("workspaces as workspace")
    .leftJoin("workspace_company_oidc as oidc", "oidc.workspace_id", "workspace.id")
    .select(["workspace.sign_in_methods", "oidc.id as providerId", "oidc.name", "oidc.tested_by as tested", "oidc.required"])
    .where("workspace.demo", "=", false);
  if (workspaceId) query = query.where("workspace.id", "=", workspaceId);
  return query.executeTakeFirst();
}

export async function workspaceSignInPolicy(database: Database, userId: string, capabilities: SignInCapabilities) {
  const workspace = await workspaceForRole(database, userId, "owner");
  return signInPolicy(await signInState(database, workspace.id), capabilities);
}

export async function updateWorkspaceSignInPolicy(database: Database, userId: string, allowed: SignInMethods, capabilities: SignInCapabilities) {
  return database.transaction().execute(async (transaction) => {
    const workspace = await workspaceForRole(transaction, userId, "owner", { lock: true });
    const state = await signInState(transaction, workspace.id);
    const { available, required } = signInPolicy(state, capabilities);
    if (required) throw new RequestError(409, "Make company sign-in optional before changing allowed methods.");
    const effective = { password: allowed.password, passkey: allowed.passkey && available.passkey,
      google: allowed.google && available.google, companySso: allowed.companySso && available.companySso };
    if (!signInMethods.some((method) => effective[method])) throw new RequestError(409, "Keep at least one available sign-in method enabled.");
    const members = await companyOidcMembers(transaction, workspace.id, state?.providerId ?? "");
    const blocked = members.filter((member) => !memberCanSignIn(member, effective)).length;
    if (blocked) throw new RequestError(409, `${blocked} ${blocked === 1 ? "member needs" : "members need"} an enabled sign-in method before you can save.`);
    await transaction.updateTable("workspaces").set({ sign_in_methods: signInMethods.filter((method) => allowed[method]) })
      .where("id", "=", workspace.id).execute();
    return { allowed, available, required };
  });
}

export async function publicSignInMethods(database: Database, capabilities: SignInCapabilities) {
  const state = await signInState(database);
  const { allowed, available, required } = signInPolicy(state, capabilities);
  return { passwordSignIn: required || allowed.password, passkeySignIn: available.passkey && (required || allowed.passkey),
    googleSignIn: available.google && allowed.google && !required, passwordSignup: allowed.password && !required,
    companySso: state?.name && available.companySso && allowed.companySso ? { name: state.name, required } : undefined };
}

export async function allowsSignInMethod(database: Database, method: SignInMethod): Promise<boolean> {
  const state = await signInState(database);
  if (state?.required) return method !== "google";
  return (state?.sign_in_methods ?? signInMethods).includes(method);
}

export async function isBrowserSessionAllowed(database: Database, userId: string, oidcId?: string | null, method?: SignInMethod): Promise<boolean> {
  const member = await database.selectFrom("workspace_members as member")
    .innerJoin("workspaces as workspace", "workspace.id", "member.workspace_id")
    .leftJoin("workspace_company_oidc as oidc", "oidc.workspace_id", "member.workspace_id")
    .select(["member.role", "workspace.sign_in_methods", "oidc.id", "oidc.required", "oidc.emergency_owner_id"])
    .where("member.user_id", "=", userId).where("member.revoked_at", "is", null).executeTakeFirst();
  if (!member) {
    const grant = await guestMembership(database, userId);
    if (!grant) return false;
    const state = await signInState(database, grant.workspace_id);
    if (!state || (oidcId && state.providerId !== oidcId) || (state.required && !oidcId)) return false;
    return !method || state.sign_in_methods.includes(method);
  }
  return memberBrowserSessionAllowed(member, userId, oidcId, method)
    && (!method || (member.required && !oidcId) || member.sign_in_methods.includes(method));
}

export function memberBrowserSessionAllowed(
  member: { id: string | null; required: boolean | null; role: string; emergency_owner_id: string | null },
  userId: string, oidcId?: string | null, method?: SignInMethod,
): boolean {
  if (oidcId && member.id !== oidcId) return false;
  if (!member.required || oidcId) return true;
  return method !== "google" && member.role === "owner" && member.emergency_owner_id === userId;
}

export function companyOidc(database: Database) {
  return database.selectFrom("workspace_company_oidc").selectAll().executeTakeFirst();
}

export async function ownerCompanyOidc(database: Database, userId: string) {
  const workspace = await workspaceForRole(database, userId, "owner");
  return database.selectFrom("workspace_company_oidc").selectAll().where("workspace_id", "=", workspace.id).executeTakeFirst();
}

function companyOidcMembers(database: Database, workspaceId: string, providerId: string) {
  const principals = database.selectFrom("workspace_members").select(["user_id", "role"])
    .where("workspace_id", "=", workspaceId).where("revoked_at", "is", null)
    .unionAll(database.selectFrom("guest_channel_access as guest").innerJoin("channels as channel", "channel.id", "guest.channel_id")
      .select(["guest.user_id", sql<WorkspaceRole>`'member'`.as("role")])
      .where("channel.workspace_id", "=", workspaceId).where("guest.revoked_at", "is", null));
  return database.selectFrom(principals.as("member")).innerJoin("user as person", "person.id", "member.user_id")
    .select(["person.id", "person.email", "person.name", "member.role"])
    .select(({ exists, selectFrom }) => {
      const accounts = selectFrom("account").select("id").whereRef("userId", "=", "person.id");
      return [exists(accounts.where("providerId", "=", providerId)).$castTo<boolean>().as("linked"),
        exists(accounts.where("providerId", "=", "credential").whereRef("accountId", "=", "person.id")
          .where("password", "is not", null)).$castTo<boolean>().as("hasPassword"),
        exists(accounts.where("providerId", "=", "google")).$castTo<boolean>().as("hasGoogle"),
        exists(selectFrom("passkey").select("id").whereRef("userId", "=", "person.id")).$castTo<boolean>().as("hasPasskey")];
    }).orderBy("person.name").execute();
}

export async function companyOidcSettings(database: Database, userId: string, passkeys: boolean) {
  return database.transaction().setIsolationLevel("repeatable read").execute(async (transaction) => {
    const workspace = await workspaceForRole(transaction, userId, "owner");
    const record = await transaction.selectFrom("workspace_company_oidc").selectAll()
      .where("workspace_id", "=", workspace.id).executeTakeFirst();
    const members = await companyOidcMembers(transaction, workspace.id, record?.id ?? "");
    const eligible = (member: CompanyOidcMember) => canRequireCompanyOidc(member, members, record?.tested_by ?? null, passkeys);
    return {
      ...(record && { provider: { name: record.name, issuer: record.issuer, clientId: record.client_id,
        hasClientSecret: Boolean(record.client_secret), tested: Boolean(record.tested_by), required: record.required,
        ...(record.emergency_owner_id && { emergencyOwnerId: record.emergency_owner_id }) } }),
      owners: members.filter(({ role }) => role === "owner")
        .map((member) => ({ id: member.id, email: member.email, name: member.name, eligibleForEmergency: eligible(member) })),
      unlinkedMembers: members.filter(({ linked }) => !linked).length,
      canRequire: members.some(eligible),
    };
  });
}

export async function saveCompanyOidc(database: Database, userId: string, input: CompanyOidcInput, revision: string | undefined, capabilities: SignInCapabilities): Promise<void> {
  await database.transaction().execute(async (transaction) => {
    const workspace = await workspaceForRole(transaction, userId, "owner", { lock: true });
    const previous = await transaction.selectFrom("workspace_company_oidc").selectAll().where("workspace_id", "=", workspace.id).executeTakeFirst();
    if (previous?.revision !== revision) throw new RequestError(409, "Company sign-in settings changed. Reload and try again.");
    const sameIdentity = previous?.issuer === input.issuer && previous.client_id === input.client_id;
    const changed = !sameIdentity || input.client_secret !== undefined;
    if (previous?.required && changed) throw new RequestError(409, "Make company sign-in optional before changing the connection.");
    const secret = input.client_secret ?? previous?.client_secret;
    if (!secret || (!sameIdentity && input.client_secret === undefined)) throw new RequestError(400, "Enter the connection’s client secret.");
    if (previous && !sameIdentity) await ensureCompanyOidcFallbacks(transaction, previous, capabilities);
    if (sameIdentity && changed) {
      const allowed = signInMethodFlags((await signInState(transaction, workspace.id))?.sign_in_methods ?? signInMethods);
      const owner = (await companyOidcMembers(transaction, workspace.id, previous.id)).find(({ id }) => id === userId);
      if (!((allowed.password && owner?.hasPassword) || (allowed.passkey && capabilities.passkey && owner?.hasPasskey))) {
        throw new RequestError(409, "Keep an enabled password or passkey for your account before rotating the company sign-in secret.");
      }
    }
    const providerId = sameIdentity ? previous.id : `oidc-${randomUUID()}`;
    const next = { ...input, client_secret: secret, id: providerId, revision: changed ? randomUUID() : previous!.revision,
      tested_by: changed ? null : previous!.tested_by, required: previous?.required ?? false,
      emergency_owner_id: changed ? null : previous!.emergency_owner_id };
    await transaction.insertInto("workspace_company_oidc").values({ ...next, workspace_id: workspace.id })
      .onConflict((conflict) => conflict.column("workspace_id").doUpdateSet(next)).execute();
    if (previous && !sameIdentity) await transaction.deleteFrom("session").where("oidcProviderId", "=", previous.id).execute();
  });
}

async function ensureCompanyOidcFallbacks(database: Database, provider: CompanyOidcRecord, capabilities: SignInCapabilities) {
  const allowed = signInMethodFlags((await signInState(database, provider.workspace_id))?.sign_in_methods ?? signInMethods);
  const fallback = { password: allowed.password, passkey: allowed.passkey && capabilities.passkey,
    google: allowed.google && capabilities.google, companySso: false };
  const members = await companyOidcMembers(database, provider.workspace_id, provider.id);
  if (members.some((member) => !memberCanSignIn(member, fallback))) {
    throw new RequestError(409, "Members who rely on this connection need another way to sign in before you remove it.");
  }
}

export async function removeCompanyOidc(database: Database, userId: string, capabilities: SignInCapabilities): Promise<void> {
  await database.transaction().execute(async (transaction) => {
    const workspace = await workspaceForRole(transaction, userId, "owner", { lock: true });
    const provider = await transaction.selectFrom("workspace_company_oidc").selectAll().where("workspace_id", "=", workspace.id).executeTakeFirst();
    if (!provider) return;
    if (provider.required) throw new RequestError(409, "Make company sign-in optional before removing the connection.");
    await ensureCompanyOidcFallbacks(transaction, provider, capabilities);
    await transaction.deleteFrom("session").where("oidcProviderId", "=", provider.id).execute();
    await transaction.deleteFrom("workspace_company_oidc").where("workspace_id", "=", workspace.id).execute();
  });
}

export async function setCompanyOidcRequired(database: Database, userId: string, required: boolean, passkeys: boolean, emergencyId?: string): Promise<void> {
  await database.transaction().execute(async (transaction) => {
    const workspace = await workspaceForRole(transaction, userId, "owner", { lock: true });
    const provider = await transaction.selectFrom("workspace_company_oidc").selectAll().where("workspace_id", "=", workspace.id).executeTakeFirst();
    if (!provider) throw new RequestError(409, "Configure and test company sign-in first.");
    if (required) {
      if (!(await signInState(transaction, workspace.id))?.sign_in_methods.includes("companySso")) {
        throw new RequestError(409, "Allow company sign-in before making it required.");
      }
      const members = await companyOidcMembers(transaction, workspace.id, provider.id);
      const emergency = members.find(({ id }) => id === emergencyId);
      if (!emergency || !canRequireCompanyOidc(emergency, members, provider.tested_by, passkeys)) {
        throw new RequestError(409, "Test the connection, have members connect their accounts, and select a separate emergency owner with a password or passkey.");
      }
      await transaction.deleteFrom("session").where("userId", "in", members.map(({ id }) => id))
        .where("userId", "!=", emergency.id).where((eb) => eb.or([
          eb("oidcProviderId", "is", null), eb("oidcProviderId", "!=", provider.id),
        ])).execute();
    }
    await transaction.updateTable("workspace_company_oidc").set({ required, emergency_owner_id: required ? emergencyId! : null })
      .where("workspace_id", "=", workspace.id).execute();
  });
}

export async function hasCompanyOidcAccount(database: Database, userId: string, providerId: string): Promise<boolean> {
  return Boolean(await database.selectFrom("account").select("id").where("userId", "=", userId)
    .where("providerId", "=", providerId).executeTakeFirst());
}

export async function findCompanyOidcUser(database: Database, providerId: string, subject: string): Promise<string | undefined> {
  const account = await database.selectFrom("account").select("userId").where("providerId", "=", providerId)
    .where("accountId", "=", subject).executeTakeFirst();
  return account?.userId;
}

export async function linkCompanyOidc(database: Database, userId: string, sessionId: string, provider: CompanyOidcRecord, identity: { email: string; subject: string }, test: boolean) {
  await database.transaction().execute(async (transaction) => {
    const workspace = await workspaceForRole(transaction, userId, test ? "owner" : "member", { lock: true });
    const latest = await transaction.selectFrom("workspace_company_oidc").selectAll().where("workspace_id", "=", workspace.id).executeTakeFirst();
    const allowed = (await signInState(transaction, workspace.id))?.sign_in_methods.includes("companySso");
    if (!latest || latest.revision !== provider.revision || (!test && (!latest.tested_by || !allowed))) throw unavailable();
    const session = await transaction.selectFrom("session").select("id").where("id", "=", sessionId).where("userId", "=", userId)
      .where("expiresAt", ">", sql<Date>`clock_timestamp()`).forShare().executeTakeFirst();
    if (!session) throw unavailable();
    const user = await transaction.selectFrom("user").select("email").where("id", "=", userId).executeTakeFirst();
    if (user?.email !== identity.email) throw new RequestError(403, "Choose the company account matching your Eldstad email.");
    const existing = await transaction.selectFrom("account").select(["userId", "accountId"]).where("providerId", "=", latest.id)
      .where((eb) => eb.or([eb("userId", "=", userId), eb("accountId", "=", identity.subject)])).execute();
    if (existing.some((account) => account.userId !== userId || account.accountId !== identity.subject)) {
      throw new RequestError(409, "This company identity is already connected to another account.");
    }
    if (!existing.length) await transaction.insertInto("account").values({ id: randomUUID(), providerId: latest.id,
      accountId: identity.subject, userId, password: null }).execute();
    if (test && !latest.required) await transaction.updateTable("workspace_company_oidc").set({ tested_by: userId })
      .where("workspace_id", "=", workspace.id).execute();
  });
}

export async function saveCompanyOidcState(database: Database, state: string, value: string): Promise<void> {
  await database.deleteFrom("verification").where("identifier", "like", "company-oidc:%")
    .where("expiresAt", "<=", sql<Date>`clock_timestamp()`).execute();
  await database.insertInto("verification").values({ id: randomUUID(), identifier: `company-oidc:${digestSecret(state)}`,
    value, expiresAt: sql<Date>`clock_timestamp() + interval '10 minutes'` }).execute();
}

export async function takeCompanyOidcState(database: Database, state: string): Promise<string | undefined> {
  const pending = await database.deleteFrom("verification").where("identifier", "=", `company-oidc:${digestSecret(state)}`)
    .where("expiresAt", ">", sql<Date>`clock_timestamp()`).returning("value").executeTakeFirst();
  return pending?.value;
}

export async function issuePasswordReset(database: Database, email: string, source: PasswordResetSource): Promise<string | undefined> {
  const token = randomBytes(32).toString("base64url");
  return database.transaction().execute(async (transaction) => {
    const account = await lockPasswordResetAccount(transaction, "person.email", email);
    if (!account) return;

    const reset = {
      secret_digest: digestSecret(token),
      issued_at: sql<Date>`clock_timestamp()`,
      expires_at: sql<Date>`clock_timestamp() + interval '30 minutes'`,
    };
    const issued = await transaction.insertInto("password_resets").values({ user_id: account.user_id, source, ...reset })
      .onConflict((conflict) => {
        const replace = conflict.columns(["user_id", "source"]).doUpdateSet(reset);
        return source === "email" ? replace.where("password_resets.issued_at", "<=", sql<Date>`clock_timestamp() - interval '2 minutes'`) : replace;
      }).returning("user_id").executeTakeFirst();
    return issued ? token : undefined;
  });
}

export async function cancelPasswordResetEmail(database: Database, token: string): Promise<void> {
  await database.deleteFrom("password_resets").where("source", "=", "email").where("secret_digest", "=", digestSecret(token)).execute();
}

export async function consumePasswordReset(database: Database, token: string, password: string): Promise<boolean> {
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return false;
  const digest = digestSecret(token);
  const reset = await database.selectFrom("password_resets").select("user_id").where("secret_digest", "=", digest)
    .where("expires_at", ">", sql<Date>`clock_timestamp()`).executeTakeFirst();
  if (!reset) return false;

  return database.transaction().execute(async (transaction) => {
    // Match the issuer's lock order and recheck after any wait for the lock before hashing.
    const account = await lockPasswordResetAccount(transaction, "person.id", reset.user_id);
    if (!account) return false;
    const consumed = await transaction.deleteFrom("password_resets").where("user_id", "=", reset.user_id)
      .where("secret_digest", "=", digest).where("expires_at", ">", sql<Date>`clock_timestamp()`)
      .returning("user_id").executeTakeFirst();
    if (!consumed) return false;

    const passwordHash = await hashPassword(password);
    await transaction.deleteFrom("password_resets").where("user_id", "=", reset.user_id).execute();
    await transaction.updateTable("account").set({ password: passwordHash, updatedAt: sql<Date>`clock_timestamp()` })
      .where("id", "=", account.account_id).execute();
    await transaction.deleteFrom("session").where("userId", "=", reset.user_id).execute();
    return true;
  });
}

export async function passwordTwoFactorStatus(database: Database, userId: string): Promise<{ available: boolean; enabled: boolean }> {
  const user = await database.selectFrom("user as person").select("twoFactorEnabled")
    .where("person.id", "=", userId)
    .where(({ exists, selectFrom }) => exists(selectFrom("account").select("id").where("userId", "=", userId)
      .where("providerId", "=", "credential").where("accountId", "=", userId).where("password", "is not", null)))
    .executeTakeFirst();
  return { available: Boolean(user), enabled: user?.twoFactorEnabled ?? false };
}

export async function readPasswordChallenge(database: Database, identifier: string): Promise<{ userId: string; passwordProof: string } | undefined> {
  const challenge = await database.selectFrom("verification as challenge")
    .innerJoin("user as person", "person.id", "challenge.value")
    .innerJoin("account as credential", "credential.userId", "person.id")
    .select(["person.id as userId", "challenge.passwordProof", "credential.password"])
    .where("challenge.identifier", "=", identifier).where("challenge.expiresAt", ">", sql<Date>`clock_timestamp()`)
    .where("person.twoFactorEnabled", "=", true).where("credential.providerId", "=", "credential")
    .whereRef("credential.accountId", "=", "person.id")
    .where(({ exists, selectFrom }) => exists(selectFrom("workspace_members").select("user_id")
      .whereRef("user_id", "=", "person.id").where("revoked_at", "is", null))).executeTakeFirst();
  if (challenge?.password && challenge.passwordProof === digestSecret(challenge.password)) {
    return { userId: challenge.userId, passwordProof: challenge.passwordProof };
  }
}

export async function confirmPasswordSession(database: Database, userId: string, token: string, proof: string, secondFactor = false): Promise<boolean> {
  return database.transaction().execute(async (transaction) => {
    // Password resets or 2FA changes can commit while a sign-in is in flight.
    const account = await transaction.selectFrom("account as credential").innerJoin("user as person", "person.id", "credential.userId")
      .select(["credential.password", "person.twoFactorEnabled"]).where("person.id", "=", userId)
      .where("credential.accountId", "=", userId).where("credential.providerId", "=", "credential")
      .forShare(["credential", "person"]).executeTakeFirst();
    const currentProof = account?.password && (secondFactor ? digestSecret(account.password) : account.password);
    if (currentProof !== proof || account?.twoFactorEnabled !== secondFactor) {
      await transaction.deleteFrom("session").where("userId", "=", userId).where("token", "=", token).execute();
      return false;
    }
    const session = await transaction.selectFrom("session").select("token")
      .where("userId", "=", userId).where("token", "=", token).executeTakeFirst();
    return Boolean(session);
  });
}

export async function listBrowserSessions(database: Database, userId: string, currentId: string) {
  const sessions = await database.selectFrom("session").select(["id", "userAgent", "createdAt", "expiresAt"])
    .where("userId", "=", userId).where("expiresAt", ">", sql<Date>`clock_timestamp()`)
    .orderBy(sql<boolean>`id = ${currentId}`, "desc").orderBy("createdAt", "desc").orderBy("id").execute();
  return sessions.map((session) => ({ ...session, current: session.id === currentId }));
}

export async function revokeBrowserSessions(database: Database, userId: string, currentId: string, targetId?: string): Promise<void> {
  const deletion = database.deleteFrom("session").where("userId", "=", userId).where("id", "!=", currentId)
    .where(({ exists, selectFrom }) => exists(selectFrom("session as current").select("current.id")
      .where("current.id", "=", currentId).where("current.userId", "=", userId)
      .where("current.expiresAt", ">", sql<Date>`clock_timestamp()`)));
  await (targetId === undefined ? deletion : deletion.where("id", "=", targetId)).execute();
}

export async function confirmPasskeySession(database: Database, userId: string, sessionId: string, credentialId: string): Promise<boolean> {
  return database.transaction().execute(async (transaction) => {
    const passkey = await transaction.selectFrom("passkey").select("id")
      .where("credentialID", "=", credentialId).where("userId", "=", userId).forShare().executeTakeFirst();
    if (!passkey) {
      await transaction.deleteFrom("session").where("id", "=", sessionId).where("userId", "=", userId).execute();
      return false;
    }
    return Boolean(await transaction.selectFrom("session").select("id").where("id", "=", sessionId)
      .where("userId", "=", userId).executeTakeFirst());
  });
}

export async function removeBrowserPasskey(database: Database, userId: string, id: string, googleEnabled: boolean): Promise<void> {
  await database.transaction().execute(async (transaction) => {
    const workspace = await workspaceForRole(transaction, userId, "member", { lock: true });
    const oidc = await transaction.selectFrom("workspace_company_oidc").select(["id", "required", "emergency_owner_id", "tested_by"])
      .where("workspace_id", "=", workspace.id).executeTakeFirst();
    const emergency = oidc?.required && oidc.emergency_owner_id === userId;
    const allowed = signInMethodFlags((await signInState(transaction, workspace.id))?.sign_in_methods ?? signInMethods);
    // Serialize removals for this account so parallel requests cannot remove its last sign-in method.
    await transaction.selectFrom("user").select("id").where("id", "=", userId).forUpdate().executeTakeFirstOrThrow();
    const keys = transaction.selectFrom("passkey").select("id").where("userId", "=", userId);
    if (!await keys.where("id", "=", id).executeTakeFirst()) throw new RequestError(404, "Passkey unavailable.");
    const fallback = await transaction.selectFrom("account").select("id").where("userId", "=", userId)
      .where(({ eb, or, and }) => or([
        ...(emergency || (!oidc?.required && allowed.password)
          ? [and([eb("providerId", "=", "credential"), eb("accountId", "=", userId), eb("password", "is not", null)])] : []),
        ...(!oidc?.required && allowed.google && googleEnabled ? [eb("providerId", "=", "google")] : []),
        ...(!emergency && allowed.companySso && oidc?.tested_by ? [eb("providerId", "=", oidc.id)] : []),
      ])).executeTakeFirst();
    if (!fallback && !await keys.where("id", "!=", id).executeTakeFirst()) {
      throw new RequestError(409, "Keep at least one way to sign in.");
    }
    await transaction.deleteFrom("passkey").where("id", "=", id).where("userId", "=", userId).execute();
  });
}
