import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";

const sha256 = (value) => createHash("sha256").update(value).digest();
const b64 = (bytes) => bytes.toString("base64url");

// Compact CBOR for the small integers, strings, and maps used by a none attestation.
function cborHead(majorType, size) {
  assert.ok(size >= 0 && size <= 255);
  return size < 24 ? Buffer.from([majorType | size]) : Buffer.from([majorType | 24, size]);
}

function cbor(value) {
  if (typeof value === "number") return value < 0 ? cborHead(0x20, -1 - value) : cborHead(0, value);
  if (value instanceof Map) return Buffer.concat([cborHead(0xa0, value.size), ...Array.from(value).flatMap(([key, item]) => [cbor(key), cbor(item)])]);
  const bytes = Buffer.from(value);
  return Buffer.concat([cborHead(typeof value === "string" ? 0x60 : 0x40, bytes.length), bytes]);
}

export function virtualPasskey() {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const { x, y } = publicKey.export({ format: "jwk" });
  const coseKey = cbor(new Map([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(x, "base64url")], [-3, Buffer.from(y, "base64url")]]));
  const credentialId = randomBytes(24);
  const id = b64(credentialId);
  let userHandle;
  let counter = 0;

  function authData(rpId, flags) {
    const count = Buffer.alloc(4);
    count.writeUInt32BE(counter);
    return Buffer.concat([sha256(rpId), Buffer.from([flags]), count]);
  }

  function clientData(type, challenge, origin) {
    return Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }));
  }

  return {
    id,
    register(options, origin) {
      userHandle = options.user.id;
      const credentialLength = Buffer.alloc(2);
      credentialLength.writeUInt16BE(credentialId.length);
      const attested = Buffer.concat([authData(options.rp.id, 0x45), Buffer.alloc(16), credentialLength, credentialId, coseKey]);
      const attestation = cbor(new Map([["fmt", "none"], ["attStmt", new Map()], ["authData", attested]]));
      return {
        id, rawId: id, type: "public-key", authenticatorAttachment: "platform", clientExtensionResults: {},
        response: {
          clientDataJSON: b64(clientData("webauthn.create", options.challenge, origin)),
          attestationObject: b64(attestation), transports: ["internal"],
        },
      };
    },
    authenticate(options, origin, { userVerified = true } = {}) {
      counter += 1;
      const data = authData(options.rpId, userVerified ? 0x05 : 0x01);
      const client = clientData("webauthn.get", options.challenge, origin);
      const signature = sign("sha256", Buffer.concat([data, sha256(client)]), privateKey);
      return {
        id, rawId: id, type: "public-key", authenticatorAttachment: "platform", clientExtensionResults: {},
        response: { clientDataJSON: b64(client), authenticatorData: b64(data), signature: b64(signature), userHandle },
      };
    },
  };
}
