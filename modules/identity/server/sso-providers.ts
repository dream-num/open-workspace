import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import type { FastifyInstance } from "fastify";
import * as client from "openid-client";
import { SIGN_IN_ERROR, type SignInError, type User } from "@open-workspace/core/api";
import { SYSTEM_ACTOR, type ExecutionContext } from "@open-workspace/core/context";
import { isWorkspaceError, WorkspaceError } from "@open-workspace/core/errors";
import { administers } from "@open-workspace/core/organization";
import {
  OIDC_SIGN_IN_FAILED_AUDIT, OIDC_SIGN_IN_SUCCEEDED_AUDIT, SAML_SIGN_IN_FAILED_AUDIT, SAML_SIGN_IN_SUCCEEDED_AUDIT,
  SSO_PROVIDER_RESOURCE, ssoProtocols, ssoProviderCapabilities, ssoProviderEvents, ssoRoutes,
  type PublicSsoProvider, type SsoProtocol, type SsoProvider,
} from "@open-workspace/core/sso";
import type { AuditRepository } from "@open-workspace/server-core/audit";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { SecretStore } from "@open-workspace/server-core/config/secrets";
import type { ConfigurationService } from "@open-workspace/server-core/config/service";
import { cookie, readCookie } from "@open-workspace/server-core/cookies";
import type { Events } from "@open-workspace/server-core/events";
import type { Memberships } from "@open-workspace/server-core/memberships";
import { checkAddress, guardedLookup, type AddressRules } from "@open-workspace/server-core/subscriptions/webhooks";
import type { TransportRequest } from "@open-workspace/server-core/transport";
import type { AccountsRepository, ExternalIdentity, SignInWay } from "./repository.ts";
import {
  buildAuthnRequestUrl, buildSpMetadata, SAML_CLOCK_SKEW_MS, SamlError, validateCertificatePem, verifySamlResponse,
} from "./saml.ts";
import type { SsoProvidersRepository, StoredSsoProvider } from "./sso-repository.ts";

/*
 * Organization-managed external single sign-on providers (BP18, ADP-060): OpenID Connect relying-party and
 * lightweight SAML 2.0 Service Provider per organization, with domain-scoped discovery, SSRF-guarded OIDC
 * outbound requests, tenant-isolated admission, sealed OIDC client secrets, replay protection, and audit records.
 */

const ATTEMPT_LIFE = 10 * 60 * 1000;
const SESSION_LIFE = 30 * 24 * 60 * 60 * 1000;
const MAX_SAML_B64_LENGTH = 512 * 1024;
const OIDC_FETCH_TIMEOUT_MS = 10_000;
const OIDC_MAX_RESPONSE_BYTES = 512 * 1024;
const DEFAULT_OIDC_SCOPES = ["openid", "profile", "email"];
const loopback = new Set(["localhost", "127.0.0.1", "[::1]"]);
const domainPattern = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const strictEmailLocal = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+$/;

const text = (value: unknown) => typeof value === "string" && value.trim() ? value.trim() : undefined;
const inside = (value: unknown) => typeof value === "string" && value.length < 2048 && /^#\/[\w\-./~%]*(\?[\w\-.~%=&+]*)?$/.test(value) ? value : "";

/** Constant-time equality check for CSRF state / RelayState cookies. */
function statesMatch(left: string | undefined, right: string | undefined): boolean {
  if (!left || !right) return false;
  const a = Buffer.from(left, "utf8");
  const b = Buffer.from(right, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Strictly parses a single bare email address (exactly one '@', no whitespace, angle brackets, quotes,
 * commas, semicolons, or control characters). Returns normalized lowercase email and domain, or undefined.
 */
function parseBareEmail(raw: unknown): { email: string; domain: string } | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 320 || /[\s<>",;\\()[\]\u0000-\u001f\u007f]/.test(trimmed)) return undefined;
  const parts = trimmed.split("@");
  if (parts.length !== 2) return undefined;
  const [local, rawDomain] = parts;
  const domain = rawDomain.toLowerCase();
  if (!local || local.length > 64 || !strictEmailLocal.test(local) || !domainPattern.test(domain)) return undefined;
  return { email: `${local.toLowerCase()}@${domain}`, domain };
}

function samlAttemptCookieHeader(name: string, value: string, seconds: number, secure: boolean) {
  // Cross-site HTTP-POST from an external SAML IdP requires SameSite=None over HTTPS; loopback HTTP uses SameSite=Lax.
  const sameSite = secure ? "SameSite=None; Secure" : "SameSite=Lax";
  return `${name}=${value}; Path=/workspace-api/auth/saml; HttpOnly; ${sameSite}; Max-Age=${Math.floor(seconds)}`;
}

function normalizeDomains(raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 20) {
    throw new WorkspaceError("invalid_input", "Provide between 1 and 20 email domains for this identity provider.");
  }
  const normalized: string[] = [];
  for (const item of raw) {
    const candidate = typeof item === "string" ? item.trim().toLowerCase() : "";
    if (!candidate || candidate.length > 253 || !domainPattern.test(candidate)) {
      throw new WorkspaceError("invalid_input", `"${String(item)}" is not a valid email domain.`);
    }
    if (!normalized.includes(candidate)) normalized.push(candidate);
  }
  return normalized;
}

function normalizeScopes(raw: unknown): string[] {
  if (raw === undefined) return [...DEFAULT_OIDC_SCOPES];
  if (!Array.isArray(raw) || raw.length > 10) {
    throw new WorkspaceError("invalid_input", "Provide at most 10 OIDC scopes.");
  }
  const list = raw.map((entry) => typeof entry === "string" ? entry.trim() : "").filter(Boolean);
  if (list.some((scope) => /\s/.test(scope) || scope.length > 64)) {
    throw new WorkspaceError("invalid_input", "OIDC scopes cannot contain whitespace and must be at most 64 characters.");
  }
  const unique = [...new Set(list)];
  if (!unique.includes("openid")) unique.unshift("openid");
  return unique;
}

function validateExternalUrl(raw: unknown, label: string, allowLoopback: boolean): string {
  const value = text(raw);
  if (!value || value.length > 2000 || !URL.canParse(value)) {
    throw new WorkspaceError("invalid_input", `${label} must be a valid URL.`);
  }
  const parsed = new URL(value);
  if (parsed.username || parsed.password || parsed.hash) {
    throw new WorkspaceError("invalid_input", `${label} must not contain credentials or a fragment.`);
  }
  if (parsed.protocol === "https:") return value;
  if (parsed.protocol === "http:" && allowLoopback && loopback.has(parsed.hostname)) return value;
  throw new WorkspaceError("invalid_input", `${label} must use HTTPS${allowLoopback ? " (plain HTTP is allowed only on loopback addresses)" : ""}.`);
}

function validateName(raw: unknown): string {
  const value = text(raw);
  if (!value || value.length > 100) {
    throw new WorkspaceError("invalid_input", "A display name of 1 to 100 characters is required.");
  }
  return value;
}

/**
 * SSRF-guarded Fetch implementation for `openid-client` (discovery, token_endpoint, jwks_uri, userinfo_endpoint).
 * Checks every outbound URL with `checkAddress`, resolves sockets through `guardedLookup` to prevent DNS rebinding,
 * refuses redirects, and enforces a strict response timeout and byte limit.
 */
function guardedOidcFetch(rules: AddressRules): client.CustomFetch {
  return async (url, init) => {
    const validated = await checkAddress(url, rules);
    const target = new URL(validated);
    if (target.hash) throw new WorkspaceError("invalid_input", "OIDC endpoint URL must not contain a fragment.");

    const headers: Record<string, string> = {};
    if (init?.headers) {
      const normalized = new Headers(init.headers);
      normalized.forEach((value, key) => { headers[key] = value; });
    }
    let bodyBuf: Buffer | undefined;
    if (init?.body !== undefined && init.body !== null) {
      if (typeof init.body === "string") bodyBuf = Buffer.from(init.body, "utf8");
      else if (init.body instanceof URLSearchParams) bodyBuf = Buffer.from(init.body.toString(), "utf8");
      else if (init.body instanceof Uint8Array) bodyBuf = Buffer.from(init.body);
      else if (init.body instanceof ArrayBuffer) bodyBuf = Buffer.from(init.body);
      else throw new Error("Unsupported OIDC request body type.");
      if (!headers["content-length"]) headers["content-length"] = String(bodyBuf.length);
    }

    return new Promise<Response>((resolve, reject) => {
      const requestFn = target.protocol === "https:" ? httpsRequest : httpRequest;
      let settled = false;
      const done = (error?: Error, response?: Response) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        init?.signal?.removeEventListener("abort", onAbort);
        if (error) reject(error);
        else resolve(response!);
      };

      const req = requestFn(target, {
        method: init?.method ?? "GET",
        headers,
        lookup: guardedLookup(rules),
      }, (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400) {
          res.resume();
          return done(new Error("OIDC provider returned an unverified redirect, which is refused."));
        }
        const chunks: Buffer[] = [];
        let total = 0;
        res.on("data", (chunk: Buffer) => {
          total += chunk.length;
          if (total > OIDC_MAX_RESPONSE_BYTES) {
            req.destroy();
            done(new Error("OIDC provider response exceeded maximum allowed size."));
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          const responseHeaders = new Headers();
          for (const [key, value] of Object.entries(res.headers)) {
            if (Array.isArray(value)) for (const item of value) responseHeaders.append(key, item);
            else if (value !== undefined) responseHeaders.set(key, value);
          }
          const body = status === 204 || status === 304 ? null : Buffer.concat(chunks);
          done(undefined, new Response(body, { status, statusText: res.statusMessage ?? "", headers: responseHeaders }));
        });
        res.on("error", (error) => done(error));
      });

      const onAbort = () => {
        req.destroy();
        done(new Error("OIDC request aborted."));
      };
      if (init?.signal?.aborted) return onAbort();
      init?.signal?.addEventListener("abort", onAbort, { once: true });

      const timer = setTimeout(() => {
        req.destroy();
        done(new Error("OIDC provider request timed out."));
      }, OIDC_FETCH_TIMEOUT_MS);

      req.on("error", (error) => done(error));
      if (bodyBuf) req.write(bodyBuf);
      req.end();
    });
  };
}

export interface OrgSsoOptions {
  page: URL;
  secure: boolean;
  accounts: AccountsRepository;
  sso: SsoProvidersRepository;
  memberships: Memberships;
  configuration?: ConfigurationService;
  secrets?: SecretStore;
  events?: Events;
  audit?: AuditRepository;
  startSession(userId: string, now: number, lifetime?: number, store?: AccountsRepository, request?: IncomingMessage, method?: SignInWay): Promise<{ cookie: string; id: string }>;
  requireEncrypted?: (workspace: string, request?: TransportRequest) => Promise<void>;
  /** Bound notification callback when an own-account binds to an org provider. */
  onBound?(user: User, issuer: string, organizations: string[]): Promise<void>;
}

export function orgSsoService(options: OrgSsoOptions) {
  const { page, secure, accounts, sso, memberships, configuration, secrets, events, audit } = options;
  const oidcCookieName = secure ? "__Host-ow_org_oidc" : "ow_org_oidc";
  const samlCookieName = secure ? "__Secure-ow_org_saml" : "ow_org_saml";
  // Plain HTTP loopback IdPs are allowed ONLY when the workspace itself runs on loopback HTTP (never on HTTPS deployments).
  const allowLoopback = !secure && loopback.has(page.hostname);

  async function addressRules(): Promise<AddressRules> {
    const privateNetworks = Boolean(await configuration?.value<boolean>("workspace.webhooks.privateAddresses").catch(() => false));
    return { privateNetworks, loopback: allowLoopback };
  }

  async function validateOidcIssuer(raw: unknown): Promise<string> {
    const url = validateExternalUrl(raw, "OIDC issuer URL", allowLoopback);
    await checkAddress(url, await addressRules());
    return url;
  }

  function pageAt(returnTo: string, error?: SignInError) {
    const address = new URL(page);
    if (error) address.searchParams.set(SIGN_IN_ERROR, error);
    address.hash = returnTo;
    return address.href;
  }

  const spEntityIdOf = (id: string) => `${page.origin}${ssoRoutes.samlMetadata(id)}`;
  const acsUrlOf = (id: string) => `${page.origin}${ssoRoutes.samlAcs(id)}`;
  const metadataUrlOf = (id: string) => `${page.origin}${ssoRoutes.samlMetadata(id)}`;
  const oidcCallbackUrlOf = (id: string) => `${page.origin}${ssoRoutes.oidcCallback(id)}`;

  function view(entry: StoredSsoProvider): SsoProvider {
    let certInfo: { fingerprint256: string; validTo?: number } | undefined;
    if (entry.protocol === "saml" && entry.certificatePem) {
      try { certInfo = validateCertificatePem(entry.certificatePem); } catch { certInfo = undefined; }
    }
    return {
      id: entry.id,
      workspace: entry.workspace,
      protocol: entry.protocol,
      name: entry.name,
      enabled: entry.enabled,
      domains: entry.domains,
      ...(entry.protocol === "oidc" ? {
        ...(entry.issuer ? { issuer: entry.issuer } : {}),
        ...(entry.clientId ? { clientId: entry.clientId } : {}),
        hasClientSecret: Boolean(entry.clientSecretRef),
        scopes: entry.scopes ?? [...DEFAULT_OIDC_SCOPES],
        callbackUrl: oidcCallbackUrlOf(entry.id),
      } : {
        ...(entry.idpEntityId ? { idpEntityId: entry.idpEntityId } : {}),
        ...(entry.ssoUrl ? { ssoUrl: entry.ssoUrl } : {}),
        ...(certInfo ? { certificateFingerprint: certInfo.fingerprint256, ...(certInfo.validTo !== undefined ? { certificateValidTo: certInfo.validTo } : {}) } : {}),
        spEntityId: spEntityIdOf(entry.id),
        acsUrl: acsUrlOf(entry.id),
        metadataUrl: metadataUrlOf(entry.id),
      }),
      version: entry.version,
      createdAt: entry.createdAt,
      updatedAt: entry.updatedAt,
    };
  }

  const administering = (context: ExecutionContext) => {
    if (!administers(context.role) && !context.scopes.includes("admin")) {
      throw new WorkspaceError("forbidden", "Only the organization's administrators manage single sign-on identity providers.");
    }
    if (context.actor.kind === "service") {
      throw new WorkspaceError("forbidden", "A service account cannot manage single sign-on identity providers.");
    }
  };

  async function ensureDomainsAllowed(workspace: string, domains: string[]) {
    for (const domain of domains) {
      const owner = await memberships.domainOwner?.(domain);
      if (owner?.verified && owner.workspace !== workspace) {
        throw new WorkspaceError("forbidden", `Domain "${domain}" is verified by another organization and cannot be claimed here.`);
      }
      // Refuse claiming a domain already configured by another organization's SSO provider unless this org owns it verified.
      if (!(owner?.verified && owner.workspace === workspace)) {
        const competing = await sso.byDomain(domain, true);
        if (competing.some((entry) => entry.workspace !== workspace)) {
          throw new WorkspaceError("forbidden", `Domain "${domain}" is already configured for single sign-on by another organization. Verify ownership of the domain to claim it.`);
        }
      }
    }
  }

  async function sealSecret(secret: string): Promise<string> {
    if (!secrets) throw new WorkspaceError("unavailable", "This server has no sealed secret store configured to keep OIDC client secrets.");
    return secrets.write(secret);
  }

  async function forgetSecret(ref: string | undefined) {
    if (ref && secrets) await secrets.write("", ref).catch(() => undefined);
  }

  async function auditSignIn(workspace: string, capability: string, outcome: "done" | "forbidden" | "invalid_input",
    providerId: string, requestId: string, now: number, actor: ExecutionContext["actor"], reason?: string) {
    await audit?.add({
      id: randomUUID(), workspace, at: now, actor, channel: "http", capability, outcome, requestId,
      operation: {
        service: "identity",
        resource: { workspace, type: SSO_PROVIDER_RESOURCE, id: providerId },
        ...(reason ? { reason } : {}),
      },
    }).catch(() => undefined);
  }

  async function publishSamlEvent(workspace: string, type: string, providerId: string, data: Record<string, unknown>, requestId: string, actor = SYSTEM_ACTOR) {
    const context: ExecutionContext = { workspace, actor, scopes: [], channel: "http", requestId };
    await events?.publish(context, type, { provider: providerId, ...data }, { subject: providerId }).catch(() => undefined);
  }

  /** Checks whether `userId` is a protected account (deployment admin, org owner, or member of another organization). */
  async function assertNotProtectedAccount(userId: string, workspace: string) {
    if (await accounts.isAdministrator(userId)) {
      throw new SamlError("protected_account", "Deployment administrator accounts cannot be signed in through an organization SSO provider.");
    }
    const orgs = await memberships.of(userId);
    if (orgs.some((entry) => entry.id !== workspace)) {
      throw new SamlError("protected_account", "An account belonging to another organization cannot be signed in through this organization SSO provider.");
    }
    if (orgs.some((entry) => entry.id === workspace && entry.role === "owner")) {
      throw new SamlError("protected_account", "Organization owner accounts cannot be signed in through an organization-managed SSO provider.");
    }
    return orgs;
  }

  /**
   * Tenant-isolated account admission for an organization-configured SSO provider.
   *
   * Security guarantees:
   *  - Email MUST be verified, strictly a single bare address, and its domain MUST be in `provider.domains` (and NOT verified by another org).
   *  - External identity is namespaced to `(provider.workspace, provider.id, issuer)` so providers can never collide.
   *  - NEVER promotes to deployment administrator.
   *  - For BOTH new and returning users: NEVER signs in or binds to a deployment administrator, an organization owner, or an account belonging to another org.
   *  - Admission (`memberships.admit`) is strictly scoped to `provider.workspace`.
   *  - `users.email_verified` is persisted as `true` ONLY when the email domain is verified by `provider.workspace`.
   *  - Refuses suspended users and users who are not active members of `provider.workspace` after scoped admission.
   */
  async function admitOrgSso(provider: StoredSsoProvider, who: ExternalIdentity, now: number): Promise<User> {
    const parsedEmail = parseBareEmail(who.email);
    if (!who.emailVerified || !parsedEmail || !provider.domains.includes(parsedEmail.domain)) {
      throw new SamlError("domain_mismatch", "The email address returned by the identity provider is not in an allowed domain for this provider.");
    }
    const { email, domain: emailDomain } = parsedEmail;
    const domainOwner = await memberships.domainOwner?.(emailDomain);
    if (domainOwner?.verified && domainOwner.workspace !== provider.workspace) {
      throw new SamlError("domain_mismatch", "That email domain belongs to another organization.");
    }
    const domainVerifiedForOrg = Boolean(domainOwner?.verified && domainOwner.workspace === provider.workspace);
    const scopedIssuer = `org-sso:${provider.workspace}:${provider.id}:${who.issuer}`;

    const known = await accounts.userOf(scopedIssuer, who.subject);
    let boundUserId: string | undefined;

    if (known) {
      // Returning user: re-check protection so a member later promoted to owner/deployment admin or added to another org cannot be hijacked.
      await assertNotProtectedAccount(known.id, provider.workspace);
    }

    // Check any account already holding this email (prevents hijacking protected accounts by email on first sign-in or email change).
    const existingOwn = await accounts.ownAccount(email);
    if (existingOwn && existingOwn.userId !== known?.id) {
      const orgs = await assertNotProtectedAccount(existingOwn.userId, provider.workspace);
      if (!known) {
        const inOrg = orgs.find((entry) => entry.id === provider.workspace);
        const bindingRule = await configuration?.value<string>("identity.providerBinding", { organization: provider.workspace }).catch(() => "off");
        if (bindingRule === "address" && inOrg && inOrg.role !== "guest") {
          const hasCredential = Boolean(await accounts.password(existingOwn.userId)) || (await accounts.passkeys(existingOwn.userId)).length > 0;
          if (hasCredential) boundUserId = existingOwn.userId;
        }
      }
    }
    if (!boundUserId) {
      const verified = (await accounts.verifiedAccounts([email])).get(email) ?? [];
      for (const candidateId of verified) {
        if (candidateId === known?.id) continue;
        await assertNotProtectedAccount(candidateId, provider.workspace);
      }
    }

    const user: User = await accounts.atomically(async (store) => {
      const existing = await store.userOf(scopedIssuer, who.subject);
      const id = existing?.id ?? boundUserId ?? randomUUID();
      const next: User = { id, name: who.name, email, picture: who.picture };
      await store.putUser(next, now, domainVerifiedForOrg);
      if (!existing) await store.link(scopedIssuer, who.subject, id);
      return next;
    });

    if (boundUserId === user.id) {
      await options.onBound?.(user, scopedIssuer, [provider.workspace]);
    }

    // Check if suspended in this organization before admitting.
    const currentMembership = await memberships.membership?.(provider.workspace, user.id);
    if (currentMembership?.state === "suspended") {
      throw new SamlError("suspended", "Your membership in this organization is suspended.");
    }

    // Admit strictly into `provider.workspace` alone (never any other organization, never deployment admin).
    await memberships.admit({ user, emailVerified: true, administrator: false, workspace: provider.workspace }, now);

    const active = (await memberships.of(user.id)).some((entry) => entry.id === provider.workspace);
    if (!active) {
      throw new SamlError("not_member", "You are not a member of this organization and have no pending invitation.");
    }
    return user;
  }

  /** Builds an SSRF-guarded `openid-client` Configuration for an organization's OIDC provider. */
  async function oidcConfiguration(provider: StoredSsoProvider): Promise<client.Configuration> {
    if (!provider.issuer || !provider.clientId) throw new Error("OIDC provider is missing issuer or clientId.");
    const rules = await addressRules();
    const checkedIssuer = await checkAddress(provider.issuer, rules);
    const server = new URL(checkedIssuer);
    const plain = server.protocol === "http:";
    if (plain && !rules.loopback) throw new Error("OIDC issuer must use HTTPS.");
    const execute = plain ? [client.allowInsecureRequests] : [];
    const customFetch = guardedOidcFetch(rules);
    const discovered = await client.discovery(server, provider.clientId, undefined, client.None(), {
      execute,
      [client.customFetch]: customFetch,
    });
    const metadata = discovered.serverMetadata();
    if (metadata.authorization_endpoint) {
      validateExternalUrl(metadata.authorization_endpoint, "OIDC authorization_endpoint", rules.loopback);
    }
    for (const endpoint of [metadata.token_endpoint, metadata.jwks_uri, metadata.userinfo_endpoint]) {
      if (endpoint) await checkAddress(endpoint, rules);
    }
    const secret = provider.clientSecretRef && secrets ? await secrets.read(provider.clientSecretRef) : undefined;
    const ways = discovered.serverMetadata().token_endpoint_auth_methods_supported ?? ["client_secret_basic"];
    const proof = !secret ? client.None()
      : ways.includes("client_secret_basic") ? client.ClientSecretBasic(secret) : client.ClientSecretPost(secret);
    const configured = new client.Configuration(discovered.serverMetadata(), provider.clientId, undefined, proof);
    configured[client.customFetch] = customFetch;
    for (const apply of execute) apply(configured);
    return configured;
  }

  /* ---- Capabilities ---- */

  const capability = <Input,>(definition: Capability["definition"], run: (input: Input, context: ExecutionContext) => unknown): Capability =>
    ({ definition, run: run as Capability["run"] });

  interface CreateInput {
    protocol: SsoProtocol; name: string; domains: string[]; enabled?: boolean;
    issuer?: string; clientId?: string; clientSecret?: string; scopes?: string[];
    idpEntityId?: string; ssoUrl?: string; certificate?: string;
  }
  interface UpdateInput {
    id: string; expectedVersion: number; name?: string; domains?: string[]; enabled?: boolean;
    issuer?: string; clientId?: string; clientSecret?: string; clearClientSecret?: boolean; scopes?: string[];
    idpEntityId?: string; ssoUrl?: string; certificate?: string;
  }

  const capabilities: Capability[] = [
    capability<Record<string, never>>(ssoProviderCapabilities.list, async (_input, context) => {
      administering(context);
      return { providers: (await sso.list(context.workspace)).map(view) };
    }),
    capability<{ id: string }>(ssoProviderCapabilities.get, async (input, context) => {
      administering(context);
      const found = await sso.get(input.id);
      if (!found || found.workspace !== context.workspace) throw new WorkspaceError("not_found", "There is no such SSO provider in this organization.");
      return view(found);
    }),
    capability<CreateInput>(ssoProviderCapabilities.create, async (input, context) => {
      administering(context);
      if (!ssoProtocols.includes(input.protocol)) throw new WorkspaceError("invalid_input", "Protocol must be oidc or saml.");
      const name = validateName(input.name);
      const domains = normalizeDomains(input.domains);
      await ensureDomainsAllowed(context.workspace, domains);
      const now = Date.now();
      const id = randomUUID();
      let entry: StoredSsoProvider;
      let sealedRef: string | undefined;

      if (input.protocol === "oidc") {
        const issuer = await validateOidcIssuer(input.issuer);
        const clientId = text(input.clientId);
        if (!clientId || clientId.length > 256) throw new WorkspaceError("invalid_input", "OIDC clientId is required (1 to 256 characters).");
        const scopes = normalizeScopes(input.scopes);
        if (typeof input.clientSecret === "string" && input.clientSecret.length > 0) {
          sealedRef = await sealSecret(input.clientSecret);
        }
        entry = {
          id, workspace: context.workspace, protocol: "oidc", name, enabled: input.enabled !== false, domains,
          issuer, clientId, ...(sealedRef ? { clientSecretRef: sealedRef } : {}), scopes,
          version: 1, createdBy: context.actor.id, createdAt: now, updatedAt: now,
        };
      } else {
        const idpEntityId = text(input.idpEntityId);
        if (!idpEntityId || idpEntityId.length > 2000) throw new WorkspaceError("invalid_input", "SAML IdP Entity ID is required.");
        const ssoUrl = validateExternalUrl(input.ssoUrl, "SAML SSO URL", allowLoopback);
        if (typeof input.certificate !== "string" || !input.certificate.trim()) {
          throw new WorkspaceError("invalid_input", "A SAML IdP public X.509 signing certificate in PEM format is required.");
        }
        let certPem: string;
        try { certPem = validateCertificatePem(input.certificate).pem; } catch (error) {
          throw new WorkspaceError("invalid_input", error instanceof Error ? error.message : "Invalid X.509 certificate.");
        }
        entry = {
          id, workspace: context.workspace, protocol: "saml", name, enabled: input.enabled !== false, domains,
          idpEntityId, ssoUrl, certificatePem: certPem,
          version: 1, createdBy: context.actor.id, createdAt: now, updatedAt: now,
        };
      }

      try {
        await sso.atomically(async (store) => {
          await store.create(entry);
          await events?.publish(context, ssoProviderEvents.created.type, { provider: entry.id, protocol: entry.protocol }, { subject: entry.id });
        });
      } catch (error) {
        await forgetSecret(sealedRef);
        throw error;
      }
      return view((await sso.get(entry.id))!);
    }),
    capability<UpdateInput>(ssoProviderCapabilities.update, async (input, context) => {
      administering(context);
      const current = await sso.get(input.id);
      if (!current || current.workspace !== context.workspace) {
        throw new WorkspaceError("not_found", "There is no such SSO provider in this organization.");
      }
      const domains = input.domains !== undefined ? normalizeDomains(input.domains) : current.domains;
      if (input.domains !== undefined) await ensureDomainsAllowed(context.workspace, domains);
      const now = Date.now();
      let newSecretRef: string | undefined;
      let replaceSecret = false;
      let oldSecretRefToForget: string | undefined;

      const next: StoredSsoProvider = {
        ...current,
        name: input.name !== undefined ? validateName(input.name) : current.name,
        enabled: input.enabled !== undefined ? Boolean(input.enabled) : current.enabled,
        domains,
        updatedAt: now,
      };

      if (current.protocol === "oidc") {
        if (input.issuer !== undefined) next.issuer = await validateOidcIssuer(input.issuer);
        if (input.clientId !== undefined) {
          const clientId = text(input.clientId);
          if (!clientId || clientId.length > 256) throw new WorkspaceError("invalid_input", "OIDC clientId must be 1 to 256 characters.");
          next.clientId = clientId;
        }
        if (input.scopes !== undefined) next.scopes = normalizeScopes(input.scopes);
        if (input.clearClientSecret === true) {
          oldSecretRefToForget = current.clientSecretRef;
          delete next.clientSecretRef;
          replaceSecret = true;
        } else if (typeof input.clientSecret === "string" && input.clientSecret.length > 0) {
          newSecretRef = await sealSecret(input.clientSecret);
          oldSecretRefToForget = current.clientSecretRef;
          next.clientSecretRef = newSecretRef;
          replaceSecret = true;
        }
      } else {
        if (input.idpEntityId !== undefined) {
          const idpEntityId = text(input.idpEntityId);
          if (!idpEntityId || idpEntityId.length > 2000) throw new WorkspaceError("invalid_input", "SAML IdP Entity ID is required.");
          next.idpEntityId = idpEntityId;
        }
        if (input.ssoUrl !== undefined) next.ssoUrl = validateExternalUrl(input.ssoUrl, "SAML SSO URL", allowLoopback);
        if (input.certificate !== undefined) {
          try { next.certificatePem = validateCertificatePem(input.certificate).pem; } catch (error) {
            throw new WorkspaceError("invalid_input", error instanceof Error ? error.message : "Invalid X.509 certificate.");
          }
        }
      }

      const fields: string[] = [];
      for (const field of ["name", "enabled", "domains", "issuer", "clientId", "scopes", "idpEntityId", "ssoUrl", "certificatePem"] as const) {
        if (JSON.stringify(next[field] ?? null) !== JSON.stringify(current[field] ?? null)) fields.push(field === "certificatePem" ? "certificate" : field);
      }
      if (replaceSecret) fields.push("clientSecret");

      if (fields.length === 0 && current.version === input.expectedVersion) {
        await forgetSecret(newSecretRef);
        return view(current);
      }

      const updated = await sso.atomically(async (store) => {
        const ok = await store.update(next, input.expectedVersion);
        if (!ok) return false;
        await events?.publish(context, ssoProviderEvents.changed.type, { provider: current.id, fields }, { subject: current.id });
        return true;
      });
      if (!updated) {
        await forgetSecret(newSecretRef);
        throw new WorkspaceError("conflict", "Someone changed this SSO provider after you opened it. Reload to see their change.");
      }
      await forgetSecret(oldSecretRefToForget);
      return view((await sso.get(current.id))!);
    }),
    capability<{ id: string }>(ssoProviderCapabilities.remove, async (input, context) => {
      administering(context);
      const current = await sso.get(input.id);
      if (!current || current.workspace !== context.workspace) return { removed: false };
      const removed = await sso.atomically(async (store) => {
        const ok = await store.remove(context.workspace, current.id);
        if (ok) await events?.publish(context, ssoProviderEvents.removed.type, { provider: current.id }, { subject: current.id });
        return ok;
      });
      if (removed) await forgetSecret(current.clientSecretRef);
      return { removed };
    }),
  ];

  /* ---- HTTP Routes (Discovery, Org OIDC, Org SAML 2.0 SP) ---- */

  function serve(app: FastifyInstance) {
    // Domain-scoped SSO provider discovery for the sign-in screen (never leaks private org provider lists).
    app.post<{ Body: { email?: string; domain?: string } }>(ssoRoutes.discover, {
      schema: {
        summary: "Discover organization SSO providers by email domain",
        description: "Returns enabled external SSO providers matching the supplied email address's domain without revealing unrelated organizations or account existence.",
        tags: ["identity"],
        body: { type: "object", properties: { email: { type: "string" }, domain: { type: "string" } } },
      },
    }, async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      const rawEmail = text(request.body?.email);
      const rawDomain = text(request.body?.domain);
      const domain = rawEmail !== undefined
        ? parseBareEmail(rawEmail)?.domain
        : rawDomain && domainPattern.test(rawDomain.toLowerCase()) ? rawDomain.toLowerCase() : undefined;
      if (!domain) return reply.send({ providers: [] satisfies PublicSsoProvider[] });
      const domainOwner = await memberships.domainOwner?.(domain);
      const matches = (await sso.byDomain(domain))
        // If an organization has verified ownership of this domain, suppress any stale provider from another org.
        .filter((entry) => !domainOwner?.verified || entry.workspace === domainOwner.workspace);
      const providers: PublicSsoProvider[] = matches.map((entry) => ({
        id: entry.id,
        protocol: entry.protocol,
        name: entry.name,
        start: entry.protocol === "saml" ? ssoRoutes.samlStart(entry.id) : ssoRoutes.oidcStart(entry.id),
      }));
      return reply.send({ providers });
    });

    // Org OIDC start
    app.get<{ Params: { id: string }; Querystring: { return?: string } }>(ssoRoutes.oidcStart(":id"), {
      schema: { summary: "Start organization OIDC sign-in", tags: ["identity"], params: { type: "object", required: ["id"], properties: { id: { type: "string" } } } },
    }, async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      const provider = await sso.get(request.params.id);
      if (!provider || provider.protocol !== "oidc" || !provider.enabled) {
        return reply.code(404).send({ message: "There is no enabled OIDC identity provider with that id." });
      }
      try {
        await options.requireEncrypted?.(provider.workspace, request.raw);
      } catch (error) {
        if (isWorkspaceError(error)) return reply.code(error.code === "unavailable" ? 503 : 403).send(error.toBody());
        throw error;
      }
      const returnTo = inside(request.query.return);
      try {
        const now = Date.now();
        const configured = await oidcConfiguration(provider);
        const verifier = client.randomPKCECodeVerifier();
        const state = client.randomState();
        const nonce = client.randomNonce();
        const url = client.buildAuthorizationUrl(configured, {
          redirect_uri: oidcCallbackUrlOf(provider.id),
          scope: (provider.scopes ?? DEFAULT_OIDC_SCOPES).join(" "),
          state, nonce,
          code_challenge: await client.calculatePKCECodeChallenge(verifier),
          code_challenge_method: "S256",
        });
        await accounts.sweep(now, now - ATTEMPT_LIFE);
        await accounts.putAttempt({
          state, method: `org-oidc:${provider.id}`,
          memo: JSON.stringify({ verifier, nonce, workspace: provider.workspace }),
          returnTo, createdAt: now,
        });
        return reply.header("Set-Cookie", cookie(oidcCookieName, state, { seconds: ATTEMPT_LIFE / 1000, secure })).redirect(url.href);
      } catch (error) {
        await auditSignIn(provider.workspace, OIDC_SIGN_IN_FAILED_AUDIT, "invalid_input", provider.id, request.id, Date.now(), SYSTEM_ACTOR, "start_failed");
        console.warn(`Organization OIDC sign-in ${provider.id} could not start: ${error instanceof Error ? error.message : String(error)}`);
        return reply.redirect(pageAt(returnTo, "failed"));
      }
    });

    // Org OIDC callback
    app.get<{ Params: { id: string } }>(ssoRoutes.oidcCallback(":id"), {
      schema: { summary: "Finish organization OIDC sign-in", tags: ["identity"], params: { type: "object", required: ["id"], properties: { id: { type: "string" } } } },
    }, async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      const forget = cookie(oidcCookieName, "", { seconds: 0, secure });
      const provider = await sso.get(request.params.id);
      if (!provider || provider.protocol !== "oidc" || !provider.enabled) {
        return reply.header("Set-Cookie", forget).code(404).send({ message: "There is no enabled OIDC identity provider with that id." });
      }
      try {
        await options.requireEncrypted?.(provider.workspace, request.raw);
      } catch (error) {
        if (isWorkspaceError(error)) return reply.header("Set-Cookie", forget).code(error.code === "unavailable" ? 503 : 403).send(error.toBody());
        throw error;
      }
      const now = Date.now();
      const answer = new URL(request.url, page.origin);
      const cookieState = readCookie(request.headers.cookie, oidcCookieName);
      const queryState = answer.searchParams.get("state") ?? undefined;
      const attempt = cookieState && statesMatch(cookieState, queryState) ? await accounts.takeAttempt(cookieState) : undefined;
      if (!cookieState || !attempt || attempt.method !== `org-oidc:${provider.id}` || now - attempt.createdAt > ATTEMPT_LIFE) {
        await auditSignIn(provider.workspace, OIDC_SIGN_IN_FAILED_AUDIT, "forbidden", provider.id, request.id, now, SYSTEM_ACTOR, "state_mismatch");
        return reply.header("Set-Cookie", forget).redirect(pageAt("", "failed"));
      }
      try {
        if (answer.searchParams.get("error") === "access_denied") {
          await auditSignIn(provider.workspace, OIDC_SIGN_IN_FAILED_AUDIT, "forbidden", provider.id, request.id, now, SYSTEM_ACTOR, "denied");
          return reply.header("Set-Cookie", forget).redirect(pageAt(attempt.returnTo, "denied"));
        }
        const { verifier, nonce } = JSON.parse(attempt.memo) as { verifier: string; nonce: string };
        const configured = await oidcConfiguration(provider);
        const tokens = await client.authorizationCodeGrant(configured, answer, {
          pkceCodeVerifier: verifier, expectedState: cookieState, expectedNonce: nonce, idTokenExpected: true,
        });
        const claims = tokens.claims();
        if (!claims) throw new SamlError("invalid_token", "The OIDC provider answered without an ID token.");
        let profile: Record<string, unknown> = claims;
        if ((!text(claims.name) || !text(claims.email)) && configured.serverMetadata().userinfo_endpoint) {
          profile = { ...claims, ...await client.fetchUserInfo(configured, tokens.access_token, claims.sub) };
        }
        const email = text(profile.email);
        const user = await admitOrgSso(provider, {
          issuer: claims.iss, subject: claims.sub, email, emailVerified: profile.email_verified === true,
          picture: text(profile.picture), name: text(profile.name) ?? text(profile.preferred_username) ?? email ?? "Member",
        }, now);
        const started = await options.startSession(user.id, now, SESSION_LIFE, accounts, request.raw, "provider");
        await accounts.setSessionWorkspace(started.id, provider.workspace);
        await auditSignIn(provider.workspace, OIDC_SIGN_IN_SUCCEEDED_AUDIT, "done", provider.id, request.id, now, { id: user.id, name: user.name, kind: "person" });
        return reply.header("Set-Cookie", [forget, started.cookie]).redirect(pageAt(attempt.returnTo));
      } catch (error) {
        const reason = error instanceof SamlError ? error.reason : "exchange_failed";
        const uiError: SignInError = error instanceof SamlError && ["domain_mismatch", "not_member", "suspended", "protected_account"].includes(error.reason) ? "not-allowed" : "failed";
        await auditSignIn(provider.workspace, OIDC_SIGN_IN_FAILED_AUDIT, "forbidden", provider.id, request.id, now, SYSTEM_ACTOR, reason);
        return reply.header("Set-Cookie", forget).redirect(pageAt(attempt.returnTo, uiError));
      }
    });

    // SAML 2.0 SP Metadata XML
    app.get<{ Params: { id: string } }>(ssoRoutes.samlMetadata(":id"), {
      schema: { summary: "SAML 2.0 Service Provider metadata XML", tags: ["identity"], params: { type: "object", required: ["id"], properties: { id: { type: "string" } } } },
    }, async (request, reply) => {
      const provider = await sso.get(request.params.id);
      if (!provider || provider.protocol !== "saml") {
        return reply.code(404).send({ message: "There is no SAML 2.0 identity provider with that id." });
      }
      const xml = buildSpMetadata({ spEntityId: spEntityIdOf(provider.id), acsUrl: acsUrlOf(provider.id) });
      return reply.type("application/samlmetadata+xml; charset=utf-8").header("Cache-Control", "no-store").send(xml);
    });

    // SAML 2.0 SP-initiated sign-in (HTTP-Redirect AuthnRequest)
    app.get<{ Params: { id: string }; Querystring: { return?: string } }>(ssoRoutes.samlStart(":id"), {
      schema: { summary: "Start SAML 2.0 SP-initiated sign-in", tags: ["identity"], params: { type: "object", required: ["id"], properties: { id: { type: "string" } } } },
    }, async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      const provider = await sso.get(request.params.id);
      if (!provider || provider.protocol !== "saml" || !provider.enabled || !provider.ssoUrl) {
        return reply.code(404).send({ message: "There is no enabled SAML 2.0 identity provider with that id." });
      }
      try {
        await options.requireEncrypted?.(provider.workspace, request.raw);
      } catch (error) {
        if (isWorkspaceError(error)) return reply.code(error.code === "unavailable" ? 503 : 403).send(error.toBody());
        throw error;
      }
      const returnTo = inside(request.query.return);
      const now = Date.now();
      const requestId = `_${randomBytes(16).toString("hex")}`;
      const state = randomBytes(24).toString("base64url");
      const { url } = buildAuthnRequestUrl({
        id: requestId, spEntityId: spEntityIdOf(provider.id), ssoUrl: provider.ssoUrl, acsUrl: acsUrlOf(provider.id), relayState: state, now,
      });
      await accounts.sweep(now, now - ATTEMPT_LIFE);
      await sso.sweepAssertions(now).catch(() => undefined);
      await accounts.putAttempt({
        state, method: `org-saml:${provider.id}`,
        memo: JSON.stringify({ requestId, workspace: provider.workspace }),
        returnTo, createdAt: now,
      });
      return reply.header("Set-Cookie", samlAttemptCookieHeader(samlCookieName, state, ATTEMPT_LIFE / 1000, secure)).redirect(url);
    });

    // SAML 2.0 Assertion Consumer Service (HTTP-POST binding)
    void app.register(async (scope) => {
      scope.addContentTypeParser(
        "application/x-www-form-urlencoded",
        { parseAs: "string", bodyLimit: MAX_SAML_B64_LENGTH + 16 * 1024 },
        (_request, body, done) => {
          done(null, Object.fromEntries(new URLSearchParams(body as string)));
        },
      );
      scope.post<{ Params: { id: string }; Body: { SAMLResponse?: string; RelayState?: string } }>(ssoRoutes.samlAcs(":id"), {
        schema: {
          summary: "SAML 2.0 Assertion Consumer Service (HTTP-POST)",
          tags: ["identity"],
          params: { type: "object", required: ["id"], properties: { id: { type: "string" } } },
        },
      }, async (request, reply) => {
        reply.header("Cache-Control", "no-store");
        const forget = samlAttemptCookieHeader(samlCookieName, "", 0, secure);
        const provider = await sso.get(request.params.id);
        if (!provider || provider.protocol !== "saml" || !provider.enabled || !provider.idpEntityId || !provider.certificatePem) {
          return reply.header("Set-Cookie", forget).code(404).send({ message: "There is no enabled SAML 2.0 identity provider with that id." });
        }
        try {
          await options.requireEncrypted?.(provider.workspace, request.raw);
        } catch (error) {
          if (isWorkspaceError(error)) return reply.header("Set-Cookie", forget).code(error.code === "unavailable" ? 503 : 403).send(error.toBody());
          throw error;
        }

        const now = Date.now();
        const relayState = typeof request.body?.RelayState === "string" ? request.body.RelayState : "";
        const samlResponseB64 = typeof request.body?.SAMLResponse === "string" ? request.body.SAMLResponse : "";
        const cookieState = readCookie(request.headers.cookie, samlCookieName);
        const attempt = cookieState && statesMatch(cookieState, relayState) ? await accounts.takeAttempt(cookieState) : undefined;

        const fail = async (reason: string, returnTo: string, uiError: SignInError = "failed") => {
          await auditSignIn(provider.workspace, SAML_SIGN_IN_FAILED_AUDIT, "forbidden", provider.id, request.id, now, SYSTEM_ACTOR, reason);
          await publishSamlEvent(provider.workspace, ssoProviderEvents.samlSignInFailed.type, provider.id, { reason }, request.id);
          return reply.header("Set-Cookie", forget).redirect(pageAt(returnTo, uiError));
        };

        if (!cookieState || !attempt || attempt.method !== `org-saml:${provider.id}` || now - attempt.createdAt > ATTEMPT_LIFE) {
          return fail("state_mismatch", "");
        }
        if (!samlResponseB64 || samlResponseB64.length > MAX_SAML_B64_LENGTH) {
          return fail("malformed_xml", attempt.returnTo);
        }

        try {
          const { requestId } = JSON.parse(attempt.memo) as { requestId: string };
          const xml = Buffer.from(samlResponseB64.replace(/\s+/g, ""), "base64").toString("utf8");
          const verified = verifySamlResponse({
            xml,
            certificatePem: provider.certificatePem,
            spEntityId: spEntityIdOf(provider.id),
            idpEntityId: provider.idpEntityId,
            acsUrl: acsUrlOf(provider.id),
            expectedInResponseTo: requestId,
            now,
          });
          // Single-use assertion replay protection persisted in DB.
          const replayUntil = Math.max(verified.notOnOrAfter + SAML_CLOCK_SKEW_MS, now + 60 * 60 * 1000);
          const fresh = await sso.claimAssertion(provider.id, verified.assertionId, replayUntil, now);
          if (!fresh) throw new SamlError("replay", "This SAML assertion has already been used.");

          const user = await admitOrgSso(provider, {
            issuer: verified.issuer, subject: verified.nameId, email: verified.email, emailVerified: true, name: verified.name,
          }, now);
          const started = await options.startSession(user.id, now, SESSION_LIFE, accounts, request.raw, "provider");
          await accounts.setSessionWorkspace(started.id, provider.workspace);
          await auditSignIn(provider.workspace, SAML_SIGN_IN_SUCCEEDED_AUDIT, "done", provider.id, request.id, now, { id: user.id, name: user.name, kind: "person" });
          await publishSamlEvent(provider.workspace, ssoProviderEvents.samlSignInSucceeded.type, provider.id, { account: user.id }, request.id,
            { id: user.id, name: user.name, kind: "person" });
          return reply.header("Set-Cookie", [forget, started.cookie]).redirect(pageAt(attempt.returnTo));
        } catch (error) {
          const reason = error instanceof SamlError ? error.reason : "verification_failed";
          const uiError: SignInError = error instanceof SamlError && ["domain_mismatch", "not_member", "suspended", "protected_account"].includes(error.reason)
            ? "not-allowed" : "failed";
          return fail(reason, attempt.returnTo, uiError);
        }
      });
    });
  }

  return { capabilities, serve, view };
}
