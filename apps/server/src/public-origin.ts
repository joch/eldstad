const loopback = new Set(["localhost", "127.0.0.1", "[::1]"]);
const conversationPath = /^\/(?:activity\/?|(?:channels|threads|messages|shared|handoffs)\/[\da-f-]+(?:\/threads\/[\da-f-]+)?\/?)?$/i;
const agentConnectionPath = "/mcp/connect";

export function isLoopback(hostname: string): boolean {
  return loopback.has(hostname);
}

export function readPublicOrigin(value: string | undefined): URL {
  const base = URL.parse(value ?? "");
  if (!base || !["http:", "https:"].includes(base.protocol) || base.href !== `${base.origin}/`) {
    throw new Error("BETTER_AUTH_URL must be an HTTP or HTTPS origin.");
  }
  if (!isLoopback(base.hostname) && base.protocol !== "https:") {
    throw new Error("A public BETTER_AUTH_URL must use HTTPS.");
  }
  return base;
}

export function chatReturnDestination(path: string | undefined, origin: string): URL {
  const url = path?.startsWith("/") && URL.parse(path, origin);
  return url && url.origin === origin && (conversationPath.test(url.pathname) || url.pathname === agentConnectionPath) && !url.hash
    ? url : new URL("/", origin);
}
