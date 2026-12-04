import { createHash, createPublicKey, timingSafeEqual, verify, type KeyObject } from "node:crypto";
import type { PasskeyAssertion, PasskeyAttestation } from "@open-workspace/core/accounts";

/*
 * Passkeys: WebAuthn Level 2 ceremonies verified on the server with `node:crypto` alone (ACC-002), so that no
 * dependency stands between a person and their account.
 *
 * What is checked, after the specification's sections 7.1 and 7.2:
 *  - the client data's type, its challenge, which is the one this server gave and takes once, and its origin, which
 *    is the workspace's page;
 *  - the authenticator data's relying party, the hash of the page's host name, and its flags: the person was present
 *    and verified, since a passkey signs in without a second step;
 *  - on registration, the attestation: only `none` is accepted. The page asks for none, browsers answer none when
 *    asked, and nothing here depends on who made the authenticator; a statement of another format is refused rather
 *    than taken without being verified;
 *  - on signing in, the signature over the authenticator data and the hash of the client data, with the key that was
 *    registered and its own algorithm, never one the request names; and a signature counter that must grow when the
 *    authenticator keeps one, since a counter that goes back means a copy of the key.
 *
 * Keys: ES256 (P-256), EdDSA (Ed25519) and RS256, which cover the platforms' authenticators and security keys.
 */

export class PasskeyError extends Error {}
const refuse = (message: string) => new PasskeyError(message);

/* ---- CBOR (RFC 8949), the part WebAuthn uses: integers, strings, arrays, maps, simple values ---- */

type Cbor = number | bigint | string | Buffer | boolean | null | undefined | Cbor[] | Map<Cbor, Cbor>;

/** Reads one CBOR item at `at`, answering it and where the next one starts. */
export function readCbor(bytes: Buffer, at = 0, depth = 0): { value: Cbor; next: number } {
  if (depth > 16) throw refuse("The data is nested too deeply.");
  if (at >= bytes.length) throw refuse("The data ends too soon.");
  const first = bytes[at];
  const major = first >> 5;
  const minor = first & 31;
  let length: number;
  let next = at + 1;
  if (minor < 24) length = minor;
  else if (minor === 24) { length = bytes.readUInt8(next); next += 1; }
  else if (minor === 25) { length = bytes.readUInt16BE(next); next += 2; }
  else if (minor === 26) { length = bytes.readUInt32BE(next); next += 4; }
  else if (minor === 27) {
    const big = bytes.readBigUInt64BE(next);
    next += 8;
    if (big > BigInt(Number.MAX_SAFE_INTEGER)) throw refuse("A number is too large.");
    length = Number(big);
  } else throw refuse("Indefinite lengths are not used by WebAuthn.");
  switch (major) {
    case 0: return { value: length, next };
    case 1: return { value: -1 - length, next };
    case 2:
    case 3: {
      if (next + length > bytes.length) throw refuse("The data ends too soon.");
      const slice = bytes.subarray(next, next + length);
      return { value: major === 2 ? Buffer.from(slice) : slice.toString("utf8"), next: next + length };
    }
    case 4: {
      const items: Cbor[] = [];
      for (let index = 0; index < length; index += 1) {
        const item = readCbor(bytes, next, depth + 1);
        items.push(item.value);
        next = item.next;
      }
      return { value: items, next };
    }
    case 5: {
      const map = new Map<Cbor, Cbor>();
      for (let index = 0; index < length; index += 1) {
        const key = readCbor(bytes, next, depth + 1);
        const value = readCbor(bytes, key.next, depth + 1);
        map.set(key.value, value.value);
        next = value.next;
      }
      return { value: map, next };
    }
    case 7:
      if (minor === 20) return { value: false, next };
      if (minor === 21) return { value: true, next };
      if (minor === 22) return { value: null, next };
      if (minor === 23) return { value: undefined, next };
      throw refuse("Floating-point values are not used by WebAuthn.");
    default:
      throw refuse("Tagged values are not used by WebAuthn.");
  }
}

/* ---- keys ---- */

/** COSE algorithms accepted, by their numbers: ES256, EdDSA, RS256. */
export const ALGORITHMS = [-7, -8, -257] as const;

/** A COSE public key (RFC 9053) as a JSON Web Key, with its algorithm. */
export function coseToJwk(key: Map<Cbor, Cbor>): { jwk: Record<string, string>; algorithm: number } {
  const b64 = (value: Cbor) => {
    if (!Buffer.isBuffer(value)) throw refuse("The key is incomplete.");
    return value.toString("base64url");
  };
  const kty = key.get(1);
  const algorithm = key.get(3);
  let jwk: Record<string, string>;
  if (kty === 2 && algorithm === -7 && key.get(-1) === 1) jwk = { kty: "EC", crv: "P-256", x: b64(key.get(-2)), y: b64(key.get(-3)) };
  else if (kty === 1 && algorithm === -8 && key.get(-1) === 6) jwk = { kty: "OKP", crv: "Ed25519", x: b64(key.get(-2)) };
  else if (kty === 3 && algorithm === -257) jwk = { kty: "RSA", n: b64(key.get(-1)), e: b64(key.get(-2)) };
  else throw refuse("The passkey uses a kind of key this workspace does not take: ES256, EdDSA or RS256.");
  try {
    createPublicKey({ key: jwk, format: "jwk" });
  } catch {
    throw refuse("The passkey's key is not valid.");
  }
  return { jwk, algorithm };
}

/* ---- the authenticator's data (section 6.1) ---- */

interface AuthenticatorData {
  rpIdHash: Buffer;
  userPresent: boolean;
  userVerified: boolean;
  /** WebAuthn's BE flag: the authenticator says the key may be backed up and synced to other devices. */
  backupEligible: boolean;
  signCount: number;
  credential?: { id: Buffer; publicKey: Map<Cbor, Cbor> };
}

export function readAuthenticatorData(data: Buffer): AuthenticatorData {
  if (data.length < 37) throw refuse("The authenticator's data is too short.");
  const flags = data[32];
  const result: AuthenticatorData = {
    rpIdHash: data.subarray(0, 32), userPresent: Boolean(flags & 0x01), userVerified: Boolean(flags & 0x04), backupEligible: Boolean(flags & 0x08), signCount: data.readUInt32BE(33),
  };
  if (flags & 0x40) {
    if (data.length < 55) throw refuse("The authenticator's data is too short.");
    const length = data.readUInt16BE(53);
    const id = data.subarray(55, 55 + length);
    if (id.length !== length || length > 1023) throw refuse("The passkey's id is not valid.");
    const key = readCbor(data, 55 + length);
    if (!(key.value instanceof Map)) throw refuse("The passkey's key is not valid.");
    result.credential = { id: Buffer.from(id), publicKey: key.value };
  }
  return result;
}

/* ---- the ceremonies ---- */

const sha256 = (value: Buffer | string) => createHash("sha256").update(value).digest();
const bytes = (value: unknown, what: string) => {
  if (typeof value !== "string" || !/^[\w-]*$/.test(value) || value.length > 65536) throw refuse(`${what} is not base64url.`);
  return Buffer.from(value, "base64url");
};

export interface Expected {
  /** The page's origin, such as https://workspace.example.com. */
  origin: string;
  /** The relying party: the page's host name. */
  rpId: string;
}

interface ClientData { type: string; challenge: string; origin: string }
/** The client data, read and checked against the ceremony and the page. Answers it with the challenge it carries. */
export function clientDataOf(encoded: unknown, type: "webauthn.create" | "webauthn.get", expected: Expected): ClientData {
  let data: ClientData;
  try {
    data = JSON.parse(bytes(encoded, "clientDataJSON").toString("utf8")) as ClientData;
  } catch (error) {
    throw error instanceof PasskeyError ? error : refuse("The client data is not JSON.");
  }
  if (data?.type !== type) throw refuse("The passkey answered another ceremony.");
  if (typeof data.challenge !== "string" || !data.challenge) throw refuse("The passkey's answer has no challenge.");
  if (data.origin !== expected.origin) throw refuse("The passkey was used on another site.");
  return data;
}

/** Only the challenge an answer carries, to find the ceremony it belongs to before anything else is checked. */
export function challengeOf(encoded: unknown): string | undefined {
  try {
    const data = JSON.parse(Buffer.from(String(encoded), "base64url").toString("utf8")) as { challenge?: unknown };
    return typeof data.challenge === "string" && data.challenge.length <= 128 ? data.challenge : undefined;
  } catch {
    return undefined;
  }
}

function checkFlags(data: AuthenticatorData, expected: Expected) {
  if (!timingSafeEqual(data.rpIdHash, sha256(expected.rpId))) throw refuse("The passkey belongs to another site.");
  if (!data.userPresent) throw refuse("The passkey was used without the person present.");
  if (!data.userVerified) throw refuse("The passkey did not verify the person: use the device's lock or a PIN.");
}

/** A registered passkey, as it is kept. */
export interface RegisteredPasskey { id: string; publicKey: string; algorithm: number; signCount: number; transports: string[]; backupEligible: boolean }

/** Verifies a new passkey (section 7.1) against the challenge given. Answers what is kept of it. */
export function verifyRegistration(answer: PasskeyAttestation, challenge: string, expected: Expected): RegisteredPasskey {
  if (answer?.type !== "public-key" || typeof answer.response !== "object" || !answer.response) throw refuse("That is not a passkey's answer.");
  const client = clientDataOf(answer.response.clientDataJSON, "webauthn.create", expected);
  if (client.challenge !== challenge) throw refuse("The passkey answered another challenge.");
  const attestation = readCbor(bytes(answer.response.attestationObject, "attestationObject")).value;
  if (!(attestation instanceof Map)) throw refuse("The attestation is not valid.");
  const format = attestation.get("fmt");
  const statement = attestation.get("attStmt");
  const authData = attestation.get("authData");
  if (format !== "none" || !(statement instanceof Map) || statement.size !== 0) {
    throw refuse("Only passkeys without attestation are taken. Create the passkey again; your browser offers that by default.");
  }
  if (!Buffer.isBuffer(authData)) throw refuse("The attestation has no authenticator data.");
  const data = readAuthenticatorData(authData);
  checkFlags(data, expected);
  if (!data.credential) throw refuse("The passkey's answer carries no key.");
  const id = data.credential.id.toString("base64url");
  if (typeof answer.id !== "string" || answer.id !== id) throw refuse("The passkey's id does not match its key.");
  const { jwk, algorithm } = coseToJwk(data.credential.publicKey);
  const transports = Array.isArray(answer.response.transports)
    ? answer.response.transports.filter((entry): entry is string => typeof entry === "string" && /^[a-z-]{1,20}$/.test(entry)).slice(0, 8) : [];
  return { id, publicKey: JSON.stringify(jwk), algorithm, signCount: data.signCount, transports, backupEligible: data.backupEligible };
}

/** Verifies signing in with a passkey (section 7.2). Answers its new signature counter and whether it says, this time, that it may be synced. */
export function verifyAssertion(answer: PasskeyAssertion, challenge: string, stored: { id: string; publicKey: string; algorithm: number; signCount: number }, expected: Expected): { signCount: number; backupEligible: boolean } {
  if (answer?.type !== "public-key" || typeof answer.response !== "object" || !answer.response) throw refuse("That is not a passkey's answer.");
  if (answer.id !== stored.id) throw refuse("The passkey is not the one asked for.");
  const client = clientDataOf(answer.response.clientDataJSON, "webauthn.get", expected);
  if (client.challenge !== challenge) throw refuse("The passkey answered another challenge.");
  const authData = bytes(answer.response.authenticatorData, "authenticatorData");
  const data = readAuthenticatorData(authData);
  checkFlags(data, expected);
  const signed = Buffer.concat([authData, sha256(bytes(answer.response.clientDataJSON, "clientDataJSON"))]);
  const signature = bytes(answer.response.signature, "signature");
  let key: KeyObject;
  try {
    key = createPublicKey({ key: JSON.parse(stored.publicKey), format: "jwk" });
  } catch {
    throw refuse("The passkey's key is not valid.");
  }
  let good = false;
  try {
    // ES256 signatures come DER-encoded, which is what `verify` reads by default.
    good = stored.algorithm === -8 ? verify(null, signed, key, signature) : verify("sha256", signed, key, signature);
  } catch {
    good = false;
  }
  if (!good) throw refuse("The passkey's signature is not valid.");
  if ((data.signCount !== 0 || stored.signCount !== 0) && data.signCount <= stored.signCount) {
    throw refuse("The passkey's counter went back: it may have been copied. Remove it and create another.");
  }
  return { signCount: data.signCount, backupEligible: data.backupEligible };
}
