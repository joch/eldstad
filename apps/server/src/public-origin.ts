const loopback = new Set(["localhost", "127.0.0.1", "[::1]"]);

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
