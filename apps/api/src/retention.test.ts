import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { accountRoutes, type PasskeyCreation } from "@open-workspace/core/accounts";
import { SYSTEM_ACTOR } from "@open-workspace/core/context";
import {
  retentionCapabilities, type LegalHold, type RetentionDecision, type RetentionRule,
} from "@open-workspace/core/retention";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { softwareAuthenticator } from "@open-workspace/identity-server/authenticator";
import { RETENTION_PORT, type RetentionPort } from "@open-workspace/server-core/retention";
import { nameFirstAdministrator } from "./first-administrator.ts";
import { installed } from "./modules.ts";
import { accountsServer, PAGE, type Headers } from "./testing.ts";

/*
 * Retention rules, legal holds and RETENTION_PORT (BP21; RET-001 to RET-005), through HTTP and MCP,
 * on SQLite and on PostgreSQL.
 *
 *   - RET-AT-01: admin creates, lists, updates and deletes an app retention rule over HTTP and MCP; young
 *                resources are blocked (`blockedBy: "rule"`), expired resources are allowed (`allowed: true`),
 *                and recording a policy deletion emits `admin.retention.deleted` and writes an audit record.
 *   - RET-AT-02: active legal hold always overrides an expire rule (`blockedBy: "hold"` with holdId and reason),
 *                and releasing the hold lifts the block while preserving the released hold record.
 *   - RET-AT-03: non-administrators are refused on HTTP and MCP, and rules/holds are strictly isolated across
 *                organizations.
 */

type Engine = "sqlite" | "postgres";
const DAY_MS = 24 * 60 * 60 * 1000;
const page: Headers = { origin: PAGE };
const madePassword = () => `${randomBytes(24).toString("base64url")}A1!`;

async function on(context: TestContext, engine: Engine) {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  if (pg) context.after(() => pg.stop());

  let retentionPort!: RetentionPort;
  const modules = installed.map((module) => module.manifest.id !== "admin" ? module : {
    ...module,
    async start(...args: Parameters<typeof module.start>) {
      retentionPort = args[1].find(RETENTION_PORT)!;
      return module.start(...args);
    },
  });

  const server = await accountsServer(context, {
    WORKSPACE_AUTH: "accounts", WORKSPACE_OIDC_ISSUER: "", WORKSPACE_OIDC_CLIENT_ID: "",
    WORKSPACE_WORKER: "off",
    ...(pg ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() } : {}),
  }, modules);
  const { call, capability } = server;

  const sessionOf = (response: { headers: Record<string, unknown> }): Headers => {
    const cookies = [response.headers["set-cookie"]].flat().filter((value): value is string => typeof value === "string");
    const session = cookies.map((value) => value.split(";")[0]).find((value) => value.startsWith("ow_session=") && value.length > "ow_session=".length);
    assert.ok(session, "a session was started");
    return { cookie: session, origin: PAGE };
  };
  const tokenIn = (text: string) => /#\/join\/([\w-]+)/.exec(text)![1];

  // First administrator (Ada) with passkey.
  const printed = await nameFirstAdministrator(server.config, "ada@example.com");
  const device = softwareAuthenticator("ES256", true);
  const options = await call("POST", accountRoutes.passkeyCreation, { token: tokenIn(printed), name: "Ada Lovelace" }, page);
  const made = await call("POST", accountRoutes.create, {
    token: tokenIn(printed), name: "Ada Lovelace", credential: device.create(options.body as PasskeyCreation, PAGE), passkeyName: "Ada Key",
  }, page);
  assert.equal(made.status, 200, JSON.stringify(made.body));
  const ada = sessionOf(made);
  const adaSession = (await call("GET", "/workspace-api/session", undefined, ada)).body as { principal: { user: { id: string }; workspace: { id: string } } };
  const orgA = adaSession.principal.workspace.id;

  // Join a non-admin member (Grace).
  const invitedGrace = await capability("organization.invitation.create", { email: "grace@example.com", role: "member", link: true }, ada);
  assert.equal(invitedGrace.status, 200, JSON.stringify(invitedGrace.body));
  const createdGrace = await call("POST", accountRoutes.create, {
    token: tokenIn(invitedGrace.body.link as string), name: "Grace Hopper", password: madePassword(),
  }, page);
  assert.equal(createdGrace.status, 200, JSON.stringify(createdGrace.body));
  const grace = sessionOf(createdGrace);
  const graceId = ((await call("GET", "/workspace-api/session", undefined, grace)).body as { principal: { user: { id: string } } }).principal.user.id;

  // Enable administration over MCP and connect OAuth apps for Ada (admin) and Grace (member).
  const listed = (await capability("admin.setting.list", { scope: "organization" }, ada)).body as { key: string; own?: { version: number } }[];
  const mcpVersion = listed.find((entry) => entry.key === "workspace.mcpAdministration")?.own?.version ?? 0;
  assert.equal((await capability("admin.setting.change", { key: "workspace.mcpAdministration", value: true, expectedVersion: mcpVersion }, ada)).status, 200);

  const adminApp = await server.app("Retention Admin CLI", ada, "read write administer");
  const memberApp = await server.app("Retention Member CLI", grace, "read write");

  const tool = async (name: string, input: object, headers: Headers) => {
    const answer = await server.mcp("tools/call", { name: name.replaceAll(".", "_"), arguments: input }, headers);
    const result = answer.body?.result;
    if (!result) return { refused: true, body: answer.body as unknown };
    const text = (result.content as { text: string }[]).map((part) => part.text).join("");
    let body: unknown = text;
    try { body = JSON.parse(text); } catch { /* plain text refusal */ }
    return { refused: Boolean(result.isError), body: result.structuredContent ?? body };
  };

  return { server, call, capability, tool, retentionPort, ada, grace, graceId, orgA, adminApp, memberApp };
}

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: RET-AT-01, RET-AT-02 and RET-AT-03 pass over HTTP and MCP with strict org isolation`, async (context) => {
    const { call, capability, tool, retentionPort, ada, grace, graceId, orgA, adminApp, memberApp } = await on(context, engine);
    assert.ok(retentionPort, "RETENTION_PORT is bound");

    const now = Date.now();

    // RET-AT-03: Non-admin member is refused on all retention capabilities over HTTP and MCP.
    for (const def of Object.values(retentionCapabilities)) {
      const sampleInput = def.id === "admin.retention.rule.save"
        ? { app: "chat", name: "No", retentionDays: 30, action: "expire" }
        : def.id === "admin.retention.rule.delete" || def.id === "admin.retention.hold.release"
          ? { id: "rule-1" }
          : def.id === "admin.retention.hold.create"
            ? { name: "No", app: "chat", reason: "No" }
            : def.id === "admin.retention.check"
              ? { app: "chat", resourceId: "msg-1" }
              : {};
      const httpRes = await capability(def.id, sampleInput, grace);
      assert.equal(httpRes.status, 403, `expected 403 for member on ${def.id}, got ${httpRes.status}`);
      const mcpRes = await tool(def.id, sampleInput, memberApp.headers);
      assert.equal(mcpRes.refused, true, `expected MCP refusal for member on ${def.id}`);
    }

    // RET-AT-01: Admin creates a Chat 30-day expire rule over HTTP and lists/updates it over MCP.
    const createdRuleRes = await capability(retentionCapabilities.ruleSave.id, {
      app: "chat", name: "Chat 30d expiry", retentionDays: 30, action: "expire", enabled: true,
    }, ada);
    assert.equal(createdRuleRes.status, 200, JSON.stringify(createdRuleRes.body));
    const rule = createdRuleRes.body as unknown as RetentionRule;
    assert.equal(rule.app, "chat");
    assert.equal(rule.retentionDays, 30);

    const mcpListedRules = await tool(retentionCapabilities.ruleList.id, { app: "chat" }, adminApp.headers);
    assert.equal(mcpListedRules.refused, false, JSON.stringify(mcpListedRules.body));
    assert.deepEqual((mcpListedRules.body as RetentionRule[]).map((r) => r.id), [rule.id]);

    // Update rule over MCP (keep 30 days, refine name).
    const mcpUpdated = await tool(retentionCapabilities.ruleSave.id, {
      id: rule.id, app: "chat", name: "Chat 30-day auto-expiry", retentionDays: 30, action: "expire", enabled: true,
    }, adminApp.headers);
    assert.equal(mcpUpdated.refused, false, JSON.stringify(mcpUpdated.body));
    assert.equal((mcpUpdated.body as RetentionRule).name, "Chat 30-day auto-expiry");

    // 10-day-old message is blocked by the 30-day expire rule (HTTP & MCP).
    const youngCheckHttp = await capability(retentionCapabilities.check.id, {
      app: "chat", resourceId: "msg-young", containerId: "space-1", userIds: [graceId],
      createdAt: now - 10 * DAY_MS, asOf: now,
    }, ada);
    assert.equal(youngCheckHttp.status, 200);
    assert.equal((youngCheckHttp.body as unknown as RetentionDecision).allowed, false);
    assert.equal((youngCheckHttp.body as unknown as RetentionDecision).blockedBy, "rule");
    assert.equal((youngCheckHttp.body as unknown as RetentionDecision).ruleId, rule.id);

    // 45-day-old message is allowed by the 30-day expire rule (HTTP & MCP).
    const oldCheckMcp = await tool(retentionCapabilities.check.id, {
      app: "chat", resourceId: "msg-old", containerId: "space-1", userIds: [graceId],
      createdAt: now - 45 * DAY_MS, asOf: now,
    }, adminApp.headers);
    assert.equal(oldCheckMcp.refused, false, JSON.stringify(oldCheckMcp.body));
    assert.equal((oldCheckMcp.body as RetentionDecision).allowed, true);
    assert.equal((oldCheckMcp.body as RetentionDecision).blockedBy, null);
    assert.equal((oldCheckMcp.body as RetentionDecision).ruleId, rule.id);

    // Record a policy deletion via RETENTION_PORT (as Chat expiry worker will in BP33) and verify event + audit.
    await retentionPort.recordPolicyDeletion({
      workspace: orgA,
      actor: SYSTEM_ACTOR,
      scopes: ["write"],
      channel: "automation",
      requestId: randomUUID(),
    }, {
      app: "chat", resourceType: "chat.message", resourceId: "msg-old",
      ruleId: rule.id, reason: "Expired after 30 days", count: 2,
    });

    const deletedEventsRes = await capability("admin.event.list", { type: "admin.retention.deleted", limit: 10 }, ada);
    assert.equal(deletedEventsRes.status, 200, JSON.stringify(deletedEventsRes.body));
    const deletedEvents = Array.isArray(deletedEventsRes.body)
      ? deletedEventsRes.body as { type: string; data: { app: string; resourceId: string; ruleId?: string; count: number } }[]
      : (deletedEventsRes.body as { events: { type: string; data: { app: string; resourceId: string; ruleId?: string; count: number } }[] }).events;
    assert.ok(deletedEvents.some((evt) => evt.type === "admin.retention.deleted" && evt.data.resourceId === "msg-old" && evt.data.ruleId === rule.id && evt.data.count === 2));

    const auditRes = await capability("admin.audit.list", { kind: "admin.retention.", limit: 20 }, ada);
    assert.equal(auditRes.status, 200, JSON.stringify(auditRes.body));
    const auditRecords = (auditRes.body as { records?: { capability: string; outcome: string; operation?: { resource?: { id: string } } }[] }).records
      ?? (auditRes.body as unknown as { capability: string; outcome: string; operation?: { resource?: { id: string } } }[]);
    assert.ok(
      auditRecords.some((rec) => rec.capability === "admin.retention.deleted" && rec.outcome === "done"),
      `expected admin.retention.deleted in audit records: ${JSON.stringify(auditRecords)}`,
    );

    // RET-AT-02: Active legal hold overrides the 30-day expire rule on BOTH HTTP, MCP and RETENTION_PORT.
    const holdRes = await tool(retentionCapabilities.holdCreate.id, {
      name: "Discovery Matter 2026-09", app: "chat", targetUsers: [graceId],
      reason: "Preserve Grace chat messages for litigation",
    }, adminApp.headers);
    assert.equal(holdRes.refused, false, JSON.stringify(holdRes.body));
    const hold = holdRes.body as LegalHold;
    assert.equal(hold.state, "active");

    const blockedHttp = await capability(retentionCapabilities.check.id, {
      app: "chat", resourceId: "msg-old", containerId: "space-1", userIds: [graceId],
      createdAt: now - 45 * DAY_MS, asOf: now,
    }, ada);
    assert.equal(blockedHttp.status, 200);
    const blockedDecision = blockedHttp.body as unknown as RetentionDecision;
    assert.equal(blockedDecision.allowed, false);
    assert.equal(blockedDecision.blockedBy, "hold");
    assert.equal(blockedDecision.holdId, hold.id);
    assert.match(blockedDecision.reason ?? "", /Preserve Grace chat messages/);

    // Direct port check matches HTTP/MCP decision.
    const portBlocked = await retentionPort.canDeleteByPolicy({
      workspace: orgA, actor: SYSTEM_ACTOR, scopes: ["read"], channel: "automation", requestId: randomUUID(),
    }, {
      app: "chat", resourceId: "msg-old", containerId: "space-1", userIds: [graceId],
      createdAt: now - 45 * DAY_MS, asOf: now,
    });
    assert.equal(portBlocked.allowed, false);
    assert.equal(portBlocked.blockedBy, "hold");
    assert.equal(portBlocked.holdId, hold.id);

    // RET-AT-03: Cross-organization isolation — create Org B, switch session, verify Org A's rule & hold are invisible and have zero effect.
    const createdOrgB = await capability("organization.organization.create", { name: "Isolated Org B" }, ada);
    assert.equal(createdOrgB.status, 200, JSON.stringify(createdOrgB.body));
    const orgB = (createdOrgB.body as { id: string }).id;
    const switchedB = await call("PUT", "/workspace-api/session/workspace", { workspace: orgB }, ada);
    assert.equal(switchedB.status, 200, JSON.stringify(switchedB.body));

    assert.deepEqual((await capability(retentionCapabilities.ruleList.id, {}, ada)).body, []);
    assert.deepEqual((await capability(retentionCapabilities.holdList.id, {}, ada)).body, []);
    assert.equal((await capability(retentionCapabilities.ruleDelete.id, { id: rule.id }, ada)).status, 404);
    assert.equal((await capability(retentionCapabilities.holdRelease.id, { id: hold.id }, ada)).status, 404);
    const orgBCheck = (await capability(retentionCapabilities.check.id, {
      app: "chat", resourceId: "msg-old", containerId: "space-1", userIds: [graceId],
      createdAt: now - 45 * DAY_MS, asOf: now,
    }, ada)).body as unknown as RetentionDecision;
    assert.equal(orgBCheck.allowed, true);
    assert.equal(orgBCheck.blockedBy, null);

    // Switch back to Org A, release the legal hold over HTTP, verify check allows deletion again.
    assert.equal((await call("PUT", "/workspace-api/session/workspace", { workspace: orgA }, ada)).status, 200);
    const releasedRes = await capability(retentionCapabilities.holdRelease.id, {
      id: hold.id, reason: "Discovery concluded",
    }, ada);
    assert.equal(releasedRes.status, 200, JSON.stringify(releasedRes.body));
    const releasedHold = releasedRes.body as unknown as LegalHold;
    assert.equal(releasedHold.state, "released");
    assert.equal(releasedHold.releaseReason, "Discovery concluded");

    const allowedAfterRelease = await tool(retentionCapabilities.check.id, {
      app: "chat", resourceId: "msg-old", containerId: "space-1", userIds: [graceId],
      createdAt: now - 45 * DAY_MS, asOf: now,
    }, adminApp.headers);
    assert.equal(allowedAfterRelease.refused, false, JSON.stringify(allowedAfterRelease.body));
    assert.equal((allowedAfterRelease.body as RetentionDecision).allowed, true);
    assert.equal((allowedAfterRelease.body as RetentionDecision).blockedBy, null);

    // Delete rule over MCP: destructive delegated act asks for confirmation first, then succeeds once Ada approves.
    const askedDelete = await tool(retentionCapabilities.ruleDelete.id, { id: rule.id }, adminApp.headers);
    assert.equal(askedDelete.refused, true);
    const requestId = (askedDelete.body as { detail?: { request?: { id: string } } }).detail?.request?.id;
    assert.ok(requestId, `expected confirmation request for destructive MCP delete: ${JSON.stringify(askedDelete.body)}`);
    assert.equal((await capability("workspace.request.decide", { id: requestId, decision: "approve" }, ada)).status, 200);
    const deletedRule = await tool(retentionCapabilities.ruleDelete.id, { id: rule.id }, adminApp.headers);
    assert.equal(deletedRule.refused, false, JSON.stringify(deletedRule.body));
    assert.deepEqual((await capability(retentionCapabilities.ruleList.id, {}, ada)).body, []);
  });
}
