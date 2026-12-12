import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test, type TestContext } from "node:test";
import fastify from "fastify";
import { registerMailInternalGateway } from "@open-workspace/mail-server";
import { memoryMail } from "@open-workspace/mail-server/memory";
import { hashAppPassword } from "@open-workspace/mail-server/repository";
import { mailSettingsOf } from "@open-workspace/mail-server/settings";
import type { Authorization } from "@open-workspace/server-core/authorization";

/*
 * Regression tests for internal mail gateway cross-tenant & authorization boundary bugs
 * (`modules/mail/server/internal-gateway.ts`).
 */

const SECRET = "gateway-regression-secret";

function setup(
  context: TestContext,
  options: {
    authorization?: Authorization;
    configValues?: Record<string, Record<string, unknown>>;
    secrets?: Record<string, Record<string, string>>;
    verifyOAuthToken?: (token: string, workspace?: string) => Promise<{ userId: string; workspaceId?: string } | undefined>;
  } = {},
) {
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

  registerMailInternalGateway({
    app,
    internalSecret: () => SECRET,
    repository,
    settings,
    ...(options.authorization ? { authorization: () => options.authorization } : {}),
    ...(options.verifyOAuthToken ? { verifyOAuthToken: options.verifyOAuthToken } : {}),
  });

  return { app, repository };
}

test("AUTHORIZATION denial on a shared mailbox must revoke canSendAs as well as canRead", async (t) => {
  const authStub = {
    async check(_ctx: unknown, resource: { id: string }) {
      if (resource.id === "denied-shared@acme.test") throw new Error("forbidden");
      return { role: "viewer", owner: false, capabilities: {} };
    },
  } as unknown as Authorization;

  const { app, repository } = setup(t, { authorization: authStub });
  await repository.putBinding({
    workspace: "ws-1", user: "alice", address: "alice@acme.test", provider: "native", state: "active", createdAt: 1,
  });
  await repository.addSharedMailbox({
    workspace: "ws-1", address: "denied-shared@acme.test", name: "Denied Shared", provider: "native", createdBy: "admin", createdAt: 2,
  });
  await repository.putMember({
    workspace: "ws-1", address: "denied-shared@acme.test", user: "alice", read: true, sendAs: true, manage: false, updatedAt: 2,
  });

  const prefix = `owap_${randomBytes(4).toString("hex")}`;
  const secret = `${prefix}_${randomBytes(24).toString("base64url")}`;
  await repository.createAppPassword({
    id: "ap-1", workspace: "ws-1", user: "alice", name: "Client", prefix, secretHash: await hashAppPassword(secret), createdAt: 100,
  });

  const res = await app.inject({
    method: "POST",
    url: "/internal/mail-gateway/v1/auth",
    headers: { authorization: `Bearer ${SECRET}` },
    payload: { protocol: "smtp", username: "alice@acme.test", credentialType: "app_password", secret, clientIp: "127.0.0.1" },
  });
  assert.equal(res.statusCode, 200);
  const body = res.json() as { ok: boolean; mailboxes: { address: string; canRead: boolean; canSendAs: boolean }[] };
  assert.equal(body.ok, true);
  const denied = body.mailboxes.find((m) => m.address === "denied-shared@acme.test");
  assert.equal(denied?.canSendAs ?? false, false);
  assert.equal(denied?.canRead ?? false, false);
});

test("OAuth bearer token scoped to ws-1 must not authenticate into ws-2 via x-workspace-id header", async (t) => {
  const { app, repository } = setup(t, {
    verifyOAuthToken: async (token) => (token === "tok-ws1" ? { userId: "alice", workspaceId: "ws-1" } : undefined),
  });
  await repository.putBinding({
    workspace: "ws-1", user: "alice", address: "alice@org1.test", provider: "native", state: "active", createdAt: 1,
  });
  await repository.putBinding({
    workspace: "ws-2", user: "alice", address: "alice@org2.test", provider: "native", state: "active", createdAt: 1,
  });

  const res = await app.inject({
    method: "POST",
    url: "/internal/mail-gateway/v1/auth",
    headers: { authorization: `Bearer ${SECRET}`, "x-workspace-id": "ws-2" },
    payload: { protocol: "imap", username: "alice@org2.test", credentialType: "oauthbearer", secret: "tok-ws1", clientIp: "127.0.0.1" },
  });
  assert.equal(res.statusCode, 200);
  const body = res.json() as { ok: boolean; workspaceId?: string };
  assert.equal(body.ok, false);
  assert.notEqual(body.workspaceId, "ws-2");
});

test("gateway /auth must reject and withhold outboundPolicy when AUTHORIZATION denies all mailboxes", async (t) => {
  const authStub = {
    async check() {
      throw new Error("forbidden");
    },
  } as unknown as Authorization;

  const { app, repository } = setup(t, {
    authorization: authStub,
    configValues: {
      "ws-1": {
        "mail.gateway.enabled": true,
        "mail.gateway.host": "relay.acme.test",
        "mail.gateway.port": 587,
        "mail.gateway.security": "starttls",
        "mail.gateway.user": "relay-user",
      },
    },
    secrets: { "ws-1": { "mail.gateway.secret": "top-secret-relay-password" } },
  });
  await repository.putBinding({
    workspace: "ws-1", user: "alice", address: "alice@acme.test", provider: "native", state: "active", createdAt: 1,
  });

  const prefix = `owap_${randomBytes(4).toString("hex")}`;
  const secret = `${prefix}_${randomBytes(24).toString("base64url")}`;
  await repository.createAppPassword({
    id: "ap-2", workspace: "ws-1", user: "alice", name: "Client", prefix, secretHash: await hashAppPassword(secret), createdAt: 100,
  });

  const res = await app.inject({
    method: "POST",
    url: "/internal/mail-gateway/v1/auth",
    headers: { authorization: `Bearer ${SECRET}` },
    payload: { protocol: "imap", username: "alice@acme.test", credentialType: "app_password", secret, clientIp: "127.0.0.1" },
  });
  assert.equal(res.statusCode, 200);
  const body = res.json() as { ok: boolean; outboundPolicy?: { secret?: string } };
  assert.equal(body.ok, false);
  assert.equal(body.outboundPolicy, undefined);
});
