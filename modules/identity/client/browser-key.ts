import { browserRoutes, PROOF_HEADER, PROOF_NONCE_HEADER, PROOF_TYPE, type BrowserView, type JsonWebKeyLike } from "@open-workspace/core/protection";
import type { PasskeyCreation, PasskeyRequest } from "@open-workspace/core/accounts";
import { createPasskey, getPasskey } from "@open-workspace/client-core/own-account";

/*
 * This browser's key for protected files (EN2, decision 0044). The page makes an ECDSA P-256 key WebCrypto cannot
 * export, keeps it in IndexedDB as the CryptoKey itself (never its private part), and signs with it a proof after
 * RFC 9449 for each request that reaches protected content: the method, the address, the time, a once-only id and a
 * nonce the server gave. Where the browser offers DBSC, the browser's own key in hardware is used instead and the
 * browser renews its credential cookie by itself; the page then signs nothing.
 *
 * Loaded only when this browser has a key or asks for one: proofs.ts holds what the first script carries.
 */

const DATABASE = "open-workspace-browser";
const STORE = "keys";
const ENTRY = "key";
/** Where the page notes, for the first script, that this browser has a key: its thumbprint only. */
export const KEY_MARK = "ow-browser-key";

interface Kept { privateKey: CryptoKey; jwk: JsonWebKeyLike; key: string }

function database(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const opening = indexedDB.open(DATABASE, 1);
    opening.onupgradeneeded = () => opening.result.createObjectStore(STORE);
    opening.onsuccess = () => resolve(opening.result);
    opening.onerror = () => reject(opening.error);
  });
}
async function stored(): Promise<Kept | undefined> {
  const db = await database();
  return new Promise((resolve, reject) => {
    const reading = db.transaction(STORE).objectStore(STORE).get(ENTRY);
    reading.onsuccess = () => resolve(reading.result as Kept | undefined);
    reading.onerror = () => reject(reading.error);
  });
}
async function keep(value: Kept | undefined): Promise<void> {
  const db = await database();
  await new Promise<void>((resolve, reject) => {
    const store = db.transaction(STORE, "readwrite").objectStore(STORE);
    const writing = value ? store.put(value, ENTRY) : store.delete(ENTRY);
    writing.onsuccess = () => resolve();
    writing.onerror = () => reject(writing.error);
  });
}

const base64url = (bytes: ArrayBuffer | Uint8Array) => {
  let binary = "";
  for (const byte of new Uint8Array(bytes)) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};
const encode = (value: object) => base64url(new TextEncoder().encode(JSON.stringify(value)));

/** The RFC 7638 thumbprint of the key's public part, as the server computes it. */
async function thumbprint(jwk: JsonWebKeyLike) {
  const input = JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y });
  return base64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input)));
}

/** This browser's key, made once: its private part never leaves WebCrypto. */
export async function browserKey(): Promise<Kept> {
  const there = await stored();
  if (there) return there;
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
  const exported = await crypto.subtle.exportKey("jwk", pair.publicKey);
  const jwk = { kty: "EC", crv: "P-256", x: exported.x!, y: exported.y! };
  const kept = { privateKey: pair.privateKey, jwk, key: await thumbprint(jwk) };
  await keep(kept);
  localStorage.setItem(KEY_MARK, kept.key);
  return kept;
}

/** Forgets this browser's key: after a revocation, so that asking again makes a new one. */
export async function forgetKey() {
  localStorage.removeItem(KEY_MARK);
  await keep(undefined);
}

let nonce: { value: string; until: number } | undefined;
async function currentNonce(): Promise<string> {
  if (nonce && nonce.until > Date.now() + 30_000) return nonce.value;
  const response = await originalFetch(window.location.origin + browserRoutes.nonce, { cache: "no-store", credentials: "same-origin" });
  const body = await response.json() as { nonce: string; expiresAt: number };
  nonce = { value: response.headers.get(PROOF_NONCE_HEADER) ?? body.nonce, until: body.expiresAt };
  return nonce.value;
}

/** The fetch the page had before proofs were added, for the page's own requests here. */
const originalFetch: typeof fetch = (globalThis as { __owOriginalFetch?: typeof fetch }).__owOriginalFetch ?? fetch.bind(globalThis);

/** A proof of this browser's key for one request. */
export async function proof(method: string, url: string): Promise<string | undefined> {
  const kept = await stored();
  if (!kept) return undefined;
  const address = new URL(url, window.location.origin);
  const head = `${encode({ typ: PROOF_TYPE, alg: "ES256", jwk: kept.jwk })}.${encode({
    jti: base64url(crypto.getRandomValues(new Uint8Array(16))), htm: method.toUpperCase(), htu: `${address.origin}${address.pathname}`,
    iat: Math.floor(Date.now() / 1000), nonce: await currentNonce(),
  })}`;
  const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, kept.privateKey, new TextEncoder().encode(head));
  return `${head}.${base64url(signature)}`;
}

async function call<T>(route: string, method: "GET" | "POST", body?: object, proved = false): Promise<T> {
  const url = window.location.origin + route;
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  const signed = proved ? await proof(method, url) : undefined;
  if (signed) headers[PROOF_HEADER] = signed;
  const response = await originalFetch(url, { method, headers, credentials: "same-origin", ...(body ? { body: JSON.stringify(body) } : {}) });
  const answer = await response.json().catch(() => ({})) as T & { message?: string };
  if (!response.ok) throw new Error(answer.message ?? `The workspace server answered ${response.status}.`);
  return answer;
}

/** This browser as the server knows it from its proof, or null. */
export async function currentBrowser(): Promise<BrowserView | null> {
  if (!await stored()) return (await call<{ browser: BrowserView | null }>(browserRoutes.current, "GET")).browser;
  return (await call<{ browser: BrowserView | null }>(browserRoutes.current, "GET", undefined, true)).browser;
}

/** What the browser calls itself, as a person reads it: its name and its system. */
export function describe(): { name: string; system: string } {
  const agent = navigator.userAgent;
  const name = /Edg\//.test(agent) ? "Edge" : /Firefox\//.test(agent) ? "Firefox" : /Chrome\//.test(agent) ? "Chrome" : /Safari\//.test(agent) ? "Safari" : "Browser";
  const system = /Windows/.test(agent) ? "Windows" : /Mac OS X/.test(agent) ? "macOS" : /Android/.test(agent) ? "Android" : /iPhone|iPad/.test(agent) ? "iOS" : /Linux/.test(agent) ? "Linux" : "Unknown system";
  return { name, system };
}

/** The WebAuthn answer to a challenge that names a key: a registered authenticator's, or a new one's. */
async function answerFor(body: { jwk?: JsonWebKeyLike; key?: string }) {
  const options = await call<{ key: string; get: PasskeyRequest; create?: PasskeyCreation }>(browserRoutes.challenge, "POST", body);
  return options.create ? { attestation: await createPasskey(options.create) } : { assertion: await getPasskey(options.get) };
}

/** Asks for this browser to be approved for protected places, after one WebAuthn check that ties the person to its key. */
export async function requestApproval(places: { type: string; id: string }[]): Promise<BrowserView> {
  const kept = await browserKey();
  return call<BrowserView>(browserRoutes.request, "POST", { jwk: kept.jwk, ...describe(), places, ...await answerFor({ jwk: kept.jwk }) }, true);
}

/** Verifies the person again in this browser (ENT-023). */
export async function verifyAgain(): Promise<BrowserView> {
  const kept = await stored();
  if (!kept) throw new Error("This browser has no key yet.");
  return call<BrowserView>(browserRoutes.verify, "POST", await answerFor({ key: kept.key }), true);
}

/** Revokes another of the person's browsers, from this one (ENT-026). */
export async function revokeBrowser(key: string): Promise<BrowserView> {
  const answer = await answerFor({ key });
  if (!("assertion" in answer)) throw new Error("Revoking a browser needs an authenticator you registered before.");
  const revoked = await call<BrowserView>(browserRoutes.revoke, "POST", { key, ...answer });
  if ((await stored())?.key === key) await forgetKey();
  return revoked;
}
