import { createHash, randomBytes } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import type { NativeGoogleExchange, NativeGoogleResult, NativeGoogleStart } from "@eldstad/protocol";
import { RequestError } from "./request-error.js";

type Attempt = NativeGoogleStart & { userId?: string };
const nonce = () => randomBytes(32).toString("base64url");
const digest = (value: string) => createHash("sha256").update(value).digest("base64url");
export const googleNonce = { type: "string", pattern: "^[A-Za-z0-9_-]{43}$" };
const browserPath = "/api/auth/google/browser";
const invalid = () => new RequestError(400, "Google sign-in expired or was interrupted. Try again.");

// Keep Better Auth's signed OAuth state cookie in WKWebView. The external browser
// only authorizes Google. Defer membership changes and session issuance until
// the originating page redeems the callback with its S256 verifier.
export function nativeGoogle(app: FastifyInstance, pool: Pool, origin: string,
  finish: (request: FastifyRequest, reply: FastifyReply, callback: string, userId?: string) => Promise<NativeGoogleResult>) {
  const secure = origin.startsWith("https:");
  const cookie = (secure ? "__Host-" : "") + "eldstad_google";
  const cookieOptions = "; Path=/; HttpOnly; SameSite=Lax" + (secure ? "; Secure" : "");

  // Shared between replicas. Each step consumes its predecessor atomically.
  function key(step: string, value: string) {
    return "native-google:" + digest(JSON.stringify([origin, step, value]));
  }
  async function save(id: string, value: object, seconds: number) {
    await pool.query(`insert into verification (id, identifier, value, "expiresAt")
      values ($1, $1, $2, now() + $3 * interval '1 second')`, [id, JSON.stringify(value), seconds]);
  }
  async function take<T>(id: string): Promise<T | undefined> {
    const { rows } = await pool.query('delete from verification where id = $1 and "expiresAt" > now() returning value', [id]);
    return rows.length ? JSON.parse(rows[0].value) : undefined;
  }

  app.get(browserPath, async (request, reply) => {
    reply.header("Referrer-Policy", "no-referrer");
    const ticket = new URL(request.url, origin).searchParams.get("ticket");
    const launch = ticket && await take<{ url: string; native: Attempt }>(key("launch", ticket));
    if (!launch) throw invalid();
    const browser = nonce();
    const state = new URL(launch.url).searchParams.get("state");
    if (!state) throw invalid();
    await save(key("browser", browser + ":" + state), launch.native, 300);
    reply.header("Set-Cookie", cookie + "=" + browser + "; Max-Age=300" + cookieOptions);
    return reply.redirect(launch.url);
  });

  app.post<{ Body: NativeGoogleExchange }>("/api/auth/google/exchange", {
    bodyLimit: 512,
    schema: { body: { type: "object", required: ["code", "verifier"], additionalProperties: false,
      properties: { code: googleNonce, verifier: googleNonce } } },
  }, async (request, reply) => {
    const { code, verifier } = request.body;
    const flow = await take<{ callback: string; userId?: string }>(key("exchange", code + ":" + digest(verifier)));
    if (!flow) throw invalid();
    return finish(request, reply, flow.callback, flow.userId);
  });

  return {
    async start(url: string, native: NativeGoogleStart, userId?: string) {
      const ticket = nonce();
      await save(key("launch", ticket), { url, native: { ...native, userId } }, 60);
      return { url: origin + browserPath + "?ticket=" + ticket };
    },
    async callback(request: FastifyRequest, reply: FastifyReply) {
      const browser = request.headers.cookie?.split(/;\s*/).find(pair => pair.startsWith(cookie + "="))?.slice(cookie.length + 1);
      const params = new URL(request.url, origin).searchParams;
      const state = params.get("state");
      if (!browser || !state || params.getAll("state").length !== 1) return false;
      const native = await take<Attempt>(key("browser", browser + ":" + state));
      if (!native) return false;
      reply.header("Set-Cookie", cookie + "=; Max-Age=0" + cookieOptions);
      const result = new URL("cloud.eldstad.app://google/callback");
      result.searchParams.set("state", native.state);
      if (params.has("error") || !params.get("code")) {
        result.searchParams.set("error", params.get("error") === "access_denied" ? "cancelled" : "failed");
      } else {
        const code = nonce();
        await save(key("exchange", code + ":" + native.challenge), { callback: request.url, userId: native.userId }, 60);
        result.searchParams.set("code", code);
      }
      reply.redirect(result.href);
      return true;
    },
  };
}
