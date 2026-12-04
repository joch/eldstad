import { createHash, randomBytes } from "node:crypto";
import { betterAuth, type BetterAuthOptions } from "better-auth";
import { getMigrations } from "better-auth/db/migration";
import type { Pool } from "pg";
import { RelayError } from "./push-relay-service-store.js";

const invitations = "eldstad_push_relay.dashboard_invitations";
const digest = (code: string) => createHash("sha256").update(code).digest();

export async function initializeHostedDashboard(pool: Pool, origin: string, sessionSecret: string, operatorUserId?: string) {
  const config = {
    appName: "Eldstad Dashboard",
    baseURL: origin,
    secret: sessionSecret,
    database: pool,
    trustedOrigins: [origin],
    emailAndPassword: { enabled: true, minPasswordLength: 12, maxPasswordLength: 128 },
    user: { modelName: "dash_user" },
    account: { modelName: "dash_account" },
    verification: { modelName: "dash_verification" },
    session: { modelName: "dash_session", expiresIn: 7 * 86400 },
    advanced: { cookiePrefix: "eldstad_dash", useSecureCookies: origin.startsWith("https:") },
  } satisfies BetterAuthOptions;

  const client = await pool.connect();
  try {
    await client.query("select pg_advisory_lock(45081, 3)");
    try {
      await client.query(`create table if not exists ${invitations} (
        email text primary key,
        code_hash bytea not null check (octet_length(code_hash) = 32),
        expires_at timestamptz not null
      )`);
      await (await getMigrations(config)).runMigrations();
    } finally {
      await client.query("select pg_advisory_unlock(45081, 3)");
    }
  } finally {
    client.release();
  }

  const auth = betterAuth(config);
  const authAttempts = new Map<string, number>();
  let minute = 0;
  let totalAttempts = 0;

  function limitAuth(email: string) {
    const now = Math.floor(Date.now() / 60_000);
    if (now !== minute) {
      minute = now;
      authAttempts.clear();
      totalAttempts = 0;
    }
    const attempts = authAttempts.get(email) ?? 0;
    if (totalAttempts >= 60 || attempts >= 8) throw new RelayError(429, "Try signing in again in a minute.");
    authAttempts.set(email, attempts + 1);
    totalAttempts += 1;
  }

  async function invite(email: string) {
    const inviteCode = randomBytes(32).toString("base64url");
    await pool.query(`delete from ${invitations} where expires_at <= now()`);
    const { rows } = await pool.query<{ expiresAt: Date }>(`
      insert into ${invitations} (email, code_hash, expires_at) values ($1, $2, now() + interval '1 day')
      on conflict (email) do update set code_hash = excluded.code_hash, expires_at = excluded.expires_at
      returning expires_at as "expiresAt"
    `, [email, digest(inviteCode)]);
    return { inviteCode, expiresAt: rows[0]!.expiresAt.toISOString() };
  }

  async function signUp(email: string, password: string, inviteCode: string, headers: Headers) {
    limitAuth(email);
    const codeHash = digest(inviteCode);
    const { rows } = await pool.query<{ expires_at: Date }>(`delete from ${invitations}
      where email = $1 and code_hash = $2 and expires_at > clock_timestamp() returning expires_at`, [email, codeHash]);
    const invitation = rows[0];
    if (!invitation) throw new RelayError(403, "This invitation is invalid or has expired.");
    let response: Response;
    try {
      response = await auth.api.signUpEmail({ body: { email, password, name: email }, headers, asResponse: true });
      if (response.status >= 500) throw new RelayError(503, "Could not create the account. Try again shortly.");
    } catch (error) {
      // Restore an unexpired invitation after a transient failure without overwriting a reissued one.
      await pool.query(`insert into ${invitations} (email, code_hash, expires_at)
        select $1, $2, $3::timestamptz where $3::timestamptz > clock_timestamp() on conflict (email) do nothing`,
      [email, codeHash, invitation.expires_at]);
      throw error;
    }
    if (response.ok) return response;
    await response.body?.cancel();
    throw new RelayError(409, "Could not create the account. If you already have one, sign in.");
  }

  return { origin, auth, invite, signUp, limitAuth, operatorUserId };
}

export type HostedDashboard = Awaited<ReturnType<typeof initializeHostedDashboard>>;
