import { createPrivateKey, sign, type KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";
import { connect, sensitiveHeaders, type ClientHttp2Session } from "node:http2";
import type { PushOutcome } from "./store-push.js";

const endpoint = "https://api.push.apple.com";
const deviceTokenPattern = /^(?:[0-9a-f]{2}){16,128}$/;
const tokenRefreshMs = 50 * 60 * 1000;

export type ApplePushConfig = { teamId: string; keyId: string; privateKey: KeyObject };
export type NativePushTransport = (token: string, payload: string, id: string, signal: AbortSignal, expiresAt?: number) => Promise<PushOutcome>;

export function readApplePushConfig(env: NodeJS.ProcessEnv): ApplePushConfig | undefined {
  const teamId = env.ELDSTAD_APNS_TEAM_ID?.trim();
  const keyId = env.ELDSTAD_APNS_KEY_ID?.trim();
  const keyFile = env.ELDSTAD_APNS_KEY_FILE?.trim();
  if (!teamId && !keyId && !keyFile) return undefined;
  if (!teamId || !keyId || !keyFile) {
    throw new Error("Set all three ELDSTAD_APNS_TEAM_ID, ELDSTAD_APNS_KEY_ID, and ELDSTAD_APNS_KEY_FILE settings.");
  }
  if (!/^[A-Z0-9]{10}$/.test(teamId) || !/^[A-Z0-9]{10}$/.test(keyId)) {
    throw new Error("Use the 10-character Apple Team ID and APNs Key ID.");
  }
  try {
    const privateKey = createPrivateKey(readFileSync(keyFile));
    if (privateKey.asymmetricKeyType === "ec" && privateKey.asymmetricKeyDetails?.namedCurve === "prime256v1") {
      return { teamId, keyId, privateKey };
    }
  } catch {
    // Keep details about the mounted file and key out of startup logs.
  }
  throw new Error("ELDSTAD_APNS_KEY_FILE must point to a readable APNs P-256 private key.");
}

export function createApplePushTransport(config: ApplePushConfig, onFailure: () => void,
  openSession = () => connect(endpoint), now = Date.now): { send: NativePushTransport; close: () => void } {
  let connection: ClientHttp2Session | undefined;
  let providerToken: { value: string; refreshAt: number } | undefined;

  function authorization(time: number) {
    if (!providerToken || time >= providerToken.refreshAt) {
      const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
      const header = encode({ alg: "ES256", kid: config.keyId });
      const claims = encode({ iss: config.teamId, iat: Math.floor(time / 1000) });
      const signed = `${header}.${claims}`;
      const signature = sign("sha256", Buffer.from(signed), { key: config.privateKey, dsaEncoding: "ieee-p1363" });
      providerToken = { value: `bearer ${signed}.${signature.toString("base64url")}`, refreshAt: time + tokenRefreshMs };
    }
    return providerToken.value;
  }

  function session() {
    if (connection && !connection.closed && !connection.destroyed) return connection;
    const next = openSession();
    next.on("error", () => next.destroy());
    next.on("goaway", () => next.close());
    connection = next;
    return next;
  }

  const send: NativePushTransport = async (token, payload, id, signal, expiresAt) => {
    if (!deviceTokenPattern.test(token)) return "done";
    signal.throwIfAborted();
    const time = now();
    const expires = Math.floor(Math.min(time + 60_000, expiresAt ?? Infinity) / 1000);
    if (expires <= Math.floor(time / 1000)) return "done";
    const headers = {
      ":method": "POST", ":path": `/3/device/${token}`,
      authorization: authorization(time), "content-type": "application/json",
      "apns-topic": "cloud.eldstad.app", "apns-push-type": "alert", "apns-priority": "10",
      "apns-expiration": String(expires), "apns-id": id,
      [sensitiveHeaders]: ["authorization", ":path"],
    };
    const status = await new Promise<number>((resolve, reject) => {
      let responseStatus = 0;
      const stream = session().request(headers, { signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]) });
      stream.once("response", (response) => { responseStatus = Number(response[":status"]); });
      stream.once("end", () => resolve(responseStatus));
      stream.once("error", reject);
      stream.once("close", () => reject(new Error("The APNs connection closed before returning a response.")));
      stream.resume();
      stream.end(payload);
    });
    if (status === 200) return "done";
    if (status === 410) return "gone";
    if (status === 403 || status >= 500) onFailure();
    if (status === 0 || status === 403 || status === 429 || status >= 500) return "retry";
    return "done";
  };

  return { send, close: () => connection?.destroy() };
}
