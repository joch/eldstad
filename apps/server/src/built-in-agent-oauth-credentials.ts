import { symmetricDecrypt, symmetricEncrypt } from "better-auth/crypto";
import { McpOAuthReconnectError, refreshMcpOAuth, type McpOAuthCallbackPath, type McpOAuthState } from "./built-in-agent-oauth.js";
import type { BuiltInAgentOAuthBinding, ChatStore } from "./store.js";

export async function encryptMcpOAuth(secret: string, data: McpOAuthState) {
  return symmetricEncrypt({ key: secret, data: JSON.stringify(data) });
}

export async function decryptMcpOAuth(secret: string, encrypted: string): Promise<McpOAuthState> {
  return JSON.parse(await symmetricDecrypt({ key: secret, data: encrypted })) as McpOAuthState;
}

type Access = { signal: AbortSignal; authorize: () => Promise<void> };
type Change<T> = (encrypted: string | null, reconnect: boolean) => Promise<{ value: T; secret?: string; reconnect?: true }>;
type WithCredential = <T>(change: Change<T>) => Promise<T>;

export function mcpOAuthCredentials(store: ChatStore, secret: string, origin: string, binding: BuiltInAgentOAuthBinding, access: Access) {
  return boundMcpOAuthCredentials((change) => store.withBuiltInAgentOAuth(binding, change), secret, origin, binding.url, access);
}

export function boundMcpOAuthCredentials(withCredential: WithCredential, secret: string, origin: string, url: string,
  access: Access, callbackPath?: McpOAuthCallbackPath) {
  async function token(rejected?: string) {
    await access.authorize();
    const token = await withCredential(async (encrypted, reconnect) => {
      access.signal.throwIfAborted();
      if (!encrypted || reconnect) return { value: undefined };
      const data = await decryptMcpOAuth(secret, encrypted);
      const current = data.tokens?.access_token;
      if (current && current !== rejected && (data.expiresAt === undefined || data.expiresAt > Date.now())) {
        return { value: current };
      }
      try {
        // Use the checked, saved issuer. The transaction serializes rotating refresh tokens.
        const refreshed = await refreshMcpOAuth(url, origin, data, {
          callbackPath, signal: access.signal, authorize: async () => { access.signal.throwIfAborted(); },
        });
        return { value: refreshed.tokens?.access_token, secret: await encryptMcpOAuth(secret, refreshed) };
      } catch (error) {
        if (error instanceof McpOAuthReconnectError) return { value: undefined, reconnect: true as const };
        throw error;
      }
    });
    await access.authorize();
    if (!token) throw new McpOAuthReconnectError();
    return token;
  }

  async function reject(rejected: string) {
    await withCredential(async (encrypted, reconnect) => {
      const data = encrypted && !reconnect ? await decryptMcpOAuth(secret, encrypted) : undefined;
      return { value: undefined, ...(data?.tokens?.access_token === rejected && { reconnect: true as const }) };
    });
  }

  return { token, reject };
}
