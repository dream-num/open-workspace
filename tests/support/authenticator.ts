import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import type { BrowserContext } from "@playwright/test";

/*
 * A security key for the browser tests. Chrome refuses WebAuthn at an IP address, where these tests run, so the page's
 * `navigator.credentials` is answered here instead, by a P-256 key this process keeps: what a phone or a security key
 * does, the way modules/identity/server/authenticator.ts plays it for the server's tests (that package is not one the
 * browser tests can load). One device is one person's: give the same one to each browser of theirs, as a key carried
 * from a laptop to a phone, so that it signs in the second what it registered in the first.
 */

function cbor(value: unknown): Buffer {
  const head = (major: number, length: number) => {
    if (length < 24) return Buffer.from([(major << 5) | length]);
    if (length < 256) return Buffer.from([(major << 5) | 24, length]);
    const out = Buffer.alloc(3); out[0] = (major << 5) | 25; out.writeUInt16BE(length, 1); return out;
  };
  if (typeof value === "number") return value >= 0 ? head(0, value) : head(1, -1 - value);
  if (typeof value === "string") { const text = Buffer.from(value, "utf8"); return Buffer.concat([head(3, text.length), text]); }
  if (Buffer.isBuffer(value)) return Buffer.concat([head(2, value.length), value]);
  if (value instanceof Map) return Buffer.concat([head(5, value.size), ...[...value].flatMap(([key, item]) => [cbor(key), cbor(item)])]);
  throw new Error("Not encodable here.");
}
const sha256 = (value: Buffer | string) => createHash("sha256").update(value).digest();

/** What the page asks for, as base64url text. */
interface Asked { kind: "create" | "get"; origin: string; challenge: string; rpId: string; user?: string }
/** What a device answers, as base64url text. */
interface Answer { id: string; clientDataJSON: string; attestationObject?: string; authenticatorData?: string; signature?: string; userHandle?: string | null }

export interface Device { answer(asked: Asked): Answer }

/**
 * A security key of one person's, with one passkey it makes the first time it is asked. `synced` makes it a passkey a
 * phone or a computer backs up and syncs instead: it says so with WebAuthn's backup-eligible and backup-state flags,
 * and an organization that requires security keys does not take it (BP18).
 */
export function securityKey(options: { synced?: boolean } = {}): Device {
  const backup = options.synced ? 0x08 | 0x10 : 0;
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = publicKey.export({ format: "jwk" }) as { x: string; y: string };
  const cose = new Map<number, unknown>([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(jwk.x, "base64url")], [-3, Buffer.from(jwk.y, "base64url")]]);
  const credential = randomBytes(16);
  let counter = 0;
  let userHandle: string | null = null;
  const clientData = (type: string, asked: Asked) => Buffer.from(JSON.stringify({ type, challenge: asked.challenge, origin: asked.origin, crossOrigin: false }));
  return {
    answer(asked) {
      if (asked.kind === "create") {
        userHandle = asked.user ?? null;
        const length = Buffer.alloc(2);
        length.writeUInt16BE(credential.length);
        // User present, user verified, attested credential data.
        const authData = Buffer.concat([sha256(asked.rpId), Buffer.from([0x45 | backup]), Buffer.alloc(4), Buffer.alloc(16), length, credential, cbor(cose)]);
        return {
          id: credential.toString("base64url"), clientDataJSON: clientData("webauthn.create", asked).toString("base64url"),
          attestationObject: cbor(new Map<string, unknown>([["fmt", "none"], ["attStmt", new Map()], ["authData", authData]])).toString("base64url"),
        };
      }
      counter++;
      const count = Buffer.alloc(4);
      count.writeUInt32BE(counter);
      const authData = Buffer.concat([sha256(asked.rpId), Buffer.from([0x05 | backup]), count]);
      const client = clientData("webauthn.get", asked);
      return {
        id: credential.toString("base64url"), clientDataJSON: client.toString("base64url"), authenticatorData: authData.toString("base64url"),
        signature: sign("sha256", Buffer.concat([authData, sha256(client)]), privateKey).toString("base64url"), userHandle,
      };
    },
  };
}

/** Puts a person's security key into a browser: every page of the context answers WebAuthn with it. */
export async function useSecurityKey(context: BrowserContext, device: Device) {
  await context.exposeFunction("__owSecurityKey", (asked: Asked) => device.answer(asked));
  await context.addInitScript(() => {
    const text = (value: BufferSource) => {
      const bytes = value instanceof ArrayBuffer ? new Uint8Array(value) : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
      let binary = "";
      for (const byte of bytes) binary += String.fromCharCode(byte);
      return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    };
    const buffer = (value: string) => {
      const binary = atob(value.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(value.length / 4) * 4, "="));
      return Uint8Array.from(binary, (character) => character.charCodeAt(0)).buffer;
    };
    const ask = (window as unknown as { __owSecurityKey(asked: unknown): Promise<Record<string, string | null>> }).__owSecurityKey;
    if (typeof window.PublicKeyCredential !== "function") (window as unknown as { PublicKeyCredential: unknown }).PublicKeyCredential = function PublicKeyCredential() {};
    const credentials = navigator.credentials;
    Object.defineProperty(credentials, "create", {
      configurable: true,
      value: async (options: CredentialCreationOptions) => {
        const asked = options.publicKey!;
        const answer = await ask({ kind: "create", origin: location.origin, challenge: text(asked.challenge), rpId: asked.rp.id ?? location.hostname, user: text(asked.user.id) });
        return {
          id: answer.id, rawId: buffer(answer.id!), type: "public-key",
          response: { clientDataJSON: buffer(answer.clientDataJSON!), attestationObject: buffer(answer.attestationObject!), getTransports: () => ["usb"] },
        };
      },
    });
    Object.defineProperty(credentials, "get", {
      configurable: true,
      value: async (options: CredentialRequestOptions) => {
        const asked = options.publicKey!;
        const answer = await ask({ kind: "get", origin: location.origin, challenge: text(asked.challenge), rpId: asked.rpId ?? location.hostname });
        return {
          id: answer.id, rawId: buffer(answer.id!), type: "public-key",
          response: {
            clientDataJSON: buffer(answer.clientDataJSON!), authenticatorData: buffer(answer.authenticatorData!), signature: buffer(answer.signature!),
            userHandle: answer.userHandle ? buffer(answer.userHandle) : null,
          },
        };
      },
    });
  });
}
