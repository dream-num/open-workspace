import { createHash, createPrivateKey, createPublicKey, generateKeyPair, randomBytes, randomUUID, sign, timingSafeEqual, verify, type KeyObject } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { promisify } from "node:util";
import type { FastifyInstance, FastifyReply } from "fastify";
import { routes, type User } from "@open-workspace/core/api";
import type { ConfigDefinition } from "@open-workspace/core/configuration";
import type { ExecutionContext } from "@open-workspace/core/context";
import { isWorkspaceError, WorkspaceError } from "@open-workspace/core/errors";
import { administers } from "@open-workspace/core/organization";
import {
  OPENID_SCOPE, SSO_APP_RESOURCE, SSO_SIGN_IN_AUDIT, signInServiceEvents, signInServiceRoutes, signingKeyCapabilities, ssoAppCapabilities, ssoClaims,
  type SigningKey, type SsoApp, type SsoAppIssue, type SsoClaim,
} from "@open-workspace/core/sign-in-service";
import type { AuditRepository } from "@open-workspace/server-core/audit";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { ConfigurationService } from "@open-workspace/server-core/config/service";
import type { SecretStore } from "@open-workspace/server-core/config/secrets";
import type { Events } from "@open-workspace/server-core/events";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type { TransportRequest } from "@open-workspace/server-core/transport";
import type { AppsRepository, SsoAppEntry, StoredSigningKey, StoredSsoApp } from "./apps-repository.ts";
import { attemptLimits, Blocked } from "./attempts.ts";
import type { SessionHolder } from "./repository.ts";

/*
 * The workspace as a sign-in service for the company's other tools (K8, decision 0059; ACC-009): OpenID Connect
 * Core 1.0, Discovery 1.0 and RP-Initiated Logout 1.0 on the OAuth 2.1 authorization server of apps.ts. The steps a
 * tool's sign-in shares with an app's (the authorization endpoint, the page's question, the token endpoint) stay in
 * apps.ts and ask here what is a sign-in app's own.
 *
 * What holds here, and why:
 *
 *  - A sign-in app is registered by an organization's administrators, for that organization alone. It signs in only
 *    the organization's active members, comes back only to the addresses registered, compared exactly, and receives
 *    only the details the administrators allowed: whatever it asks for beyond them is dropped, never granted.
 *  - Its secret, for a confidential app, is 32 random bytes of the server's making, shown once and kept as its
 *    SHA-256, compared in constant time; failures count under the app and the address with the limits every other
 *    credential has (attempts.ts).
 *  - ID tokens are signed with RS256 by a key whose private half is in the sealed secrets and nowhere else, not in a
 *    log, an answer or an event. A key signs for the deployment's rotation period; its successor is published an hour
 *    before it signs, so that a tool caching the key set has it in time, and a retired key stays published a day
 *    longer than the last token it signed lives. `iss`, `aud`, `azp`, `exp`, `iat`, `auth_time`, `nonce` and
 *    `at_hash` are set as Core 1.0 (2, 3.1.3.6) has them.
 *  - The access token a sign-in app gets reaches the user's details and nothing else: identify() refuses it for the
 *    API and MCP. Its details are read afresh on each call, so a person removed, an app disabled or a detail taken
 *    away holds from the next call.
 *  - Signing out ends the workspace's session only for a hint the workspace signed for the very person the browser's
 *    session is, or on the person's own answer on the workspace's page; it returns only to an address the app
 *    registered for that.
 */

const DAY = 24 * 60 * 60 * 1000;
/** How long an ID token is good for, as Google's are. */
export const ID_TOKEN_LIFE = 60 * 60 * 1000;
/** How long a key set may be cached, and so how long before it signs a new key is published. */
const JWKS_MAX_AGE = 60 * 60;
const PUBLISH_AHEAD = JWKS_MAX_AGE * 1000;
/** A key that no longer signs stays published until the last token it signed has run out, and a day more. */
const KEEP_RETIRED = ID_TOKEN_LIFE + DAY;
/** How far a hint's clocks and ours may differ. */
const CLOCK_SKEW = 5 * 60 * 1000;
const generate = promisify(generateKeyPair);

const sha256 = (value: string) => createHash("sha256").update(value).digest();
const hex = (value: string) => sha256(value).toString("hex");
const base64url = (value: Buffer | string) => Buffer.from(value).toString("base64url");
/** What a secret is compared with when there is none to compare with, so that the work is the same. */
const NO_SECRET = sha256(randomBytes(32).toString("base64url"));
const loopback = new Set(["127.0.0.1", "[::1]", "localhost"]);

/** The deployment's setting for how long a key signs before the next one takes over. */
export const signInServiceSettings: ConfigDefinition[] = [{
  // Okta rotates the keys of its authorization servers about four times a year; Google and Microsoft do not publish a period.
  key: "identity.signingKeyRotationDays", version: 1, type: "integer", label: "Days a key signs ID tokens before the next one takes over",
  description: "How many days the workspace signs ID tokens with one key before a new one, published an hour ahead, takes over. The previous key stays published for the ID tokens it signed.",
  default: 90, minimum: 1, maximum: 365, scopes: [], effect: "live",
}];

/** An address a sign-in app may return to: HTTPS, or HTTP at a loopback address, with no fragment. Compared exactly afterwards. */
export function acceptableToolAddress(uri: string) {
  if (typeof uri !== "string" || uri.length > 2000 || !URL.canParse(uri)) return false;
  const address = new URL(uri);
  if (address.hash || address.username || address.password) return false;
  return address.protocol === "https:" || (address.protocol === "http:" && loopback.has(address.hostname));
}

/** The scopes a sign-in asks for, in their order, or undefined when one is not a sign-in's or `openid` is missing. */
export function signInScopes(value: unknown): string[] | undefined {
  if (typeof value !== "string") return undefined;
  const asked = [...new Set(value.split(" ").filter(Boolean))];
  const known: string[] = [OPENID_SCOPE, ...ssoClaims];
  if (!asked.includes(OPENID_SCOPE) || !asked.every((scope) => known.includes(scope))) return undefined;
  return known.filter((scope) => asked.includes(scope));
}

/** The OpenID Connect parameters of an authorization request, checked: an answer it cannot carry is `invalid_request`. */
/** `maxAge` in seconds, as the request has it; `authAfter` in milliseconds, as the authorization endpoint stamped it. */
export interface SignInParameters { nonce?: string; prompt: string[]; maxAge?: number; authAfter?: number }
export function signInParameters(input: { nonce?: unknown; prompt?: unknown; max_age?: unknown; auth_after?: unknown }): SignInParameters | string {
  const nonce = input.nonce === undefined || input.nonce === "" ? undefined : input.nonce;
  if (nonce !== undefined && (typeof nonce !== "string" || nonce.length > 512)) return "nonce is a string of at most 512 characters.";
  const prompt = typeof input.prompt === "string" ? [...new Set(input.prompt.split(" ").filter(Boolean))] : [];
  if (!prompt.every((value) => ["none", "login", "consent", "select_account"].includes(value))) return "prompt may be none, login, consent or select_account.";
  if (prompt.includes("none") && prompt.length > 1) return "prompt=none asks for nothing to be shown, so it stands alone.";
  const number = (value: unknown) => value === undefined || value === "" ? undefined : /^\d{1,15}$/.test(String(value)) ? Number(value) : NaN;
  const maxAge = number(input.max_age);
  const authAfter = number(input.auth_after);
  if (Number.isNaN(maxAge) || Number.isNaN(authAfter)) return "max_age is a whole number of seconds.";
  return { ...(nonce !== undefined ? { nonce: nonce as string } : {}), prompt, ...(maxAge !== undefined ? { maxAge } : {}), ...(authAfter !== undefined ? { authAfter } : {}) };
}

/**
 * The earliest time a session may have started for this request, in milliseconds. The authorization endpoint stamps
 * it as `auth_after` from `prompt=login` and `max_age` when it sees the request, so that the sign-in the person makes
 * afterwards counts; without the stamp, `max_age` counts from now.
 */
export const signedInAfter = (parameters: SignInParameters, now: number) => Math.max(
  parameters.authAfter ?? (parameters.maxAge !== undefined ? now - parameters.maxAge * 1000 : 0),
  parameters.prompt.includes("login") && parameters.authAfter === undefined ? now : 0);

/* ---- JSON Web Tokens with RS256 ---- */

function decodedPart(part: string | undefined): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(Buffer.from(part ?? "", "base64url").toString("utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  } catch { return undefined; }
}

/** Refused while the deployment keeps no sealed secrets, where a signing key's private half would go. */
export class SigningUnavailable extends Error {}

/**
 * The keys ID tokens are signed with. Each private half is sealed in the deployment's secrets and opened only to
 * sign; the public halves are the JWKS.
 */
export function signingKeys(options: { repository: AppsRepository; secrets?: SecretStore; rotationDays(): Promise<number> }) {
  const { repository, secrets } = options;
  const opened = new Map<string, KeyObject>();
  let making: Promise<StoredSigningKey> | undefined;

  async function make(signsFrom: number, now: number): Promise<StoredSigningKey> {
    if (!secrets) throw new SigningUnavailable("This server keeps no sealed secrets, so it has nowhere to keep a signing key.");
    const { publicKey, privateKey } = await generate("rsa", { modulusLength: 2048 });
    const kid = randomBytes(16).toString("base64url");
    const jwk = { ...publicKey.export({ format: "jwk" }), kid, alg: "RS256", use: "sig" };
    const reference = await secrets.write(privateKey.export({ type: "pkcs8", format: "pem" }) as string);
    const key: StoredSigningKey = { kid, algorithm: "RS256", publicKey: JSON.stringify(jwk), privateKey: reference, createdAt: now, signsFrom };
    await repository.putSigningKey(key);
    opened.set(kid, privateKey);
    return key;
  }
  /** One key is made at a time in this process. Another machine may make one at the same moment: both are published, and the newest signs. */
  const once = (work: () => Promise<StoredSigningKey>) => making ??= work().finally(() => { making = undefined; });
  const newest = (keys: StoredSigningKey[], now: number) =>
    keys.filter((key) => key.signsFrom <= now && key.retiredAt === undefined).sort((left, right) => right.signsFrom - left.signsFrom || right.kid.localeCompare(left.kid))[0];
  const published = (keys: StoredSigningKey[], now: number) => keys.filter((key) => key.retiredAt === undefined || key.retiredAt + KEEP_RETIRED > now);

  /** Forgets the keys that are no longer published, and their sealed private halves with them. */
  async function forget(now: number) {
    for (const reference of await repository.dropSigningKeys(now - KEEP_RETIRED)) await secrets?.write("", reference).catch(() => undefined);
  }

  /** The key that signs now, making the first one, retiring those it replaced, and publishing the next one when its time comes. */
  async function current(now: number): Promise<StoredSigningKey> {
    const keys = await repository.signingKeys();
    const signing = newest(keys, now) ?? await once(() => make(now, now));
    // A newer key took over: the ones before it retire, and stay published a while for the tokens they signed.
    if (keys.some((key) => key.kid !== signing.kid && key.retiredAt === undefined && key.signsFrom <= signing.signsFrom)) {
      await repository.retireSigningKeys(signing.kid, signing.signsFrom);
    }
    const rotation = Math.max(1, await options.rotationDays()) * DAY;
    if (!keys.some((key) => key.signsFrom > signing.signsFrom) && now >= signing.signsFrom + rotation - PUBLISH_AHEAD) {
      await once(() => make(now + PUBLISH_AHEAD, now));
    }
    await forget(now);
    return signing;
  }

  async function privateOf(key: StoredSigningKey) {
    const known = opened.get(key.kid);
    if (known) return known;
    const pem = await secrets?.read(key.privateKey);
    if (!pem) throw new SigningUnavailable("The signing key's private half cannot be opened with this server's key.");
    const opening = createPrivateKey(pem);
    opened.set(key.kid, opening);
    return opening;
  }

  return {
    current,
    /** A JSON Web Token of `claims`, signed with the current key. */
    async sign(claims: Record<string, unknown>, now: number) {
      const key = await current(now);
      const input = `${base64url(JSON.stringify({ alg: "RS256", typ: "JWT", kid: key.kid }))}.${base64url(JSON.stringify(claims))}`;
      return `${input}.${sign("sha256", Buffer.from(input), await privateOf(key)).toString("base64url")}`;
    },
    /** The claims of a token this workspace signed with a key it still publishes; undefined for anything else. Expiry is the caller's to check. */
    async verify(token: string, now: number): Promise<Record<string, unknown> | undefined> {
      const [head, body, signature, ...rest] = typeof token === "string" ? token.split(".") : [];
      if (rest.length || !head || !body || !signature) return undefined;
      const header = decodedPart(head);
      // The algorithm is the workspace's, never the token's choice.
      if (header?.alg !== "RS256" || typeof header.kid !== "string") return undefined;
      const key = published(await repository.signingKeys(), now).find((entry) => entry.kid === header.kid);
      if (!key) return undefined;
      try {
        const good = verify("sha256", Buffer.from(`${head}.${body}`), createPublicKey({ key: JSON.parse(key.publicKey), format: "jwk" }), Buffer.from(signature, "base64url"));
        return good ? decodedPart(body) : undefined;
      } catch { return undefined; }
    },
    /** The public keys, as a JSON Web Key Set. */
    async jwks(now: number) {
      await current(now);
      return { keys: published(await repository.signingKeys(), now).map((key) => JSON.parse(key.publicKey) as Record<string, unknown>) };
    },
    async list(now: number): Promise<SigningKey[]> {
      const signing = await current(now);
      return published(await repository.signingKeys(), now).map((key) => ({
        kid: key.kid, algorithm: "RS256" as const, createdAt: key.createdAt, signsFrom: key.signsFrom,
        ...(key.retiredAt !== undefined ? { retiredAt: key.retiredAt } : {}), current: key.kid === signing.kid,
      }));
    },
    /** A key that signs from now; the previous ones retire, or with `withdraw` leave the published set at once. */
    async rotate(withdraw: boolean, now: number) {
      const key = await once(() => make(now, now));
      const withdrawn = withdraw ? await repository.withdrawSigningKeys(key.kid, now) : [];
      if (!withdraw) await repository.retireSigningKeys(key.kid, now);
      for (const kid of withdrawn) opened.delete(kid);
      await forget(now);
      return { key, withdrawn };
    },
  };
}

/* ---- the provider ---- */

export interface SignInServiceOptions {
  /** The page's address; its origin is the issuer. */
  page: URL;
  repository: AppsRepository;
  memberships: Memberships;
  configuration?: ConfigurationService;
  secrets?: SecretStore;
  events?: Events;
  audit?: AuditRepository;
  holderOf(request: IncomingMessage): Promise<SessionHolder | undefined>;
  /** Ends the session of the request's browser and answers the cookie that forgets it. */
  endSession(request: IncomingMessage): Promise<string>;
  requireEncrypted?: (workspace: string, request?: TransportRequest) => Promise<void>;
}

/** Refused at the token endpoint: an OAuth error (RFC 6749, 5.2), with how long to wait when attempts are blocked. */
export class SignInRefusal extends Error {
  readonly error: string;
  readonly status: number;
  readonly retryAfter?: number;
  constructor(error: string, description: string, status = 400, retryAfter?: number) {
    super(description);
    this.error = error;
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

export function signInService(options: SignInServiceOptions) {
  const { page, repository, memberships, configuration, events, audit } = options;
  const issuer = page.origin;
  const endpoint = (path: string) => `${issuer}${path}`;
  const setting = async (key: string, fallback: number) => {
    const value = await configuration?.value<number>(key).catch(() => undefined);
    return typeof value === "number" && Number.isFinite(value) ? value : fallback;
  };
  const keys = signingKeys({ repository, secrets: options.secrets, rotationDays: () => setting("identity.signingKeyRotationDays", 90) });
  const limits = attemptLimits(repository, setting);
  const appKey = (id: string) => `ssoapp:${hex(id)}`;

  /** The details of a person for the scopes granted and allowed, read now. A detail the app was not allowed is never there. */
  async function claimsOf(user: User, emailVerified: boolean, app: SsoAppEntry, scopes: string[]) {
    const allowed = (claim: SsoClaim) => scopes.includes(claim) && app.claims.includes(claim);
    const claims: Record<string, unknown> = { sub: user.id };
    if (allowed("profile")) Object.assign(claims, { name: user.name, ...(user.picture ? { picture: user.picture } : {}) });
    if (allowed("email") && user.email) Object.assign(claims, { email: user.email, email_verified: emailVerified });
    if (allowed("groups")) claims.groups = await memberships.groupsOf(app.workspace, user.id);
    return claims;
  }
  /** Whether the person is an active member of the app's organization now. */
  const member = async (app: { workspace: string }, userId: string) => (await memberships.of(userId)).some((entry) => entry.id === app.workspace);

  /**
   * Checks a confidential app's secret at the token endpoint, by HTTP Basic or in the form. A public app sends none.
   * Every failure gets the same answer, and the app and the address are slowed after too many.
   */
  async function authenticate(app: SsoAppEntry, secret: string | undefined, address: string, now: number) {
    const keyed = [appKey(app.id), `address:${address.slice(0, 64)}`];
    try {
      await limits.admit(keyed, now);
    } catch (error) {
      if (error instanceof Blocked) throw new SignInRefusal("slow_down", error.message, 429, error.retryAfter);
      throw error;
    }
    let good: boolean;
    if (app.secretHash) {
      const presented = sha256(secret ?? "");
      const stored = Buffer.from(app.secretHash, "hex");
      good = secret !== undefined && stored.length === presented.length && timingSafeEqual(stored, presented);
    } else {
      timingSafeEqual(NO_SECRET, sha256(secret ?? ""));
      // A public app proves itself with PKCE; one that sends a secret is not the app registered.
      good = secret === undefined;
    }
    if (!good || app.state !== "active") {
      await limits.fail(appKey(app.id), address, now);
      throw new SignInRefusal("invalid_client", "The client's credential is not valid.", 401);
    }
    await limits.clear(appKey(app.id));
  }

  /**
   * The ID token for a sign-in, with the claims of what was granted and allowed. `accessToken` gives `at_hash`; the
   * person and whether their address was verified are read with the token it was made for.
   */
  async function idToken(app: SsoAppEntry, user: User, emailVerified: boolean, scopes: string[], code: { nonce?: string; authTime?: number }, accessToken: string, now: number) {
    const iat = Math.floor(now / 1000);
    const digest = sha256(accessToken);
    return keys.sign({
      iss: issuer, ...(await claimsOf(user, emailVerified, app, scopes)), aud: app.id, azp: app.id, iat, exp: iat + ID_TOKEN_LIFE / 1000,
      auth_time: Math.floor((code.authTime ?? now) / 1000), ...(code.nonce !== undefined ? { nonce: code.nonce } : {}),
      at_hash: digest.subarray(0, digest.length / 2).toString("base64url"),
    }, now);
  }

  /** Records a person's sign-in to a tool in the organization's audit log, by ids alone. */
  async function recordSignIn(app: SsoAppEntry, user: User, grant: string, requestId: string, now: number) {
    await audit?.add({
      id: randomUUID(), workspace: app.workspace, at: now, actor: { id: user.id, name: user.name, kind: "person" }, channel: "http",
      capability: SSO_SIGN_IN_AUDIT, outcome: "done", requestId, delegation: { client: app.id, name: app.name, grant },
      operation: { service: "identity", resource: { workspace: app.workspace, type: SSO_APP_RESOURCE, id: app.id } },
    }).catch(() => undefined);
  }

  const discovery = () => ({
    issuer,
    authorization_endpoint: endpoint(routes.oauthAuthorize),
    token_endpoint: endpoint(routes.oauthToken),
    userinfo_endpoint: endpoint(signInServiceRoutes.userinfo),
    jwks_uri: endpoint(signInServiceRoutes.jwks),
    end_session_endpoint: endpoint(signInServiceRoutes.logout),
    revocation_endpoint: endpoint(routes.oauthRevoke),
    scopes_supported: [OPENID_SCOPE, ...ssoClaims],
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    grant_types_supported: ["authorization_code"],
    subject_types_supported: ["public"],
    id_token_signing_alg_values_supported: ["RS256"],
    token_endpoint_auth_methods_supported: ["client_secret_basic", "client_secret_post", "none"],
    code_challenge_methods_supported: ["S256"],
    prompt_values_supported: ["none", "login", "consent", "select_account"],
    claims_supported: ["sub", "iss", "aud", "azp", "exp", "iat", "auth_time", "nonce", "at_hash", "name", "picture", "email", "email_verified", "groups"],
    claims_parameter_supported: false, request_parameter_supported: false, request_uri_parameter_supported: false,
    authorization_response_iss_parameter_supported: true,
  });

  function serve(app: FastifyInstance) {
    const unavailable = (reply: FastifyReply, error: unknown) => {
      if (!(error instanceof SigningUnavailable)) throw error;
      console.warn(`Signing ID tokens is not possible: ${error.message}`);
      return reply.code(503).header("Cache-Control", "no-store").send({ error: "temporarily_unavailable", error_description: "This workspace cannot sign ID tokens now." });
    };
    app.get(signInServiceRoutes.discovery, { schema: { hide: true } }, async (_request, reply) => reply.header("Cache-Control", `public, max-age=${JWKS_MAX_AGE}`).send(discovery()));
    app.get(signInServiceRoutes.jwks, { schema: { summary: "The keys ID tokens are signed with", tags: ["oauth"], hide: true } }, async (_request, reply) => {
      try {
        return reply.header("Cache-Control", `public, max-age=${JWKS_MAX_AGE}`).send(await keys.jwks(Date.now()));
      } catch (error) { return unavailable(reply, error); }
    });

    // The user's details, for the access token a sign-in app was given (Core 1.0, 5.3).
    const userinfo = async (request: { headers: IncomingMessage["headers"]; raw: IncomingMessage }, reply: FastifyReply) => {
      reply.header("Cache-Control", "no-store");
      const refuse = (status: number, error?: string) =>
        reply.code(status).header("WWW-Authenticate", error ? `Bearer error="${error}"` : "Bearer").send(error ? { error } : {});
      const match = /^Bearer\s+([\w\-.~+/]+=*)$/i.exec(request.headers.authorization ?? "");
      if (!match) return refuse(401);
      const now = Date.now();
      const held = await repository.token(hex(match[1]));
      if (!held || held.kind !== "access" || held.revokedAt || held.expiresAt <= now || held.grant.revokedAt) return refuse(401, "invalid_token");
      if (!held.signIn || !held.grant.scopes.includes(OPENID_SCOPE)) return refuse(403, "insufficient_scope");
      const sso = await repository.ssoApp(held.client.id);
      if (!sso || sso.state !== "active" || sso.workspace !== held.grant.workspace || !await member(sso, held.user.id)) return refuse(401, "invalid_token");
      try {
        await options.requireEncrypted?.(held.grant.workspace, request.raw);
      } catch (error) {
        if (isWorkspaceError(error)) {
          const code = error.code === "unavailable" ? "temporarily_unavailable" : "access_denied";
          return reply.code(error.code === "unavailable" ? 503 : 403).send({ error: code, error_description: error.message, message: error.message });
        }
        throw error;
      }
      await repository.touchGrant(held.grant.id, now);
      return reply.send(await claimsOf(held.user, held.emailVerified === true, sso, held.grant.scopes));
    };
    app.get(signInServiceRoutes.userinfo, { schema: { summary: "The user's details", tags: ["oauth"], hide: true } }, userinfo);
    app.post(signInServiceRoutes.userinfo, { schema: { summary: "The user's details", tags: ["oauth"], hide: true } }, userinfo);

    // RP-Initiated Logout 1.0: by GET or by a form, and the person's own answer from the workspace's page as JSON.
    void app.register(async (scope) => {
      scope.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string" }, (_request, body, done) => {
        done(null, Object.fromEntries(new URLSearchParams(body as string)));
      });
      const logout = async (request: { method: string; query: unknown; body: unknown; headers: IncomingMessage["headers"]; raw: IncomingMessage }, reply: FastifyReply) => {
        reply.header("Cache-Control", "no-store");
        const raw = (request.method === "POST" ? request.body : request.query) as Record<string, unknown> | undefined;
        const value = (name: string) => typeof raw?.[name] === "string" && raw[name] !== "" ? raw[name] as string : undefined;
        const fromPage = request.method === "POST" && request.headers.origin === page.origin && (raw?.confirm === true || raw?.confirm === "true");
        const refuse = (message: string) => reply.code(400).type("text/plain; charset=utf-8").send(`This request to sign out cannot be used: ${message}`);
        const now = Date.now();
        const hintText = value("id_token_hint");
        const hint = hintText ? await keys.verify(hintText, now) : undefined;
        // A hint names who it was for; one that ran out still does, so expiry is not held against it, but its issuer is.
        if (hintText && (!hint || hint.iss !== issuer || typeof hint.sub !== "string" || (typeof hint.iat === "number" && hint.iat * 1000 > now + CLOCK_SKEW))) {
          return refuse("id_token_hint is not an ID token this workspace issued.");
        }
        const audience = hint ? [hint.aud].flat().filter((entry): entry is string => typeof entry === "string") : [];
        const clientId = value("client_id") ?? audience[0];
        if (value("client_id") && hint && !audience.includes(value("client_id")!)) return refuse("client_id is not the app the hint was issued to.");
        const sso = clientId ? await repository.ssoApp(clientId) : undefined;
        if (clientId && !sso) return refuse("there is no sign-in app with this id.");
        const back = value("post_logout_redirect_uri");
        // Only an address the app registered for signing out, exactly as registered; otherwise nobody is sent anywhere.
        if (back && (!sso || !sso.logoutUris.includes(back))) return refuse("post_logout_redirect_uri is not an address the app registered for signing out.");
        let target = new URL(page);
        target.hash = "/";
        if (back) {
          target = new URL(back);
          if (value("state")) target.searchParams.set("state", value("state")!);
        }
        const go = (cookie?: string) => {
          if (cookie) reply.header("Set-Cookie", cookie);
          return fromPage ? reply.send({ redirect: target.href }) : reply.redirect(target.href);
        };
        const holder = await options.holderOf(request.raw);
        if (!holder) return go();
        // The session ends for a hint the workspace signed for this very person, or on the person's own answer here.
        if (fromPage || hint?.sub === holder.user.id) return go(await options.endSession(request.raw));
        // Anyone could link here: the page asks the person first, with what was checked above and nothing else.
        const ask = new URL(page);
        const asked = new URLSearchParams([
          ...(sso ? [["client_id", sso.id] as [string, string]] : []), ...(back ? [["post_logout_redirect_uri", back] as [string, string]] : []),
          ...(value("state") ? [["state", value("state")!] as [string, string]] : []),
        ]);
        ask.hash = `/end-session${asked.toString() ? `?${asked}` : ""}`;
        return reply.redirect(ask.href);
      };
      const schema = { summary: "Sign out", description: "RP-Initiated Logout 1.0: ends the workspace's session for the person a sign-in app signed in, and returns to an address the app registered.", tags: ["oauth"], hide: true };
      scope.get(signInServiceRoutes.logout, { schema }, logout);
      scope.post(signInServiceRoutes.logout, { schema }, logout);
    });
  }

  /* ---- the capabilities: an organization's sign-in apps, and the deployment's keys ---- */

  const shown = (entry: SsoAppEntry): SsoApp => ({
    id: entry.id, name: entry.name, ...(entry.uri ? { uri: entry.uri } : {}), redirectUris: entry.redirectUris, logoutUris: entry.logoutUris,
    claims: ssoClaims.filter((claim) => entry.claims.includes(claim)), kind: entry.secretHash ? "confidential" : "public",
    ...(entry.secretSetAt !== undefined && entry.secretHash ? { secretSetAt: entry.secretSetAt } : {}), state: entry.state, version: entry.version,
    createdAt: entry.createdAt, people: entry.people, ...(entry.usedAt !== undefined ? { usedAt: entry.usedAt } : {}),
  });
  const issued = (entry: SsoAppEntry, secret?: string): SsoAppIssue => ({
    app: shown(entry), ...(secret ? { secret } : {}), issuer, discovery: endpoint(signInServiceRoutes.discovery),
  });
  const administering = (context: ExecutionContext) => {
    if (!administers(context.role) && !context.scopes.includes("admin")) throw new WorkspaceError("forbidden", "Only the organization's administrators manage its sign-in apps.");
    if (context.actor.kind === "service") throw new WorkspaceError("forbidden", "A service account cannot manage sign-in apps. An administrator does that.");
  };
  const deploymentAdministering = (context: ExecutionContext) => {
    // A deployment's administrator, on the page or the command line (whose grant must say `administer` for `admin` to count).
    if (!context.scopes.includes("admin") || context.actor.kind !== "person") throw new WorkspaceError("forbidden", "Only the deployment's administrators manage the keys ID tokens are signed with.");
  };
  async function owned(store: AppsRepository, context: ExecutionContext, id: string) {
    const entry = await store.ssoApp(id);
    // An app of another organization is not there, as for anyone outside it.
    if (!entry || entry.workspace !== context.workspace) throw new WorkspaceError("not_found", "There is no such sign-in app in this organization.");
    return entry;
  }
  const addresses = (value: unknown, what: string, least: number) => {
    const list = value === undefined ? [] : Array.isArray(value) ? value : [value];
    if (list.length < least || list.length > 10) throw new WorkspaceError("invalid_input", `Give ${least ? "one to ten" : "at most ten"} ${what}.`);
    const bad = list.find((uri) => !acceptableToolAddress(uri as string));
    if (bad !== undefined) throw new WorkspaceError("invalid_input", `${String(bad)} cannot be used: an address is HTTPS, or HTTP at 127.0.0.1, [::1] or localhost, with no fragment.`);
    return [...new Set(list as string[])];
  };
  const home = (value: unknown) => {
    if (value === undefined || value === "") return undefined;
    if (typeof value !== "string" || !URL.canParse(value) || !["https:", "http:"].includes(new URL(value).protocol) || value.length > 2000) {
      throw new WorkspaceError("invalid_input", "The home page is a web address.");
    }
    return value;
  };
  const named = (value: unknown) => {
    const text = typeof value === "string" ? value.trim() : "";
    if (!text || text.length > 100) throw new WorkspaceError("invalid_input", "A name of 1 to 100 characters is needed: people are shown it before they sign in.");
    return text;
  };
  const claimsFrom = (value: unknown, fallback: string[]) => value === undefined ? fallback : ssoClaims.filter((claim) => Array.isArray(value) && value.includes(claim));
  const newSecret = () => `owc_${randomBytes(32).toString("base64url")}`;
  const publish = (context: ExecutionContext, type: string, appId: string, data: Record<string, unknown> = {}) =>
    events?.publish(context, type, { app: appId, ...data }, { subject: appId });
  const capability = <Input,>(definition: Capability["definition"], run: (input: Input, context: ExecutionContext) => unknown): Capability => ({ definition, run: run as Capability["run"] });

  type Fields = { name?: string; uri?: string; redirectUris?: string[]; logoutUris?: string[]; claims?: string[]; kind?: "confidential" | "public" };
  const capabilities: Capability[] = [
    capability<Record<string, never>>(ssoAppCapabilities.list, async (_input, context) => {
      administering(context);
      return { apps: (await repository.ssoAppsIn(context.workspace)).map(shown), issuer };
    }),
    capability<Fields & { name: string; redirectUris: string[] }>(ssoAppCapabilities.create, async (input, context) => {
      administering(context);
      const now = Date.now();
      const secret = input.kind === "public" ? undefined : newSecret();
      const entry: StoredSsoApp = {
        id: randomUUID(), workspace: context.workspace, name: named(input.name), ...(home(input.uri) ? { uri: input.uri } : {}),
        redirectUris: addresses(input.redirectUris, "addresses to return to after signing in", 1), logoutUris: addresses(input.logoutUris, "addresses to return to after signing out", 0),
        // Name and picture unless said otherwise; an address and groups only when asked for by name.
        claims: claimsFrom(input.claims, ["profile"]), ...(secret ? { secretHash: hex(secret), secretSetAt: now } : {}),
        state: "active", version: 1, createdBy: context.actor.id, createdAt: now,
      };
      return repository.atomically(async (store) => {
        await store.createSsoApp(entry);
        await publish(context, signInServiceEvents.created.type, entry.id);
        return issued((await store.ssoApp(entry.id))!, secret);
      });
    }),
    capability<Fields & { id: string; expectedVersion: number; state?: "active" | "disabled" }>(ssoAppCapabilities.update, async (input, context) => {
      administering(context);
      const now = Date.now();
      return repository.atomically(async (store) => {
        const current = await owned(store, context, input.id);
        const next: StoredSsoApp = {
          ...current, name: input.name === undefined ? current.name : named(input.name),
          uri: input.uri === undefined ? current.uri : home(input.uri),
          redirectUris: input.redirectUris === undefined ? current.redirectUris : addresses(input.redirectUris, "addresses to return to after signing in", 1),
          logoutUris: input.logoutUris === undefined ? current.logoutUris : addresses(input.logoutUris, "addresses to return to after signing out", 0),
          claims: claimsFrom(input.claims, current.claims), state: input.state ?? current.state,
        };
        const fields = (["name", "uri", "redirectUris", "logoutUris", "claims", "state"] as const)
          .filter((field) => JSON.stringify(next[field] ?? null) !== JSON.stringify(current[field] ?? null));
        if (!fields.length && current.version === input.expectedVersion) return shown(current);
        if (!await store.updateSsoApp(next, input.expectedVersion)) throw new WorkspaceError("conflict", "Someone changed this sign-in app after you opened it. Reload to see their change.");
        // Disabled: the tokens it holds stop now, and its people's grants stay for when it is enabled again.
        if (next.state === "disabled" && current.state !== "disabled") for (const grant of await store.grantsIn(context.workspace, current.id, "", 100_000)) await store.revokeTokensOf(grant.id, now);
        await publish(context, signInServiceEvents.changed.type, current.id, { fields });
        return shown((await store.ssoApp(current.id))!);
      });
    }),
    capability<{ id: string }>(ssoAppCapabilities.rotate, async (input, context) => {
      administering(context);
      const now = Date.now();
      return repository.atomically(async (store) => {
        const current = await owned(store, context, input.id);
        if (!current.secretHash) throw new WorkspaceError("invalid_input", "This app is public: it keeps no secret, and proves itself with PKCE.");
        const secret = newSecret();
        if (!await store.updateSsoApp({ ...current, secretHash: hex(secret), secretSetAt: now }, current.version)) {
          throw new WorkspaceError("conflict", "Someone changed this sign-in app at the same moment. Try again.");
        }
        await publish(context, signInServiceEvents.rotated.type, current.id);
        return issued((await store.ssoApp(current.id))!, secret);
      });
    }),
    capability<{ id: string }>(ssoAppCapabilities.remove, async (input, context) => {
      administering(context);
      return repository.atomically(async (store) => {
        const current = await store.ssoApp(input.id);
        if (!current || current.workspace !== context.workspace) return { removed: false };
        await store.removeSsoApp(current.id);
        await publish(context, signInServiceEvents.removed.type, current.id);
        return { removed: true };
      });
    }),
    capability<Record<string, never>>(signingKeyCapabilities.list, async (_input, context) => {
      deploymentAdministering(context);
      try {
        return { keys: await keys.list(Date.now()) };
      } catch (error) {
        if (error instanceof SigningUnavailable) throw new WorkspaceError("unavailable", error.message);
        throw error;
      }
    }),
    capability<{ withdraw?: boolean }>(signingKeyCapabilities.rotate, async (input, context) => {
      deploymentAdministering(context);
      const now = Date.now();
      try {
        const { key, withdrawn } = await keys.rotate(input.withdraw === true, now);
        await events?.publish(context, signInServiceEvents.keyRotated.type, { kid: key.kid, withdrawn }, { subject: key.kid });
        return { kid: key.kid, algorithm: "RS256", createdAt: key.createdAt, signsFrom: key.signsFrom, current: true } satisfies SigningKey;
      } catch (error) {
        if (error instanceof SigningUnavailable) throw new WorkspaceError("unavailable", error.message);
        throw error;
      }
    }),
  ];

  return { issuer, keys, claimsOf, member, authenticate, idToken, recordSignIn, serve, capabilities, SigningUnavailable };
}

export type SignInService = ReturnType<typeof signInService>;
