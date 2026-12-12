import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test, type TestContext } from "node:test";
import fastify from "fastify";
import { registerMailInternalGateway } from "@open-workspace/mail-server";
import { hashAppPassword } from "@open-workspace/mail-server/repository";
import { memoryMail } from "@open-workspace/mail-server/memory";
import { mailSettingsOf } from "@open-workspace/mail-server/settings";
import type { Authorization } from "@open-workspace/server-core/authorization";
import type { Events } from "@open-workspace/server-core/events";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type { SelfHostedMailboxClient } from "@open-workspace/mail-server/backend";

/*
 * Internal gateway callback tests (`modules/mail/server/internal-gateway.ts`, decision 0105):
 * verifies shared-secret Bearer auth (`timingSafeEqual`), `/route`, `/auth`, and `/events/arrived`.
 */

const GATEWAY_SECRET = "gateway-callback-secret-value";

function setupGateway(context: TestContext, options: {
  secret?: string;
  configValues?: Record<string, Record<string, unknown>>;
  secrets?: Record<string, Record<string, string>>;
  authorization?: Authorization;
  memberships?: Memberships;
  now?: () => number;
  vacation?: { enabled: boolean; start?: string; end?: string; subject?: string; text?: string };
} = {}) {
  const app = fastify();
  context.after(() => app.close());
  const repository = memoryMail();
  const configValues = options.configValues ?? {};
  const secretValues = options.secrets ?? {};
  const settings = mailSettingsOf({
    async value<T>(key: string, scope: { organization: string }) {
      return configValues[scope.organization]?.[key] as T | undefined;
    },
    async secret(key: string, scope: { organization: string }) {
      return secretValues[scope.organization]?.[key];
    },
  }, { testing: true });

  const published: { type: string; data: Record<string, unknown>; options?: unknown }[] = [];
  const sentReplies: { mailbox: string; to: string[]; subject: string; text: string; autoSubmitted?: string }[] = [];
  const events = {
    async publish(_ctx: unknown, type: string, data: Record<string, unknown>, opts?: unknown) {
      published.push({ type, data, options: opts });
      return { id: "evt-1", type, workspace: "ws-1", time: Date.now(), actorid: "system", actorkind: "system", actorname: "System", data, version: 1 };
    },
  } as unknown as Events;

  const clientOf = async (_workspace: string): Promise<SelfHostedMailboxClient> => ({
    async vacation(address: string) {
      return {
        async get() {
          return {
            mailbox: address,
            state: "v-1",
            enabled: options.vacation?.enabled ?? false,
            ...(options.vacation?.start ? { start: options.vacation.start } : {}),
            ...(options.vacation?.end ? { end: options.vacation.end } : {}),
            ...(options.vacation?.subject ? { subject: options.vacation.subject } : {}),
            ...(options.vacation?.text ? { text: options.vacation.text } : {}),
          };
        },
        async update() {
          throw new Error("not used");
        },
      };
    },
    async send(
      access: string | { address: string },
      message: { to: string[]; subject: string; text: string; headers?: Record<string, string> },
    ) {
      const autoSubmitted = message.headers?.["Auto-Submitted"];
      sentReplies.push({
        mailbox: typeof access === "string" ? access : access.address,
        to: message.to,
        subject: message.subject,
        text: message.text,
        ...(autoSubmitted ? { autoSubmitted } : {}),
      });
      return { id: "reply-1", messageId: "mid-reply-1", submission: "sub-1", queued: true };
    },
  } as unknown as SelfHostedMailboxClient);

  registerMailInternalGateway({
    app,
    internalSecret: () => options.secret,
    repository,
    settings,
    ...(options.authorization ? { authorization: () => options.authorization } : {}),
    ...(options.memberships ? { memberships: () => options.memberships } : {}),
    events,
    clientOf,
    verifyOAuthToken: async (token) => token === "valid-oauth-token" ? { userId: "alice", workspaceId: "ws-1" } : undefined,
    ...(options.now ? { now: options.now } : {}),
  });

  return { app, repository, published, sentReplies };
}

test("internal gateway rejects missing, wrong, or unset internal secret with 401 on all endpoints", async (t) => {
  const { app: noSecretApp } = setupGateway(t, { secret: undefined });
  for (const path of ["/internal/mail-gateway/v1/route", "/internal/mail-gateway/v1/auth", "/internal/mail-gateway/v1/events/arrived"]) {
    const res = await noSecretApp.inject({
      method: "POST",
      url: path,
      headers: { authorization: `Bearer ${GATEWAY_SECRET}` },
      payload: {},
    });
    assert.equal(res.statusCode, 401);
  }

  const { app } = setupGateway(t, { secret: GATEWAY_SECRET });
  for (const path of ["/internal/mail-gateway/v1/route", "/internal/mail-gateway/v1/auth", "/internal/mail-gateway/v1/events/arrived"]) {
    const missing = await app.inject({ method: "POST", url: path, payload: {} });
    assert.equal(missing.statusCode, 401);
    const wrong = await app.inject({
      method: "POST",
      url: path,
      headers: { authorization: "Bearer wrong-secret" },
      payload: {},
    });
    assert.equal(wrong.statusCode, 401);
  }
});

test("POST /internal/mail-gateway/v1/route resolves aliases, org rules, blocked senders, and unknown recipients", async (t) => {
  const { app, repository } = setupGateway(t, {
    secret: GATEWAY_SECRET,
    configValues: {
      "ws-1": {
        "mail.security.spamThreshold": 7,
        "mail.security.spamAction": "quarantine",
        "mail.legalSignature": "Acme Confidential",
      },
    },
  });

  await repository.putBinding({
    workspace: "ws-1", user: "alice", address: "alice@acme.test", provider: "native", state: "active", createdAt: 1,
  });
  await repository.addAlias({
    workspace: "ws-1", alias: "hello@acme.test", mailbox: "alice@acme.test", createdBy: "admin", createdAt: 2,
  });
  await repository.putBlockedSender({
    workspace: "ws-1", user: "alice", sender: "spammer@bad.test", action: "spam", createdAt: 3,
  });
  await repository.putOrgRule({
    workspace: "ws-1",
    id: "rule-reject-bad",
    name: "Block evil domain",
    direction: "inbound",
    enabled: true,
    priority: 1,
    conditions: { senderDomain: "evil.test" },
    action: { type: "reject" },
    createdBy: "admin",
    createdAt: 4,
    updatedAt: 4,
  });
  await repository.putOrgRule({
    workspace: "ws-1",
    id: "rule-quarantine-suspicious",
    name: "Quarantine suspect",
    direction: "inbound",
    enabled: true,
    priority: 2,
    conditions: { sender: "suspect@external.test" },
    action: { type: "quarantine" },
    createdBy: "admin",
    createdAt: 5,
    updatedAt: 5,
  });

  const authHeaders = { authorization: `Bearer ${GATEWAY_SECRET}` };

  // Unknown recipient -> 550 reject
  const unknown = await app.inject({
    method: "POST", url: "/internal/mail-gateway/v1/route", headers: authHeaders,
    payload: { address: "nobody@acme.test", senderIp: "198.51.100.1", mailFrom: "sender@outside.test" },
  });
  assert.equal(unknown.statusCode, 200);
  assert.deepEqual(unknown.json(), { action: "reject", smtpCode: 550 });

  // Alias -> resolved target + policy
  const aliased = await app.inject({
    method: "POST", url: "/internal/mail-gateway/v1/route", headers: authHeaders,
    payload: { address: "HELLO@acme.test", senderIp: "198.51.100.1", mailFrom: "friend@outside.test" },
  });
  assert.equal(aliased.statusCode, 200);
  const aliasedBody = aliased.json();
  assert.equal(aliasedBody.action, "accept");
  assert.equal(aliasedBody.workspaceId, "ws-1");
  assert.equal(aliasedBody.mailboxId, "alice@acme.test");
  assert.equal(aliasedBody.kind, "personal");
  assert.equal(aliasedBody.policy.spamThreshold, 7);
  assert.equal(aliasedBody.policy.spamAction, "quarantine");
  assert.equal(aliasedBody.policy.legalSignature, "Acme Confidential");
  assert.deepEqual(aliasedBody.policy.blockedSenders, ["spammer@bad.test"]);

  // Org reject rule
  const rejected = await app.inject({
    method: "POST", url: "/internal/mail-gateway/v1/route", headers: authHeaders,
    payload: { address: "hello@acme.test", senderIp: "198.51.100.1", mailFrom: "bot@evil.test" },
  });
  assert.equal(rejected.json().action, "reject");
  assert.equal(rejected.json().smtpCode, 550);

  // Org quarantine rule
  const quarantined = await app.inject({
    method: "POST", url: "/internal/mail-gateway/v1/route", headers: authHeaders,
    payload: { address: "alice@acme.test", senderIp: "198.51.100.1", mailFrom: "suspect@external.test" },
  });
  assert.equal(quarantined.json().action, "quarantine");
});

test("POST /internal/mail-gateway/v1/auth verifies Argon2id app passwords, OAuth2, protocol flags, shared rights, and relay policy", async (t) => {
  let deniedShared = false;
  const authStub = {
    async check(_ctx: unknown, resource: { id: string }) {
      if (deniedShared && resource.id === "denied@acme.test") throw new Error("forbidden");
      return { role: "viewer", owner: false, capabilities: {} };
    },
  } as unknown as Authorization;

  const configValues: Record<string, Record<string, unknown>> = {
    "ws-1": {
      "mail.imapEnabled": true,
      "mail.popEnabled": false,
      "mail.gateway.enabled": true,
      "mail.gateway.host": "smtp-relay.acme.test",
      "mail.gateway.port": 587,
      "mail.gateway.security": "starttls",
      "mail.gateway.user": "relay-user",
    },
  };
  const secrets = { "ws-1": { "mail.gateway.secret": "relay-secret" } };
  let clock = 1_700_000_000_000;
  const { app, repository } = setupGateway(t, {
    secret: GATEWAY_SECRET, configValues, secrets, authorization: authStub, now: () => clock,
  });

  await repository.putBinding({
    workspace: "ws-1", user: "alice", address: "alice@acme.test", provider: "native", state: "active", createdAt: 1,
  });
  await repository.addSharedMailbox({
    workspace: "ws-1", address: "support@acme.test", name: "Support", provider: "native", createdBy: "admin", createdAt: 2,
  });
  await repository.putMember({
    workspace: "ws-1", address: "support@acme.test", user: "alice", read: true, sendAs: true, manage: false, updatedAt: 2,
  });
  await repository.addSharedMailbox({
    workspace: "ws-1", address: "denied@acme.test", name: "Denied", provider: "native", createdBy: "admin", createdAt: 3,
  });
  await repository.putMember({
    workspace: "ws-1", address: "denied@acme.test", user: "alice", read: true, sendAs: false, manage: false, updatedAt: 3,
  });

  const prefix = `owap_${randomBytes(4).toString("hex")}`;
  const secret = `${prefix}_${randomBytes(24).toString("base64url")}`;
  const secretHash = await hashAppPassword(secret);
  await repository.createAppPassword({
    id: "ap-1", workspace: "ws-1", user: "alice", name: "Apple Mail", prefix, secretHash, createdAt: 100,
  });

  const authHeaders = { authorization: `Bearer ${GATEWAY_SECRET}` };
  deniedShared = true;

  // Valid app password on IMAP
  const okRes = await app.inject({
    method: "POST", url: "/internal/mail-gateway/v1/auth", headers: authHeaders,
    payload: { protocol: "imap", username: "alice@acme.test", credentialType: "app_password", secret, clientIp: "127.0.0.1" },
  });
  assert.equal(okRes.statusCode, 200);
  const okBody = okRes.json();
  assert.equal(okBody.ok, true);
  assert.equal(okBody.workspaceId, "ws-1");
  assert.equal(okBody.userId, "alice");
  assert.deepEqual(okBody.mailboxes.map((m: { address: string; kind: string; canRead: boolean; canSendAs: boolean }) => [m.address, m.kind, m.canRead, m.canSendAs]), [
    ["alice@acme.test", "personal", true, true],
    ["support@acme.test", "shared", true, true],
  ]);
  assert.equal(okBody.outboundPolicy.host, "smtp-relay.acme.test");
  assert.equal(okBody.outboundPolicy.secret, "relay-secret");

  // lastUsedAt updated
  const listAfter = await repository.listAppPasswords("ws-1", "alice");
  assert.equal(listAfter[0]?.lastUsedAt, clock);

  // POP disabled
  const popDenied = await app.inject({
    method: "POST", url: "/internal/mail-gateway/v1/auth", headers: authHeaders,
    payload: { protocol: "pop", username: "alice@acme.test", credentialType: "app_password", secret, clientIp: "127.0.0.1" },
  });
  assert.equal(popDenied.json().ok, false);
  assert.match(popDenied.json().reason, /POP access is disabled/);

  // Wrong app password secret
  const wrongSecret = await app.inject({
    method: "POST", url: "/internal/mail-gateway/v1/auth", headers: authHeaders,
    payload: { protocol: "imap", username: "alice@acme.test", credentialType: "app_password", secret: `${prefix}_wrongsecret`, clientIp: "127.0.0.1" },
  });
  assert.equal(wrongSecret.json().ok, false);

  // Mismatched login username
  const wrongUser = await app.inject({
    method: "POST", url: "/internal/mail-gateway/v1/auth", headers: authHeaders,
    payload: { protocol: "imap", username: "bob@acme.test", credentialType: "app_password", secret, clientIp: "127.0.0.1" },
  });
  assert.equal(wrongUser.json().ok, false);

  // OAuth2 bearer
  const oauthOk = await app.inject({
    method: "POST", url: "/internal/mail-gateway/v1/auth", headers: authHeaders,
    payload: { protocol: "submission", username: "alice@acme.test", credentialType: "oauthbearer", secret: "valid-oauth-token", clientIp: "127.0.0.1" },
  });
  assert.equal(oauthOk.json().ok, true);
  assert.equal(oauthOk.json().userId, "alice");

  const oauthBad = await app.inject({
    method: "POST", url: "/internal/mail-gateway/v1/auth", headers: authHeaders,
    payload: { protocol: "submission", username: "alice@acme.test", credentialType: "oauthbearer", secret: "expired-token", clientIp: "127.0.0.1" },
  });
  assert.equal(oauthBad.json().ok, false);

  // Revoke stops app password
  await repository.revokeAppPassword("ws-1", "alice", "ap-1", ++clock);
  const revokedRes = await app.inject({
    method: "POST", url: "/internal/mail-gateway/v1/auth", headers: authHeaders,
    payload: { protocol: "imap", username: "alice@acme.test", credentialType: "app_password", secret, clientIp: "127.0.0.1" },
  });
  assert.equal(revokedRes.json().ok, false);
});

test("POST /internal/mail-gateway/v1/events/arrived publishes mail.message.arrived and enforces RFC 3834 & 7-day vacation dedup", async (t) => {
  let nowMs = 1_700_000_000_000;
  const { app, published, sentReplies } = setupGateway(t, {
    secret: GATEWAY_SECRET,
    now: () => nowMs,
    vacation: {
      enabled: true,
      start: new Date(nowMs - 60_000).toISOString(),
      end: new Date(nowMs + 30 * 86_400_000).toISOString(),
      subject: "Out of Office",
      text: "I am away this week.",
    },
  });

  const authHeaders = { authorization: `Bearer ${GATEWAY_SECRET}` };
  const baseEvent = {
    workspaceId: "ws-1",
    mailboxId: "alice@acme.test",
    address: "alice@acme.test",
    messageId: "msg-1",
    rfcMessageId: "<mid-1@outside.test>",
    folderId: "inbox",
    folderRole: "inbox",
    from: { email: "bob@outside.test", name: "Bob" },
    returnPath: "<bob@outside.test>",
    subject: "Quick question",
    receivedAt: nowMs,
    isSeen: false,
  };

  // First arrival -> publishes event + sends auto-reply
  const first = await app.inject({
    method: "POST", url: "/internal/mail-gateway/v1/events/arrived", headers: authHeaders, payload: baseEvent,
  });
  assert.equal(first.statusCode, 200);
  assert.equal(first.json().vacationReplied, true);
  assert.equal(published.length, 1);
  assert.equal(published[0]?.type, "mail.message.arrived");
  assert.deepEqual(published[0]?.data, { mailbox: "alice@acme.test", messages: ["msg-1"] });
  assert.equal(sentReplies.length, 1);
  assert.equal(sentReplies[0]?.autoSubmitted, "auto-replied");

  // Same sender within 7 days -> event published, vacation suppressed
  nowMs += 3 * 86_400_000;
  const deduped = await app.inject({
    method: "POST", url: "/internal/mail-gateway/v1/events/arrived", headers: authHeaders,
    payload: { ...baseEvent, messageId: "msg-2" },
  });
  assert.equal(deduped.json().vacationReplied, false);
  assert.equal(published.length, 2);
  assert.equal(sentReplies.length, 1);

  // Same sender after 7 days -> auto-reply fires again
  nowMs += 5 * 86_400_000;
  const afterWeek = await app.inject({
    method: "POST", url: "/internal/mail-gateway/v1/events/arrived", headers: authHeaders,
    payload: { ...baseEvent, messageId: "msg-3" },
  });
  assert.equal(afterWeek.json().vacationReplied, true);
  assert.equal(sentReplies.length, 2);

  // RFC 3834 loop protection cases
  const suppressedPayloads = [
    { ...baseEvent, from: { email: "carol@outside.test" }, autoSubmitted: "auto-generated" },
    { ...baseEvent, from: { email: "dave@outside.test" }, precedence: "bulk" },
    { ...baseEvent, from: { email: "eve@outside.test" }, returnPath: "<>" },
    { ...baseEvent, from: { email: "list@outside.test" }, listUnsubscribe: "<mailto:unsub@outside.test>" },
    { ...baseEvent, from: { email: "mailer-daemon@outside.test" } },
    { ...baseEvent, from: { email: "alice@acme.test" } },
    { ...baseEvent, from: { email: "frank@outside.test" }, folderRole: "spam" },
  ];
  for (const payload of suppressedPayloads) {
    const res = await app.inject({
      method: "POST", url: "/internal/mail-gateway/v1/events/arrived", headers: authHeaders, payload,
    });
    assert.equal(res.json().vacationReplied, false);
  }
  assert.equal(sentReplies.length, 2);
});

test("POST /internal/mail-gateway/v1/auth rejects removed org members and denies send-only shared access when AUTHORIZATION refuses", async (t) => {
  let activeMember = true;
  let allowSendOnlyShared = true;
  const memberships = {
    async of(userId: string) {
      return activeMember && userId === "alice" ? [{ id: "ws-1", name: "Acme", role: "member" as const }] : [];
    },
  } as unknown as Memberships;
  const authorization = {
    async check(_ctx: unknown, resource: { id: string }) {
      if (!allowSendOnlyShared && resource.id === "sendonly@acme.test") throw new Error("forbidden");
      return { role: "viewer", owner: false, capabilities: {} };
    },
  } as unknown as Authorization;

  const { app, repository } = setupGateway(t, {
    secret: GATEWAY_SECRET,
    memberships,
    authorization,
    configValues: {
      "ws-1": {
        "mail.gateway.enabled": true,
        "mail.gateway.host": "relay.acme.test",
        "mail.gateway.port": 587,
        "mail.gateway.security": "starttls",
      },
    },
    secrets: { "ws-1": { "mail.gateway.secret": "relay-secret-value" } },
  });

  await repository.putBinding({
    workspace: "ws-1", user: "alice", address: "alice@acme.test", provider: "native", state: "active", createdAt: 1,
  });
  await repository.addSharedMailbox({
    workspace: "ws-1", address: "sendonly@acme.test", name: "Send Only", provider: "native", createdBy: "admin", createdAt: 2,
  });
  await repository.putMember({
    workspace: "ws-1", address: "sendonly@acme.test", user: "alice", read: false, sendAs: true, manage: false, updatedAt: 2,
  });

  const prefix = `owap_${randomBytes(4).toString("hex")}`;
  const secret = `${prefix}_${randomBytes(24).toString("base64url")}`;
  await repository.createAppPassword({
    id: "ap-mem", workspace: "ws-1", user: "alice", name: "Client", prefix, secretHash: await hashAppPassword(secret), createdAt: 100,
  });

  const authHeaders = { authorization: `Bearer ${GATEWAY_SECRET}` };

  // Active member with AUTHORIZATION allowing send-only shared mailbox
  const okRes = await app.inject({
    method: "POST", url: "/internal/mail-gateway/v1/auth", headers: authHeaders,
    payload: { protocol: "smtp", username: "alice@acme.test", credentialType: "app_password", secret, clientIp: "127.0.0.1" },
  });
  const okBody = okRes.json();
  assert.equal(okBody.ok, true);
  assert.deepEqual(okBody.mailboxes.find((m: { address: string }) => m.address === "sendonly@acme.test"), {
    mailboxId: "sendonly@acme.test", address: "sendonly@acme.test", kind: "shared", canRead: false, canSendAs: true,
  });

  // AUTHORIZATION denial on send-only shared mailbox must also revoke canSendAs
  allowSendOnlyShared = false;
  const deniedSharedRes = await app.inject({
    method: "POST", url: "/internal/mail-gateway/v1/auth", headers: authHeaders,
    payload: { protocol: "smtp", username: "alice@acme.test", credentialType: "app_password", secret, clientIp: "127.0.0.1" },
  });
  const deniedSharedBody = deniedSharedRes.json();
  assert.equal(deniedSharedBody.ok, true);
  assert.equal(deniedSharedBody.mailboxes.find((m: { address: string }) => m.address === "sendonly@acme.test"), undefined);

  // Removed organization member fails closed with not_a_member and leaks no policies
  activeMember = false;
  const removedRes = await app.inject({
    method: "POST", url: "/internal/mail-gateway/v1/auth", headers: authHeaders,
    payload: { protocol: "imap", username: "alice@acme.test", credentialType: "app_password", secret, clientIp: "127.0.0.1" },
  });
  const removedBody = removedRes.json();
  assert.equal(removedBody.ok, false);
  assert.equal(removedBody.reason, "not_a_member");
  assert.deepEqual(removedBody.mailboxes, []);
  assert.equal(removedBody.outboundPolicy, undefined);
  assert.equal(removedBody.securityPolicy, undefined);

  const removedOAuthRes = await app.inject({
    method: "POST", url: "/internal/mail-gateway/v1/auth", headers: authHeaders,
    payload: { protocol: "imap", username: "alice@acme.test", credentialType: "oauthbearer", secret: "valid-oauth-token", clientIp: "127.0.0.1" },
  });
  assert.equal(removedOAuthRes.json().ok, false);
  assert.equal(removedOAuthRes.json().reason, "not_a_member");
});
