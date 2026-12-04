import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import { createApplePushTransport, readApplePushConfig } from "./apns.js";
import { initializeHostedDashboard } from "./hosted-dashboard-auth.js";
import { createPushRelayService, decodePushRelaySecret } from "./push-relay-service.js";
import { PushRelayStore } from "./push-relay-service-store.js";

async function loadSecret(file: string | undefined, variable: string): Promise<Buffer> {
  if (!file) throw new Error(`${variable} is required.`);
  try {
    return decodePushRelaySecret(await readFile(file, "utf8"));
  } catch {
    throw new Error(`${variable} must name a readable file containing one base64url-encoded 32-byte secret.`);
  }
}

async function main() {
  const env = process.env;
  const connectionString = env.ELDSTAD_PUSH_RELAY_DATABASE_URL;
  if (!connectionString) throw new Error("ELDSTAD_PUSH_RELAY_DATABASE_URL is required.");
  const port = Number(env.PORT ?? 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error("PORT must be a valid TCP port.");
  const apns = readApplePushConfig(env);
  if (!apns) throw new Error("Production APNs configuration is required for the push relay.");
  const [storageKey, operatorSecret] = await Promise.all([
    loadSecret(env.ELDSTAD_PUSH_RELAY_STORAGE_KEY_FILE, "ELDSTAD_PUSH_RELAY_STORAGE_KEY_FILE"),
    loadSecret(env.ELDSTAD_PUSH_RELAY_OPERATOR_SECRET_FILE, "ELDSTAD_PUSH_RELAY_OPERATOR_SECRET_FILE"),
  ]);
  if (storageKey.equals(operatorSecret)) throw new Error("The storage key and operator secret must be different.");
  const dashboardSecret = env.ELDSTAD_DASH_SESSION_SECRET_FILE
    ? await loadSecret(env.ELDSTAD_DASH_SESSION_SECRET_FILE, "ELDSTAD_DASH_SESSION_SECRET_FILE") : undefined;
  const dashboardOperatorUserId = env.ELDSTAD_DASH_OPERATOR_USER_ID?.trim() || undefined;
  if (dashboardOperatorUserId && !dashboardSecret) {
    throw new Error("Dashboard sessions must be configured before assigning a dashboard operator.");
  }
  if (dashboardSecret?.equals(storageKey) || dashboardSecret?.equals(operatorSecret)) {
    throw new Error("The dashboard session secret must be separate from the relay secrets.");
  }
  const pool = new Pool({ connectionString, connectionTimeoutMillis: 3000, statement_timeout: 5000 });
  const failure = () => console.error("Push relay operation failed.");
  pool.on("error", failure);
  const store = new PushRelayStore(pool, storageKey);
  const apnsTransport = createApplePushTransport(apns, failure);
  let app: ReturnType<typeof createPushRelayService>;
  try {
    await store.initialize();
    const dashboard = dashboardSecret
      ? await initializeHostedDashboard(pool, "https://dash.eldstad.cloud", dashboardSecret.toString("base64url"), dashboardOperatorUserId)
      : undefined;
    app = createPushRelayService(store, apnsTransport.send, operatorSecret, failure, dashboard);
    await store.prune();
    await app.listen({ host: env.HOST ?? "127.0.0.1", port });
  } catch {
    apnsTransport.close();
    await pool.end();
    throw new Error("Could not initialize the push relay database or listener.");
  }
  console.log(`Push relay listening on port ${port}.`);
  const cleanup = setInterval(() => { void store.prune().catch(failure); }, 60_000);
  let closing = false;
  const stop = async () => {
    clearInterval(cleanup);
    try { await app.close(); }
    finally {
      apnsTransport.close();
      await pool.end();
    }
  };
  const requestShutdown = () => {
    if (closing) return;
    closing = true;
    void stop().catch(() => { failure(); process.exitCode = 1; });
  };
  process.once("SIGINT", requestShutdown);
  process.once("SIGTERM", requestShutdown);
}

void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "The push relay could not start.");
  process.exitCode = 1;
});
