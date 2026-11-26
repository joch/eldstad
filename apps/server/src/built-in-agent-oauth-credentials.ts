import { symmetricDecrypt, symmetricEncrypt } from "better-auth/crypto";
import { McpOAuthReconnectError, refreshMcpOAuth, type McpOAuthState } from "./built-in-agent-oauth.js";
import type { BuiltInAgentOAuthBinding, ChatStore } from "./store.js";

export async function encryptMcpOAuth(secret: string, data: McpOAuthState) {
  return symmetricEncrypt({ key: secret, data: JSON.stringify(data) });
}

export async function decryptMcpOAuth(secret: string, encrypted: string): Promise<McpOAuthState> {
  return JSON.parse(await symmetricDecrypt({ key: secret, data: encrypted })) as McpOAuthState;
}

type Access = { signal: AbortSignal; authorize: () => Promise<void> };

export function mcpOAuthCredentials(store: ChatStore, secret: string, origin: string, binding: BuiltInAgentOAuthBinding, access: Access) {
  async function token(rejected?: string) {
    await access.authorize();
    const token = await store.withBuiltInAgentOAuth(binding, async (encrypted, reconnect) => {
      access.signal.throwIfAborted();
      if (!encrypted || reconnect) return { value: undefined };
      const data = await decryptMcpOAuth(secret, encrypted);
      const current = data.tokens?.access_token;
      if (current && current !== rejected && (data.expiresAt === undefined || data.expiresAt > Date.now())) {
        return { value: current };
      }
      try {
        // Use the checked, saved issuer. The transaction serializes rotating refresh tokens.
        const refreshed = await refreshMcpOAuth(binding.url, origin, data, {
          signal: access.signal, authorize: async () => { access.signal.throwIfAborted(); },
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
    await store.withBuiltInAgentOAuth(binding, async (encrypted, reconnect) => {
      const data = encrypted && !reconnect ? await decryptMcpOAuth(secret, encrypted) : undefined;
      return { value: undefined, ...(data?.tokens?.access_token === rejected && { reconnect: true as const }) };
    });
  }

  return { token, reject };
}
