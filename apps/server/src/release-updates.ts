import type { ReleaseUpdateStatus } from "@eldstad/protocol";
import { z } from "zod";

const registry = "https://ghcr.io/v2/joch/eldstad";
const pullTokenUrl = "https://ghcr.io/token?service=ghcr.io&scope=repository%3Ajoch%2Feldstad%3Apull";
const indexMediaTypes = "application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json";
const manifestMediaTypes = "application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json";
const maxResponseBytes = 128 * 1024;
const successCacheMs = 6 * 60 * 60 * 1_000;
const failureCacheMs = 5 * 60 * 1_000;

const digest = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const pullToken = z.object({ token: z.string().min(1).max(4_096).regex(/^[\w.~+/-]+=*$/) });
const releaseIndex = z.object({ manifests: z.array(z.object({
  digest, platform: z.object({ os: z.string(), architecture: z.string() }).optional(),
})) });
const imageManifest = z.object({ config: z.object({ digest }) });
const imageConfig = z.object({ config: z.object({ Labels: z.object({ "org.opencontainers.image.version": z.string() }) }) });

export function releaseVersion(value: string | undefined): string | null {
  return value && value.length <= 128 && /^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/.test(value) ? value : null;
}

function isNewer(latest: string, current: string): boolean {
  const currentParts = current.slice(1).split(".").map(BigInt);
  for (const [index, value] of latest.slice(1).split(".").map(BigInt).entries()) {
    if (value !== currentParts[index]) return value > currentParts[index];
  }
  return false;
}

async function readJson(response: Response): Promise<unknown> {
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error("The release registry did not return metadata.");
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxResponseBytes) throw new Error("Release metadata is too large.");
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks, size).toString("utf8"));
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

async function readStableVersion(request: typeof fetch): Promise<string | null> {
  const signal = AbortSignal.timeout(5_000);
  const { token } = pullToken.parse(await readJson(await request(pullTokenUrl, { signal, redirect: "error" })));
  const headers = { authorization: `Bearer ${token}` };
  const index = releaseIndex.parse(await readJson(await request(`${registry}/manifests/stable`, {
    headers: { ...headers, accept: indexMediaTypes }, signal, redirect: "error",
  })));
  const platform = index.manifests.find(({ platform }) => platform?.os === "linux" && platform.architecture === "amd64");
  if (!platform) return null;
  const manifest = imageManifest.parse(await readJson(await request(`${registry}/manifests/${platform.digest}`, {
    headers: { ...headers, accept: manifestMediaTypes }, signal, redirect: "error",
  })));
  let config = await request(`${registry}/blobs/${manifest.config.digest}`, { headers, signal, redirect: "manual" });
  if (config.status === 307) {
    const location = config.headers.get("location");
    await config.body?.cancel();
    if (!location) return null;
    const url = new URL(location);
    if (url.origin !== "https://pkg-containers.githubusercontent.com" || url.username || url.password) return null;
    // The CDN URL is signed by GHCR and does not need the registry bearer token.
    config = await request(url, { signal, redirect: "error" });
  }
  const { config: { Labels } } = imageConfig.parse(await readJson(config));
  return releaseVersion(Labels["org.opencontainers.image.version"]);
}

export function createReleaseUpdateCheck(currentVersion: string | null, request = fetch, now = Date.now) {
  let cached: { version: string | null; expiresAt: number } | undefined;
  let pending: Promise<string | null> | undefined;

  return async (): Promise<ReleaseUpdateStatus> => {
    if (!currentVersion) return { currentVersion: null, latestVersion: null, status: "unversioned" };
    const latestVersion = cached && cached.expiresAt > now() ? cached.version : await (pending ??= readStableVersion(request)
      .catch(() => null)
      .then((version) => {
        cached = { version, expiresAt: now() + (version ? successCacheMs : failureCacheMs) };
        pending = undefined;
        return version;
      }));
    if (!latestVersion) return { currentVersion, latestVersion: null, status: "unavailable" };
    return { currentVersion, latestVersion, status: isNewer(latestVersion, currentVersion) ? "available" : "current" };
  };
}
