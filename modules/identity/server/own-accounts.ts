import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  ACCOUNT_RESOURCE, accountCapabilities, accountEvents, accountRoutes, memberPasskeys, passwordReport, secondStepReset,
  type AccountError, type AccountStep, type LinkSummary, type PasskeyAssertion, type PasskeyAttestation, type PasskeyCreation, type PasskeyRequest, type PasswordReportRow, type SignInOwed, type WaysIn,
} from "@open-workspace/core/accounts";
import type { Principal, User } from "@open-workspace/core/api";
import type { ConfigDefinition, ConfigValue } from "@open-workspace/core/configuration";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { administers } from "@open-workspace/core/organization";
import { localizationSettingKeys } from "@open-workspace/core/localization-settings";
import { setupCapabilities, setupLink as setupAddress, setupRoutes } from "@open-workspace/core/setup";
import type { AuditRecord, AuditRepository } from "@open-workspace/server-core/audit";
import type { Capability, CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { SecretStore } from "@open-workspace/server-core/config/secrets";
import type { ConfigurationService } from "@open-workspace/server-core/config/service";
import type { Events } from "@open-workspace/server-core/events";
import { principalSetup, type WithSetup } from "@open-workspace/server-core/setup-session";
import { LOCAL_USER } from "@open-workspace/server-core/identity";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type { OutboundMail } from "@open-workspace/server-core/outbound-mail";
import type { AppsRepository } from "./apps-repository.ts";
import { addressKey, attemptLimits, Blocked } from "./attempts.ts";
import { hashPassword, verifyPassword } from "./password.ts";
import type { AccountsRepository, SessionHolder, SignInAttempt, SignInWay, StoredActivationCode, StoredLink } from "./repository.ts";
import { constantTimeTextEqual, hashActivationSecret, normalizeActivationCode } from "./activation.ts";
import { effectiveProfilePolicy } from "./profile-onboarding.ts";
import { isSecurityKey, type Owed, type OwedAnswer } from "./sign-in-requirements.ts";
import { DEFAULT_POLICY, expired, lengthAgainst, passwordPolicies } from "./password-policy.ts";
import { noteAudit } from "@open-workspace/server-core/audit";
import { sessionEvents } from "@open-workspace/core/session-control";
import { isRecoveryCode, keyUri, matchingStep, newRecoveryCodes, newSecret, recoveryHash } from "./totp.ts";
import { ALGORITHMS, challengeOf, PasskeyError, verifyAssertion, verifyRegistration } from "./webauthn.ts";

/*
 * Accounts of the workspace's own (K7, decision 0059; ACC-002 to ACC-008). How each thing is kept and why is in
 * ../DESIGN.md, "Accounts of the workspace's own". In short:
 *
 *  - a password is a scrypt hash (password.ts); an unknown address, an account without a password and a wrong
 *    password get one answer after the same work;
 *  - the second step is a TOTP code whose key is sealed in the configuration's secrets, or a recovery code kept as
 *    its hash; a code is taken once;
 *  - a passkey is verified here with node:crypto (webauthn.ts), its challenge single-use;
 *  - attempts are limited by the service accounts' mechanism (attempts.ts), per address signed in with and per
 *    connection;
 *  - links (invitations, set-up, recovery) are random tokens kept as SHA-256, taken once in one statement;
 *  - an account bound to the company's provider is refused here while one of its organizations turns its own
 *    sign-in off.
 *
 * Every route that changes something takes requests from the workspace's own page alone. Nothing here logs, returns
 * or publishes a password, a code, a token or a key, but the answers that show one once.
 */

/** How long a ceremony may take: a passkey's challenge, a password waiting for its code (WebAuthn's own default timeout). */
const CEREMONY_LIFE = 5 * 60 * 1000;
/** How many wrong codes one password sign-in takes before it must start again. */
const CODE_TRIES = 5;
/** How long a set-up link from the server's machine works (decision 0059; the same as an administrator's by default). */
export const SETUP_LINK_LIFE = 24 * 60 * 60 * 1000;
/** Audit capability names for workspace account sign-ins and credential changes outside capabilities. */
export const PASSWORD_SIGN_IN_AUDIT = "identity.signin.password";
export const PASSKEY_SIGN_IN_AUDIT = "identity.signin.passkey";
export const SECOND_STEP_SIGN_IN_AUDIT = "identity.signin.code";
export const PASSWORD_SET_AUDIT = "identity.password.set";
export const PASSKEY_ADD_AUDIT = "identity.passkey.add";
export const SECOND_STEP_ENABLE_AUDIT = "identity.secondstep.enable";
export const ACTIVATION_COMPLETE_AUDIT = "identity.account.activate";

export const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const random = () => randomBytes(32).toString("base64url");

/** The settings of accounts of the workspace's own. */
export const ownAccountSettings: ConfigDefinition[] = [{
  key: "identity.ownSignIn", version: 1, type: "boolean", label: "Members may sign in with a workspace password or passkey",
  description: "When off, a member whose account is bound to the company's sign-in service signs in there only: a workspace password or passkey is refused with the reason. Accounts not bound to the service are not affected.",
  default: true, scopes: ["organization"], narrows: true, effect: "live",
}, {
  key: "identity.providerBinding", version: 1, type: "enum", label: "Bind accounts to the company's sign-in service",
  description: "address: at the first sign-in through the company's service, an identity whose verified address is that of a member's workspace account becomes that account, with its files and memberships. off: nothing is bound, and the service's person is a new account.",
  default: "off", options: ["off", "address"], scopes: ["organization"], effect: "live",
}, {
  // OWASP's Forgot Password Cheat Sheet asks for a short life; an hour is what most services give a mailed link.
  key: "identity.recoveryLinkMinutes", version: 1, type: "integer", label: "How long a mailed recovery link works",
  description: "Minutes a link sent by mail to get back into an account works, once.",
  default: 60, minimum: 5, maximum: 1440, scopes: [], effect: "live",
}, {
  key: "identity.administratorLinkHours", version: 1, type: "integer", label: "How long an administrator's recovery link works",
  description: "Hours a recovery link an administrator issues works, once.",
  default: 24, minimum: 1, maximum: 168, scopes: [], effect: "live",
}];

export interface OwnAccountsOptions {
  page: URL;
  repository: AccountsRepository;
  apps: AppsRepository;
  memberships: Memberships;
  configuration?: ConfigurationService;
  secrets?: SecretStore;
  mail?: OutboundMail;
  events?: Events;
  audit?: AuditRepository;
  /** The name of the company's provider offered beside, if any. */
  providerName?: string;
  /** The capabilities, through which the first administrator's step names the organization and sets its language (FR1). */
  catalog?: CapabilityRegistry;
  /** Whether this process prints the set-up link: not a process that is the worker alone, whose link would end the API's (FR1). */
  issuesSetupLinks?: boolean;
  holderOf(request: FastifyRequest["raw"]): Promise<(SessionHolder & { token: string }) | undefined>;
  /** A request's session with what it still owes its organization: for the steps that enroll or present what is owed (BP18). */
  sessionOf(request: FastifyRequest["raw"]): Promise<{ holder: SessionHolder & { token: string }; owed?: OwedAnswer } | undefined>;
  principalOf(holder: SessionHolder): Promise<{ principal: Principal }>;
  /** Starts a session: answers its cookie and the session's id. */
  /** `request` is the one that signed in: the session remembers the browser it names (ADP-003). */
  /** `method` is how the person signed in, which an organization's requirements ask about (BP18). */
  startSession(userId: string, now: number, lifetime?: number, store?: AccountsRepository, request?: FastifyRequest["raw"], method?: SignInWay): Promise<{ cookie: string; id: string }>;
  setSessionWorkspace(sessionId: string, workspace: string): Promise<void>;
  /** The id a session's token is kept under. */
  sessionId(token: string): string;
  now?(): number;
  /** Enforces the organization's encrypted connection policy for a sign-in or account creation (BP18, ADP-030). */
  requireEncrypted?(workspace: string, request: FastifyRequest["raw"]): Promise<void>;
  /** Enforces encrypted connections for the user's primary organization at sign-in (BP18, ADP-030). */
  requireEncryptedForUser?(userId: string, request: FastifyRequest["raw"]): Promise<void>;
}

/** A refusal of one of these routes, with its status. */
class Refusal extends Error {
  readonly status: number;
  readonly body: AccountError;
  readonly retryAfter?: number;
  constructor(status: number, body: AccountError, retryAfter?: number) {
    super(body.message);
    this.status = status;
    this.body = body;
    this.retryAfter = retryAfter;
  }
}
const WRONG = (): Refusal => new Refusal(401, { message: "Wrong address or password. Try again, or get a link to reset it.", reason: "wrong" });
const USED = (): Refusal => new Refusal(404, { message: "This link was used already, was withdrawn, or has ended. Ask for a new one.", reason: "used" });
const ACTIVATION_INVALID = (): Refusal => new Refusal(404, { message: "This activation code or link is invalid, was already used, or has expired. Ask an administrator for a new one.", reason: "used" });

export function ownAccounts(options: OwnAccountsOptions) {
  const { page, repository, memberships, configuration, secrets, mail, events, audit } = options;
  const clock = options.now ?? (() => Date.now());
  const expected = { origin: page.origin, rpId: page.hostname };
  const setting = async <T extends ConfigValue,>(key: string, fallback: T, at?: { organization: string }): Promise<T> => {
    const value = await configuration?.value<T>(key, at).catch(() => undefined);
    return value === undefined || value === null ? fallback : value;
  };
  const limits = attemptLimits(options.apps, (key, fallback) => setting<number>(key, fallback));
  const personKey = (email: string) => `person:${sha256(email.trim().toLowerCase())}`;
  const codeKey = (userId: string) => `code:${sha256(userId)}`;

  async function admit(keys: string[], now: number) {
    try {
      await limits.admit(keys, now);
    } catch (error) {
      if (error instanceof Blocked) throw new Refusal(429, { message: error.message, reason: "slow-down" }, error.retryAfter);
      throw error;
    }
  }

  /** Whether the account may sign in with its own ways: not while it is bound and one of its organizations turned that off. */
  async function ownSignInRefused(userId: string): Promise<Refusal | undefined> {
    if (!(await repository.identitiesOf(userId)).length) return undefined;
    for (const organization of await memberships.of(userId)) {
      if (await setting<boolean>("identity.ownSignIn", true, { organization: organization.id }) === false) {
        return new Refusal(403, {
          message: `${organization.name} signs its members in with ${options.providerName ?? "the company's sign-in service"}. Continue there.`,
          reason: "provider", ...(options.providerName ? { provider: options.providerName } : {}),
        });
      }
    }
    return undefined;
  }

  /** The context of what a person does to their own account, for its event: in the organization they work in. */
  async function ownContext(holder: SessionHolder): Promise<ExecutionContext | undefined> {
    const { principal } = await options.principalOf(holder);
    return principal.workspace && {
      workspace: principal.workspace.id, role: principal.workspace.role, actor: { id: principal.user.id, name: principal.user.name, kind: "person" },
      scopes: principal.scopes, channel: "page", requestId: randomUUID(),
    };
  }
  const changed = async (context: ExecutionContext | undefined, account: string, change: string) => {
    if (context) await events?.publish(context, accountEvents.changed.type, { account, change }, { subject: account });
  };
  const systemContext = (workspace: string, actor: User): ExecutionContext =>
    ({ workspace, actor: { id: actor.id, name: actor.name, kind: "person" }, scopes: ["read", "write"], channel: "page", requestId: randomUUID() });

  /** Records a sign-in or credential audit entry in each active organization the account belongs to, by ids alone. */
  async function auditAccount(
    userId: string,
    capability: string,
    outcome: AuditRecord["outcome"],
    requestId: string,
    now: number,
    detail?: Record<string, unknown>,
    actorUser?: Pick<User, "id" | "name">,
  ) {
    if (!audit) return;
    const organizations = await memberships.of(userId).catch(() => []);
    if (!organizations.length) return;
    const person = actorUser ?? await userOf(userId).catch(() => undefined);
    const actor: ExecutionContext["actor"] = { id: userId, name: person?.name ?? userId, kind: "person" };
    for (const organization of organizations) {
      await audit.add({
        id: randomUUID(),
        workspace: organization.id,
        at: now,
        actor,
        channel: "page",
        capability,
        outcome,
        requestId,
        operation: {
          service: "identity",
          resource: { workspace: organization.id, type: ACCOUNT_RESOURCE, id: userId },
          ...(detail ?? {}),
        },
      }).catch(() => undefined);
    }
  }

  /** Records the use of a recovery link in each organization of the account, and tells of it. */
  async function recovered(user: User, link: StoredLink, now: number) {
    const by = link.issuedBy === "mail" ? "mail" : link.issuedBy === "machine" ? "machine" : "administrator";
    for (const organization of await memberships.of(user.id)) {
      const context = systemContext(organization.id, user);
      await audit?.add({
        id: randomUUID(), workspace: organization.id, at: now, actor: context.actor, channel: "page", capability: "identity.account.recover", outcome: "done", requestId: context.requestId,
        operation: { service: "identity", resource: { workspace: organization.id, type: ACCOUNT_RESOURCE, id: user.id }, ...(by === "administrator" ? { onBehalfOf: link.issuedBy } : {}) },
      }).catch(() => undefined);
      await events?.publish(context, accountEvents.recovered.type, { account: user.id, by }, { subject: user.id });
    }
  }

  async function userOf(id: string): Promise<User | undefined> {
    const email = await repository.ownAccountOf(id);
    const holder = email ? await repository.ownAccount(email) : undefined;
    if (!holder) return undefined;
    // The account's details as the directory keeps them.
    const known = (await memberships.people((await memberships.of(id))[0]?.id ?? "", [id]))[0];
    return { id, name: known?.name ?? email!, email };
  }

  /** Starts the session of a person who signed in, and ends the others when `alone`. */
  async function signedIn(reply: FastifyReply, userId: string, now: number, method: SignInWay, more: { alone?: boolean; reset?: boolean } = {}): Promise<AccountStep> {
    await options.requireEncryptedForUser?.(userId, reply.request.raw);
    const session = await options.startSession(userId, now, undefined, undefined, reply.request.raw, method);
    if (more.alone) await repository.removeSessionsOf(userId, session.id);
    reply.header("Set-Cookie", session.cookie);
    if (!more.reset) return { step: "done" };
    const ticket = random();
    await repository.putAttempt({ state: sha256(ticket), method: "reset", memo: JSON.stringify({ user: userId }), returnTo: "", createdAt: now });
    return { step: "done", reset: ticket };
  }

  /** The attempt a ticket or a challenge names, parsed if it is of this kind and has not run out. */
  const ceremonyMemo = (attempt: SignInAttempt | undefined, method: string, now: number): Record<string, unknown> | undefined => {
    if (!attempt || attempt.method !== method || now - attempt.createdAt > CEREMONY_LIFE) return undefined;
    try { return JSON.parse(attempt.memo) as Record<string, unknown>; } catch { return undefined; }
  };

  /** The attempt a ticket or a challenge names, taken once, if it is of this kind and has not run out. */
  async function ceremony(key: string | undefined, method: string, now: number, store = repository): Promise<Record<string, unknown> | undefined> {
    if (!key || key.length > 256) return undefined;
    return ceremonyMemo(await store.takeAttempt(sha256(key)), method, now);
  }

  /** The attempt a ticket names, checked without taking it yet: so a refusal afterwards does not burn a one-time ticket. */
  async function peekCeremony(key: string | undefined, method: string, now: number): Promise<Record<string, unknown> | undefined> {
    if (!key || key.length > 256) return undefined;
    return ceremonyMemo(await repository.attempt(sha256(key)), method, now);
  }

  /** The link a token is, without using it. */
  async function linkOf(token: unknown, now: number): Promise<{ hash: string; own?: StoredLink; invitation?: Awaited<ReturnType<NonNullable<Memberships["invitationLink"]>>> } | undefined> {
    if (typeof token !== "string" || !/^[\w-]{20,100}$/.test(token)) return undefined;
    const hash = sha256(token);
    const own = await repository.accountLink(hash, now);
    if (own) return { hash, own };
    const invitation = await memberships.invitationLink?.(hash, now);
    return invitation ? { hash, invitation } : undefined;
  }

  /**
   * The id a new account gets. The first administrator's, made from the server's machine before anyone signed in,
   * takes over the local person's, and with it what the workspace held before it had accounts, as the first person
   * through a provider does.
   */
  const newAccountId = async (own: StoredLink | undefined) => own?.kind === "setup" && !(await repository.countSignedIn()) ? LOCAL_USER : randomUUID();

  /** The passkey and password answers of the second step. */
  async function secondStepPasses(userId: string, code: string, now: number) {
    const stored = await repository.secondStep(userId);
    if (!stored?.confirmedAt || !secrets) return false;
    const secret = await secrets.read(stored.secret);
    const step = secret ? matchingStep(secret, code, now, stored.lastStep) : undefined;
    if (step !== undefined && await repository.takeStep(userId, step)) return true;
    return isRecoveryCode(code) && repository.useRecoveryCode(userId, recoveryHash(code), now);
  }

  /** The ways of signing in that gave more than a password. */
  const strong: readonly (SignInWay | undefined)[] = ["code", "passkey", "key"];
  /** How a session that just made or used this passkey has signed in. */
  const wayOf = (passkey: { backupEligible?: boolean }): SignInWay => isSecurityKey(passkey) ? "key" : "passkey";
  /**
   * What someone whose session owes does next (SignInOwed.next). A password alone never adds a way in beside a
   * stronger one: where the account has a second step the session did not give, its code is asked for first; where it
   * has a passkey the session did not use, the person signs in again with it.
   */
  async function nextFor(holder: SessionHolder, owed: Owed): Promise<SignInOwed["next"]> {
    if (owed === "password-change") return "change";
    const [passkeys, second] = await Promise.all([repository.passkeys(holder.user.id), repository.secondStep(holder.user.id)]);
    if (owed === "security-key" && passkeys.some(isSecurityKey)) return "sign-in";
    if (strong.includes(holder.method)) return "enroll";
    if (second?.confirmedAt) return "present";
    return passkeys.length ? "sign-in" : "enroll";
  }
  /** What the page is told of a session that owes: who it is, which organization requires what, and what comes next. */
  async function owedView(holder: SessionHolder, owed: Owed): Promise<SignInOwed> {
    const { principal } = await options.principalOf(holder);
    const email = await repository.ownAccountOf(holder.user.id);
    const because = owed === "password-change" ? await passwordOwedBecause(holder.user.id) : undefined;
    return { requirement: owed, name: holder.user.name, ...(email ? { email } : {}), organization: principal.workspace?.name ?? "", next: await nextFor(holder, owed), ...(because ? { because } : {}) };
  }

  const policies = passwordPolicies(configuration, repository);
  /** The password policy that holds for a person: the strictest of their organizations'. */
  const policyOf = async (userId: string) => policies.forOrganizations((await memberships.of(userId)).map((entry) => entry.id));
  /** The ways of signing in that gave the password, which its policy asks about. */
  const withPassword: readonly (SignInWay | undefined)[] = ["password", "code", "link"];
  /**
   * Whether a session that gave the password owes a new one under the strictest policy of the person's organizations
   * (ADP-020): expired, or a length no longer allowed where the policy is enforced at the next sign-in.
   */
  async function passwordOwed(holder: SessionHolder, organizations: string[], now: number): Promise<OwedAnswer> {
    if (!withPassword.includes(holder.method)) return undefined;
    try {
      const policy = await policies.forOrganizations(organizations);
      return policies.owed(policy, await repository.password(holder.user.id), now) ? "password-change" : undefined;
    } catch {
      return "unknown";
    }
  }
  async function passwordOwedBecause(userId: string) {
    return policies.owed(await policyOf(userId), await repository.password(userId), clock());
  }

  async function waysIn(userId: string): Promise<WaysIn> {
    const email = await repository.ownAccountOf(userId);
    if (!email) throw new WorkspaceError("not_found", "This account signs in with the company's sign-in service and has no ways in of the workspace's own.");
    const [passkeys, password, second, identities] = await Promise.all([
      repository.passkeys(userId), repository.password(userId), repository.secondStep(userId), repository.identitiesOf(userId),
    ]);
    return {
      email,
      passkeys: passkeys.map(({ id, name, createdAt, usedAt }) => ({ id, name, createdAt, ...(usedAt !== undefined ? { usedAt } : {}) })),
      password: password ? { changedAt: password.changedAt } : null,
      secondStep: second?.confirmedAt ? { since: second.confirmedAt, recoveryCodesLeft: await repository.recoveryCodesLeft(userId) } : null,
      ...(identities.length ? { boundTo: options.providerName ?? identities[0].issuer } : {}),
    };
  }

  /**
   * Whether the deployment has an administrator who can sign in (FR1): with an account of the workspace's own that has
   * a way in, or through the company's provider. Until then the set-up link may be printed and the step done again.
   */
  async function administratorReady(store = repository): Promise<boolean> {
    for (const { userId } of await store.administrators()) {
      if (!userId) continue;
      if (!(await store.ownAccountOf(userId))) return true;
      if ((await store.password(userId)) || (await store.passkeys(userId)).length) return true;
    }
    return false;
  }
  /** Whether a session is one the set-up link started, while the deployment has no administrator who can sign in. */
  async function setupSession(holder: SessionHolder & { token: string }): Promise<boolean> {
    if (holder.user.id !== LOCAL_USER || !(await repository.accountLink(setupSessionMark(options.sessionId(holder.token)), clock()))) return false;
    return !(await administratorReady());
  }
  /**
   * What a session of an earlier link may have left, withdrawn when a link is printed or opened: the apps its person
   * connected, with their tokens, and the recovery links issued for them (FR1). The pipeline keeps a set-up session
   * from making anything else.
   */
  async function withdrawLeftovers(now: number) {
    for (const { grant } of await options.apps.grantsOf(LOCAL_USER)) await options.apps.revokeGrant(grant.id, now);
    for (const link of await repository.openAccountLinks("recovery", { userId: LOCAL_USER }, now)) await repository.takeAccountLink(link.id, now);
  }
  /** Only the first credential can be enrolled through a set-up session. */
  async function canAddWayIn(holder: SessionHolder & { token: string }, store: AccountsRepository, now: number) {
    if (holder.user.id !== LOCAL_USER || !await store.accountLink(setupSessionMark(options.sessionId(holder.token)), now)) return false;
    if ((await store.password(LOCAL_USER)) || (await store.passkeys(LOCAL_USER)).length) {
      throw new Refusal(403, { message: "The set-up's session has added your way in. Sign in again to change it.", reason: "used" });
    }
    return true;
  }

  async function saveWayIn(holder: SessionHolder & { token: string }, save: (store: AccountsRepository) => Promise<void>) {
    await repository.atomically(async (store) => {
      // Verification can take time. A link or sign-out that ended the session must win even then.
      const now = clock();
      const live = await store.session(options.sessionId(holder.token), now);
      if (!live || live.user.id !== holder.user.id) throw new Refusal(401, { message: "Sign in to use the workspace." });
      const setup = await canAddWayIn(holder, store, now);
      await save(store);
      if (setup) {
        const email = await store.ownAccountOf(LOCAL_USER);
        if (email) await store.putUser({ id: LOCAL_USER, name: live.user.name, email }, now, true);
      }
    });
  }

  /* ---- routes ---- */

  function serve(app: FastifyInstance) {
    /** A route of the page alone, answering refusals as `AccountError`. */
    const route = <Body,>(method: "POST" | "PUT", url: string, summary: string, description: string,
      handle: (request: FastifyRequest<{ Body: Body }>, reply: FastifyReply, now: number) => Promise<unknown>) => {
      app.route<{ Body: Body }>({
        method, url, schema: { summary, description, tags: ["identity"], body: { type: "object" } },
        async handler(request, reply) {
          reply.header("Cache-Control", "no-store");
          // Only the workspace's own page signs people in or changes their ways in: a page elsewhere is refused.
          if (request.headers.origin !== page.origin) return reply.code(403).send({ message: "Only the workspace's own page can do this." });
          try {
            const answer = await handle(request, reply, clock());
            return reply.send(answer ?? { step: "done" });
          } catch (error) {
            if (error instanceof Refusal) {
              if (error.retryAfter) reply.header("Retry-After", String(error.retryAfter));
              return reply.code(error.status).send(error.body);
            }
            if (error instanceof PasskeyError) return reply.code(400).send({ message: error.message, reason: "wrong" } satisfies AccountError);
            if (error instanceof WorkspaceError) return reply.code(error.code === "not_found" ? 404 : error.code === "forbidden" ? 403 : error.code === "conflict" ? 409 : error.code === "unavailable" ? 503 : 400).send({ code: error.code, message: error.message });
            throw error;
          }
        },
      });
    };
    const signedInHolder = async (request: FastifyRequest) => {
      const holder = await options.holderOf(request.raw);
      if (!holder) throw new Refusal(401, { message: "Sign in to use the workspace." });
      if (!(await repository.ownAccountOf(holder.user.id))) throw new Refusal(403, { message: "This account signs in with the company's sign-in service." });
      await options.requireEncryptedForUser?.(holder.user.id, request.raw);
      return holder;
    };

    /**
     * The session of someone who may add a way in: one that counts, or one that owes its organization a second step or
     * a security key and may enroll it. An owing session of an account that already has something stronger than the
     * session gave is refused: its person signs in again with that, or gives its code first.
     */
    const enrollingHolder = async (request: FastifyRequest) => {
      const found = await options.sessionOf(request.raw);
      if (!found) throw new Refusal(401, { message: "Sign in to use the workspace." });
      if (!(await repository.ownAccountOf(found.holder.user.id))) throw new Refusal(403, { message: "This account signs in with the company's sign-in service." });
      await options.requireEncryptedForUser?.(found.holder.user.id, request.raw);
      if (found.owed === "unknown") throw new Refusal(503, { message: "Your organization's sign-in requirements could not be read now. Try again." });
      if (found.owed && await nextFor(found.holder, found.owed) !== "enroll") {
        throw new Refusal(403, { message: "Your account already has a stronger way of signing in than this session used. Sign in again with it.", reason: "sign-in-again" });
      }
      return found.holder;
    };
    /**
     * The session of someone who changes their password: one that counts, or one that owes a new password under its
     * organization's policy and nothing before it. Such a session must give its current password, as any other does.
     */
    const changingHolder = async (request: FastifyRequest) => {
      const found = await options.sessionOf(request.raw);
      if (found?.owed !== "password-change") return { ...await signedInHolder(request), owing: false };
      if (!(await repository.ownAccountOf(found.holder.user.id))) throw new Refusal(403, { message: "This account signs in with the company's sign-in service." });
      await options.requireEncryptedForUser?.(found.holder.user.id, request.raw);
      return { ...found.holder, owing: false };
    };
    /** The session a recovery link started, whatever it owes: to choose the password its ticket allows, and nothing else. */
    const recoveringHolder = async (request: FastifyRequest) => {
      const found = await options.sessionOf(request.raw);
      if (!found) throw new Refusal(401, { message: "Sign in to use the workspace." });
      if (!(await repository.ownAccountOf(found.holder.user.id))) throw new Refusal(403, { message: "This account signs in with the company's sign-in service." });
      await options.requireEncryptedForUser?.(found.holder.user.id, request.raw);
      return { ...found.holder, owing: Boolean(found.owed) };
    };

    route<Record<string, never>>("POST", accountRoutes.passkeyOptions, "A passkey's challenge to sign in with",
      "Answers WebAuthn request options with a challenge that works once for five minutes. No address is asked: the passkey names its account.",
      async (request, _reply, now) => {
        await admit([addressKey(request.ip)], now);
        const challenge = random();
        await repository.sweep(now, now - CEREMONY_LIFE * 2);
        await repository.putAttempt({ state: sha256(challenge), method: "passkey-get", memo: "{}", returnTo: "", createdAt: now });
        return { challenge, rpId: expected.rpId, timeout: CEREMONY_LIFE, userVerification: "required", allowCredentials: [] } satisfies PasskeyRequest;
      });

    route<{ credential?: PasskeyAssertion }>("POST", accountRoutes.passkey, "Sign in with a passkey",
      "Verifies a passkey's answer to the challenge and starts a session. A passkey needs no second step.",
      async (request, reply, now) => {
        const credential = request.body?.credential;
        const id = typeof credential?.id === "string" ? credential.id.slice(0, 1024) : "";
        const named = `passkey:${sha256(id)}`;
        try {
          await admit([named, addressKey(request.ip)], now);
        } catch (error) {
          if (error instanceof Refusal && error.status === 429 && id) {
            const known = await repository.passkey(id);
            if (known) await auditAccount(known.userId, PASSKEY_SIGN_IN_AUDIT, "rate_limited", request.id, now, { method: "passkey", passkeyId: known.id, reason: "rate_limited" });
          }
          throw error;
        }
        const refused = async (userId?: string, passkeyId?: string, reason?: string) => {
          const blocked = await limits.fail(named, request.ip, now);
          if (userId) {
            await auditAccount(userId, PASSKEY_SIGN_IN_AUDIT, blocked ? "rate_limited" : "unauthenticated", request.id, now, {
              method: "passkey", ...(passkeyId ? { passkeyId } : {}), ...(reason ? { reason } : {}),
            });
          }
          return new Refusal(401, { message: "That passkey did not sign you in. Try again, or use your password.", reason: "wrong" });
        };
        const memo = await ceremony(challengeOf(credential?.response?.clientDataJSON), "passkey-get", now);
        const stored = id ? await repository.passkey(id) : undefined;
        if (!memo || !stored) throw await refused(stored?.userId, stored?.id, "invalid_challenge");
        let signCount: number;
        let backupEligible: boolean;
        try {
          ({ signCount, backupEligible } = verifyAssertion(credential!, challengeOf(credential!.response.clientDataJSON)!, stored, expected));
        } catch (error) {
          if (error instanceof PasskeyError) throw await refused(stored.userId, stored.id, "verification_failed");
          throw error;
        }
        const handle = credential!.response.userHandle;
        if (handle && Buffer.from(handle, "base64url").toString("utf8") !== stored.userId) throw await refused(stored.userId, stored.id, "user_handle_mismatch");
        const blocked = await ownSignInRefused(stored.userId);
        if (blocked) {
          await auditAccount(stored.userId, PASSKEY_SIGN_IN_AUDIT, "forbidden", request.id, now, { method: "passkey", passkeyId: stored.id, reason: "provider_required" });
          throw blocked;
        }
        // A security key is one that said it cannot be synced when it was made, and says so still.
        const way = isSecurityKey(stored) && !backupEligible ? "key" : "passkey";
        await repository.usePasskey(stored.id, signCount, now);
        await limits.clear(named);
        try {
          const step = await signedIn(reply, stored.userId, now, way);
          await auditAccount(stored.userId, PASSKEY_SIGN_IN_AUDIT, "done", request.id, now, { method: way, passkeyId: stored.id });
          return step;
        } catch (error) {
          if (error instanceof WorkspaceError) {
            await auditAccount(stored.userId, PASSKEY_SIGN_IN_AUDIT, "forbidden", request.id, now, { method: way, passkeyId: stored.id, reason: "encrypted_required" });
          }
          throw error;
        }
      });

    route<{ email?: unknown; password?: unknown }>("POST", accountRoutes.password, "Sign in with a password",
      "Checks the address and password. Answers a session, or `{ step: \"code\", ticket }` when the second step is on. A wrong password and an address nobody has get the same answer.",
      async (request, reply, now) => {
        const email = typeof request.body?.email === "string" ? request.body.email.trim().toLowerCase().slice(0, 320) : "";
        const password = typeof request.body?.password === "string" && request.body.password.length <= 1024 ? request.body.password : "";
        const named = personKey(email);
        try {
          await admit([named, addressKey(request.ip)], now);
        } catch (error) {
          if (error instanceof Refusal && error.status === 429 && email) {
            const known = await repository.ownAccount(email);
            if (known) await auditAccount(known.userId, PASSWORD_SIGN_IN_AUDIT, "rate_limited", request.id, now, { method: "password", reason: "rate_limited" });
          }
          throw error;
        }
        const account = email ? await repository.ownAccount(email) : undefined;
        const stored = account ? await repository.password(account.userId) : undefined;
        const { ok, stale } = await verifyPassword(password, stored?.hash);
        if (!ok || !account) {
          const blocked = await limits.fail(named, request.ip, now);
          if (account) {
            await auditAccount(account.userId, PASSWORD_SIGN_IN_AUDIT, blocked ? "rate_limited" : "unauthenticated", request.id, now, {
              method: "password", reason: stored ? "wrong_password" : "no_password",
            });
          }
          throw WRONG();
        }
        if (stale) await repository.putPassword(account.userId, await hashPassword(password), stored!.changedAt);
        // The length of a password chosen before lengths were kept, for its policy and its report (ADP-021).
        const length = [...password].length;
        if (stored!.length !== length) await repository.notePasswordLength(account.userId, length);
        const blocked = await ownSignInRefused(account.userId);
        if (blocked) {
          await auditAccount(account.userId, PASSWORD_SIGN_IN_AUDIT, "forbidden", request.id, now, { method: "password", reason: "provider_required" });
          throw blocked;
        }
        try {
          await options.requireEncryptedForUser?.(account.userId, request.raw);
        } catch (error) {
          if (error instanceof WorkspaceError) {
            await auditAccount(account.userId, PASSWORD_SIGN_IN_AUDIT, "forbidden", request.id, now, { method: "password", reason: "encrypted_required" });
          }
          throw error;
        }
        await limits.clear(named);
        if ((await repository.secondStep(account.userId))?.confirmedAt) {
          const ticket = random();
          await repository.putAttempt({ state: sha256(ticket), method: "code", memo: JSON.stringify({ user: account.userId, tries: 0 }), returnTo: "", createdAt: now });
          return { step: "code", ticket } satisfies AccountStep;
        }
        const step = await signedIn(reply, account.userId, now, "password");
        await auditAccount(account.userId, PASSWORD_SIGN_IN_AUDIT, "done", request.id, now, { method: "password" });
        return step;
      });

    route<{ ticket?: unknown; code?: unknown }>("POST", accountRoutes.code, "The second step",
      "Checks a code from the authenticator, or a recovery code, for a password that was right. Answers a session. A ticket takes five wrong codes.",
      async (request, reply, now) => {
        const ticket = typeof request.body?.ticket === "string" ? request.body.ticket : undefined;
        const code = typeof request.body?.code === "string" ? request.body.code.trim().slice(0, 40) : "";
        const attempt = ticket && ticket.length <= 256 ? await repository.takeAttempt(sha256(ticket)) : undefined;
        if (!attempt || attempt.method !== "code" || now - attempt.createdAt > CEREMONY_LIFE) {
          throw new Refusal(401, { message: "This sign-in has ended. Start again with your password.", reason: "used" });
        }
        const memo = JSON.parse(attempt.memo) as { user: string; tries: number; recovery?: string };
        const auditCapability = memo.recovery ? SECOND_STEP_SIGN_IN_AUDIT : PASSWORD_SIGN_IN_AUDIT;
        const auditMethod = memo.recovery ? "recovery_2sv" : "password_2sv";
        try {
          await options.requireEncryptedForUser?.(memo.user, request.raw);
          await admit([codeKey(memo.user), addressKey(request.ip)], now);
        } catch (error) {
          // A blocked sign-in or transport refusal keeps its ticket until it runs out, so the person can try once ready.
          await repository.putAttempt(attempt);
          if (error instanceof Refusal && error.status === 429) {
            await auditAccount(memo.user, auditCapability, "rate_limited", request.id, now, { method: auditMethod, reason: "rate_limited" });
          } else if (error instanceof WorkspaceError) {
            await auditAccount(memo.user, auditCapability, "forbidden", request.id, now, { method: auditMethod, reason: "encrypted_required" });
          }
          throw error;
        }
        if (!(await secondStepPasses(memo.user, code, now))) {
          const blocked = await limits.fail(codeKey(memo.user), request.ip, now);
          await auditAccount(memo.user, auditCapability, blocked ? "rate_limited" : "unauthenticated", request.id, now, { method: auditMethod, reason: "wrong_code" });
          if (memo.tries + 1 < CODE_TRIES) await repository.putAttempt({ ...attempt, memo: JSON.stringify({ ...memo, tries: memo.tries + 1 }) });
          throw new Refusal(401, { message: "Wrong code. Try again.", reason: "wrong" });
        }
        await limits.clear(codeKey(memo.user));
        const step = await signedIn(reply, memo.user, now, "code", memo.recovery ? { alone: true, reset: true } : {});
        await auditAccount(memo.user, auditCapability, "done", request.id, now, { method: auditMethod });
        return step;
      });

    route<{ email?: unknown }>("POST", accountRoutes.recover, "Get a recovery link",
      "Sends a link to get back into the account where the workspace can send mail. The answer is the same whether or not an account has the address; `mail` says whether the workspace sends mail at all.",
      async (request, reply, now) => {
        const email = typeof request.body?.email === "string" ? request.body.email.trim().toLowerCase().slice(0, 320) : "";
        const named = `recover:${sha256(email)}`;
        await admit([named, addressKey(request.ip)], now);
        // Counted like a failure, so that nobody is sent a flood of mail.
        await limits.fail(named, request.ip, now);
        // The port is always there once a module provides it; whether mail actually leaves is what `ready` says.
        const sends = Boolean(mail) && (await mail!.ready?.() ?? true);
        const account = sends && email ? await repository.ownAccount(email) : undefined;
        if (account && mail && !(await ownSignInRefused(account.userId))) {
          const token = random();
          const minutes = await setting<number>("identity.recoveryLinkMinutes", 60);
          await repository.putAccountLink({ id: sha256(token), kind: "recovery", userId: account.userId, issuedBy: "mail", createdAt: now, expiresAt: now + minutes * 60_000 });
          await mail.send({
            to: account.email, subject: "Get back into your Open Workspace account",
            text: `Someone asked to get back into the Open Workspace account of ${account.email}. If it was you, open this link within ${minutes} minutes. It works once:\n${page.origin}/#/recover/${token}\n\nIf it was not you, ignore this message: nothing changes.\n`,
          }).catch(() => undefined);
        }
        reply.code(202);
        return { mail: sends };
      });

    route<{ token?: unknown }>("POST", accountRoutes.link, "What a link is for",
      "Describes an invitation, set-up or recovery link without using it, as a `LinkSummary`.",
      async (request, _reply, now) => {
        const named = `link:${addressKey(request.ip)}`;
        await admit([named, addressKey(request.ip)], now);
        const link = await linkOf(request.body?.token, now);
        if (!link) {
          await limits.fail(named, request.ip, now);
          throw USED();
        }
        if (link.invitation) {
          const { email, workspaceName, invitedByName, role } = link.invitation;
          return { kind: "invitation", email, workspaceName, invitedByName, role, accountExists: Boolean(await repository.ownAccount(email)) } satisfies LinkSummary;
        }
        if (link.own!.kind === "setup") return { kind: "setup", email: link.own!.email!, accountExists: Boolean(await repository.ownAccount(link.own!.email!)) } satisfies LinkSummary;
        // A set-up link opens the set-up pages, never a recovery (FR1).
        if (link.own!.kind !== "recovery") throw USED();
        const user = await userOf(link.own!.userId!);
        if (!user) throw USED();
        return { kind: "recovery", name: user.name } satisfies LinkSummary;
      });

    route<{ token?: unknown }>("POST", setupRoutes.begin, "Open the set-up link",
      "Takes the link the server printed while the deployment has no administrator who can sign in, once, and starts the session of the person who makes the administrator with identity.setup.administrator (FR1). Every other session of that person ends.",
      async (request, reply, now) => {
        const named = `link:${addressKey(request.ip)}`;
        await admit([named, addressKey(request.ip)], now);
        const link = await linkOf(request.body?.token, now);
        // A set-up session's own mark is no link, and a company's provider's person is never the link's holder.
        const session = link?.own?.kind === "install" && link.own.issuedBy === "machine" && link.own.userId === LOCAL_USER
          ? await repository.atomically(async (store) => {
            if (await administratorReady(store) || (await store.identitiesOf(LOCAL_USER)).length || !await store.takeAccountLink(link.hash, now)) return undefined;
            const session = await options.startSession(LOCAL_USER, now, SETUP_LINK_LIFE, store, request.raw, "setup");
            await store.removeSessionsOf(LOCAL_USER, session.id);
            await store.putAccountLink({ id: setupSessionMark(session.id), kind: "install", userId: LOCAL_USER, issuedBy: "session", createdAt: now, expiresAt: now + SETUP_LINK_LIFE });
            return session;
          }) : undefined;
        if (!session) {
          await limits.fail(named, request.ip, now);
          throw USED();
        }
        await withdrawLeftovers(now);
        reply.header("Set-Cookie", session.cookie);
        return { step: "done" } satisfies AccountStep;
      });

    route<{ token?: unknown }>("POST", accountRoutes.linkSignIn, "Sign in with a recovery link",
      "Uses a recovery link once and starts a session; a mailed link asks for the second step when it is on. Every other session of the account ends.",
      async (request, reply, now) => {
        const named = `link:${addressKey(request.ip)}`;
        await admit([named, addressKey(request.ip)], now);
        const link = await linkOf(request.body?.token, now);
        if (!link?.own || link.own.kind !== "recovery" || !link.own.userId) {
          await limits.fail(named, request.ip, now);
          throw USED();
        }
        const blocked = await ownSignInRefused(link.own.userId);
        if (blocked) throw blocked;
        await options.requireEncryptedForUser?.(link.own.userId, request.raw);
        const taken = await repository.takeAccountLink(link.hash, now);
        if (!taken) throw USED();
        const user = await userOf(taken.userId!);
        if (!user) throw USED();
        await recovered(user, taken, now);
        if (taken.issuedBy === "mail" && (await repository.secondStep(user.id))?.confirmedAt) {
          const ticket = random();
          await repository.putAttempt({ state: sha256(ticket), method: "code", memo: JSON.stringify({ user: user.id, tries: 0, recovery: "mail" }), returnTo: "", createdAt: now });
          return { step: "code", ticket } satisfies AccountStep;
        }
        return signedIn(reply, user.id, now, "link", { alone: true, reset: true });
      });

  /** Looks up a pending, unexpired, unrevoked one-time activation code or link without consuming it. */
  async function findPendingActivation(
    input: { email?: unknown; code?: unknown; token?: unknown },
    now: number,
  ): Promise<{ record: StoredActivationCode; workspace: { id: string; name: string } } | undefined> {
    let record: StoredActivationCode | undefined;
    if (typeof input.token === "string" && /^[\w-]{20,100}$/.test(input.token)) {
      record = await repository.activationCodeByLinkHash(hashActivationSecret(input.token));
    } else {
      const normalized = normalizeActivationCode(input.code);
      if (!normalized) return undefined;
      record = await repository.activationCodeByCodeHash(hashActivationSecret(normalized));
      if (!record) return undefined;
      if (input.email !== undefined) {
        if (typeof input.email !== "string" || !constantTimeTextEqual(input.email, record.email)) return undefined;
      }
    }
    if (!record || record.usedAt !== undefined || record.revokedAt !== undefined || record.expiresAt <= now) return undefined;
    if (await repository.isAdministrator(record.userId)) return undefined;
    const orgs = await memberships.of(record.userId);
    const org = orgs.find((entry) => entry.id === record.workspace);
    if (!org) return undefined;
    return { record, workspace: { id: org.id, name: org.name } };
  }

  const activationRateKeys = (email: unknown, ip: string) => {
    const normalizedEmail = typeof email === "string" ? email.trim().toLowerCase().slice(0, 320) : "";
    const primary = normalizedEmail ? `activate:${sha256(normalizedEmail)}` : `activate-ip:${addressKey(ip)}`;
    const keys = normalizedEmail ? [primary, `activate-ip:${addressKey(ip)}`, addressKey(ip)] : [primary, addressKey(ip)];
    return { primary, keys };
  };

    route<{ token?: unknown; activationToken?: unknown; activationCode?: unknown; email?: unknown; name?: unknown; securityKey?: unknown }>("POST", accountRoutes.passkeyCreation, "A passkey's creation options",
      "For a new account, by the link or activation code it is made from; or, signed in, for one more passkey of one's own. The challenge works once for five minutes.",
      async (request, _reply, now) => {
        await admit([addressKey(request.ip)], now);
        const name = typeof request.body?.name === "string" ? request.body.name.trim().slice(0, 100) : "";
        let user: { id: string; email: string; name: string };
        let memo: Record<string, unknown>;
        let exclude: string[] = [];
        if (request.body?.activationToken !== undefined || request.body?.activationCode !== undefined) {
          const { primary, keys } = activationRateKeys(request.body.email, request.ip);
          await admit(keys, now);
          const found = await findPendingActivation({
            email: request.body.email,
            code: request.body.activationCode,
            token: request.body.activationToken,
          }, now);
          if (!found) {
            await limits.fail(primary, request.ip, now);
            throw ACTIVATION_INVALID();
          }
          await options.requireEncrypted?.(found.record.workspace, request.raw);
          const profile = await repository.userProfile(found.record.userId);
          user = { id: found.record.userId, email: found.record.email, name: name || profile?.name || found.record.email };
          memo = { purpose: "activate", user: found.record.userId, activationId: found.record.id };
          exclude = (await repository.passkeys(found.record.userId)).map((entry) => entry.id);
        } else if (request.body?.token !== undefined) {
          const link = await linkOf(request.body.token, now);
          const email = link?.invitation?.email ?? (link?.own?.kind === "setup" ? link.own.email : undefined);
          if (!link || !email) throw USED();
          if (link.invitation) await options.requireEncrypted?.(link.invitation.workspace, request.raw);
          user = { id: await newAccountId(link.own), email, name: name || email };
          memo = { purpose: "create", user: user.id, link: link.hash };
        } else {
          const holder = await enrollingHolder(request);
          user = { id: holder.user.id, email: (await repository.ownAccountOf(holder.user.id))!, name: holder.user.name };
          memo = { purpose: "add", user: user.id };
          exclude = (await repository.passkeys(user.id)).map((entry) => entry.id);
        }
        const challenge = random();
        await repository.sweep(now, now - CEREMONY_LIFE * 2);
        await repository.putAttempt({ state: sha256(challenge), method: "passkey-create", memo: JSON.stringify(memo), returnTo: "", createdAt: now });
        return {
          challenge, rp: { id: expected.rpId, name: "Open Workspace" },
          user: { id: Buffer.from(user.id).toString("base64url"), name: user.email, displayName: user.name },
          pubKeyCredParams: ALGORITHMS.map((alg) => ({ type: "public-key" as const, alg })),
          // A security key is carried, not synced by a device's account: the browser is asked for one of those.
          authenticatorSelection: { residentKey: "required", requireResidentKey: true, userVerification: "required", ...(request.body?.securityKey === true ? { authenticatorAttachment: "cross-platform" as const } : {}) },
          attestation: "none", excludeCredentials: exclude.map((id) => ({ type: "public-key" as const, id })), timeout: CEREMONY_LIFE,
        } satisfies PasskeyCreation;
      });

    /** A new passkey's answer checked against its ceremony, for this purpose. */
    async function registered(credential: PasskeyAttestation | undefined, purpose: "create" | "add" | "activate", now: number) {
      const challenge = challengeOf(credential?.response?.clientDataJSON);
      const memo = await ceremony(challenge, "passkey-create", now);
      if (!memo || memo.purpose !== purpose) throw new Refusal(400, { message: "The passkey took too long, or answered another request. Try again.", reason: "wrong" });
      const passkey = verifyRegistration(credential!, challenge!, expected);
      if (await repository.passkey(passkey.id)) throw new Refusal(409, { message: "That passkey is in use already.", reason: "exists" });
      return { passkey, memo };
    }
    const passkeyName = (value: unknown) => typeof value === "string" && value.trim() ? value.trim().slice(0, 100) : "Passkey";

    route<{ email?: unknown; code?: unknown; token?: unknown }>("POST", accountRoutes.activateLookup, "Look up a one-time account activation code or link",
      "Verifies a pending one-time activation code (optionally paired with email) or link token without consuming it, returning the organization name and whether employee ID verification is required.",
      async (request, _reply, now) => {
        const { primary, keys } = activationRateKeys(request.body?.email, request.ip);
        await admit(keys, now);
        const found = await findPendingActivation({
          email: request.body?.email,
          code: request.body?.code,
          token: request.body?.token,
        }, now);
        if (!found) {
          await limits.fail(primary, request.ip, now);
          throw ACTIVATION_INVALID();
        }
        await options.requireEncrypted?.(found.record.workspace, request.raw);
        const [profile, storedPassword, storedPasskeys, profilePolicy] = await Promise.all([
          repository.userProfile(found.record.userId),
          repository.password(found.record.userId),
          repository.passkeys(found.record.userId),
          effectiveProfilePolicy(found.record.workspace, { repository, configuration, now: clock }),
        ]);
        return {
          workspace: found.record.workspace,
          workspaceName: found.workspace.name,
          email: found.record.email,
          name: profile?.name ?? found.record.email,
          requireEmployeeId: found.record.requireEmployeeId,
          expiresAt: found.record.expiresAt,
          hasCredentials: Boolean(storedPassword) || storedPasskeys.length > 0,
          canEditName: profilePolicy.canEditName,
        };
      });

    route<{
      email?: unknown;
      code?: unknown;
      token?: unknown;
      employeeId?: unknown;
      name?: unknown;
      password?: unknown;
      credential?: PasskeyAttestation;
      passkeyName?: unknown;
    }>("POST", accountRoutes.activateComplete, "Complete one-time account activation",
      "Verifies a pending one-time activation code or link (and optional directory employee ID), registers the member's passkey or password, atomically claims the activation code, and starts an authenticated session in the organization.",
      async (request, reply, now) => {
        const { primary, keys } = activationRateKeys(request.body?.email, request.ip);
        await admit(keys, now);
        const found = await findPendingActivation({
          email: request.body?.email,
          code: request.body?.code,
          token: request.body?.token,
        }, now);
        if (!found) {
          await limits.fail(primary, request.ip, now);
          throw ACTIVATION_INVALID();
        }
        await options.requireEncrypted?.(found.record.workspace, request.raw);
        const blocked = await ownSignInRefused(found.record.userId);
        if (blocked) throw blocked;

        if (found.record.requireEmployeeId) {
          const profiles = await memberships.memberProfiles?.(found.record.workspace, [found.record.userId]);
          const expectedEmployeeId = profiles?.get(found.record.userId)?.employeeId?.trim();
          const suppliedEmployeeId = typeof request.body?.employeeId === "string" ? request.body.employeeId.trim() : "";
          if (!expectedEmployeeId || !suppliedEmployeeId || !constantTimeTextEqual(expectedEmployeeId, suppliedEmployeeId)) {
            await limits.fail(primary, request.ip, now);
            throw new Refusal(403, {
              message: "The employee ID does not match your organization's directory. Check it and try again.",
              reason: "wrong",
            });
          }
        }

        const [profile, profilePolicy] = await Promise.all([
          repository.userProfile(found.record.userId),
          effectiveProfilePolicy(found.record.workspace, { repository, configuration, now: clock }),
        ]);
        const requestedName = typeof request.body?.name === "string" ? request.body.name.trim().slice(0, 100) : "";
        const currentName = profile?.name ?? found.record.email;
        const shouldUpdateName = Boolean(requestedName && profilePolicy.canEditName && requestedName !== currentName);
        const effectiveName = shouldUpdateName ? requestedName : currentName;

        let passwordHash: string | undefined;
        let passwordLength: number | undefined;
        let passkey: Awaited<ReturnType<typeof registered>>["passkey"] | undefined;
        if (typeof request.body?.password === "string") {
          const policy = await policies.of(found.record.workspace).catch(() => undefined);
          if (!policy) throw new Refusal(503, { message: "The organization's password policy could not be read now. Try again." });
          const problem = await policies.problem(request.body.password, policy, {
            userId: found.record.userId,
            email: found.record.email,
            name: effectiveName,
          });
          if (problem) throw new Refusal(400, { message: problemText[problem], reason: problem });
          passwordHash = await hashPassword(request.body.password);
          passwordLength = [...request.body.password].length;
        } else if (request.body?.credential) {
          const answer = await registered(request.body.credential, "activate", now);
          if (answer.memo.activationId !== found.record.id || answer.memo.user !== found.record.userId) {
            throw new Refusal(400, { message: "The passkey was made for another activation request.", reason: "wrong" });
          }
          passkey = answer.passkey;
        } else {
          throw new Refusal(400, { message: "Create a passkey, or choose a password." });
        }

        const claimed = await repository.atomically(async (store) => {
          const taken = await store.claimActivationCode(found.record.id, now);
          if (!taken) return undefined;
          const existingEmail = await store.ownAccountOf(found.record.userId);
          if (!existingEmail) {
            const created = await store.createOwnAccount(found.record.email, found.record.userId, now);
            if (!created) {
              const holder = await store.ownAccount(found.record.email);
              if (holder?.userId !== found.record.userId) {
                throw new Refusal(409, { message: `There is an account for ${found.record.email} already. Sign in with it.`, reason: "exists" });
              }
            }
          }
          const storedProfile = await store.userProfile(found.record.userId);
          const finalName = shouldUpdateName ? requestedName : (storedProfile?.name ?? found.record.email);
          await store.putUser({
            id: found.record.userId,
            name: finalName,
            email: found.record.email,
            picture: storedProfile?.picture,
          }, now, true);
          if (shouldUpdateName) {
            await store.updateUserName(found.record.userId, requestedName, true);
          }
          if (passwordHash) await store.putPassword(found.record.userId, passwordHash, now, passwordLength);
          if (passkey) await store.putPasskey({ ...passkey, userId: found.record.userId, name: passkeyName(request.body?.passkeyName), createdAt: now });
          return { taken, finalName };
        });

        if (!claimed) throw ACTIVATION_INVALID();

        await limits.clear(primary);
        const way: SignInWay = passkey ? wayOf(passkey) : "password";
        const session = await options.startSession(found.record.userId, now, undefined, undefined, request.raw, way);
        await options.setSessionWorkspace(session.id, found.record.workspace);
        reply.header("Set-Cookie", session.cookie);
        const activatedUser: User = { id: found.record.userId, name: claimed.finalName, email: found.record.email };
        await auditAccount(found.record.userId, ACTIVATION_COMPLETE_AUDIT, "done", request.id, now, {
          activationId: found.record.id,
          way: passkey ? "passkey" : "password",
        }, activatedUser);
        await events?.publish(
          systemContext(found.record.workspace, activatedUser),
          accountEvents.activationClaimed.type,
          { account: found.record.userId, activationId: found.record.id, way: passkey ? "passkey" : "password" },
          { subject: found.record.userId },
        );
        return { step: "done", joinedWorkspace: found.record.workspace } satisfies AccountStep;
      });

    route<{ token?: unknown; name?: unknown; password?: unknown; credential?: PasskeyAttestation; passkeyName?: unknown }>("POST", accountRoutes.create, "Make an account from a link",
      "Makes the account an invitation or set-up link is for, with a passkey or a password, takes the link and signs the account in. Without a link there is no account: registration is not open.",
      async (request, reply, now) => {
        await admit([addressKey(request.ip)], now);
        const name = typeof request.body?.name === "string" ? request.body.name.trim().slice(0, 100) : "";
        if (!name) throw new Refusal(400, { message: "Enter your name." });
        const link = await linkOf(request.body?.token, now);
        const email = link?.invitation?.email ?? (link?.own?.kind === "setup" ? link.own.email : undefined);
        if (!link || !email) {
          // Nobody makes an account without a link: there is no registration to open.
          await limits.fail(`link:${addressKey(request.ip)}`, request.ip, now);
          throw new Refusal(403, { message: "Accounts here come from an invitation. Ask an administrator of your organization to invite you.", reason: "used" });
        }
        if (await repository.ownAccount(email)) throw new Refusal(409, { message: `There is an account for ${email} already. Sign in with it.`, reason: "exists" });
        if (link.invitation) await options.requireEncrypted?.(link.invitation.workspace, request.raw);
        let id = await newAccountId(link.own);
        let password: string | undefined;
        let passwordLength: number | undefined;
        let passkey: Awaited<ReturnType<typeof registered>>["passkey"] | undefined;
        if (typeof request.body?.password === "string") {
          // The policy of the organization the invitation is to; the workspace's own for the first administrator.
          const policy = link.invitation ? await policies.of(link.invitation.workspace).catch(() => undefined) : DEFAULT_POLICY;
          if (!policy) throw new Refusal(503, { message: "The organization's password policy could not be read now. Try again." });
          const problem = await policies.problem(request.body.password, policy, { email, name });
          if (problem) throw new Refusal(400, { message: problemText[problem], reason: problem });
          password = await hashPassword(request.body.password);
          passwordLength = [...request.body.password].length;
        } else if (request.body?.credential) {
          const answer = await registered(request.body.credential, "create", now);
          if (answer.memo.link !== link.hash) throw new Refusal(400, { message: "The passkey was made for another link.", reason: "wrong" });
          passkey = answer.passkey;
          id = String(answer.memo.user);
        } else throw new Refusal(400, { message: "Create a passkey, or choose a password." });

        // A set-up link comes from the server's machine, which vouches for the address; an invitation link is a bearer's.
        const verified = Boolean(link.own);
        const user: User = { id, name, email };
        await repository.atomically(async (store) => {
          await store.putUser(user, now, verified);
          if (!await store.createOwnAccount(email, id, now)) throw new Refusal(409, { message: `There is an account for ${email} already. Sign in with it.`, reason: "exists" });
          if (password) await store.putPassword(id, password, now, passwordLength);
          if (passkey) await store.putPasskey({ ...passkey, userId: id, name: passkeyName(request.body?.passkeyName), createdAt: now });
          if (link.own && !(await store.takeAccountLink(link.hash, now))) throw USED();
        });
        let workspace: string | undefined;
        if (link.invitation) {
          // The invitation is taken in the organization's own transaction; one opened twice finds nothing the second time.
          const joined = await memberships.redeemLink?.(link.hash, user, now).catch(() => undefined);
          if (!joined) {
            await repository.atomically(store => store.removeUser(id));
            throw USED();
          }
          workspace = joined.id;
        } else {
          await repository.atomically(store => store.claimAdministrator(email, id));
        }
        await memberships.admit({ user, emailVerified: verified, administrator: await repository.isAdministrator(id) }, now);
        workspace ??= (await memberships.of(id))[0]?.id;
        if (workspace) await events?.publish(systemContext(workspace, user), accountEvents.created.type, { account: id, way: passkey ? "passkey" : "password" }, { subject: id });
        const session = await options.startSession(id, now, undefined, undefined, request.raw, passkey ? wayOf(passkey) : "password");
        if (workspace) await options.setSessionWorkspace(session.id, workspace);
        reply.header("Set-Cookie", session.cookie);
        return { step: "done", ...(link.invitation && workspace ? { joinedWorkspace: workspace } : {}) } satisfies AccountStep;
      });

    route<{ token?: unknown }>("POST", accountRoutes.join, "Join by an invitation link",
      "Someone signed in joins the organization an invitation link is from, once. The link must be for the address their account has.",
      async (request) => {
        const holder = await options.holderOf(request.raw);
        if (!holder) throw new Refusal(401, { message: "Sign in to use the workspace." });
        if (await setupSession(holder)) throw SETUP_ONLY_REFUSAL();
        const now = clock();
        const link = await linkOf(request.body?.token, now);
        if (!link?.invitation) throw USED();
        const mine = (await repository.ownAccountOf(holder.user.id)) ?? holder.user.email?.toLowerCase();
        if (mine !== link.invitation.email) throw new Refusal(403, { message: `This invitation is for ${link.invitation.email}. Sign in with that account to accept it.` });
        await options.requireEncrypted?.(link.invitation.workspace, request.raw);
        const joined = await memberships.redeemLink?.(link.hash, holder.user, now);
        if (!joined) throw USED();
        await options.setSessionWorkspace(options.sessionId(holder.token), joined.id);
        return { workspace: joined };
      });

    route<{ name?: unknown; credential?: PasskeyAttestation }>("POST", accountRoutes.passkeys, "Add a passkey",
      "Adds a passkey to the account signed in, after its creation options.",
      async (request, _reply, now) => {
        const holder = await enrollingHolder(request);
        await canAddWayIn(holder, repository, now);
        const { passkey, memo } = await registered(request.body?.credential, "add", now);
        if (memo.user !== holder.user.id) throw new Refusal(400, { message: "The passkey was made for another account.", reason: "wrong" });
        await saveWayIn(holder, async (store) => {
          await store.putPasskey({ ...passkey, userId: holder.user.id, name: passkeyName(request.body?.name), createdAt: now });
          // Making it verified the person on this device now: the session has presented it, and never loses a key it had.
          if (holder.method !== "key") await store.setSessionMethod(options.sessionId(holder.token), wayOf(passkey));
        });
        await auditAccount(holder.user.id, PASSKEY_ADD_AUDIT, "done", request.id, now, { passkeyId: passkey.id, securityKey: isSecurityKey(passkey) }, holder.user);
        await changed(await ownContext(holder), holder.user.id, "passkey.added");
        return waysIn(holder.user.id);
      });

    route<{ password?: unknown; current?: unknown; reset?: unknown }>("PUT", accountRoutes.setPassword, "Choose a password",
      "Chooses or changes the password of the account signed in. A password it has must be given as `current`, unless `reset`, the ticket a recovery link gave, stands in for it. Every other session ends.",
      async (request, _reply, now) => {
        // A recovery link's session may owe its organization a second step and still has to choose a password first:
        // it is let through here alone, and only with the ticket that link gave, which is checked below.
        // A session that owes a new password under its organization's policy changes it here, with its current one.
        const resetTicket = typeof request.body?.reset === "string" ? request.body.reset : undefined;
        const holder = resetTicket !== undefined ? await recoveringHolder(request) : await changingHolder(request);
        await canAddWayIn(holder, repository, now);
        const email = (await repository.ownAccountOf(holder.user.id))!;
        const stored = await repository.password(holder.user.id);
        const named = personKey(email);
        // Authenticate and rate-limit before checking password policy or history, so neither leaks past passwords nor burns scrypt work.
        let usingReset = false;
        if (stored || holder.owing) {
          await admit([named, addressKey(request.ip)], now);
          if (resetTicket !== undefined) {
            // The ticket a recovery link gave works for twice a ceremony's life: time to read the page and choose.
            // Checked without taking it yet so a password refused by policy does not burn the one-time ticket.
            const reset = await peekCeremony(resetTicket, "reset", now - CEREMONY_LIFE);
            usingReset = reset?.user === holder.user.id;
          }
          // An owing session has no other way through this route than that ticket, whether or not a password is kept.
          if (holder.owing && !usingReset) {
            await limits.fail(named, request.ip, now);
            throw new Refusal(401, { message: "Sign in to use the workspace." });
          }
          if (stored && !usingReset) {
            const current = typeof request.body?.current === "string" && request.body.current.length <= 1024 ? request.body.current : "";
            if (!(await verifyPassword(current, stored.hash)).ok) {
              const blocked = await limits.fail(named, request.ip, now);
              await auditAccount(holder.user.id, PASSWORD_SET_AUDIT, blocked ? "rate_limited" : "unauthenticated", request.id, now, { reason: "wrong_current_password" }, holder.user);
              throw new Refusal(401, { message: "Your current password is not right.", reason: "wrong" });
            }
            await limits.clear(named);
          }
        }
        const next = typeof request.body?.password === "string" ? request.body.password : "";
        // The strictest policy of the person's organizations, read afresh: one that cannot be read takes no password.
        const policy = await policyOf(holder.user.id).catch(() => undefined);
        if (!policy) throw new Refusal(503, { message: "The organization's password policy could not be read now. Try again." });
        const problem = await policies.problem(next, policy, { userId: holder.user.id, email, name: holder.user.name });
        if (problem) throw new Refusal(400, { message: problemText[problem], reason: problem });
        const hash = await hashPassword(next);
        await saveWayIn(holder, async (store) => {
          if (usingReset) {
            const taken = await ceremony(resetTicket, "reset", now - CEREMONY_LIFE, store);
            if (taken?.user !== holder.user.id) throw new Refusal(401, { message: "Sign in to use the workspace." });
          }
          await store.putPassword(holder.user.id, hash, now, [...next].length);
          await store.removeSessionsOf(holder.user.id, options.sessionId(holder.token));
        });
        if (usingReset) await limits.clear(named);
        await auditAccount(holder.user.id, PASSWORD_SET_AUDIT, "done", request.id, now, { mode: usingReset ? "reset" : stored ? "change" : "set" }, holder.user);
        await changed(await ownContext(holder), holder.user.id, "password.set");
        return waysIn(holder.user.id);
      });

    route<Record<string, never>>("POST", accountRoutes.secondStep, "Start the second step",
      "Makes a key for an authenticator app and answers it once, as text and as an otpauth address. It counts once a code from the app confirms it.",
      async (request) => {
        const holder = await enrollingHolder(request);
        if (await setupSession(holder)) throw SETUP_ONLY_REFUSAL();
        if (!secrets) throw new Refusal(503, { message: "This server cannot keep the second step's key: it has no sealed secrets." });
        if (!(await repository.password(holder.user.id))) throw new Refusal(409, { message: "The second step is for a password. Choose a password first; a passkey needs none." });
        const there = await repository.secondStep(holder.user.id);
        if (there?.confirmedAt) throw new Refusal(409, { message: "The second step is on already. Turn it off to make a new key." });
        const secret = newSecret();
        const reference = await secrets.write(secret, there?.secret);
        await repository.putSecondStep(holder.user.id, reference, undefined);
        return { secret, uri: keyUri(secret, (await repository.ownAccountOf(holder.user.id))!) };
      });

    route<{ code?: unknown }>("PUT", accountRoutes.secondStep, "Confirm the second step",
      "Confirms the authenticator's key with a code from it, turns the second step on and answers ten recovery codes, shown only here.",
      async (request, _reply, now) => {
        const holder = await enrollingHolder(request);
        if (await setupSession(holder)) throw SETUP_ONLY_REFUSAL();
        const there = await repository.secondStep(holder.user.id);
        if (!there || there.confirmedAt || !secrets) throw new Refusal(409, { message: "Start the second step first." });
        await admit([codeKey(holder.user.id), addressKey(request.ip)], now);
        const secret = await secrets.read(there.secret);
        const code = typeof request.body?.code === "string" ? request.body.code : "";
        const step = secret ? matchingStep(secret, code, now, there.lastStep) : undefined;
        if (step === undefined || !(await repository.takeStep(holder.user.id, step))) {
          const blocked = await limits.fail(codeKey(holder.user.id), request.ip, now);
          await auditAccount(holder.user.id, SECOND_STEP_ENABLE_AUDIT, blocked ? "rate_limited" : "unauthenticated", request.id, now, { reason: "wrong_code" }, holder.user);
          throw new Refusal(400, { message: "Wrong code. Check the time on your device and try again.", reason: "wrong" });
        }
        const codes = newRecoveryCodes();
        await repository.putSecondStep(holder.user.id, there.secret, now);
        await repository.putRecoveryCodes(holder.user.id, codes.map(recoveryHash));
        // The code that confirmed it is the second step given: a session that had only a password has now presented both.
        if (!strong.includes(holder.method)) await repository.setSessionMethod(options.sessionId(holder.token), "code");
        await auditAccount(holder.user.id, SECOND_STEP_ENABLE_AUDIT, "done", request.id, now, undefined, holder.user);
        await changed(await ownContext(holder), holder.user.id, "secondstep.enabled");
        return { recoveryCodes: codes };
      });

    route<{ code?: unknown }>("POST", accountRoutes.presentSecondStep, "Give the second step to a session that owes it",
      "For a session whose organization requires the second step its account already has, such as one begun before the requirement or with an administrator's recovery link: a code from the authenticator, or a recovery code. The session counts from then on.",
      async (request, _reply, now) => {
        const found = await options.sessionOf(request.raw);
        if (!found) throw new Refusal(401, { message: "Sign in to use the workspace." });
        const holder = found.holder;
        await options.requireEncryptedForUser?.(holder.user.id, request.raw);
        if (!(await repository.secondStep(holder.user.id))?.confirmedAt) throw new Refusal(409, { message: "This account has no second step to give. Set one up." });
        await admit([codeKey(holder.user.id), addressKey(request.ip)], now);
        const code = typeof request.body?.code === "string" ? request.body.code.trim().slice(0, 40) : "";
        if (!(await secondStepPasses(holder.user.id, code, now))) {
          const blocked = await limits.fail(codeKey(holder.user.id), request.ip, now);
          await auditAccount(holder.user.id, SECOND_STEP_SIGN_IN_AUDIT, blocked ? "rate_limited" : "unauthenticated", request.id, now, { method: "code", reason: "wrong_code" }, holder.user);
          throw new Refusal(401, { message: "Wrong code. Try again.", reason: "wrong" });
        }
        await limits.clear(codeKey(holder.user.id));
        if (!strong.includes(holder.method)) await repository.setSessionMethod(options.sessionId(holder.token), "code");
        await auditAccount(holder.user.id, SECOND_STEP_SIGN_IN_AUDIT, "done", request.id, now, { method: "code" }, holder.user);
        return { step: "done" } satisfies AccountStep;
      });
  }

  /* ---- capabilities ---- */

  const capability = <Input,>(definition: Capability["definition"], run: (input: Input, context: ExecutionContext) => unknown): Capability => ({ definition, run: run as Capability["run"] });
  /** A person's own ways in, changed by the person on the page: never by an app, a service account or a flow. */
  const personally = (context: ExecutionContext) => {
    if (context.delegation || context.actor.kind !== "person") throw new WorkspaceError("forbidden", "Only you, on the workspace's own page, change how you sign in.");
    return context.actor.id;
  };
  const left = async (userId: string) => (await repository.passkeys(userId)).length + ((await repository.password(userId)) ? 1 : 0);
  const forgetSecondStep = async (userId: string) => {
    const there = await repository.secondStep(userId);
    if (!there) return false;
    await repository.removeSecondStep(userId);
    await secrets?.write("", there.secret).catch(() => undefined);
    return Boolean(there.confirmedAt);
  };

  /** Names the organization and sets its language, formats and time zone, as Admin's pages would (FR1, SET-010). */
  async function organized(input: AdministratorInput, context: ExecutionContext) {
    const catalog = options.catalog;
    const offered = new Set(catalog?.definitions().map((definition) => definition.id) ?? []);
    let organization = { id: context.workspace, name: input.organization.trim() };
    if (catalog && offered.has("organization.organization.update")) {
      const renamed = await catalog.execute("organization.organization.update", { name: organization.name }, context) as { id?: string; name?: string };
      organization = { id: renamed.id ?? organization.id, name: renamed.name ?? organization.name };
    }
    const wanted = ([["uiLocale", input.uiLocale], ["formatLocale", input.formatLocale], ["timeZone", input.timeZone]] as const)
      .filter((entry): entry is readonly [typeof entry[0], string] => typeof entry[1] === "string" && entry[1].trim() !== "");
    if (catalog && wanted.length && offered.has("admin.setting.change")) {
      const listed = await catalog.execute("admin.setting.list", { scope: "organization" }, context) as { key: string; own?: { version: number } }[];
      for (const [field, value] of wanted) {
        const key = localizationSettingKeys[field];
        const own = listed.find((entry) => entry.key === key)?.own;
        await catalog.execute("admin.setting.change", { key, value: value.trim(), expectedVersion: own?.version ?? 0 }, context);
      }
    }
    return organization;
  }

  /**
   * The link the server prints while the deployment has no administrator (FR1): for the local person, the one every
   * first account takes over, and replacing any link printed before. `undefined` once there is an administrator.
   */
  async function installLink(): Promise<string | undefined> {
    const now = clock();
    if (!options.issuesSetupLinks) return undefined;
    const token = random();
    const issued = await repository.atomically(async (store) => {
      if (await administratorReady(store) || (await store.identitiesOf(LOCAL_USER)).length) return false;
      if ((await store.administrators()).some((entry) => entry.userId !== LOCAL_USER)) return false;
      if (!(await store.hasUser(LOCAL_USER))) await store.putUser({ id: LOCAL_USER, name: SETUP_NAME }, now);
      // A new link replaces every one before it, and ends the sessions they started.
      for (const before of await store.openAccountLinks("install", { userId: LOCAL_USER }, now)) await store.takeAccountLink(before.id, now);
      await store.removeSessionsOf(LOCAL_USER);
      await store.putAccountLink({ id: sha256(token), kind: "install", userId: LOCAL_USER, issuedBy: "machine", createdAt: now, expiresAt: now + SETUP_LINK_LIFE });
      return true;
    });
    if (!issued) return undefined;
    await withdrawLeftovers(now);
    return setupAddress(page.origin, token);
  }

  /**
   * Whether the caller may help this member with their ways in, by the rules of a recovery link: it changes how that
   * member signs in. Answers the member's organizations. `reading` lets the organization's administrators read what
   * they could not change for a member of other organizations too.
   */
  async function helping(context: ExecutionContext, userId: string, what: string, reading = false) {
    if (context.actor.kind !== "person" || context.actor.agent) throw new WorkspaceError("forbidden", `An administrator may ${what} in person.`);
    const deployment = context.scopes.includes("admin");
    if (!administers(context.role) && !deployment) throw new WorkspaceError("forbidden", `Only the organization's administrators ${what}.`);
    if (!reading && userId === context.actor.id) throw new WorkspaceError("forbidden", "Not on yourself here: use Signing in and security, or ask another administrator.");
    const theirs = await memberships.of(userId);
    const here = theirs.find((entry) => entry.id === context.workspace);
    if (!here) throw new WorkspaceError("not_found", "That person is not a member of this organization.");
    if (!(await repository.ownAccountOf(userId))) throw new WorkspaceError("precondition_failed", "This member signs in with the company's sign-in service, which keeps their ways in.");
    if (reading) return theirs;
    if (await repository.isAdministrator(userId) && !deployment) throw new WorkspaceError("forbidden", "Only a deployment administrator helps a deployment administrator with their ways in.");
    if (!deployment) {
      if (theirs.length > 1) throw new WorkspaceError("forbidden", "This member belongs to other organizations too. A deployment administrator helps them.");
      if (here.role === "owner" && context.role !== "owner") throw new WorkspaceError("forbidden", "Only an owner helps an owner with their ways in.");
    }
    return theirs;
  }
  /** Signs a member out of each of their organizations, every session and their apps' tokens (ADP-003). */
  async function signedOutEverywhere(userId: string, organizations: { id: string }[]) {
    const now = clock();
    const sessions = (await repository.sessionsOf(userId, now)).length;
    for (const organization of organizations) await repository.signOut(organization.id, userId, now);
    await repository.removeSessionsOf(userId);
    let apps = 0;
    for (const { grant } of await options.apps.grantsOf(userId)) {
      if (grant.revokedAt === undefined && await options.apps.expireTokensOf(grant.id, now)) apps++;
    }
    return { sessions, apps };
  }

  const capabilities: Capability[] = [
    capability<Record<string, never>>(accountCapabilities.get, async (_input, context) => waysIn(personally(context))),
    capability<{ id: string; name: string }>(accountCapabilities.renamePasskey, async ({ id, name }, context) => {
      const user = personally(context);
      const text = name.trim();
      if (!text) throw new WorkspaceError("invalid_input", "A passkey needs a name.");
      if (!(await repository.renamePasskey(user, id, text.slice(0, 100)))) throw new WorkspaceError("not_found", "You have no such passkey.");
      await changed(context, user, "passkey.renamed");
      return waysIn(user);
    }),
    capability<{ id: string }>(accountCapabilities.removePasskey, async ({ id }, context) => {
      const user = personally(context);
      if (!(await repository.passkey(id)) || (await repository.passkey(id))!.userId !== user) throw new WorkspaceError("not_found", "You have no such passkey.");
      if (await left(user) <= 1) throw new WorkspaceError("conflict", "This is your last way to sign in. Add another passkey or a password first.");
      await repository.removePasskey(user, id);
      await changed(context, user, "passkey.removed");
      return waysIn(user);
    }),
    capability<Record<string, never>>(accountCapabilities.removePassword, async (_input, context) => {
      const user = personally(context);
      if (!(await repository.password(user))) throw new WorkspaceError("not_found", "You have no password.");
      if (!(await repository.passkeys(user)).length) throw new WorkspaceError("conflict", "Your password is your last way to sign in. Add a passkey first.");
      await repository.removePassword(user, clock());
      await forgetSecondStep(user);
      await changed(context, user, "password.removed");
      return waysIn(user);
    }),
    capability<Record<string, never>>(accountCapabilities.disableSecondStep, async (_input, context) => {
      const user = personally(context);
      if (await forgetSecondStep(user)) await changed(context, user, "secondstep.disabled");
      return waysIn(user);
    }),
    capability<AdministratorInput>(setupCapabilities.administrator, async (input, context) => {
      if (context.delegation || context.actor.kind !== "person") throw new WorkspaceError("forbidden", "The administrator is made on the set-up page, or with its link from a terminal.");
      const name = input.name.trim().slice(0, 100);
      const email = input.email.trim().toLowerCase();
      if (!name) throw new WorkspaceError("invalid_input", "Enter your name.");
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new WorkspaceError("invalid_input", `"${input.email}" is not an address to sign in with.`);
      // Made once already, without a way in yet: the step is done again, and a newer link's session may give another
      // address, so that whoever held an earlier link pins nothing (FR1, SET-053).
      const now = clock();
      const user: User = { id: LOCAL_USER, name, email };
      const made = await repository.atomically(async (store) => {
        if (await administratorReady(store)) throw new WorkspaceError("conflict", "This workspace has its administrator already. Others are added in Admin.");
        const setup = (context as WithSetup)[principalSetup];
        if (!context.setup || !setup || context.actor.id !== LOCAL_USER || !await store.session(setup.sessionId, clock())
          || (await store.identitiesOf(LOCAL_USER)).length) {
          throw new WorkspaceError("forbidden", "Only the session the set-up link started makes the first administrator. Open the link the server printed.");
        }
        const made = await store.ownAccountOf(LOCAL_USER);
        if (email !== made && await store.ownAccount(email)) throw new WorkspaceError("conflict", `There is an account for ${email} already.`);
        if ((await store.administrators()).some((entry) => entry.userId !== LOCAL_USER)) throw new WorkspaceError("conflict", "This workspace's administrator was named on the server's machine. Make that account with the link it printed.");
        // The address is taken as theirs once they can sign in with the account: until then it may still change.
        await store.putUser(user, now, false);
        if (!made && !await store.createOwnAccount(email, LOCAL_USER, now)) throw new WorkspaceError("conflict", `There is an account for ${email} already.`);
        if (made && made !== email) {
          if (!await store.readdressOwnAccount(LOCAL_USER, email)) throw new WorkspaceError("conflict", `There is an account for ${email} already.`);
          await store.removeAdministrator(made);
          for (const link of await store.openAccountLinks("recovery", { userId: LOCAL_USER }, now)) await store.takeAccountLink(link.id, now);
        }
        await store.addAdministrator(email, now);
        await store.claimAdministrator(email, LOCAL_USER);
        // Every set-up link left stops working; the session that took one goes on to add the way in.
        for (const left of await store.openAccountLinks("install", { userId: LOCAL_USER }, now)) {
          if (left.issuedBy === "machine") await store.takeAccountLink(left.id, now);
        }
        return made;
      });
      // Only now its person belongs: the owner of the first organization, as the deployment's administrator.
      await memberships.admit({ user, emailVerified: false, administrator: true }, now);
      const owner = (await memberships.of(LOCAL_USER)).find((entry) => entry.id === context.workspace);
      // The organization's name and language, through the capabilities Admin's pages call, as its owner now. The
      // set-up session's own context reaches nothing else; this step's calls are the server's, made for it.
      const organization = await organized(input, { ...context, setup: undefined, role: owner?.role ?? "owner" });
      // Its way in follows on the same session, by the routes a signed-in person adds one with, which tell of it.
      if (!made) await events?.publish(context, accountEvents.created.type, { account: LOCAL_USER }, { subject: LOCAL_USER });
      return { account: LOCAL_USER, email, organization };
    }),
    capability<{ userId: string }>(accountCapabilities.recoveryLink, async ({ userId }, context) => {
      if (context.delegation || context.actor.kind !== "person") throw new WorkspaceError("forbidden", "A recovery link is issued by an administrator on the workspace's own page.");
      const deployment = context.scopes.includes("admin");
      if (!administers(context.role) && !deployment) throw new WorkspaceError("forbidden", "Only the organization's administrators issue recovery links.");
      if (userId === context.actor.id) throw new WorkspaceError("forbidden", "You cannot issue a recovery link for yourself. Ask another administrator.");
      const theirs = await memberships.of(userId);
      const here = theirs.find((entry) => entry.id === context.workspace);
      if (!here && !deployment) throw new WorkspaceError("not_found", "That person is not a member of this organization.");
      if (!(await repository.ownAccountOf(userId))) throw new WorkspaceError("precondition_failed", "This member signs in with the company's sign-in service. Their access is recovered there.");
      if (await repository.isAdministrator(userId)) throw new WorkspaceError("forbidden", "A deployment administrator recovers with the command on the server's machine.");
      if (!deployment) {
        // An organization's administrator vouches for their own members alone: someone who belongs elsewhere too is that place's as well.
        if (theirs.length > 1) throw new WorkspaceError("forbidden", "This member belongs to other organizations too. A deployment administrator issues their recovery link.");
        if (here?.role === "owner" && context.role !== "owner") throw new WorkspaceError("forbidden", "Only an owner issues a recovery link for an owner.");
      }
      const now = clock();
      const token = random();
      const expiresAt = now + await setting<number>("identity.administratorLinkHours", 24) * 60 * 60 * 1000;
      await repository.putAccountLink({ id: sha256(token), kind: "recovery", userId, issuedBy: context.actor.id, createdAt: now, expiresAt });
      return { link: `${page.origin}/#/recover/${token}`, expiresAt };
    }),
    capability<Record<string, never>>(passwordReport, async (_input, context) => {
      if (!administers(context.role) && !context.scopes.includes("admin")) throw new WorkspaceError("forbidden", "Only the organization's administrators read its password report.");
      if (context.actor.kind === "service") throw new WorkspaceError("forbidden", "A service account reads no password report. An administrator does.");
      const catalog = options.catalog;
      if (!catalog) throw new WorkspaceError("unavailable", "The directory of members is not offered here.");
      const policy = await policies.of(context.workspace);
      const members = await catalog.execute("organization.member.list", {}, context) as { userId: string; name: string; role: string }[];
      const now = clock();
      const accounts: PasswordReportRow[] = [];
      for (const member of members) {
        // Guests and those who sign in through the company's service are not the organization's to report on here.
        if (member.role === "guest") continue;
        const email = await repository.ownAccountOf(member.userId);
        if (!email) continue;
        const [password, second, passkeys] = await Promise.all([repository.password(member.userId), repository.secondStep(member.userId), repository.passkeys(member.userId)]);
        accounts.push({
          userId: member.userId, name: member.name, email, password: Boolean(password),
          ...(password ? { length: lengthAgainst(policy, password.length), changedAt: password.changedAt } : {}),
          expired: Boolean(password && expired(policy, password, now)), secondStep: Boolean(second?.confirmedAt),
          securityKey: passkeys.some(isSecurityKey), passkeys: passkeys.length,
        });
      }
      return { policy, accounts };
    }),
    capability<{ userId: string }>(secondStepReset, async ({ userId }, context) => {
      const theirs = await helping(context, userId, "take a member's second step off");
      noteAudit(context, { resource: { workspace: context.workspace, type: ACCOUNT_RESOURCE, id: userId } });
      const reset = await forgetSecondStep(userId);
      if (!reset) return { reset };
      // Whoever was signed in with it signs in again, their apps too: nothing of the member's goes on under the factor
      // that is gone.
      const result = await signedOutEverywhere(userId, theirs);
      await events?.publish(context, accountEvents.secondStepReset.type, { account: userId }, { subject: userId });
      await events?.publish(context, sessionEvents.ended.type, { user: userId, ...result, all: true }, { subject: userId });
      return { reset };
    }),
    capability<{ userId: string }>(memberPasskeys.list, async ({ userId }, context) => {
      await helping(context, userId, "read a member's passkeys", true);
      const passkeys = await repository.passkeys(userId);
      return { passkeys: passkeys.map((passkey) => ({ id: passkey.id, name: passkey.name, createdAt: passkey.createdAt, ...(passkey.usedAt !== undefined ? { lastUsedAt: passkey.usedAt } : {}), securityKey: isSecurityKey(passkey) })) };
    }),
    capability<{ userId: string; id: string }>(memberPasskeys.remove, async ({ userId, id }, context) => {
      const theirs = await helping(context, userId, "remove a member's passkey");
      noteAudit(context, { resource: { workspace: context.workspace, type: ACCOUNT_RESOURCE, id: userId } });
      if (!(await repository.passkeys(userId)).some((passkey) => passkey.id === id) || !await repository.removePasskey(userId, id)) return { removed: false };
      // A lost key may be in someone else's hands: whatever was signed in, with it or not, signs in again.
      const result = await signedOutEverywhere(userId, theirs);
      await events?.publish(context, accountEvents.passkeyRemoved.type, { account: userId, passkey: id }, { subject: userId });
      await events?.publish(context, sessionEvents.ended.type, { user: userId, ...result, all: true }, { subject: userId });
      return { removed: true };
    }),
  ];

  /**
   * The account a company's provider's person is bound to at their first sign-in there, by an organization's rule
   * (`identity.providerBinding`): the account of the workspace's own with the address the provider verified, while it is
   * an active member of an organization that confirmed binding by address. `undefined`: nothing is bound (ID-04).
   */
  async function bindable(who: { issuer: string; email?: string; emailVerified: boolean }): Promise<{ userId: string; organizations: string[] } | undefined> {
    if (!who.emailVerified || !who.email) return undefined;
    const account = await repository.ownAccount(who.email);
    if (!account) return undefined;
    // An account that cannot sign in yet, as the set-up's before its way in, is bound to nobody (FR1).
    if (!(await repository.password(account.userId)) && !(await repository.passkeys(account.userId)).length) return undefined;
    if ((await repository.identitiesOf(account.userId)).some((identity) => identity.issuer === who.issuer)) return undefined;
    const organizations: string[] = [];
    for (const organization of await memberships.of(account.userId)) {
      if (await setting<string>("identity.providerBinding", "off", { organization: organization.id }) === "address") organizations.push(organization.id);
    }
    return organizations.length ? { userId: account.userId, organizations } : undefined;
  }
  /** Tells each organization whose rule bound the account. */
  async function bound(user: User, issuer: string, organizations: string[]) {
    for (const organization of organizations) {
      await events?.publish(systemContext(organization, user), accountEvents.bound.type, { account: user.id, issuer }, { subject: user.id });
    }
  }

  return { serve, capabilities, bindable, bound, installLink, setupSession, owedView, passwordOwed };
}

/** Who opened the set-up link, until they give their name. */
const SETUP_NAME = "Set-up";
/** The mark that a session was started by the set-up link, kept with the links: the session's own id is already a digest. */
const setupSessionMark = (sessionId: string) => sha256(`setup-session:${sessionId}`);
const SETUP_ONLY_REFUSAL = () => new Refusal(403, { message: "The set-up's session makes the administrator and does nothing else until they can sign in." });

interface AdministratorInput { name: string; email: string; organization: string; uiLocale?: string; formatLocale?: string; timeZone?: string }

const problemText: Record<string, string> = {
  short: "This password is too short for your organization. A few words together are easy to remember.",
  long: "This password is too long for your organization.",
  reused: "You used this password before. Choose a new one.",
  common: "That password is too common. Choose one that others would not guess.",
  personal: "Don't use your name or address as your password.",
};

/** A set-up link for the first administrator, from the server's machine. Answers the token to put in the address. */
export async function setupLink(repository: AccountsRepository, email: string, now: number) {
  const token = random();
  await repository.putAccountLink({ id: sha256(token), kind: "setup", email: email.toLowerCase(), issuedBy: "machine", createdAt: now, expiresAt: now + SETUP_LINK_LIFE });
  return token;
}

/** A recovery link from the server's machine, for an owner or administrator who lost every way in. */
export async function machineRecoveryLink(repository: AccountsRepository, userId: string, now: number) {
  const token = random();
  await repository.putAccountLink({ id: sha256(token), kind: "recovery", userId, issuedBy: "machine", createdAt: now, expiresAt: now + SETUP_LINK_LIFE });
  return token;
}
