import { readPublicOrigin } from "./public-origin.js";
import { connect, RequestError } from "./store.js";

async function main(): Promise<void> {
  const [argument, ...rest] = process.argv.slice(2);
  const email = argument?.trim().toLowerCase();
  if (!email || rest.length || email.length > 254) {
    throw new Error("Usage: node apps/server/dist/reset-password.js EMAIL");
  }
  const { DATABASE_URL, BETTER_AUTH_URL } = process.env;
  if (!DATABASE_URL) throw new Error("DATABASE_URL is required.");
  const origin = readPublicOrigin(BETTER_AUTH_URL).origin;
  const { store } = connect(DATABASE_URL);
  let token: string;
  try {
    const issued = await store.issuePasswordReset(email, "operator");
    if (!issued) throw new RequestError(404, "No active password account found for that email.");
    token = issued;
  } catch (error) {
    if (error instanceof RequestError) throw error;
    throw new Error("Could not create a password reset link. Check the database connection and run the current Eldstad server to apply migrations.");
  } finally {
    await store.close();
  }
  process.stdout.write(`${origin}/reset-password#${token}\n`);
}

void main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : "Could not create a password reset link."}\n`);
  process.exitCode = 1;
});
