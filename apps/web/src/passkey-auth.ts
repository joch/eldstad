import { ApiError } from "./api";

async function createPasskeyAuth() {
  const [{ createAuthClient }, { passkeyClient }] = await Promise.all([
    import("better-auth/client"), import("@better-auth/passkey/client"),
  ]);
  return createAuthClient({ plugins: [passkeyClient()] });
}

let passkeyAuth: ReturnType<typeof createPasskeyAuth> | undefined;

export function loadPasskeyAuth() {
  return passkeyAuth ??= createPasskeyAuth().catch((cause: unknown) => {
    passkeyAuth = undefined;
    throw cause;
  });
}

export function browserSupportsPasskeys() {
  return window.isSecureContext && typeof window.PublicKeyCredential === "function" && Boolean(navigator.credentials);
}

export function requirePasskeyResult<T>(result: { data: T | null; error: { status: number; code?: string } | null }, fallback: string): T {
  if (result.data !== null) return result.data;
  const { error } = result;
  const message = error?.code === "ERROR_AUTHENTICATOR_PREVIOUSLY_REGISTERED" ? "This passkey is already registered."
    : error?.code === "LAST_SIGN_IN_METHOD" ? "Add another sign-in method before removing this passkey."
    : error?.code === "SESSION_NOT_FRESH" ? "Sign out and sign in again to make this security change."
    : error?.status === 429 ? "Too many attempts. Wait a moment and try again."
    : fallback;
  throw new ApiError(error?.status ?? 500, message);
}
