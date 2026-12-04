import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";
import type { PasskeyAssertion, PasskeyAttestation, PasskeyCreation, PasskeyRequest } from "@open-workspace/core/accounts";

/*
 * A software authenticator for tests: it answers a passkey's ceremonies the way a phone or a security key does, with a
 * P-256 or Ed25519 key it makes itself, so that the server's verification is tested end to end without a device.
 * Browsers refuse a passkey at an IP address, where the browser tests run, so this is also how the passkey's way
 * through HTTP is tested. Nothing in the server imports it.
 */

function cbor(value: unknown): Buffer {
  const head = (major: number, length: number) => {
    if (length < 24) return Buffer.from([(major << 5) | length]);
    if (length < 256) return Buffer.from([(major << 5) | 24, length]);
    if (length < 65536) { const out = Buffer.alloc(3); out[0] = (major << 5) | 25; out.writeUInt16BE(length, 1); return out; }
    const out = Buffer.alloc(5); out[0] = (major << 5) | 26; out.writeUInt32BE(length, 1); return out;
  };
  if (typeof value === "number") return value >= 0 ? head(0, value) : head(1, -1 - value);
  if (typeof value === "string") { const text = Buffer.from(value, "utf8"); return Buffer.concat([head(3, text.length), text]); }
  if (Buffer.isBuffer(value)) return Buffer.concat([head(2, value.length), value]);
  if (Array.isArray(value)) return Buffer.concat([head(4, value.length), ...value.map(cbor)]);
  if (value instanceof Map) return Buffer.concat([head(5, value.size), ...[...value].flatMap(([key, item]) => [cbor(key), cbor(item)])]);
  throw new Error("Not encodable here.");
}

const sha256 = (value: Buffer | string) => createHash("sha256").update(value).digest();

export interface SoftwareAuthenticator {
  /** Answers `navigator.credentials.create` for these options, as from `origin`. */
  create(options: PasskeyCreation, origin: string, more?: { format?: string; verified?: boolean }): PasskeyAttestation;
  /** Answers `navigator.credentials.get` with the passkey it made, as from `origin`. */
  get(options: PasskeyRequest, origin: string, more?: { counter?: number; rpId?: string }): PasskeyAssertion;
  readonly id: string | undefined;
}

/**
 * `synced` makes it a passkey a platform backs up and syncs: it sets WebAuthn's backup-eligible and backup-state flags
 * when it is made and each time it signs in. Without it, it is a key that says it cannot be backed up: a security key.
 */
export function softwareAuthenticator(kind: "ES256" | "EdDSA" = "ES256", synced = false): SoftwareAuthenticator {
  const backup = synced ? 0x08 | 0x10 : 0;
  const { publicKey, privateKey } = kind === "ES256" ? generateKeyPairSync("ec", { namedCurve: "P-256" }) : generateKeyPairSync("ed25519");
  const jwk = (publicKey as KeyObject).export({ format: "jwk" }) as { x: string; y?: string };
  const cose = kind === "ES256"
    ? new Map<number, unknown>([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(jwk.x, "base64url")], [-3, Buffer.from(jwk.y!, "base64url")]])
    : new Map<number, unknown>([[1, 1], [3, -8], [-1, 6], [-2, Buffer.from(jwk.x, "base64url")]]);
  const credentialId = randomBytes(16);
  let counter = 0;
  let userHandle: string | undefined;
  const clientData = (type: string, challenge: string, origin: string) => Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }));
  return {
    get id() { return userHandle === undefined ? undefined : credentialId.toString("base64url"); },
    create(options, origin, more = {}) {
      userHandle = options.user.id;
      const flags = 0x01 | (more.verified === false ? 0 : 0x04) | 0x40 | backup;
      const length = Buffer.alloc(2);
      length.writeUInt16BE(credentialId.length);
      const count = Buffer.alloc(4);
      const authData = Buffer.concat([sha256(options.rp.id), Buffer.from([flags]), count, Buffer.alloc(16), length, credentialId, cbor(cose)]);
      const attestation = new Map<string, unknown>([["fmt", more.format ?? "none"], ["attStmt", new Map()], ["authData", authData]]);
      return {
        id: credentialId.toString("base64url"), type: "public-key",
        response: { clientDataJSON: clientData("webauthn.create", options.challenge, origin).toString("base64url"), attestationObject: cbor(attestation).toString("base64url"), transports: ["internal"] },
      };
    },
    get(options, origin, more = {}) {
      counter = more.counter ?? counter + 1;
      const count = Buffer.alloc(4);
      count.writeUInt32BE(counter);
      const authData = Buffer.concat([sha256(more.rpId ?? options.rpId), Buffer.from([0x05 | backup]), count]);
      const client = clientData("webauthn.get", options.challenge, origin);
      const signed = Buffer.concat([authData, sha256(client)]);
      const signature = kind === "ES256" ? sign("sha256", signed, privateKey) : sign(null, signed, privateKey);
      return {
        id: credentialId.toString("base64url"), type: "public-key",
        response: { clientDataJSON: client.toString("base64url"), authenticatorData: authData.toString("base64url"), signature: signature.toString("base64url"), userHandle: userHandle ?? null },
      };
    },
  };
}
