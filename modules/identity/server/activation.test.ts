import assert from "node:assert/strict";
import { test } from "node:test";
import fastify from "fastify";
import {
  accountCapabilities,
  accountEvents,
  accountProfileSettings,
  accountRoutes,
  ACTIVATION_CODE_LENGTH,
  type AccountStep,
  type ActivationSummary,
  type IssueActivationBatchOutput,
  type PasskeyCreation,
} from "@open-workspace/core/accounts";
import type { ConfigValue } from "@open-workspace/core/configuration";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { ConfigurationService } from "@open-workspace/server-core/config/service";
import type { Events } from "@open-workspace/server-core/events";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type { OutboundMail, OutboundMessage } from "@open-workspace/server-core/outbound-mail";
import {
  ACTIVATION_CODE_ALPHABET,
  activationService,
  generateActivationCode,
  hashActivationSecret,
  normalizeActivationCode,
} from "./activation.ts";
import type { AppsRepository } from "./apps-repository.ts";
import { softwareAuthenticator } from "./authenticator.ts";
import { ownAccounts } from "./own-accounts.ts";
import type {
  AccountsRepository,
  SignInAttempt,
  StoredActivationCode,
  StoredPasskey,
  StoredPassword,
  StoredUserProfile,
} from "./repository.ts";
import type { StoredSsoProvider } from "./sso-repository.ts";

const ORIGIN = "https://workspace.example";
const PAGE = new URL(ORIGIN);
const NOW = 1_750_000_000_000;
const HOUR = 60 * 60 * 1000;

interface ActivationHarnessOptions {
  memberships?: Record<string, { id: string; name: string; role: "owner" | "admin" | "member" | "guest" }[]>;
  employeeIds?: Record<string, Record<string, string>>;
  deploymentAdmins?: string[];
  settings?: Record<string, Record<string, ConfigValue>>;
  sso?: Record<string, Partial<StoredSsoProvider>[]>;
  mailReady?: boolean;
  failMailTo?: string[];
}

function makeActivationHarness(options: ActivationHarnessOptions = {}) {
  const users = new Map<string, StoredUserProfile>();
  const ownLogins = new Map<string, { userId: string; email: string; createdAt: number }>();
  const passwords = new Map<string, StoredPassword>();
  const passkeys = new Map<string, StoredPasskey>();
  const attempts = new Map<string, SignInAttempt>();
  const activations = new Map<string, StoredActivationCode>();
  const rateLimits = new Map<string, { failures: number; blockedUntil: number; updatedAt: number }>();
  const sessions = new Map<string, { userId: string; workspace?: string }>();
  const deploymentAdmins = new Set(options.deploymentAdmins ?? []);
  const published: { workspace: string; type: string; data: Record<string, unknown> }[] = [];
  const sentMail: OutboundMessage[] = [];
  let clock = NOW;

  const repository = {
    async hasUser(id: string) {
      return users.has(id);
    },
    async putUser(user: { id: string; name: string; email?: string; picture?: string }) {
      const existing = users.get(user.id);
      if (existing) {
        users.set(user.id, {
          id: user.id,
          name: existing.nameCustomized ? existing.name : user.name,
          email: user.email,
          picture: existing.avatarCustomized ? existing.picture : user.picture,
          nameCustomized: existing.nameCustomized,
          avatarCustomized: existing.avatarCustomized,
        });
      } else {
        users.set(user.id, {
          id: user.id,
          name: user.name,
          email: user.email,
          picture: user.picture,
          nameCustomized: false,
          avatarCustomized: false,
        });
      }
    },
    async userProfile(userId: string) {
      const found = users.get(userId);
      return found ? { ...found } : undefined;
    },
    async updateUserName(userId: string, name: string, customized = true) {
      const existing = users.get(userId);
      if (!existing) return false;
      users.set(userId, { ...existing, name, nameCustomized: customized });
      return true;
    },
    async isAdministrator(userId: string) {
      return deploymentAdmins.has(userId);
    },
    async identitiesOf() {
      return [];
    },
    async ownAccount(email: string) {
      const lower = email.trim().toLowerCase();
      for (const entry of ownLogins.values()) {
        if (entry.email === lower) return { userId: entry.userId, email: entry.email };
      }
      return undefined;
    },
    async ownAccountOf(userId: string) {
      return ownLogins.get(userId)?.email;
    },
    async createOwnAccount(email: string, userId: string, now: number) {
      const lower = email.trim().toLowerCase();
      for (const entry of ownLogins.values()) {
        if (entry.email === lower) return false;
      }
      ownLogins.set(userId, { userId, email: lower, createdAt: now });
      return true;
    },
    async password(userId: string) {
      return passwords.get(userId);
    },
    async putPassword(userId: string, hash: string, now: number, length?: number) {
      passwords.set(userId, { hash, changedAt: now, length });
    },
    async passwordHistory() {
      return [];
    },
    async notePasswordLength(userId: string, length: number) {
      const current = passwords.get(userId);
      if (current) passwords.set(userId, { ...current, length });
    },
    async passkeys(userId: string) {
      return [...passkeys.values()].filter((p) => p.userId === userId);
    },
    async passkey(id: string) {
      return passkeys.get(id);
    },
    async putPasskey(entry: StoredPasskey) {
      passkeys.set(entry.id, entry);
    },
    async secondStep() {
      return undefined;
    },
    async putAttempt(entry: SignInAttempt) {
      attempts.set(entry.state, entry);
    },
    async attempt(state: string) {
      return attempts.get(state);
    },
    async takeAttempt(state: string) {
      const found = attempts.get(state);
      if (found) attempts.delete(state);
      return found;
    },
    async sweep() {},
    async putActivationCode(entry: StoredActivationCode) {
      activations.set(entry.id, { ...entry, email: entry.email.trim().toLowerCase() });
    },
    async activationCodeById(workspace: string, id: string) {
      const found = activations.get(id);
      return found && found.workspace === workspace ? { ...found } : undefined;
    },
    async activationCodeByCodeHash(codeHash: string) {
      return [...activations.values()].find((entry) => entry.codeHash === codeHash);
    },
    async activationCodeByLinkHash(linkHash: string) {
      return [...activations.values()].find((entry) => entry.linkHash === linkHash);
    },
    async activationCodes(workspace: string, userId?: string) {
      return [...activations.values()]
        .filter((entry) => entry.workspace === workspace && (!userId || entry.userId === userId))
        .sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id));
    },
    async claimActivationCode(id: string, now: number) {
      const found = activations.get(id);
      if (!found || found.usedAt !== undefined || found.revokedAt !== undefined || found.expiresAt <= now) {
        return undefined;
      }
      const claimed = { ...found, usedAt: now };
      activations.set(id, claimed);
      return claimed;
    },
    async revokeActivationCode(workspace: string, id: string, now: number) {
      const found = activations.get(id);
      if (!found || found.workspace !== workspace || found.usedAt !== undefined || found.revokedAt !== undefined) {
        return false;
      }
      activations.set(id, { ...found, revokedAt: now });
      return true;
    },
    async atomically<T>(work: (store: AccountsRepository) => Promise<T>) {
      return work(repository);
    },
    sso: {
      list: async (workspace: string) => (options.sso?.[workspace] ?? []) as StoredSsoProvider[],
    },
  } as unknown as AccountsRepository;

  const apps = {
    credentialAttempts: async (key: string) => rateLimits.get(key),
    failCredentialAttempt: async (key: string, now: number, resetBefore: number) => {
      const current = rateLimits.get(key);
      const failures = !current || current.updatedAt < resetBefore ? 1 : current.failures + 1;
      rateLimits.set(key, { failures, blockedUntil: current?.blockedUntil ?? 0, updatedAt: now });
      return failures;
    },
    blockCredentialAttempts: async (key: string, until: number) => {
      const current = rateLimits.get(key) ?? { failures: 0, blockedUntil: 0, updatedAt: clock };
      rateLimits.set(key, { ...current, blockedUntil: until });
    },
    clearCredentialAttempts: async (key: string) => {
      rateLimits.delete(key);
    },
  } as unknown as AppsRepository;

  const memberships = {
    of: async (userId: string) => options.memberships?.[userId] ?? [],
    memberProfiles: async (workspace: string, userIds?: string[]) => {
      const result = new Map<string, { userId: string; name: string; email?: string; employeeId?: string }>();
      const orgEmpIds = options.employeeIds?.[workspace] ?? {};
      for (const userId of userIds ?? Object.keys(orgEmpIds)) {
        const profile = users.get(userId);
        result.set(userId, {
          userId,
          name: profile?.name ?? userId,
          email: profile?.email,
          ...(orgEmpIds[userId] ? { employeeId: orgEmpIds[userId] } : {}),
        });
      }
      return result;
    },
    people: async (_workspace: string, ids: string[]) =>
      ids.map((id) => ({ id, name: users.get(id)?.name ?? id })),
  } as unknown as Memberships;

  const orgSettings = options.settings ?? {};
  const configuration = {
    resolve: async (key: string, at?: { organization?: string }) => {
      const orgValues = at?.organization ? orgSettings[at.organization] : orgSettings["*"];
      if (orgValues && Object.hasOwn(orgValues, key)) {
        return { key, value: orgValues[key], source: "organization" as const };
      }
      return { key, value: undefined, source: "default" as const };
    },
    value: async (key: string, at?: { organization?: string }) => {
      const orgValues = at?.organization ? orgSettings[at.organization] : orgSettings["*"];
      if (orgValues && Object.hasOwn(orgValues, key)) return orgValues[key];
      return undefined;
    },
  } as unknown as ConfigurationService;

  const failMailTo = new Set((options.failMailTo ?? []).map((entry) => entry.toLowerCase()));
  const mail: OutboundMail = {
    ready: async () => options.mailReady ?? false,
    send: async (message) => {
      if (failMailTo.has(message.to.toLowerCase())) throw new Error("SMTP relay rejected recipient");
      sentMail.push(message);
    },
  };

  const events = {
    publish: async (context: ExecutionContext, type: string, data: Record<string, unknown>) => {
      published.push({ workspace: context.workspace, type, data });
    },
  } as unknown as Events;

  const activationSvc = activationService({
    page: PAGE,
    repository,
    memberships,
    mail,
    events,
    now: () => clock,
  });

  const ownSvc = ownAccounts({
    page: PAGE,
    repository,
    apps,
    memberships,
    configuration,
    mail,
    events,
    now: () => clock,
    holderOf: async () => undefined,
    sessionOf: async () => undefined,
    principalOf: async () => {
      throw new Error("not used");
    },
    startSession: async (userId) => {
      const id = `sess-${sessions.size + 1}`;
      sessions.set(id, { userId });
      return { id, cookie: `ow_session=${id}; Path=/; HttpOnly` };
    },
    setSessionWorkspace: async (id, workspace) => {
      const found = sessions.get(id);
      if (found) found.workspace = workspace;
    },
    sessionId: (token) => token,
  });

  const capMap = new Map<string, Capability>(activationSvc.capabilities.map((cap) => [cap.definition.id, cap]));
  const call = <T,>(id: string, input: Record<string, unknown>, context: ExecutionContext) =>
    capMap.get(id)!.run(input, context) as Promise<T>;

  return {
    repository,
    activations,
    sessions,
    published,
    sentMail,
    ownSvc,
    call,
    advance: (ms: number) => { clock += ms; },
  };
}

const adminContext = (workspace: string, role: "owner" | "admin" | "member" = "admin"): ExecutionContext => ({
  workspace,
  role,
  actor: { id: "u-admin", name: "Admin", kind: "person" },
  scopes: ["read", "write"],
  channel: "page",
  requestId: "req-act",
});

test("activation code generator produces 8-char unambiguous codes without 0/O/1/I/L and normalizes user input", () => {
  for (let i = 0; i < 100; i++) {
    const code = generateActivationCode();
    assert.equal(code.length, ACTIVATION_CODE_LENGTH);
    assert.doesNotMatch(code, /[0O1IL]/);
    for (const ch of code) assert.ok(ACTIVATION_CODE_ALPHABET.includes(ch));
    assert.equal(normalizeActivationCode(` ${code.slice(0, 4).toLowerCase()}-${code.slice(4).toLowerCase()} `), code);
  }
  assert.equal(normalizeActivationCode("0O1IL234"), undefined);
  assert.equal(normalizeActivationCode("SHORT"), undefined);
});

test("issueActivationBatch enforces org membership & admin boundaries, stores only hashes, never leaks secrets on list, and optionally emails", async () => {
  const { repository, activations, published, sentMail, call } = makeActivationHarness({
    memberships: {
      "u-emp": [{ id: "org-a", name: "Acme", role: "member" }],
      "u-foreign": [{ id: "org-b", name: "Other", role: "member" }],
      "u-multi": [
        { id: "org-a", name: "Acme", role: "member" },
        { id: "org-b", name: "Other", role: "member" },
      ],
      "u-depadmin": [{ id: "org-a", name: "Acme", role: "admin" }],
    },
    deploymentAdmins: ["u-depadmin"],
    mailReady: true,
  });

  await repository.putUser({ id: "u-emp", name: "Lin Chen", email: "lin@acme.example" }, NOW, false);
  await repository.putUser({ id: "u-foreign", name: "Foreign", email: "f@other.example" }, NOW, false);
  await repository.putUser({ id: "u-multi", name: "Multi", email: "m@acme.example" }, NOW, false);
  await repository.putUser({ id: "u-depadmin", name: "Dep Admin", email: "da@acme.example" }, NOW, true);

  // Non-admin member refused.
  await assert.rejects(
    () => call(accountCapabilities.issueActivationBatch.id, { items: [{ userId: "u-emp", email: "lin@acme.example" }] }, adminContext("org-a", "member")),
    (error: unknown) => error instanceof WorkspaceError && error.code === "forbidden",
  );

  // Foreign-org user refused.
  await assert.rejects(
    () => call(accountCapabilities.issueActivationBatch.id, { items: [{ userId: "u-foreign", email: "f@other.example" }] }, adminContext("org-a")),
    (error: unknown) => error instanceof WorkspaceError && error.code === "not_found",
  );

  // Multi-org user refused.
  await assert.rejects(
    () => call(accountCapabilities.issueActivationBatch.id, { items: [{ userId: "u-multi", email: "m@acme.example" }] }, adminContext("org-a")),
    (error: unknown) => error instanceof WorkspaceError && error.code === "forbidden",
  );

  // Deployment administrator refused.
  await assert.rejects(
    () => call(accountCapabilities.issueActivationBatch.id, { items: [{ userId: "u-depadmin", email: "da@acme.example" }] }, adminContext("org-a")),
    (error: unknown) => error instanceof WorkspaceError && error.code === "forbidden",
  );

  // Valid batch issue with sendEmail: true.
  const result = await call<IssueActivationBatchOutput>(
    accountCapabilities.issueActivationBatch.id,
    {
      items: [{ userId: "u-emp", email: "lin@acme.example", requireEmployeeId: true }],
      expiresInHours: 48,
      sendEmail: true,
    },
    adminContext("org-a"),
  );

  assert.equal(result.issued.length, 1);
  const entry = result.issued[0];
  assert.equal(entry.code.length, ACTIVATION_CODE_LENGTH);
  assert.match(entry.link, /^https:\/\/workspace\.example\/#\/activate\/[\w-]{20,100}$/);
  assert.equal(entry.expiresAt, NOW + 48 * HOUR);
  assert.equal(entry.requireEmployeeId, true);

  // Database stores ONLY SHA-256 hashes, never plaintext secrets.
  const stored = activations.get(entry.id)!;
  const linkToken = entry.link.split("/#/activate/")[1];
  assert.equal(stored.codeHash, hashActivationSecret(entry.code));
  assert.equal(stored.linkHash, hashActivationSecret(linkToken));
  assert.notEqual(stored.codeHash, entry.code);
  assert.notEqual(stored.linkHash, linkToken);

  // List returns metadata only — never plaintext code, link, or hashes.
  const listed = await call<{ activations: ActivationSummary[] }>(accountCapabilities.listActivations.id, {}, adminContext("org-a"));
  assert.equal(listed.activations.length, 1);
  assert.equal(listed.activations[0].status, "pending");
  assert.equal("code" in listed.activations[0], false);
  assert.equal("link" in listed.activations[0], false);
  assert.equal("codeHash" in listed.activations[0], false);
  assert.equal("linkHash" in listed.activations[0], false);

  // Event carries metadata only (no code or link).
  assert.equal(published.length, 1);
  assert.equal(published[0].type, accountEvents.activationIssued.type);
  assert.deepEqual(published[0].data, {
    account: "u-emp",
    activationId: entry.id,
    expiresAt: NOW + 48 * HOUR,
    requireEmployeeId: true,
  });

  // Email delivered cleanly via OUTBOUND_MAIL and reported accurately in emailDelivery.
  assert.equal(sentMail.length, 1);
  assert.equal(sentMail[0].to, "lin@acme.example");
  assert.ok(sentMail[0].text.includes(entry.code));
  assert.ok(sentMail[0].text.includes(entry.link));
  assert.deepEqual(result.emailDelivery, {
    requested: true,
    mailConfigured: true,
    sent: 1,
    failed: 0,
  });
});

test("issueActivationBatch reports unconfigured mail and partial email delivery failures accurately", async () => {
  const unconfigured = makeActivationHarness({
    memberships: { "u-a": [{ id: "org-a", name: "Acme", role: "member" }] },
    mailReady: false,
  });
  await unconfigured.repository.putUser({ id: "u-a", name: "Alice", email: "alice@acme.example" }, NOW, false);
  const unconfiguredRes = await unconfigured.call<IssueActivationBatchOutput>(
    accountCapabilities.issueActivationBatch.id,
    { items: [{ userId: "u-a", email: "alice@acme.example" }], sendEmail: true },
    adminContext("org-a"),
  );
  assert.equal(unconfiguredRes.issued.length, 1);
  assert.deepEqual(unconfiguredRes.emailDelivery, {
    requested: true,
    mailConfigured: false,
    sent: 0,
    failed: 0,
  });

  const partial = makeActivationHarness({
    memberships: {
      "u-a": [{ id: "org-a", name: "Acme", role: "member" }],
      "u-b": [{ id: "org-a", name: "Acme", role: "member" }],
    },
    mailReady: true,
    failMailTo: ["bob@acme.example"],
  });
  await partial.repository.putUser({ id: "u-a", name: "Alice", email: "alice@acme.example" }, NOW, false);
  await partial.repository.putUser({ id: "u-b", name: "Bob", email: "bob@acme.example" }, NOW, false);
  const partialRes = await partial.call<IssueActivationBatchOutput>(
    accountCapabilities.issueActivationBatch.id,
    {
      items: [
        { userId: "u-a", email: "alice@acme.example" },
        { userId: "u-b", email: "bob@acme.example" },
      ],
      sendEmail: true,
    },
    adminContext("org-a"),
  );
  assert.equal(partialRes.issued.length, 2);
  assert.equal(partial.sentMail.length, 1);
  assert.deepEqual(partialRes.emailDelivery, {
    requested: true,
    mailConfigured: true,
    sent: 1,
    failed: 1,
  });
});

test("activation HTTP routes verify email+code, employeeId, password policy, name policy, single-use claim, revocation, and rate limits", async (t) => {
  const { repository, ownSvc, call, sessions, published, advance } = makeActivationHarness({
    memberships: {
      "u-lin": [{ id: "org-a", name: "Acme Corp", role: "member" }],
      "u-bo": [{ id: "org-a", name: "Acme Corp", role: "member" }],
      "u-sso": [{ id: "org-sso", name: "SSO Corp", role: "member" }],
    },
    employeeIds: {
      "org-a": { "u-lin": "EMP-4201" },
    },
    sso: {
      "org-sso": [{ id: "p1", workspace: "org-sso", enabled: true }],
    },
    settings: {
      "*": {
        "identity.credentialAttempts": 4,
        "identity.credentialLockoutSeconds": 60,
      },
      "org-a": {
        [accountProfileSettings.memberCanEditName]: true,
      },
    },
  });

  await repository.putUser({ id: "u-lin", name: "Lin Directory", email: "lin@acme.example" }, NOW, false);
  await repository.putUser({ id: "u-bo", name: "Bo Directory", email: "bo@acme.example" }, NOW, false);
  await repository.putUser({ id: "u-sso", name: "Real Name", email: "real@sso.example" }, NOW, false);

  const app = fastify();
  t.after(() => app.close());
  ownSvc.serve(app);

  const batch = await call<IssueActivationBatchOutput>(
    accountCapabilities.issueActivationBatch.id,
    {
      items: [
        { userId: "u-lin", email: "lin@acme.example", requireEmployeeId: true },
        { userId: "u-bo", email: "bo@acme.example", requireEmployeeId: false },
      ],
      expiresInHours: 24,
    },
    adminContext("org-a"),
  );
  const linIssued = batch.issued[0];
  const boIssued = batch.issued[1];
  const boToken = boIssued.link.split("/#/activate/")[1];

  const post = (url: string, payload: object, origin = ORIGIN) =>
    app.inject({ method: "POST", url, headers: { origin }, payload });

  // Cross-origin request is rejected.
  assert.equal((await post(accountRoutes.activateLookup, { email: "lin@acme.example", code: linIssued.code }, "https://evil.example")).statusCode, 403);

  // Valid lookup by email + formatted code returns metadata without consuming.
  const lookup = await post(accountRoutes.activateLookup, {
    email: "LIN@acme.example",
    code: `${linIssued.code.slice(0, 4).toLowerCase()}-${linIssued.code.slice(4)}`,
  });
  assert.equal(lookup.statusCode, 200);
  assert.deepEqual(lookup.json(), {
    workspace: "org-a",
    workspaceName: "Acme Corp",
    email: "lin@acme.example",
    name: "Lin Directory",
    requireEmployeeId: true,
    expiresAt: NOW + 24 * HOUR,
    hasCredentials: false,
    canEditName: true,
  });

  // Wrong email with valid code gives uniform 404 without leaking account existence.
  const wrongEmail = await post(accountRoutes.activateLookup, { email: "stranger@acme.example", code: linIssued.code });
  assert.equal(wrongEmail.statusCode, 404);
  assert.equal(wrongEmail.json().reason, "used");

  // Wrong employeeId is refused with 403 without consuming the code.
  const wrongEmp = await post(accountRoutes.activateComplete, {
    email: "lin@acme.example",
    code: linIssued.code,
    employeeId: "EMP-9999",
    password: "copper-kettle-sunrise-42",
  });
  assert.equal(wrongEmp.statusCode, 403);
  assert.equal(wrongEmp.json().reason, "wrong");

  // Weak/common password refused by password policy without consuming the code.
  const weakPwd = await post(accountRoutes.activateComplete, {
    email: "lin@acme.example",
    code: linIssued.code,
    employeeId: "emp-4201",
    password: "password1234",
  });
  assert.equal(weakPwd.statusCode, 400);
  assert.equal(weakPwd.json().reason, "common");

  // Matching employeeId + strong password + custom display name activates, claims atomically, starts session, emits event.
  const completed = await post(accountRoutes.activateComplete, {
    email: "lin@acme.example",
    code: linIssued.code,
    employeeId: " emp-4201 ",
    name: "Lin Preferred",
    password: "copper-kettle-sunrise-42",
  });
  assert.equal(completed.statusCode, 200);
  assert.deepEqual(completed.json() satisfies AccountStep, { step: "done", joinedWorkspace: "org-a" });
  assert.match(String(completed.headers["set-cookie"]), /ow_session=sess-1/);
  assert.equal(sessions.get("sess-1")?.workspace, "org-a");
  assert.equal((await repository.userProfile("u-lin"))?.name, "Lin Preferred");
  assert.equal((await repository.userProfile("u-lin"))?.nameCustomized, true);
  assert.ok(published.some((event) => event.type === accountEvents.activationClaimed.type && event.data.account === "u-lin" && event.data.way === "password"));

  // Replaying the same activation code is refused (single-use).
  const replay = await post(accountRoutes.activateComplete, {
    email: "lin@acme.example",
    code: linIssued.code,
    employeeId: "EMP-4201",
    password: "another-strong-passphrase-99",
  });
  assert.equal(replay.statusCode, 404);

  // Admin list reports "used" for Lin and "pending" for Bo; revoking Bo blocks his link immediately.
  const beforeRevoke = await call<{ activations: ActivationSummary[] }>(accountCapabilities.listActivations.id, {}, adminContext("org-a"));
  assert.equal(beforeRevoke.activations.find((a) => a.id === linIssued.id)?.status, "used");
  assert.equal(beforeRevoke.activations.find((a) => a.id === boIssued.id)?.status, "pending");

  assert.deepEqual(await call(accountCapabilities.revokeActivation.id, { id: boIssued.id }, adminContext("org-a")), { revoked: true });
  assert.deepEqual(await call(accountCapabilities.revokeActivation.id, { id: boIssued.id }, adminContext("org-a")), { revoked: false });
  assert.equal((await post(accountRoutes.activateLookup, { token: boToken })).statusCode, 404);

  // Name editing during activation is ignored when org has active SSO and unset memberCanEditName.
  const ssoBatch = await call<IssueActivationBatchOutput>(
    accountCapabilities.issueActivationBatch.id,
    { items: [{ userId: "u-sso", email: "real@sso.example" }], expiresInHours: 1 },
    adminContext("org-sso"),
  );
  const ssoToken = ssoBatch.issued[0].link.split("/#/activate/")[1];
  const ssoLookup = await post(accountRoutes.activateLookup, { token: ssoToken });
  assert.equal(ssoLookup.statusCode, 200);
  assert.equal(ssoLookup.json().canEditName, false);

  // Passkey activation end-to-end with software WebAuthn authenticator!
  const auth = softwareAuthenticator("ES256", true);
  const creationRes = await post(accountRoutes.passkeyCreation, { activationToken: ssoToken, name: "Tried Override" });
  assert.equal(creationRes.statusCode, 200);
  const creation = creationRes.json() as PasskeyCreation;
  const credential = auth.create(creation, ORIGIN);
  const passkeyDone = await post(accountRoutes.activateComplete, {
    token: ssoToken,
    name: "Tried Override",
    credential,
    passkeyName: "Work Laptop",
  });
  assert.equal(passkeyDone.statusCode, 200);
  assert.deepEqual(passkeyDone.json(), { step: "done", joinedWorkspace: "org-sso" });
  // Directory name stayed locked because SSO org did not enable memberCanEditName.
  assert.equal((await repository.userProfile("u-sso"))?.name, "Real Name");
  assert.equal((await repository.passkeys("u-sso")).length, 1);

  // Expiry check: advance clock past expiration -> lookup fails and list shows "expired".
  const expBatch = await call<IssueActivationBatchOutput>(
    accountCapabilities.issueActivationBatch.id,
    { items: [{ userId: "u-bo", email: "bo@acme.example" }], expiresInHours: 1 },
    adminContext("org-a"),
  );
  advance(2 * HOUR);
  assert.equal((await post(accountRoutes.activateLookup, { email: "bo@acme.example", code: expBatch.issued[0].code })).statusCode, 404);
  const expiredList = await call<{ activations: ActivationSummary[] }>(
    accountCapabilities.listActivations.id,
    { userId: "u-bo", status: "expired" },
    adminContext("org-a"),
  );
  assert.equal(expiredList.activations.length, 1);
  assert.equal(expiredList.activations[0].id, expBatch.issued[0].id);

  // Rate limiting blocks repeated invalid code probes with 429 + Retry-After.
  for (let i = 0; i < 4; i++) {
    const miss = await post(accountRoutes.activateLookup, { email: "probe@acme.example", code: "23456789" });
    assert.equal(miss.statusCode, 404);
  }
  const throttled = await post(accountRoutes.activateLookup, { email: "probe@acme.example", code: "23456789" });
  assert.equal(throttled.statusCode, 429);
  assert.equal(throttled.json().reason, "slow-down");
  assert.ok(Number(throttled.headers["retry-after"]) > 0);
});
