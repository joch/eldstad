import { createCipheriv, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes } from "node:crypto";
import type { ChatNativePushPreview } from "@eldstad/protocol";

export type NativePushPreviewContent = { key: string; title: string; body: string };

const previewInfo = {
  direct: Buffer.from("eldstad-notification-preview-v1", "utf8"),
  relay: Buffer.from("eldstad-notification-preview-v2", "utf8"),
};

export function validNativePushPreviewKey(key: string): boolean {
  const raw = Buffer.from(key, "base64url");
  return raw.length === 32 && raw.toString("base64url") === key;
}

export function encryptNativePushPreview({ key, title, body }: NativePushPreviewContent, destination: string, reference: string,
  transport: "direct" | "relay" = "direct"): ChatNativePushPreview | undefined {
  try {
    const recipient = createPublicKey({ format: "jwk", key: { kty: "OKP", crv: "X25519", x: key } });
    const { publicKey, privateKey } = generateKeyPairSync("x25519");
    const ephemeralKey = publicKey.export({ format: "jwk" }).x;
    if (!ephemeralKey) return;

    const shared = diffieHellman({ publicKey: recipient, privateKey });
    const secret = Buffer.from(hkdfSync("sha256", shared, Buffer.alloc(0), previewInfo[transport], 32));
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", secret, nonce);
    cipher.setAAD(Buffer.from(`${destination}\n${reference}`, "utf8"));
    const box = Buffer.concat([nonce, cipher.update(JSON.stringify({ title, body }), "utf8"), cipher.final(), cipher.getAuthTag()]);
    return { ephemeralKey, box: box.toString("base64url") };
  } catch {
    // A bad key or transient cryptographic failure still leaves the generic alert usable.
  }
}
