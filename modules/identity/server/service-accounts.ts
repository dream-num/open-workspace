import { createHash, createPublicKey, randomBytes, randomUUID, timingSafeEqual, verify, type KeyObject } from "node:crypto";
import type { TransportRequest } from "@open-workspace/server-core/transport";
import { isDeepStrictEqual } from "node:util";
import type { Principal, Scope, User } from "@open-workspace/core/api";
import type { OrganizationAgentProfile } from "@open-workspace/core/agent-face";
import type { ConfigDefinition } from "@open-workspace/core/configuration";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { administers } from "@open-workspace/core/organization";
import {
  CLIENT_ASSERTION_TYPE, SERVICE_ACCOUNT_RESOURCE, SHARED_AGENT, serviceAccountCapabilities, serviceAccountEvents, serviceKeyAlgorithms, serviceScopes,
  type IssuedCredential, type ServiceAccount, type ServiceAccountIssue, type ServiceCredential, type ServiceKeyAlgorithm, type ServiceScope,
} from "@open-workspace/core/service-account";
import type { AuditRepository } from "@open-workspace/server-core/audit";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { ConfigurationService } from "@open-workspace/server-core/config/service";
import type { Events } from "@open-workspace/server-core/events";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type { ServiceAccounts } from "@open-workspace/server-core/service-accounts";
import { addressKey, attemptLimits, Blocked } from "./attempts.ts";
import type { AppClient, AppGrant, AppsRepository, ServiceAccountEntry, StoredServiceAccount, StoredServiceCredential, TokenHolder } from "./apps-repository.ts";

/*
 * Service accounts (K6, decision 0056, AGF-031): an organization's own callers, and the OAuth client credentials
 * grant they sign in with (RFC 6749, section 4.4).
 *
 * What holds here, and why:
 *
 *  - A secret is made by the server from 32 random bytes, shown once in the answer that creates or rotates it, and
 *    kept only as its SHA-256. It is long and random, so a fast hash is enough: there is nothing to guess that a
 *    slow one would make dearer. A key's private half never reaches the server at all; a private key sent by
 *    mistake is refused and not kept.
 *  - A presented secret is hashed and compared with every credential of the account by `timingSafeEqual`, without
 *    stopping at the first match, and an account that does not exist costs the same work and gets the same answer.
 *    A token is looked up by its hash, as K1's are, so the time a lookup takes says nothing of the token itself.
 *  - Rotation gives the previous credentials an end, the overlap, which the organization's setting bounds; a token
 *    made with one of them never outlives it. Revoking ends the credential and every token made with it at once.
 *  - The token is the account's own: for the scopes the account was given and for no person's. Its principal is of
 *    the kind `service`, in the one organization the account belongs to, with a guest's standing there: nothing of
 *    the directory, and no grant made to "every member". `administer` counts only while an administrator gave it
 *    and the organization opens administration to programs; it never becomes the deployment's `admin`.
 *  - Failed attempts are counted per account and per address, and answered with growing delays; a blocked attempt
 *    gets one answer whether or not the secret was right. Every issue, refusal and block of a known account is
 *    written to its organization's audit log, by ids alone. Nothing here logs a secret, a hash or an assertion.
 */

const ACCESS_LIFE = 60 * 60 * 1000;
/** The longest an assertion may be good for, and how far two clocks may differ (RFC 7523, section 3). */
const ASSERTION_LIFE = 5 * 60 * 1000;
const CLOCK_SKEW = 30 * 1000;
/** The audit's name for asking for a token with a credential, which is not a capability. */
export const SERVICE_TOKEN_AUDIT = "identity.serviceaccount.token";

const sha256 = (value: string) => createHash("sha256").update(value).digest();
const hash = (value: string) => sha256(value).toString("hex");
const random = () => randomBytes(32).toString("base64url");
/** What a secret is compared with when there is none to compare with, so that the work is the same. */
const NO_SECRET = sha256(random());

/**
 * The settings of service accounts. The overlap is the organization's; the limits on attempts are the deployment's,
 * since an attempt is counted before anyone knows which organization it is for.
 */
export const serviceAccountSettings: ConfigDefinition[] = [{
  // Stripe's key rolling offers the old key up to 7 days and suggests 24 hours; Google Cloud keeps old keys until deleted.
  key: "identity.credentialOverlapHours", version: 1, type: "integer", label: "Overlap when a service account's credential is rotated",
  description: "How many hours a service account's previous credentials keep working after it is given a new one, at most. A rotation may ask for less, never more. 0 ends them at once.",
  default: 24, minimum: 0, maximum: 168, scopes: ["organization"], narrows: true, effect: "live",
}, {
  // Microsoft Entra smart lockout: 10 failed attempts, then 60 seconds, growing with each further failure.
  key: "identity.credentialAttempts", version: 1, type: "integer", label: "Failed sign-in attempts before an account is slowed",
  description: "How many times in a row a person's password or code, or a service account's credential, may be given wrongly before further attempts are refused for a while. An address is allowed ten times as many.",
  default: 10, minimum: 1, maximum: 100, scopes: [], effect: "live",
}, {
  key: "identity.credentialLockoutSeconds", version: 1, type: "integer", label: "First delay after too many failed attempts",
  description: "How many seconds attempts are refused once a password, a code or a service account's credential was given wrongly too often. Each further failure doubles the delay, up to 15 minutes.",
  default: 60, minimum: 1, maximum: 900, scopes: [], effect: "live",
}];

/** An OAuth error answer of the token endpoint (RFC 6749, section 5.2). */
export class CredentialsError extends Error {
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

/* ---- keys ---- */

/** The public half of a key as it is kept: only the members that make it, so that nothing else rides along. */
export function publicKeyOf(value: unknown): { jwk: Record<string, string>; algorithm: ServiceKeyAlgorithm } {
  const refuse = (message: string) => new WorkspaceError("invalid_input", message);
  if (!value || typeof value !== "object" || Array.isArray(value)) throw refuse("publicKey is a JSON Web Key: an object with kty, crv and the key's public members.");
  const given = value as Record<string, unknown>;
  // A private key must never be kept, and whoever sent one should know it is now spent.
  if ("d" in given || "p" in given || "q" in given || "k" in given) throw refuse("That is a private key. Register only the public half, and make a new key: this one has left its owner.");
  const text = (name: string) => typeof given[name] === "string" && /^[\w-]{1,200}$/.test(given[name] as string) ? given[name] as string : undefined;
  let jwk: Record<string, string> | undefined;
  let algorithm: ServiceKeyAlgorithm | undefined;
  if (given.kty === "OKP" && given.crv === "Ed25519" && text("x")) { jwk = { kty: "OKP", crv: "Ed25519", x: text("x")! }; algorithm = "EdDSA"; }
  if (given.kty === "EC" && given.crv === "P-256" && text("x") && text("y")) { jwk = { kty: "EC", crv: "P-256", x: text("x")!, y: text("y")! }; algorithm = "ES256"; }
  if (!jwk || !algorithm) throw refuse("The key must be an Ed25519 key (kty OKP, crv Ed25519, x) or a P-256 key (kty EC, crv P-256, x, y).");
  try {
    createPublicKey({ key: jwk, format: "jwk" });
  } catch {
    throw refuse("That is not a valid public key.");
  }
  return { jwk, algorithm };
}

const decoded = (part: string): unknown => {
  try { return JSON.parse(Buffer.from(part, "base64url").toString("utf8")); } catch { return undefined; }
};

/**
 * Checks a signed assertion (RFC 7523) against an account's keys: the algorithm is the key's own and never the
 * assertion's choice, the issuer and the subject are the account, the audience is this server, and it is fresh.
 * Answers the credential that signed it with the assertion's id and end, or `undefined`.
 */
export function verifiedAssertion(assertion: string, clientId: string, audiences: string[], keys: StoredServiceCredential[], now: number):
  { credential: StoredServiceCredential; id: string; expiresAt: number } | undefined {
  const parts = assertion.split(".");
  if (parts.length !== 3 || assertion.length > 4096) return undefined;
  const header = decoded(parts[0]) as { alg?: unknown; kid?: unknown } | undefined;
  const claims = decoded(parts[1]) as { iss?: unknown; sub?: unknown; aud?: unknown; exp?: unknown; nbf?: unknown; iat?: unknown; jti?: unknown } | undefined;
  if (!header || !claims || typeof header !== "object" || typeof claims !== "object") return undefined;
  if (!(serviceKeyAlgorithms as readonly unknown[]).includes(header.alg)) return undefined;
  if (claims.iss !== clientId || claims.sub !== clientId) return undefined;
  const audience = [claims.aud].flat();
  if (!audience.some((entry) => typeof entry === "string" && audiences.includes(entry))) return undefined;
  if (typeof claims.exp !== "number" || typeof claims.jti !== "string" || !claims.jti || claims.jti.length > 200) return undefined;
  const expiresAt = claims.exp * 1000;
  if (expiresAt <= now - CLOCK_SKEW || expiresAt > now + ASSERTION_LIFE + CLOCK_SKEW) return undefined;
  if (typeof claims.nbf === "number" && claims.nbf * 1000 > now + CLOCK_SKEW) return undefined;
  if (typeof claims.iat === "number" && claims.iat * 1000 > now + CLOCK_SKEW) return undefined;
  const signed = Buffer.from(`${parts[0]}.${parts[1]}`);
  const signature = Buffer.from(parts[2], "base64url");
  for (const credential of keys) {
    if (credential.kind !== "key" || !credential.publicKey || credential.algorithm !== header.alg) continue;
    if (typeof header.kid === "string" && header.kid !== credential.id) continue;
    let key: KeyObject;
    try { key = createPublicKey({ key: JSON.parse(credential.publicKey), format: "jwk" }); } catch { continue; }
    let good = false;
    try {
      good = credential.algorithm === "EdDSA" ? verify(null, signed, key, signature) : verify("sha256", signed, { key, dsaEncoding: "ieee-p1363" }, signature);
    } catch { good = false; }
    if (good) return { credential, id: claims.jti, expiresAt };
  }
  return undefined;
}

/** The client's id and secret from HTTP Basic authentication, each form-encoded as RFC 6749, section 2.3.1 has it. */
export function basicCredentials(header: string | undefined): { id: string; secret: string } | undefined {
  const match = /^Basic\s+([A-Za-z0-9+/]+=*)$/i.exec(header ?? "");
  if (!match) return undefined;
  const text = Buffer.from(match[1], "base64").toString("utf8");
  const at = text.indexOf(":");
  if (at < 1) return undefined;
  try {
    const part = (value: string) => decodeURIComponent(value.replaceAll("+", " "));
    return { id: part(text.slice(0, at)), secret: part(text.slice(at + 1)) };
  } catch { return undefined; }
}

export interface ServiceAccountsOptions {
  authorization?: () => import("@open-workspace/server-core/authorization").Authorization | undefined;
  repository: AppsRepository;
  memberships: Memberships;
  configuration?: ConfigurationService;
  events?: Events;
  audit?: AuditRepository;
  /** The addresses an assertion may name as its audience: the issuer and the token endpoint. */
  audiences: string[];
  tokenEndpoint: string;
  now?(): number;
  /** Enforces the organization's encrypted connection requirement (ADP-030). */
  requireEncrypted?(workspace: string, request: TransportRequest | undefined): Promise<void>;
}

export function serviceAccounts(options: ServiceAccountsOptions) {
  const { repository, memberships, configuration, events, audit } = options;
  // Read at each use, so that a test's clock is the one that counts.
  const clock = options.now ?? (() => Date.now());
  const setting = async (key: string, fallback: number, at?: { organization: string }) => {
    const value = await configuration?.value<number>(key, at).catch(() => undefined);
    return typeof value === "number" && Number.isFinite(value) ? value : fallback;
  };

  /* ---- who a service account's token stands for ---- */

  /**
   * The principal of a service account now: `null` once it is disabled or its standing was taken away. It is in its
   * own organization and no other, with a guest's standing there unless administration was given and is open.
   */
  async function standing(grant: AppGrant, client: AppClient, user: User, service: NonNullable<TokenHolder["service"]>): Promise<Principal | null> {
    if (grant.revokedAt || service.state !== "active") return null;
    const scopes: Scope[] = (["read", "write"] as const).filter((scope) => grant.scopes.includes(scope));
    const administration = grant.scopes.includes("administer") && await administrationOpen(grant.workspace);
    return {
      user: { id: user.id, name: user.name }, kind: "service", scopes,
      workspace: { id: grant.workspace, name: service.workspaceName, role: administration ? "admin" : "guest" },
      via: { client: client.id, name: client.name, grant: grant.id, ...(administration ? { administer: true as const } : {}) },
    };
  }
  /** Whether the organization opens administration to programs (`workspace.mcpAdministration`, decision 0024). */
  const administrationOpen = async (workspace: string) => await configuration?.value<boolean>("workspace.mcpAdministration", { organization: workspace }).catch(() => false) === true;

  /* ---- the client credentials grant ---- */

  const accountKey = (clientId: string) => `account:${hash(clientId)}`;
  // The limits people's passwords are held to as well (attempts.ts).
  const limits = attemptLimits(repository, (key, fallback) => setting(key, fallback));

  /** Refuses while either key is blocked, with how long to wait. The answer says nothing of the account or the secret. */
  async function admitAttempt(keys: string[], now: number) {
    try {
      await limits.admit(keys, now);
    } catch (error) {
      if (error instanceof Blocked) throw new CredentialsError("slow_down", error.message, 429, error.retryAfter);
      throw error;
    }
  }
  /** Counts a failed attempt under the account and the address. Answers whether the account's is blocked now. */
  const failed = (clientId: string, address: string, now: number) => limits.fail(accountKey(clientId), address, now);

  async function record(account: ServiceAccountEntry, outcome: "done" | "forbidden" | "rate_limited", requestId: string, now: number) {
    await audit?.add({
      id: randomUUID(), workspace: account.workspace, at: now, actor: { id: account.id, name: account.name, kind: "service" }, channel: "http",
      capability: SERVICE_TOKEN_AUDIT, outcome, requestId,
      operation: { service: "identity", resource: { workspace: account.workspace, type: SERVICE_ACCOUNT_RESOURCE, id: account.id } },
    // The answer was given either way; a record that could not be written does not undo it.
    }).catch(() => undefined);
  }

  /**
   * The token endpoint's `client_credentials` grant. The client proves itself with HTTP Basic or with `client_id` and
   * `client_secret` in the form, or with a signed assertion. The token is for the scopes the account has.
   */
  async function exchange(body: Record<string, string | undefined>, request: { authorization?: string; address: string; id: string; raw?: TransportRequest }) {
    const now = clock();
    const basic = basicCredentials(request.authorization);
    const assertion = body.client_assertion_type === CLIENT_ASSERTION_TYPE ? body.client_assertion : undefined;
    // An assertion names its client itself; reading that name trusts nothing, since the signature is checked below.
    const named = assertion ? (decoded(assertion.split(".")[1] ?? "") as { sub?: unknown } | undefined)?.sub : undefined;
    const clientId = basic?.id ?? body.client_id ?? (typeof named === "string" ? named : undefined);
    const secret = basic?.secret ?? body.client_secret;
    if (!clientId || clientId.length > 200 || (!secret && !assertion) || (secret && assertion)) {
      throw new CredentialsError("invalid_client", "A service account signs in with its client_id and either its secret or a signed assertion.", 401);
    }
    if (body.client_id && body.client_id !== clientId) throw new CredentialsError("invalid_client", "client_id does not match the credential.", 401);
    const keys = [accountKey(clientId), addressKey(request.address)];
    await admitAttempt(keys, now);

    const account = await repository.serviceAccount(clientId);
    const credentials = account ? (await repository.serviceCredentials(account.id)).filter((entry) => !entry.revokedAt && (entry.expiresAt === undefined || entry.expiresAt > now)) : [];
    let credential: StoredServiceCredential | undefined;
    if (secret !== undefined) {
      // Every candidate is compared, in constant time each, and an unknown account is compared with nothing at the same cost.
      const presented = sha256(secret);
      const candidates = credentials.filter((entry) => entry.kind === "secret" && entry.secretHash);
      for (const candidate of candidates) {
        const stored = Buffer.from(candidate.secretHash!, "hex");
        if (stored.length === presented.length && timingSafeEqual(stored, presented)) credential = candidate;
      }
      if (!candidates.length) timingSafeEqual(NO_SECRET, presented);
    } else if (assertion) {
      const verified = verifiedAssertion(assertion, clientId, options.audiences, credentials, now);
      // An assertion is good once: its id is remembered until it runs out (RFC 7523, section 3, point 7).
      if (verified && await repository.useAssertion(hash(`${clientId}\n${verified.id}`), verified.expiresAt + CLOCK_SKEW)) credential = verified.credential;
    }
    if (!account || !credential || account.state !== "active") {
      const blocked = await failed(clientId, request.address, now);
      if (account) await record(account, blocked ? "rate_limited" : "forbidden", request.id, now);
      // One answer for an account that does not exist, a wrong secret, a disabled account and an assertion used twice.
      throw new CredentialsError("invalid_client", "The client's credential is not valid.", 401);
    }
    try {
      await options.requireEncrypted?.(account.workspace, request.raw);
    } catch (error) {
      if (error instanceof WorkspaceError) {
        await record(account, "forbidden", request.id, now);
        throw new CredentialsError("access_denied", error.message, error.code === "unavailable" ? 503 : 403);
      }
      throw error;
    }
    const asked = body.scope === undefined || body.scope === "" ? undefined : [...new Set(body.scope.split(" ").filter(Boolean))];
    if (asked && !asked.every((scope) => account.scopes.includes(scope))) {
      await record(account, "forbidden", request.id, now);
      throw new CredentialsError("invalid_scope", `This service account was given: ${account.scopes.join(", ") || "no scopes"}. It cannot ask for more.`);
    }
    await limits.clear(accountKey(clientId));
    const access = random();
    // A token never outlives the credential it was asked with: one that was rotated out ends with its overlap.
    const expiresAt = Math.min(now + ACCESS_LIFE, credential.expiresAt ?? Infinity);
    await repository.sweep(now);
    await repository.putToken(hash(access), account.grantId, "access", now, expiresAt, credential.id);
    await repository.touchServiceCredential(credential.id, now);
    await record(account, "done", request.id, now);
    return {
      access_token: access, token_type: "Bearer", expires_in: Math.max(1, Math.floor((expiresAt - now) / 1000)),
      // The token is for what the account has, whatever part of it was asked for (RFC 6749, section 3.3).
      scope: account.scopes.join(" "), organization_id: account.workspace, organization_name: account.workspaceName,
    };
  }

  /* ---- the capabilities ---- */

  const listed = (credential: StoredServiceCredential): ServiceCredential => ({
    id: credential.id, kind: credential.kind, ...(credential.algorithm ? { algorithm: credential.algorithm as ServiceKeyAlgorithm } : {}), createdAt: credential.createdAt,
    ...(credential.expiresAt !== undefined ? { expiresAt: credential.expiresAt } : {}), ...(credential.usedAt !== undefined ? { usedAt: credential.usedAt } : {}),
  });
  async function shown(account: ServiceAccountEntry, store: AppsRepository, now: number): Promise<ServiceAccount> {
    const credentials = (await store.serviceCredentials(account.id)).filter((entry) => entry.expiresAt === undefined || entry.expiresAt > now);
    return {
      ...(account.departmentId && { departmentId: account.departmentId }),
      id: account.id, name: account.name, purpose: account.purpose, responsible: { id: account.responsible, name: account.responsibleName },
      ...(account.agentProfile && { agentProfile: account.agentProfile }),
      scopes: serviceScopes.filter((scope) => account.scopes.includes(scope)),
      administers: account.scopes.includes("administer") && await administrationOpen(account.workspace),
      state: account.state, version: account.version, createdAt: account.createdAt, ...(account.usedAt !== undefined ? { usedAt: account.usedAt } : {}),
      credentials: credentials.map(listed),
    };
  }
  /** A new credential for an account: a secret of the server's making, or the public half of the program's key. */
  function minted(account: string, by: string, now: number, publicKey: unknown): { stored: StoredServiceCredential; issued: IssuedCredential } {
    const id = randomUUID();
    if (publicKey !== undefined) {
      const { jwk, algorithm } = publicKeyOf(publicKey);
      return {
        stored: { id, accountId: account, kind: "key", publicKey: JSON.stringify(jwk), algorithm, createdBy: by, createdAt: now },
        issued: { id, kind: "key", algorithm, createdAt: now },
      };
    }
    const secret = `ows_${random()}`;
    return { stored: { id, accountId: account, kind: "secret", secretHash: hash(secret), createdBy: by, createdAt: now }, issued: { id, kind: "secret", createdAt: now, secret } };
  }

  const administering = (context: ExecutionContext) => {
    if (!administers(context.role) && !context.scopes.includes("admin")) throw new WorkspaceError("forbidden", "Only the organization's administrators manage its service accounts.");
    // A service account that could make, widen or re-key service accounts would hold whatever it chose to give itself.
    if (context.actor.agent) throw new WorkspaceError("forbidden", "A personal agent cannot manage service accounts.");
    if (context.actor.kind === "service") throw new WorkspaceError("forbidden", "A service account cannot manage service accounts. An administrator does that.");
  };
  const scopesOf = (value: unknown, fallback: ServiceScope[]): ServiceScope[] => {
    if (value === undefined) return fallback;
    const asked = Array.isArray(value) ? value : [];
    return serviceScopes.filter((scope) => asked.includes(scope));
  };
  async function answering(store: AppsRepository, workspace: string, userId: string) {
    if (await store.serviceAccount(userId)) throw new WorkspaceError("invalid_input", "A person answers for a service account, not another service account.");
    const read = () => memberships.of(userId);
    const active = await (memberships.withTransactionReads?.(read) ?? read());
    if (!active.some(entry => entry.id === workspace && entry.role !== "guest")) {
      throw new WorkspaceError("invalid_input", "Whoever answers for a service account must be an active member of this organization.");
    }
  }
  async function owned(store: AppsRepository, context: ExecutionContext, id: string) {
    const account = await store.serviceAccount(id);
    // An account of another organization is not there, as for anyone outside it (AGF-032).
    if (!account || account.workspace !== context.workspace) throw new WorkspaceError("not_found", "There is no such service account in this organization.");
    return account;
  }
  const publish = async (context: ExecutionContext, type: string, account: string, data: Record<string, unknown>) => {
    await events?.publish(context, type, { account, ...data }, { subject: account });
  };
  const capability = <Input,>(definition: Capability["definition"], run: (input: Input, context: ExecutionContext) => unknown): Capability => ({ definition, run: run as Capability["run"] });
  const trimmed = (value: string, what: string) => {
    const text = value.trim();
    if (!text) throw new WorkspaceError("invalid_input", `${what} is needed.`);
    return text;
  };

  const capabilities: Capability[] = [
    capability<Record<string, never>>(serviceAccountCapabilities.list, async (_input, context) => {
      administering(context);
      const now = clock();
      const accounts = await repository.serviceAccountsIn(context.workspace);
      return { accounts: await Promise.all(accounts.map((account) => shown(account, repository, now))) };
    }),
    capability<{ name: string; purpose: string; responsible: string; scopes?: string[]; publicKey?: unknown }>(serviceAccountCapabilities.create, async (input, context) => {
      administering(context);
      const now = clock();
      const id = randomUUID();
      const { stored, issued } = minted(id, context.actor.id, now, input.publicKey);
      const account: StoredServiceAccount = {
        id, workspace: context.workspace, name: trimmed(input.name, "A name"), purpose: trimmed(input.purpose, "What it is for"), responsible: input.responsible,
        // Reading and writing unless said otherwise; administration only when it is asked for by name.
        scopes: scopesOf(input.scopes, ["read", "write"]), grantId: randomUUID(), state: "active", version: 1, createdBy: context.actor.id, createdAt: now,
      };
      return repository.atomically(async (store): Promise<ServiceAccountIssue> => {
        await answering(store, context.workspace, input.responsible);
        await store.createServiceAccount(account);
        await store.putServiceCredential(stored);
        await publish(context, serviceAccountEvents.created.type, id, { credential: stored.id });
        return { account: await shown((await store.serviceAccount(id))!, store, now), credential: issued, tokenEndpoint: options.tokenEndpoint };
      });
    }),
    capability<{ id: string; expectedVersion: number; name?: string; purpose?: string; agentProfile?: OrganizationAgentProfile | null; responsible?: string; scopes?: string[]; state?: "active" | "disabled" }>(
      serviceAccountCapabilities.update, async (input, context) => {
        administering(context);
        const now = clock();
        return repository.atomically(async (store) => {
          const current = await owned(store, context, input.id);
          const next: StoredServiceAccount = {
            ...current, name: input.name === undefined ? current.name : trimmed(input.name, "A name"),
            agentProfile: input.agentProfile === undefined ? current.agentProfile : input.agentProfile ?? undefined,
            purpose: input.purpose === undefined ? current.purpose : trimmed(input.purpose, "What it is for"),
            responsible: input.responsible ?? current.responsible, scopes: scopesOf(input.scopes, current.scopes as ServiceScope[]), state: input.state ?? current.state,
          };
          if (input.responsible !== undefined || input.state === "active") await answering(store, context.workspace, next.responsible);
          const fields: string[] = (["name", "purpose", "responsible", "state"] as const).filter((field) => next[field] !== current[field]);
          if (!isDeepStrictEqual(next.agentProfile, current.agentProfile)) fields.push("agentProfile");
          const scoped = next.scopes.join(" ") !== serviceScopes.filter((scope) => current.scopes.includes(scope)).join(" ");
          if (!fields.length && !scoped) {
            if (current.version !== input.expectedVersion) throw new WorkspaceError("conflict", "Someone changed this service account after you opened it. Reload to see their change.");
            return shown(current, store, now);
          }
          if (!await store.updateServiceAccount(next, input.expectedVersion)) throw new WorkspaceError("conflict", "Someone changed this service account after you opened it. Reload to see their change.");
          // Security can also transfer an existing service. A promoted maintainer must not
          // regain their old editor grant after a later transfer.
          if (next.responsible !== current.responsible) {
            await options.authorization?.()?.withdrawAssignments?.(context, SHARED_AGENT, next.responsible, current.id);
          }
          // Disabled, or given less: the tokens it holds were made for what it had, so they end and it asks again.
          if (next.state === "disabled" || scoped) await store.revokeTokensOf(current.grantId, now);
          await publish(context, serviceAccountEvents.changed.type, current.id, { fields: [...fields, ...(scoped ? ["scopes"] : [])] });
          return shown((await store.serviceAccount(current.id))!, store, now);
        });
      }),
    capability<{ id: string; overlapSeconds?: number; publicKey?: unknown }>(serviceAccountCapabilities.rotate, async (input, context) => {
      administering(context);
      const now = clock();
      const longest = Math.max(0, await setting("identity.credentialOverlapHours", 24, { organization: context.workspace })) * 60 * 60 * 1000;
      const asked = input.overlapSeconds === undefined ? longest : input.overlapSeconds * 1000;
      if (asked > longest) throw new WorkspaceError("invalid_input", `The previous credentials may keep working for at most ${longest / 1000} seconds in this organization.`);
      return repository.atomically(async (store): Promise<ServiceAccountIssue> => {
        const account = await owned(store, context, input.id);
        const { stored, issued } = minted(account.id, context.actor.id, now, input.publicKey);
        const previousValidUntil = now + asked;
        await store.putServiceCredential(stored);
        await store.expireServiceCredentials(account.id, stored.id, previousValidUntil);
        await publish(context, serviceAccountEvents.rotated.type, account.id, { credential: stored.id, previousValidUntil });
        return { account: await shown(account, store, now), credential: issued, tokenEndpoint: options.tokenEndpoint, previousValidUntil };
      });
    }),
    capability<{ id: string; credential?: string }>(serviceAccountCapabilities.revoke, async (input, context) => {
      administering(context);
      const now = clock();
      return repository.atomically(async (store) => {
        const account = await owned(store, context, input.id);
        const revoked = await store.revokeServiceCredentials(account.id, input.credential, now);
        if (input.credential && !revoked.length) throw new WorkspaceError("not_found", "This service account has no such credential, or it was revoked already.");
        if (revoked.length) await publish(context, serviceAccountEvents.revoked.type, account.id, { credentials: revoked });
        return { revoked: revoked.length };
      });
    }),
  ];

  /** What other modules are told of service accounts (platform/server-core/src/service-accounts.ts). */
  const port: ServiceAccounts = {
    async of(id) {
      const account = await repository.serviceAccount(id);
      return account && { id: account.id, workspace: account.workspace, name: account.name, responsible: account.responsible, scopes: (["read", "write"] as const).filter(scope => account.scopes.includes(scope)), active: account.state === "active",
        ...(account.agentProfile && { agentProfile: account.agentProfile }) };
    },
    async homeSpaces(workspace) {
      return (await repository.serviceAccountsIn(workspace)).flatMap(account =>
        account.state === "active" && account.agentProfile?.homeSpace ? [{ account: account.id, conversation: account.agentProfile.homeSpace }] : []);
    },
    async people(workspace, ids) {
      if (!ids.length) return [];
      const wanted = new Set(ids);
      return (await repository.serviceAccountsIn(workspace)).filter((account) => wanted.has(account.id)).map((account) => ({ id: account.id, name: account.name }));
    },
    async active(workspace) {
      return (await repository.serviceAccountsIn(workspace))
        .filter((account) => account.state === "active")
        .map((account) => ({ id: account.id, name: account.name }));
    },
  };

  return { standing, exchange, capabilities, port };
}
