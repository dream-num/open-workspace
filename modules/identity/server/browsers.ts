import { createHash, createPublicKey, randomBytes, randomUUID, timingSafeEqual, verify, type KeyObject } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { PasskeyAssertion, PasskeyAttestation, PasskeyCreation, PasskeyRequest } from "@open-workspace/core/accounts";
import type { ConfigDefinition } from "@open-workspace/core/configuration";
import type { ExecutionContext } from "@open-workspace/core/context";
import { isWorkspaceError, WorkspaceError } from "@open-workspace/core/errors";
import {
  BOUND_CREDENTIAL_MS, BROWSER_RESOURCE, browserEvents, browserRoutes, NONCE_MS, PROOF_AGE_MS, PROOF_HEADER, PROOF_NONCE_HEADER, PROOF_SKEW_MS,
  PROOF_TYPE, protectionCapabilities, thumbprintInput, type BrowserApproval, type BrowserProof, type BrowserView, type JsonWebKeyLike,
} from "@open-workspace/core/protection";
import type { AuditRepository } from "@open-workspace/server-core/audit";
import type { BrowserKeys, BrowserStanding, PlaceRef } from "@open-workspace/server-core/browsers";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { ConfigurationService } from "@open-workspace/server-core/config/service";
import { cookie, readCookie } from "@open-workspace/server-core/cookies";
import type { Events } from "@open-workspace/server-core/events";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type { TransportRequest } from "@open-workspace/server-core/transport";
import type { BrowsersRepository, StoredApproval, StoredBrowserKey } from "./browsers-repository.ts";
import type { AccountsRepository, SessionHolder } from "./repository.ts";
import { ALGORITHMS, challengeOf, PasskeyError, verifyAssertion, verifyRegistration, type Expected } from "./webauthn.ts";

/*
 * Approved browsers (EN2, decision 0044), the identity module's part: a browser's key, the WebAuthn check that ties
 * its person to it, the proofs it makes on every request for protected content, and revoking it from another browser.
 *
 *  - The key. In the browser that asks, the page makes a non-extractable ECDSA P-256 key with WebCrypto; where the
 *    browser offers Device Bound Session Credentials (DBSC), the browser registers a key of its own kept in the TPM or
 *    the Secure Enclave, and that key is the browser's instead. A key is known by its thumbprint (RFC 7638).
 *  - The tie. A WebAuthn assertion with user verification signs a challenge whose last 32 bytes are the key's
 *    thumbprint: the person and the key are tied by that one check. A person without an authenticator registers one
 *    in the same step (a passkey of their own account counts too).
 *  - The proofs. Every request for protected content carries a JWT the key signs after RFC 9449: the method, the
 *    address, the time, a once-only id and a nonce the server gave. A proof seen before, too old, too far ahead, for
 *    another address, with a nonce the server did not give or that ran out, or by a key that is not the session's
 *    person's or is revoked, proves nothing. With DBSC, the browser's own refresh renews a credential cookie that
 *    lives five minutes, and the cookie is the proof.
 *  - Revoking. From another browser, after signing in again and a WebAuthn check whose challenge carries the
 *    thumbprint of the key to revoke. Every approval and bound credential of the key ends at once.
 *
 * What a request proved travels on its principal (`principalBrowser`); the authorization module asks `standing`
 * on every read and every few seconds of a collaboration connection, so a revocation is seen within seconds.
 */

const sha256 = (value: Buffer | string) => createHash("sha256").update(value).digest();
const hex = (value: string) => sha256(value).toString("hex");
const random = (size = 32) => randomBytes(size).toString("base64url");
const MINUTE = 60 * 1000;
/** How long a WebAuthn ceremony may take: WebAuthn's own default timeout. */
const CEREMONY_LIFE = 5 * MINUTE;
const CHALLENGE_METHOD = "browser-webauthn";
/** The most places one request names. */
const MOST_PLACES = 50;

export const browserSettings: ConfigDefinition[] = [{
  key: "identity.browserRevokeSignInMinutes", version: 1, type: "integer", label: "Signing in again before revoking a browser",
  description: "Minutes since signing in within which a person may revoke one of their browsers from another; after them they sign in again first (ENT-026).",
  default: 10, minimum: 1, maximum: 60, scopes: ["organization"], effect: "live",
}];

export class ProofError extends Error {}
const refuse = (message: string) => new ProofError(message);

/** The thumbprint of an EC P-256 public key (RFC 7638), as base64url. */
export function thumbprint(jwk: JsonWebKeyLike): string {
  return sha256(thumbprintInput(jwk)).toString("base64url");
}

/** A public EC P-256 key as WebCrypto exports it, checked: nothing but its public members is taken. */
export function publicKeyOf(value: unknown): { jwk: JsonWebKeyLike; key: KeyObject } {
  const jwk = value as JsonWebKeyLike | undefined;
  if (!jwk || typeof jwk !== "object" || jwk.kty !== "EC" || jwk.crv !== "P-256" || typeof jwk.x !== "string" || typeof jwk.y !== "string" || "d" in jwk) {
    throw refuse("The browser's key is an ECDSA P-256 public key.");
  }
  const clean = { kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y };
  try {
    return { jwk: clean, key: createPublicKey({ key: clean, format: "jwk" }) };
  } catch {
    throw refuse("The browser's key is not valid.");
  }
}

/** A compact JWT's parts, its header and claims read and its ES256 signature checked against the key its header carries. */
export function readSignedJwt(token: unknown, type: string): { jwk: JsonWebKeyLike; key: KeyObject; claims: Record<string, unknown> } {
  if (typeof token !== "string" || token.length > 4096) throw refuse("The proof is missing.");
  const parts = token.split(".");
  if (parts.length !== 3 || parts.some((part) => !/^[\w-]+$/.test(part))) throw refuse("The proof is not a JWT.");
  let header: Record<string, unknown>;
  let claims: Record<string, unknown>;
  try {
    header = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8")) as Record<string, unknown>;
    claims = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as Record<string, unknown>;
  } catch {
    throw refuse("The proof is not a JWT.");
  }
  if (header.typ !== type) throw refuse(`The proof is not of the type ${type}.`);
  // The algorithm is the key's, never one the request chooses.
  if (header.alg !== "ES256") throw refuse("The proof is signed with ES256.");
  const { jwk, key } = publicKeyOf(header.jwk);
  const signature = Buffer.from(parts[2], "base64url");
  let good = false;
  try {
    good = signature.length === 64 && verify("sha256", Buffer.from(`${parts[0]}.${parts[1]}`), { key, dsaEncoding: "ieee-p1363" }, signature);
  } catch {
    good = false;
  }
  if (!good) throw refuse("The proof's signature is not valid.");
  if (!claims || typeof claims !== "object") throw refuse("The proof has no claims.");
  return { jwk, key, claims };
}

/** What a proof is checked against: the request's method and address, the page's origin and the time. */
export interface ProofTarget { method: string; path: string; origin: string; now: number }

/**
 * Checks a proof's claims after RFC 9449, section 4.3, apart from the nonce and the once-only id, which need the store:
 * the method, the address without its query, the time. Answers the claims that need the store.
 */
export function checkProofClaims(claims: Record<string, unknown>, target: ProofTarget): { jti: string; nonce: string } {
  const { jti, htm, htu, iat, nonce } = claims;
  if (typeof jti !== "string" || !/^[\w-]{8,64}$/.test(jti)) throw refuse("The proof has no once-only id.");
  if (htm !== target.method) throw refuse("The proof is for another method.");
  let address: URL;
  try {
    address = new URL(String(htu));
  } catch {
    throw refuse("The proof names no address.");
  }
  if (address.origin !== target.origin || address.pathname !== target.path) throw refuse("The proof is for another address.");
  if (typeof iat !== "number" || !Number.isFinite(iat)) throw refuse("The proof has no time.");
  const at = iat * 1000;
  if (target.now - at > PROOF_AGE_MS) throw refuse("The proof is too old.");
  if (at - target.now > PROOF_SKEW_MS) throw refuse("The proof is from the future.");
  if (typeof nonce !== "string" || !nonce) throw refuse("The proof has no nonce.");
  return { jti, nonce };
}

export interface BrowsersOptions {
  page: URL;
  repository: AccountsRepository;
  browsers: BrowsersRepository;
  memberships: Memberships;
  holderOf(request: IncomingMessage | undefined): Promise<(SessionHolder & { token: string }) | undefined>;
  events?: Events;
  audit?: AuditRepository;
  configuration?: ConfigurationService;
  now?(): number;
  requireEncrypted?: (workspace: string, request?: TransportRequest) => Promise<void>;
}

/** The person's context in an organization, for the events and records of their own ceremonies. */
const personIn = (workspace: string, holder: SessionHolder, requestId: string): ExecutionContext =>
  ({ workspace, actor: { id: holder.user.id, name: holder.user.name, kind: "person" }, scopes: ["read", "write"], channel: "page", requestId });

export function browsersServer(options: BrowsersOptions) {
  const { page, repository, browsers, memberships, holderOf } = options;
  const now = options.now ?? Date.now;
  const expected: Expected = { origin: page.origin, rpId: page.hostname };
  const secure = page.protocol === "https:";
  const boundCookie = secure ? "__Host-ow_bound" : "ow_bound";
  /** What each request proved, once: a proof's id is taken the first time, and every later ask of the same request gets the same answer. */
  const proved = new WeakMap<IncomingMessage, Promise<BrowserProof | undefined>>();

  const pathOf = (request: IncomingMessage) => new URL(request.url ?? "/", page.origin).pathname;
  const addressOf = (request: IncomingMessage) => {
    const forwarded = request.headers["x-forwarded-for"];
    return (typeof forwarded === "string" ? forwarded.split(",")[0].trim() : undefined) || request.socket?.remoteAddress || undefined;
  };

  /** A proof's signature, claims, nonce and once-only id, for a key that may not be registered yet. */
  async function checkedProof(request: IncomingMessage, at: number) {
    const header = request.headers[PROOF_HEADER];
    const { jwk, claims } = readSignedJwt(Array.isArray(header) ? header[0] : header, PROOF_TYPE);
    const { jti, nonce } = checkProofClaims(claims, { method: request.method ?? "GET", path: pathOf(request), origin: page.origin, now: at });
    if (!await browsers.find(nonce, "nonce", at)) throw refuse("The proof's nonce was not given here or ran out: ask for a new one.");
    const key = thumbprint(jwk);
    if (!await browsers.claim(hex(`${key}\n${jti}`), "proof", at + PROOF_AGE_MS + PROOF_SKEW_MS, at)) throw refuse("The proof was used before.");
    return { jwk, key };
  }

  /** The key of a person's that a request proved it holds now, by a proof or by DBSC's credential cookie. */
  async function proofOf(request: IncomingMessage, user: string): Promise<BrowserProof | undefined> {
    const at = now();
    if (request.headers[PROOF_HEADER]) {
      try {
        const { key } = await checkedProof(request, at);
        const stored = await browsers.key(key);
        if (stored && stored.user !== user) return undefined;
        // A key nobody approved yet, or a revoked one, still says which browser asks, so that it is told to ask for
        // approval or that it was revoked; its standing is nothing, so it opens nothing.
        if (stored && stored.revokedAt === undefined) await browsers.proved(key, at);
        return { key, hardware: stored?.hardware ?? false, provedAt: at };
      } catch (error) {
        if (error instanceof ProofError) return undefined;
        throw error;
      }
    }
    const credential = readCookie(request.headers.cookie, boundCookie);
    if (!credential) return undefined;
    const found = await browsers.find(hex(credential), "dbsc-credential", at);
    const stored = found?.key ? await browsers.key(found.key) : undefined;
    if (!found || !stored || stored.user !== user || stored.revokedAt !== undefined || !stored.hardware) return undefined;
    return { key: stored.id, hardware: true, provedAt: found.expiresAt - BOUND_CREDENTIAL_MS };
  }

  /** The proof a session's request carries, verified once per request. */
  function browserOf(request: IncomingMessage, user: string) {
    let answer = proved.get(request);
    if (!answer) {
      answer = proofOf(request, user);
      proved.set(request, answer);
    }
    return answer;
  }

  /** A key's standing for the protection check: undefined once it is revoked or was never the person's. */
  async function standing(user: string, key: string): Promise<BrowserStanding | undefined> {
    const stored = await browsers.key(key);
    if (!stored || stored.user !== user || stored.revokedAt !== undefined) return undefined;
    const approvals = (await browsers.approvals({ key })).filter((entry) => entry.user === user).map(approvalOf);
    return { key, user, hardware: stored.hardware, verifiedAt: stored.verifiedAt, provedAt: stored.provedAt ?? 0, approvals };
  }

  const approvalOf = ({ user: _user, key: _key, ...approval }: StoredApproval): BrowserApproval => approval;
  const viewOf = (stored: StoredBrowserKey, approvals: StoredApproval[], userName?: string, current?: string): BrowserView => ({
    key: stored.id, user: stored.user, ...(userName ? { userName } : {}), name: stored.name, system: stored.system, hardware: stored.hardware,
    createdAt: stored.createdAt, verifiedAt: stored.verifiedAt, ...(stored.provedAt !== undefined ? { provedAt: stored.provedAt } : {}),
    ...(stored.revokedAt !== undefined ? { revokedAt: stored.revokedAt } : {}), ...(current === stored.id ? { current: true } : {}),
    approvals: approvals.filter((entry) => entry.key === stored.id).map(approvalOf),
  });
  const placeKey = (place: PlaceRef) => `${place.type}:${place.id}`;

  async function record(context: ExecutionContext, capability: string, key: string, browser: Record<string, unknown>, outcome: "done" | "forbidden" = "done") {
    await options.audit?.add({
      id: randomUUID(), workspace: context.workspace, at: now(), actor: context.actor, channel: context.channel, capability, outcome, requestId: context.requestId,
      operation: { service: "identity", resource: { workspace: context.workspace, type: BROWSER_RESOURCE, id: key }, browser: { key, ...browser } },
    }).catch(() => undefined);
  }
  async function publish(context: ExecutionContext, type: string, data: Record<string, unknown>) {
    await options.events?.publish(context, type, data, { subject: String(data.key) }).catch(() => undefined);
  }

  /** The approvers' side, through the port the authorization module asks (BROWSER_KEYS). */
  const keys: BrowserKeys = {
    standing,
    async list(workspace, places, state) {
      const approvals = (await browsers.approvals({ workspace }))
        .filter((entry) => places.has(placeKey(entry.place)) && (entry.state === "pending" || entry.state === "approved") && (!state || entry.state === state));
      const ids = [...new Set(approvals.map((entry) => entry.key))];
      const stored = (await Promise.all(ids.map((id) => browsers.key(id)))).filter((entry): entry is StoredBrowserKey => Boolean(entry && entry.revokedAt === undefined));
      const people = await memberships.people(workspace, [...new Set(stored.map((entry) => entry.user))]).catch(() => []);
      return stored.map((entry) => viewOf(entry, approvals, people.find((person) => person.id === entry.user)?.name));
    },
    async decide(context, user, key, places, decision, expiresAt) {
      const stored = await browsers.key(key);
      if (!stored || stored.user !== user || stored.revokedAt !== undefined) return undefined;
      const wanted = new Set(places.map(placeKey));
      const at = now();
      const changed: PlaceRef[] = [];
      for (const approval of await browsers.approvals({ key, workspace: context.workspace })) {
        if (!wanted.has(placeKey(approval.place))) continue;
        // A browser waiting is approved or declined; an approved one may be approved again, which renews it.
        if (approval.state !== "pending" && !(decision === "approved" && approval.state === "approved")) continue;
        const until = decision === "approved" ? expiresAt?.(approval.place) : undefined;
        await browsers.putApproval({ ...approval, state: decision, decidedBy: context.actor.id, decidedAt: at, ...(until ? { expiresAt: until } : { expiresAt: undefined }) });
        changed.push(approval.place);
      }
      if (changed.length) await publish(context, decision === "approved" ? browserEvents.approved.type : browserEvents.declined.type, { key, user, places: changed });
      const people = await memberships.people(context.workspace, [user]).catch(() => []);
      return viewOf(stored, await browsers.approvals({ key, workspace: context.workspace }), people[0]?.name);
    },
    async revoke(context, user, key, places) {
      const stored = await browsers.key(key);
      if (!stored || stored.user !== user) return undefined;
      const at = now();
      if (!places) {
        if (stored.revokedAt === undefined) {
          await browsers.revokeKey(key, context.actor.id, at);
          await publish(context, browserEvents.revoked.type, { key, user, places: [], whole: true });
        }
      } else {
        const wanted = new Set(places.map(placeKey));
        const changed: PlaceRef[] = [];
        for (const approval of await browsers.approvals({ key, workspace: context.workspace })) {
          if (!wanted.has(placeKey(approval.place)) || (approval.state !== "pending" && approval.state !== "approved")) continue;
          await browsers.putApproval({ ...approval, state: "revoked", decidedBy: context.actor.id, decidedAt: at });
          changed.push(approval.place);
        }
        if (changed.length) await publish(context, browserEvents.revoked.type, { key, user, places: changed, whole: false });
      }
      const people = await memberships.people(context.workspace, [user]).catch(() => []);
      return viewOf((await browsers.key(key))!, await browsers.approvals({ key, workspace: context.workspace }), people[0]?.name);
    },
    forget: (workspace, place) => browsers.forgetPlace(workspace, place.type, place.id, "system", now()),
  };

  /** The authenticators a person may verify with: those registered for browsers, and the passkeys of their own account. */
  async function authenticatorsOf(user: string) {
    const own = await repository.passkeys(user).catch(() => []);
    return [
      ...(await browsers.authenticators(user)).map((entry) => ({ ...entry, kind: "browser" as const })),
      ...own.map((entry) => ({ id: entry.id, user, publicKey: entry.publicKey, algorithm: entry.algorithm, signCount: entry.signCount, kind: "passkey" as const })),
    ];
  }

  /**
   * Checks a WebAuthn answer to a challenge this server gave the person for this key: a new authenticator's attestation,
   * which is registered, or an assertion of one of theirs. Throws a PasskeyError or a ProofError.
   */
  async function webauthn(user: SessionHolder["user"], key: string, answer: { attestation?: unknown; assertion?: unknown }, at: number) {
    const credential = (answer.assertion ?? answer.attestation) as { response?: { clientDataJSON?: unknown } } | undefined;
    const challenge = challengeOf(credential?.response?.clientDataJSON);
    if (!challenge || challenge.length > 256) throw new PasskeyError("The WebAuthn answer carries no challenge.");
    const attempt = await repository.takeAttempt(hex(challenge));
    if (!attempt || attempt.method !== CHALLENGE_METHOD || at - attempt.createdAt > CEREMONY_LIFE) throw new PasskeyError("The challenge ran out or was used: start again.");
    const memo = JSON.parse(attempt.memo) as { user?: string; key?: string };
    // The challenge carries the key's thumbprint in its last 32 bytes, so the person's check names this very key.
    const bytes = Buffer.from(challenge, "base64url");
    const tail = Buffer.from(key, "base64url");
    if (memo.user !== user.id || memo.key !== key || bytes.length !== 48 || tail.length !== 32 || !timingSafeEqual(bytes.subarray(16), tail)) {
      throw new PasskeyError("The WebAuthn answer is for another browser or person.");
    }
    if (answer.assertion) {
      const assertion = answer.assertion as PasskeyAssertion;
      const stored = (await authenticatorsOf(user.id)).find((entry) => entry.id === assertion.id);
      if (!stored) throw new PasskeyError("That authenticator is not one of yours.");
      const { signCount } = verifyAssertion(assertion, challenge, stored, expected);
      if (stored.kind === "browser") await browsers.useAuthenticator(stored.id, signCount, at);
      else await repository.usePasskey(stored.id, signCount, at);
      return;
    }
    const registered = verifyRegistration(answer.attestation as PasskeyAttestation, challenge, expected);
    await browsers.putAuthenticator({ id: registered.id, user: user.id, publicKey: registered.publicKey, algorithm: registered.algorithm, signCount: registered.signCount, createdAt: at });
  }

  const text = (value: unknown, fallback: string, most = 60) => typeof value === "string" && value.trim() ? value.trim().slice(0, most) : fallback;
  const placesOf = (value: unknown): PlaceRef[] => {
    if (!Array.isArray(value) || !value.length || value.length > MOST_PLACES) throw new WorkspaceError("invalid_input", `Name between one and ${MOST_PLACES} protected places.`);
    return value.map((entry) => {
      const place = entry as Partial<PlaceRef>;
      if (typeof place?.type !== "string" || !/^[a-z][a-z0-9]*\.[a-z][a-z0-9]*$/.test(place.type) || typeof place.id !== "string" || !place.id || place.id.length > 200) {
        throw new WorkspaceError("invalid_input", "A place is named by its type, such as drive.file, and its id.");
      }
      return { type: place.type, id: place.id };
    });
  };

  function serve(app: FastifyInstance) {
    const noStore = (reply: FastifyReply) => reply.header("Cache-Control", "no-store");
    /** The person a ceremony's request is from, signed in on the page and working in an organization. */
    async function personOf(request: FastifyRequest, reply: FastifyReply) {
      const holder = await holderOf(request.raw);
      if (!holder) { reply.code(401).send({ code: "unauthenticated", message: "Sign in to use the workspace." }); return undefined; }
      const workspace = await workspaceOf(holder);
      if (workspace) {
        try {
          await options.requireEncrypted?.(workspace, request.raw);
        } catch (error) {
          if (isWorkspaceError(error)) {
            reply.code(error.code === "unavailable" ? 503 : 403).send(error.toBody());
            return undefined;
          }
          throw error;
        }
      }
      return holder;
    }
    const workspaceOf = async (holder: SessionHolder) => {
      const workspaces = await memberships.of(holder.user.id);
      return (workspaces.find((entry) => entry.id === holder.workspace) ?? workspaces[0])?.id;
    };
    const refused = (reply: FastifyReply, error: unknown) => {
      if (error instanceof ProofError || error instanceof PasskeyError) {
        return reply.code(400).send({ code: "invalid_input", message: error.message });
      }
      if (error instanceof WorkspaceError) return reply.code(error.code === "forbidden" ? 403 : error.code === "not_found" ? 404 : 400).send(error.toBody());
      throw error;
    };

    app.get(browserRoutes.nonce, {
      schema: { summary: "A nonce for a browser's proofs", description: "A value the browser's next proofs sign (RFC 9449, section 8), for five minutes. Also in the workspace-proof-nonce header.", tags: ["identity"] },
    }, async (request, reply) => {
      noStore(reply);
      if (!await personOf(request, reply)) return reply;
      const nonce = random(24);
      const at = now();
      await browsers.claim(nonce, "nonce", at + NONCE_MS, at);
      // Now and then the values that ran out go.
      if (Math.random() < 0.05) await browsers.sweep(at).catch(() => undefined);
      return reply.header(PROOF_NONCE_HEADER, nonce).send({ nonce, expiresAt: at + NONCE_MS });
    });

    app.post<{ Body: { jwk?: unknown; key?: unknown } }>(browserRoutes.challenge, {
      schema: {
        summary: "A WebAuthn challenge that names a browser's key",
        description: "Answers WebAuthn options whose challenge ends with the key's thumbprint: request options for the person's authenticators, and creation options for a new one when they have none. Works once, for five minutes.",
        tags: ["identity"],
      },
    }, async (request, reply) => {
      noStore(reply);
      const holder = await personOf(request, reply);
      if (!holder) return reply;
      try {
        const key = request.body?.jwk ? thumbprint(publicKeyOf(request.body.jwk).jwk)
          : typeof request.body?.key === "string" && /^[\w-]{43}$/.test(request.body.key) ? request.body.key : undefined;
        if (!key) throw refuse("Name the browser's key: its public JWK, or its thumbprint.");
        const challenge = Buffer.concat([randomBytes(16), Buffer.from(key, "base64url")]).toString("base64url");
        await repository.putAttempt({ state: hex(challenge), method: CHALLENGE_METHOD, memo: JSON.stringify({ user: holder.user.id, key }), returnTo: "", createdAt: now() });
        const known = await authenticatorsOf(holder.user.id);
        const get: PasskeyRequest = {
          challenge, rpId: expected.rpId, timeout: CEREMONY_LIFE, userVerification: "required",
          allowCredentials: known.map((entry) => ({ type: "public-key", id: entry.id })),
        };
        const create: PasskeyCreation | undefined = known.length ? undefined : {
          challenge, rp: { id: expected.rpId, name: "Open Workspace" },
          user: { id: Buffer.from(holder.user.id).toString("base64url"), name: holder.user.email ?? holder.user.name, displayName: holder.user.name },
          pubKeyCredParams: ALGORITHMS.map((alg) => ({ type: "public-key" as const, alg })),
          authenticatorSelection: { residentKey: "required", requireResidentKey: true, userVerification: "required" },
          attestation: "none", excludeCredentials: [], timeout: CEREMONY_LIFE,
        };
        return reply.send({ key, get, ...(create ? { create } : {}) });
      } catch (error) {
        return refused(reply, error);
      }
    });

    app.post<{ Body: Partial<{ jwk: unknown; name: unknown; system: unknown; places: unknown; attestation: unknown; assertion: unknown }> }>(browserRoutes.request, {
      schema: {
        summary: "Ask for this browser to be approved",
        description: "Ties the person to the browser's key by a WebAuthn answer to a challenge that names it, and asks for its approval for protected places. Carries a proof by the key (or DBSC's credential, when the key is the browser's own). Answers the browser.",
        tags: ["identity"],
      },
    }, async (request, reply) => {
      noStore(reply);
      const holder = await personOf(request, reply);
      if (!holder) return reply;
      const at = now();
      try {
        const workspace = await workspaceOf(holder);
        if (!workspace) throw new WorkspaceError("forbidden", "You are not a member of an organization in this workspace yet.");
        const places = placesOf(request.body?.places);
        // The key is the one the request proves: a page's key by its proof, a DBSC key by its credential cookie.
        let key: string;
        let jwk: string;
        let hardware = false;
        if (request.body?.jwk) {
          const checked = await checkedProof(request.raw, at);
          if (thumbprint(publicKeyOf(request.body.jwk).jwk) !== checked.key) throw refuse("The proof is by another key.");
          key = checked.key;
          jwk = JSON.stringify(checked.jwk);
        } else {
          const bound = await proofOf(request.raw, holder.user.id);
          if (!bound?.hardware) throw refuse("Name the browser's key, or ask from a browser whose DBSC session is registered.");
          const stored = (await browsers.key(bound.key))!;
          key = stored.id;
          jwk = stored.jwk;
          hardware = true;
        }
        await webauthn(holder.user, key, { attestation: request.body?.attestation, assertion: request.body?.assertion }, at);
        const known = await browsers.key(key);
        if (known && (known.user !== holder.user.id || known.revokedAt !== undefined)) throw new WorkspaceError("forbidden", "This browser's key was revoked. Clear the site's data in this browser to make a new one.");
        await browsers.putKey({
          id: key, user: holder.user.id, jwk, hardware, name: text(request.body?.name, "Browser"), system: text(request.body?.system, "Unknown system"),
          createdAt: known?.createdAt ?? at, verifiedAt: at,
        });
        const existing = await browsers.approvals({ key, workspace });
        for (const place of places) {
          const there = existing.find((entry) => entry.place.type === place.type && entry.place.id === place.id);
          // An approval that stands is not asked again; anything else waits for an approver anew.
          if (there?.state === "approved" && (there.expiresAt ?? 0) > at) continue;
          await browsers.putApproval({ id: there?.id ?? randomUUID(), workspace, user: holder.user.id, key, place, state: "pending", requestedAt: at });
        }
        const context = personIn(workspace, holder, request.id);
        await record(context, "identity.browser.request", key, { hardware, address: addressOf(request.raw) });
        await publish(context, browserEvents.requested.type, { key, user: holder.user.id, places, hardware });
        const stored = (await browsers.key(key))!;
        return reply.send(viewOf(stored, await browsers.approvals({ key }), undefined, key));
      } catch (error) {
        return refused(reply, error);
      }
    });

    app.post<{ Body: Partial<{ assertion: unknown; attestation: unknown }> }>(browserRoutes.verify, {
      schema: {
        summary: "Verify this browser's person again",
        description: "A WebAuthn answer to a challenge that names this browser's key renews its verification (ENT-023): a browser whose key is not bound to hardware needs one within the protection's interval, and an export may ask for one each time. Carries a proof by the key.",
        tags: ["identity"],
      },
    }, async (request, reply) => {
      noStore(reply);
      const holder = await personOf(request, reply);
      if (!holder) return reply;
      const at = now();
      try {
        const bound = await browserOf(request.raw, holder.user.id);
        if (!bound) throw refuse("This browser carries no proof of an approved key.");
        const standing = await browsers.key(bound.key);
        if (!standing || standing.revokedAt !== undefined) throw new WorkspaceError("forbidden", "This browser was revoked or never asked for approval.");
        await webauthn(holder.user, bound.key, { assertion: request.body?.assertion, attestation: request.body?.attestation }, at);
        await browsers.verified(bound.key, at);
        const workspace = await workspaceOf(holder);
        if (workspace) await record(personIn(workspace, holder, request.id), "identity.browser.verify", bound.key, { hardware: bound.hardware, address: addressOf(request.raw) });
        return reply.send(viewOf((await browsers.key(bound.key))!, await browsers.approvals({ key: bound.key }), undefined, bound.key));
      } catch (error) {
        return refused(reply, error);
      }
    });

    app.post<{ Body: Partial<{ key: unknown; assertion: unknown }> }>(browserRoutes.revoke, {
      schema: {
        summary: "Revoke one of my browsers",
        description: "Revokes a lost browser from another (ENT-026), after signing in again within the organization's minutes and a WebAuthn answer to a challenge that names the key to revoke. Its approvals and bound credentials end at once; its collaboration connections close within five seconds.",
        tags: ["identity"],
      },
    }, async (request, reply) => {
      noStore(reply);
      const holder = await personOf(request, reply);
      if (!holder) return reply;
      const at = now();
      try {
        const key = typeof request.body?.key === "string" ? request.body.key : "";
        const stored = key ? await browsers.key(key) : undefined;
        if (!stored || stored.user !== holder.user.id) throw new WorkspaceError("not_found", "You have no such browser.");
        const workspace = await workspaceOf(holder);
        const minutes = await options.configuration?.value<number>("identity.browserRevokeSignInMinutes", workspace ? { organization: workspace } : undefined).catch(() => undefined) ?? 10;
        if (holder.signedInAt === undefined || at - holder.signedInAt > minutes * MINUTE) {
          return reply.code(403).send({ code: "forbidden", message: `Sign in again first: revoking a browser needs a sign-in in the last ${minutes} minutes.`, detail: { signInAgain: true } });
        }
        await webauthn(holder.user, key, { assertion: request.body?.assertion }, at);
        if (stored.revokedAt === undefined) {
          await browsers.revokeKey(key, holder.user.id, at);
          for (const organization of await memberships.of(holder.user.id).catch(() => [])) {
            const context = personIn(organization.id, holder, request.id);
            await record(context, "identity.browser.revoke", key, { hardware: stored.hardware, address: addressOf(request.raw), reason: "revoked by its person from another browser" });
            await publish(context, browserEvents.revoked.type, { key, user: holder.user.id, places: [], whole: true });
          }
        }
        return reply.send(viewOf((await browsers.key(key))!, await browsers.approvals({ key })));
      } catch (error) {
        return refused(reply, error);
      }
    });

    app.get<{ Querystring: { dbsc?: string } }>(browserRoutes.current, {
      schema: {
        summary: "This browser, as its proof shows it",
        description: "The browser the request proves it is, by a proof or by DBSC's credential, or null. With dbsc=1 and no DBSC session yet, the answer asks the browser to register one (Secure-Session-Registration), which a browser that offers DBSC does by itself.",
        tags: ["identity"], querystring: { type: "object", properties: { dbsc: { type: "string" } } },
      },
    }, async (request, reply) => {
      noStore(reply);
      const holder = await personOf(request, reply);
      if (!holder) return reply;
      const bound = await browserOf(request.raw, holder.user.id);
      const stored = bound ? await browsers.key(bound.key) : undefined;
      if (!bound && request.query.dbsc === "1") {
        const challenge = random(24);
        const at = now();
        await browsers.claim(hex(challenge), "dbsc-challenge", at + CEREMONY_LIFE, at);
        const offer = `(ES256);path="${browserRoutes.dbscRegistration}";challenge="${challenge}"`;
        // Both names: the draft's earlier one and the one Chrome ships.
        reply.header("Secure-Session-Registration", offer).header("Sec-Session-Registration", offer);
      }
      return reply.send({ browser: stored ? viewOf(stored, await browsers.approvals({ key: stored.id }), undefined, stored.id) : null });
    });

    /** The DBSC credential cookie for a key: lives five minutes, kept here as its hash. */
    async function issueCredential(key: string, at: number) {
      const value = random();
      await browsers.claim(hex(value), "dbsc-credential", at + BOUND_CREDENTIAL_MS, at, key);
      await browsers.proved(key, at);
      return cookie(boundCookie, value, { seconds: BOUND_CREDENTIAL_MS / 1000, secure });
    }
    const sessionConfig = (key: string) => ({
      session_identifier: key, refresh_url: browserRoutes.dbscRefresh,
      scope: { origin: page.origin, include_site: false, scope_specification: [] },
      credentials: [{ type: "cookie", name: boundCookie, attributes: `Path=/; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}` }],
    });
    const dbscResponse = (request: FastifyRequest) => {
      const value = request.headers["secure-session-response"] ?? request.headers["sec-session-response"];
      return Array.isArray(value) ? value[0] : value;
    };

    app.post(browserRoutes.dbscRegistration, {
      schema: {
        summary: "Register a DBSC session",
        description: "Where a browser that offers Device Bound Session Credentials registers the key it keeps in hardware, with a JWT that key signed over the challenge it was given. Answers the session's configuration and its first credential cookie.",
        tags: ["identity"],
      },
    }, async (request, reply) => {
      noStore(reply);
      const holder = await personOf(request, reply);
      if (!holder) return reply;
      const at = now();
      try {
        const { jwk, claims } = readSignedJwt(dbscResponse(request), "dbsc+jwt");
        if (typeof claims.jti !== "string" || !await browsers.take(hex(claims.jti), "dbsc-challenge", at)) throw refuse("The registration answers no challenge given here.");
        const key = thumbprint(jwk);
        const known = await browsers.key(key);
        if (known && (known.user !== holder.user.id || known.revokedAt !== undefined)) throw refuse("This key is not the person's.");
        // Not verified yet: the page ties the person to it with WebAuthn before anything is asked for it.
        if (!known) await browsers.putKey({ id: key, user: holder.user.id, jwk: JSON.stringify(jwk), hardware: true, name: "Browser", system: "Unknown system", createdAt: at, verifiedAt: 0 });
        return reply.header("Set-Cookie", await issueCredential(key, at)).send(sessionConfig(key));
      } catch (error) {
        return refused(reply, error);
      }
    });

    app.post(browserRoutes.dbscRefresh, {
      schema: {
        summary: "Refresh a DBSC session's credential",
        description: "The browser asks with its session's id and is given a challenge; it asks again with a JWT its hardware key signed over that challenge, and gets a credential cookie for five more minutes. A revoked key gets none.",
        tags: ["identity"],
      },
    }, async (request, reply) => {
      noStore(reply);
      const holder = await personOf(request, reply);
      if (!holder) return reply;
      const at = now();
      const sessionId = String(request.headers["secure-session-id"] ?? request.headers["sec-session-id"] ?? "");
      const stored = sessionId ? await browsers.key(sessionId) : undefined;
      if (!stored || stored.user !== holder.user.id || stored.revokedAt !== undefined || !stored.hardware) return reply.code(403).send({ code: "forbidden", message: "This session's key is not standing." });
      const answer = dbscResponse(request);
      if (!answer) {
        const challenge = random(24);
        await browsers.claim(hex(challenge), "dbsc-challenge", at + CEREMONY_LIFE, at, stored.id);
        const header = `"${challenge}";id="${stored.id}"`;
        return reply.code(403).header("Secure-Session-Challenge", header).header("Sec-Session-Challenge", header).send();
      }
      try {
        const { jwk, claims } = readSignedJwt(answer, "dbsc+jwt");
        if (thumbprint(jwk) !== stored.id) throw refuse("The answer is by another key.");
        const taken = typeof claims.jti === "string" ? await browsers.take(hex(claims.jti), "dbsc-challenge", at) : undefined;
        if (!taken || taken.key !== stored.id) throw refuse("The answer answers no challenge given here.");
        return reply.header("Set-Cookie", await issueCredential(stored.id, at)).send(sessionConfig(stored.id));
      } catch (error) {
        return refused(reply, error);
      }
    });
  }

  /** A person's own browsers, as the account's security page lists them (identity.browser.list). */
  const capabilities: Capability[] = [{
    definition: protectionCapabilities.browsers,
    run: (async (_input: unknown, context: ExecutionContext) => {
      const mine = await browsers.keysOf(context.actor.id);
      const approvals = await browsers.approvals({ user: context.actor.id });
      return { browsers: mine.filter((entry) => entry.verifiedAt > 0).map((entry) => viewOf(entry, approvals, undefined, context.browser?.key)) };
    }) as Capability["run"],
  }];

  return { keys, browserOf, serve, capabilities };
}
