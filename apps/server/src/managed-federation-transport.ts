import { timingSafeEqual } from "node:crypto";
import type { FastifyRequest } from "fastify";
import type { Pool } from "pg";
import { isLoopback } from "./public-origin.js";

export const federationUuid = { type: "string", format: "uuid" } as const;
const installationHeader = "x-eldstad-installation";
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const secretPattern = /^[A-Za-z0-9_-]{43}$/;
const maxResponseBytes = 4_000_000;

export interface FederationPeerIdentity {
  id: string;
  origin: string;
}

export interface FederationEndpoint extends FederationPeerIdentity {
  secret: string;
}

export class ManagedFederationError extends Error {
  constructor(readonly status: number, message: string, readonly code?: string) {
    super(message);
  }
}

export function requireFederationPeerOrigin(approved: string, configured: string): void {
  if (approved !== configured) {
    throw new ManagedFederationError(503, "The configured peer origin differs from the approved share.", "federation_peer_mismatch");
  }
}

export function readFederationTrust(input: string | undefined, localOrigin: string): FederationEndpoint[] {
  if (!input?.trim()) return [];
  try {
    const entries: unknown = JSON.parse(input);
    if (!Array.isArray(entries)) throw new Error();
    const peers: FederationEndpoint[] = [];
    for (const entry of entries) {
      if (typeof entry?.origin !== "string" || typeof entry.installationId !== "string" || typeof entry.secret !== "string") {
        throw new Error();
      }
      const { origin, protocol, hostname } = new URL(entry.origin);
      if (origin !== entry.origin || origin === localOrigin || !uuid.test(entry.installationId) || !secretPattern.test(entry.secret)
          || (protocol !== "https:" && !(protocol === "http:" && isLoopback(hostname) && isLoopback(new URL(localOrigin).hostname)))) {
        throw new Error();
      }
      const id = entry.installationId.toLowerCase();
      if (peers.some((peer) => peer.id === id || peer.origin === origin || peer.secret === entry.secret)) throw new Error();
      peers.push({ id, origin, secret: entry.secret });
    }
    return peers;
  } catch {
    throw new Error("ELDSTAD_FEDERATION_TRUST must be a JSON array of unique peer origins, installation IDs, and 32-byte base64url secrets.");
  }
}

export class ManagedFederationTransport {
  constructor(private readonly pool: Pool, readonly peers: readonly FederationEndpoint[]) {}

  endpoint(id: string) {
    return this.peers.find((peer) => peer.id === id);
  }

  authenticate(request: FastifyRequest): FederationEndpoint {
    const sender = request.headers[installationHeader];
    const peer = typeof sender === "string" && this.endpoint(sender.toLowerCase());
    const credential = /^Bearer ([A-Za-z0-9_-]{43})$/i.exec(request.headers.authorization ?? "")?.[1];
    if (!peer || !credential || !timingSafeEqual(Buffer.from(peer.secret), Buffer.from(credential))) {
      throw new ManagedFederationError(404, "Resource unavailable.");
    }
    return peer;
  }

  async request(approved: FederationPeerIdentity, path: string, body: unknown): Promise<unknown> {
    const peer = this.endpoint(approved.id);
    if (!peer) throw new ManagedFederationError(503, "The peer connection is unavailable.");
    requireFederationPeerOrigin(approved.origin, peer.origin);
    const { rows: [local] } = await this.pool.query<{ id: string }>("select id from installation");
    if (!local || local.id === peer.id) throw new ManagedFederationError(503, "The peer connection is unavailable.");
    try {
      const response = await fetch(new URL(path, peer.origin), {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(3_000),
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${peer.secret}`,
          [installationHeader]: local.id,
        },
        body: JSON.stringify(body),
      });
      if (response.status === 204) return undefined;
      const reader = response.body?.getReader();
      if (!reader) throw new Error("Empty response");
      const chunks: Uint8Array[] = [];
      let size = 0;
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          size += value.byteLength;
          if (size > maxResponseBytes) throw new Error("Response is too large");
          chunks.push(value);
        }
      } finally {
        await reader.cancel().catch(() => {});
      }
      const data: unknown = JSON.parse(Buffer.concat(chunks, size).toString("utf8"));
      if (!response.ok) {
        const code = data && typeof data === "object" && "code" in data && typeof data.code === "string" ? data.code : undefined;
        throw new ManagedFederationError(response.status, "The peer rejected the request.", code);
      }
      return data;
    } catch (error) {
      if (error instanceof ManagedFederationError) throw error;
      throw new ManagedFederationError(503, "The peer connection is unavailable.");
    }
  }
}
