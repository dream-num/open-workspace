import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { accountRoutes, type PasskeyCreation } from "@open-workspace/core/accounts";
import type {
  AlertEvaluationResult, AppAdoptionReport, MemberActivityReport, OrganizationTrendReport, SecurityAlert,
} from "@open-workspace/core/admin-reports";
import { SAML_SIGN_IN_FAILED_AUDIT } from "@open-workspace/core/sso";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { softwareAuthenticator } from "@open-workspace/identity-server/authenticator";
import { AUDIT_LOG, type AuditRecord, type AuditRepository } from "@open-workspace/server-core/audit";
import { nameFirstAdministrator } from "./first-administrator.ts";
import { installed } from "./modules.ts";
import { accountsServer, PAGE, type Headers } from "./testing.ts";

/*
 * BP16: Admin reporting (organization trend summary, app adoption, member/admin activity),
 * Audit & Investigation console search + OWASP CSV export, and Security Alerts (Alert Center),
 * verified over HTTP and MCP on both SQLite and PostgreSQL, with non-admin 403, personInPerson
 * enforcement on alert triage, and strict cross-organization isolation.
 */

type Engine = "sqlite" | "postgres";
const page: Headers = { origin: PAGE };
const madePassword = () => `${randomBytes(24).toString("base64url")}A1!`;

async function on(context: TestContext, engine: Engine) {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  if (pg) context.after(() => pg.stop());

  let auditRepo!: AuditRepository;
  const modules = installed.map((module) => module.manifest.id !== "admin" ? module : {
    ...module,
    async start(...args: Parameters<typeof module.start>) {
      auditRepo = args[1].find(AUDIT_LOG)!;
      return module.start(...args);
    },
  });

  const server = await accountsServer(context, {
    WORKSPACE_AUTH: "accounts", WORKSPACE_OIDC_ISSUER: "", WORKSPACE_OIDC_CLIENT_ID: "",
    WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50",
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

  // First administrator (Ada) in org A.
  const printed = await nameFirstAdministrator(server.config, "ada@example.com");
  const device = softwareAuthenticator("ES256", true);
  const options = await call("POST", accountRoutes.passkeyCreation, { token: tokenIn(printed), name: "Ada Lovelace" }, page);
  const made = await call("POST", accountRoutes.create, {
    token: tokenIn(printed), name: "Ada Lovelace", credential: device.create(options.body as PasskeyCreation, PAGE), passkeyName: "Ada Key",
  }, page);
  assert.equal(made.status, 200, JSON.stringify(made.body));
  const ada = sessionOf(made);
  const adaSession = (await call("GET", "/workspace-api/session", undefined, ada)).body as { principal: { user: { id: string }; workspace: { id: string } } };
  const adaId = adaSession.principal.user.id;
  const orgA = adaSession.principal.workspace.id;

  // Regular member (Grace) in org A.
  const invitedGrace = await capability("organization.invitation.create", { email: "grace@example.com", role: "member", link: true }, ada);
  assert.equal(invitedGrace.status, 200, JSON.stringify(invitedGrace.body));
  const createdGrace = await call("POST", accountRoutes.create, {
    token: tokenIn(invitedGrace.body.link as string), name: "Grace Hopper", password: madePassword(),
  }, page);
  assert.equal(createdGrace.status, 200, JSON.stringify(createdGrace.body));
  const grace = sessionOf(createdGrace);
  const graceId = ((await call("GET", "/workspace-api/session", undefined, grace)).body as { principal: { user: { id: string } } }).principal.user.id;

  // Populate org A to 10 active non-guest members so Part S.1 minimum group size (default 10) allows aggregate trends/apps.
  for (let i = 1; i <= 8; i++) {
    await server.person(`org-a-member-${i}`, "member", orgA);
  }

  // Keep org A invite-only so accounts created for org B stay strictly outside org A.
  assert.equal((await capability("organization.organization.update", { joinPolicy: "invitation" }, ada)).status, 200);

  // Second organization (org B) with its own owner (Bob) for cross-org isolation checks.
  const createdOrgB = await capability("organization.organization.create", { name: "Beta Corp" }, ada);
  assert.equal(createdOrgB.status, 200, JSON.stringify(createdOrgB.body));
  const orgB = (createdOrgB.body as { id: string }).id;
  const switchToB = await call("PUT", "/workspace-api/session/workspace", { workspace: orgB }, ada);
  assert.equal(switchToB.status, 200, JSON.stringify(switchToB.body));
  const invitedBob = await capability("organization.invitation.create", { email: "bob@beta.example", role: "owner", link: true }, ada);
  assert.equal(invitedBob.status, 200, JSON.stringify(invitedBob.body));
  const createdBob = await call("POST", accountRoutes.create, {
    token: tokenIn(invitedBob.body.link as string), name: "Bob Beta", password: madePassword(),
  }, page);
  assert.equal(createdBob.status, 200, JSON.stringify(createdBob.body));
  const bob = sessionOf(createdBob);
  const bobId = ((await call("GET", "/workspace-api/session", undefined, bob)).body as { principal: { user: { id: string } } }).principal.user.id;
  // Switch Ada back to org A.
  assert.equal((await call("PUT", "/workspace-api/session/workspace", { workspace: orgA }, ada)).status, 200);

  // Open MCP administration in org A and connect admin + member apps.
  const listed = (await capability("admin.setting.list", { scope: "organization" }, ada)).body as { key: string; own?: { version: number } }[];
  const mcpVersion = listed.find((entry) => entry.key === "workspace.mcpAdministration")?.own?.version ?? 0;
  assert.equal((await capability("admin.setting.change", { key: "workspace.mcpAdministration", value: true, expectedVersion: mcpVersion }, ada)).status, 200);
  const adminApp = await server.app("Reports Admin CLI", ada, "read write administer");
  const memberApp = await server.app("Reports Member CLI", grace, "read write");

  const tool = async (name: string, input: object, headers: Headers) => {
    const answer = await server.mcp("tools/call", { name: name.replaceAll(".", "_"), arguments: input }, headers);
    const result = answer.body?.result;
    if (!result) return { refused: true, body: answer.body as unknown };
    const text = (result.content as { text: string }[]).map((part) => part.text).join("");
    let body: unknown = text;
    try { body = JSON.parse(text); } catch { /* plain text refusal */ }
    return { refused: Boolean(result.isError), body: result.structuredContent ?? body };
  };

  return { server, call, capability, tool, auditRepo, ada, adaId, orgA, grace, graceId, bob, bobId, orgB, adminApp, memberApp };
}

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: reporting, app adoption, member/admin activity, investigation search and security alerts over HTTP and MCP`, async (context) => {
    const env = await on(context, engine);
    const { call, capability, tool, auditRepo, ada, adaId, orgA, grace, graceId, bob, bobId, orgB, adminApp, memberApp } = env;

    // 1. Generate real Drive activity by Ada and Grace in org A, and by Bob in org B.
    const folderA = await capability("drive.folder.create", { name: "Quarterly Reports" }, ada);
    assert.equal(folderA.status, 200);
    const uploadA = await call("POST", "/workspace-api/files", { kind: "upload", name: "Q4-Plan.txt", parentId: null, mediaType: "text/plain", size: 5 }, grace);
    assert.equal(uploadA.status, 201);
    const fileA = (uploadA.body as { id: string }).id;
    assert.equal((await call("PUT", `/workspace-api/files/${fileA}/bytes`, Buffer.from("hello"), { ...grace, "content-type": "application/octet-stream" })).status, 200);
    assert.equal((await call("GET", `/workspace-api/files/${fileA}/content`, undefined, grace)).status, 200);

    // Bob creates a folder in org B (must never appear in org A reports or alerts).
    const folderB = await capability("drive.folder.create", { name: "Beta Secret Folder" }, bob);
    assert.equal(folderB.status, 200);

    // Seed an OWASP formula-injection actor name and security-relevant audit records in org A.
    const now = Date.now();
    await auditRepo.add({
      id: randomUUID(), workspace: orgA, at: now - 30_000,
      actor: { id: "u-formula", name: "=HYPERLINK(\"http://evil.test\",\"Click\")", kind: "person" },
      channel: "http", capability: "drive.access.grant", outcome: "forbidden", requestId: "req-formula",
      operation: { resource: { workspace: orgA, type: "drive.file", id: fileA } },
    });
    for (let i = 0; i < 5; i++) {
      await auditRepo.add({
        id: randomUUID(), workspace: orgA, at: now - 25_000 + i * 500,
        actor: { id: "u-attacker", name: "Suspicious Login", kind: "person" },
        channel: "http", capability: "identity.password.verify", outcome: "forbidden", requestId: `req-bf-${i}`,
      });
    }
    await auditRepo.add({
      id: randomUUID(), workspace: orgA, at: now - 15_000,
      actor: { id: "system", name: "Workspace", kind: "system" },
      channel: "http", capability: SAML_SIGN_IN_FAILED_AUDIT, outcome: "forbidden", requestId: "req-saml-fail",
      operation: { resource: { workspace: orgA, type: "identity.ssoprovider", id: "idp-acme" } },
    });

    // 2. Non-admin (Grace) is refused (403) on every reporting & alert capability over HTTP and MCP.
    for (const cap of [
      ["admin.report.trends", { days: 7 }],
      ["admin.report.apps", { days: 30 }],
      ["admin.report.activity", { days: 30 }],
      ["admin.alert.list", {}],
      ["admin.alert.evaluate", { windowMinutes: 60 }],
    ] as const) {
      assert.equal((await capability(cap[0], cap[1], grace)).status, 403, `${cap[0]} must reject non-admin over HTTP`);
      const mcpRes = await tool(cap[0], cap[1], memberApp.headers);
      assert.equal(mcpRes.refused, true, `${cap[0]} must reject non-admin over MCP`);
    }

    // 3. Organization trend summary over HTTP and MCP.
    const trendsHttp = await capability("admin.report.trends", { days: 7 }, ada);
    assert.equal(trendsHttp.status, 200, JSON.stringify(trendsHttp.body));
    const trends = trendsHttp.body as OrganizationTrendReport;
    assert.equal(trends.workspace, orgA);
    assert.equal(trends.days, 7);
    assert.ok(trends.totals);
    assert.ok(trends.totals.totalEvents >= 8);
    assert.ok(trends.totals.filesCreated >= 1);
    assert.ok(trends.totals.filesDownloaded >= 1);
    assert.ok(trends.totals.failedSignIns >= 6);

    const trendsMcp = await tool("admin.report.trends", { days: 7 }, adminApp.headers);
    assert.equal(trendsMcp.refused, false, JSON.stringify(trendsMcp.body));
    assert.equal((trendsMcp.body as OrganizationTrendReport).workspace, orgA);

    // 4. Organization-level app adoption over HTTP and MCP.
    const appsHttp = await capability("admin.report.apps", { days: 30 }, ada);
    assert.equal(appsHttp.status, 200);
    const appsReport = appsHttp.body as AppAdoptionReport;
    assert.equal(appsReport.workspace, orgA);
    assert.ok(appsReport.totalMembers >= 2);
    assert.ok(appsReport.apps);
    const driveAdoption = appsReport.apps.find((row) => row.app === "drive")!;
    assert.ok(driveAdoption.activeUsers >= 2);
    assert.ok(driveAdoption.totalActions >= 2);
    const appsMcp = await tool("admin.report.apps", { days: 30 }, adminApp.headers);
    assert.equal(appsMcp.refused, false);
    assert.equal((appsMcp.body as AppAdoptionReport).workspace, orgA);

    // Org B (only 1 member) is strictly suppressed at the top level under Part S.1.
    const orgBTrends = (await capability("admin.report.trends", { days: 7 }, bob)).body as OrganizationTrendReport;
    assert.equal(orgBTrends.suppressed, true);
    assert.equal(orgBTrends.totals, undefined);

    // 5. Member/admin activity report + role filters + OWASP CSV escaping over HTTP and MCP.
    const adminsActivity = (await capability("admin.report.activity", { days: 30, role: "admins" }, ada)).body as MemberActivityReport;
    assert.ok(adminsActivity.rows.some((r) => r.actorId === adaId));
    assert.ok(!adminsActivity.rows.some((r) => r.actorId === graceId));

    const membersCsv = (await capability("admin.report.activity", { days: 30, role: "members", format: "csv" }, ada)).body as MemberActivityReport;
    assert.ok(membersCsv.rows.some((r) => r.actorId === graceId));
    assert.ok(!membersCsv.rows.some((r) => r.actorId === adaId));
    assert.ok(membersCsv.csv);
    assert.ok(membersCsv.csv.includes("'=HYPERLINK("), "activity CSV must neutralize leading '=' with apostrophe");
    assert.ok(!membersCsv.csv.includes("Bob Beta"), "cross-org actor must never leak into org A report");

    const activityMcp = await tool("admin.report.activity", { days: 30, role: "admins" }, adminApp.headers);
    assert.equal(activityMcp.refused, false);
    assert.ok((activityMcp.body as MemberActivityReport).rows.some((r) => r.actorId === adaId));

    // 6. Audit investigation free-text query + OWASP CSV export.
    const auditSearch = await capability("admin.audit.list", { query: "idp-acme" }, ada);
    assert.equal(auditSearch.status, 200);
    const foundAudit = auditSearch.body as AuditRecord[];
    assert.equal(foundAudit.length, 1);
    assert.equal(foundAudit[0].capability, SAML_SIGN_IN_FAILED_AUDIT);

    const auditCsvExport = await capability("admin.audit.export", { format: "csv", query: "HYPERLINK" }, ada);
    assert.equal(auditCsvExport.status, 200);
    assert.ok((auditCsvExport.body as { content: string }).content.includes("'=HYPERLINK("));

    // 7. Security alerts: automatic durable event subscriber + evaluate + list/get over HTTP and MCP.
    // Promote Grace to admin to trigger durable subscriber `organization.member.changed` -> `admin_privilege_granted`.
    const promote = await capability("organization.member.update", { userId: graceId, role: "admin" }, ada);
    assert.equal(promote.status, 200, JSON.stringify(promote.body));
    // Demote Grace back to member after verifying later? Wait: let's keep Grace as member for non-admin check or promote after!
    // Wait until the worker dispatches the durable event subscriber (up to 5 seconds).
    const waitForAlert = async (kind: string) => {
      const deadline = Date.now() + 8_000;
      while (Date.now() < deadline) {
        const res = await capability("admin.alert.list", { kind }, ada);
        if (res.status === 200 && (res.body as SecurityAlert[]).length > 0) return (res.body as SecurityAlert[])[0];
        await new Promise((resolve) => setTimeout(resolve, 60));
      }
      throw new Error(`Timed out waiting for durable subscriber alert ${kind}`);
    };
    const privAlert = await waitForAlert("admin_privilege_granted");
    assert.equal(privAlert.workspace, orgA);
    assert.equal(privAlert.resourceId, graceId);

    // Demote Grace back to member (should NOT raise an alert because wants() filters out non-admin roles).
    assert.equal((await capability("organization.member.update", { userId: graceId, role: "member" }, ada)).status, 200);

    // Evaluate audit-log rules over HTTP and verify brute_force_signin, saml_sso_failure, untrusted_domain_sharing_refused.
    const evaluated = await capability("admin.alert.evaluate", { windowMinutes: 60 }, ada);
    assert.equal(evaluated.status, 200, JSON.stringify(evaluated.body));
    const evalBody = evaluated.body as AlertEvaluationResult;
    const evalKinds = new Set(evalBody.raised.map((a) => a.kind));
    assert.ok(evalKinds.has("brute_force_signin"));
    assert.ok(evalKinds.has("saml_sso_failure"));
    assert.ok(evalKinds.has("untrusted_domain_sharing_refused"));

    // Read alerts over MCP as adminApp.
    const alertsMcp = await tool("admin.alert.list", { status: "open" }, adminApp.headers);
    assert.equal(alertsMcp.refused, false, JSON.stringify(alertsMcp.body));
    const openAlerts = alertsMcp.body as SecurityAlert[];
    assert.ok(openAlerts.length >= 4);
    const bruteForce = openAlerts.find((a) => a.kind === "brute_force_signin")!;
    const alertGetMcp = await tool("admin.alert.get", { id: bruteForce.id }, adminApp.headers);
    assert.equal(alertGetMcp.refused, false);
    assert.equal((alertGetMcp.body as SecurityAlert).id, bruteForce.id);

    // Cross-org isolation: Bob (owner of org B) sees 0 org-A alerts and gets 404 on get/update.
    const bobAlerts = await capability("admin.alert.list", {}, bob);
    assert.equal(bobAlerts.status, 200);
    assert.equal((bobAlerts.body as SecurityAlert[]).length, 0);
    assert.equal((await capability("admin.alert.get", { id: bruteForce.id }, bob)).status, 404);
    assert.equal((await capability("admin.alert.update", { id: bruteForce.id, status: "dismissed" }, bob)).status, 404);

    // Alert triage requires personInPerson: delegated MCP adminApp is REFUSED!
    const delegatedTriage = await tool("admin.alert.update", { id: bruteForce.id, status: "dismissed" }, adminApp.headers);
    assert.equal(delegatedTriage.refused, true, "delegated MCP app must not dismiss security alerts");

    // Non-admin Grace is refused (403) on triage.
    assert.equal((await capability("admin.alert.update", { id: bruteForce.id, status: "acknowledged" }, grace)).status, 403);

    // Assigning a cross-org member (Bob) or unknown user id returns 400 invalid_input.
    const crossOrgAssignee = await capability("admin.alert.update", { id: bruteForce.id, status: "acknowledged", assignee: bobId }, ada);
    assert.equal(crossOrgAssignee.status, 400, JSON.stringify(crossOrgAssignee.body));
    assert.equal((crossOrgAssignee.body as { code: string }).code, "invalid_input");
    const unknownAssignee = await capability("admin.alert.update", { id: bruteForce.id, status: "acknowledged", assignee: "unknown-user-id" }, ada);
    assert.equal(unknownAssignee.status, 400, JSON.stringify(unknownAssignee.body));
    assert.equal((unknownAssignee.body as { code: string }).code, "invalid_input");

    // In-person admin (Ada) triages alert -> audited and event published!
    const acked = await capability("admin.alert.update", {
      id: bruteForce.id, status: "acknowledged", assignee: adaId, resolutionNote: "Reviewing failed logins.",
    }, ada);
    assert.equal(acked.status, 200, JSON.stringify(acked.body));
    assert.equal((acked.body as SecurityAlert).status, "acknowledged");
    assert.equal((acked.body as SecurityAlert).assignee, adaId);

    const resolved = await capability("admin.alert.update", {
      id: bruteForce.id, status: "resolved", assignee: "", resolutionNote: "Confirmed test traffic.",
    }, ada);
    assert.equal(resolved.status, 200);
    assert.equal((resolved.body as SecurityAlert).status, "resolved");
    assert.equal((resolved.body as SecurityAlert).assignee, undefined);

    // Verify audit log recorded both the 2 succeeded triages and the refused attempt(s) linked to the alert resource id.
    const triageAudit = (await capability("admin.audit.list", { capability: "admin.alert.update", resource: bruteForce.id }, ada)).body as AuditRecord[];
    assert.equal(triageAudit.filter((entry) => entry.outcome === "done").length, 2);
    assert.ok(triageAudit.some((entry) => entry.outcome === "forbidden"));

    // Verify Bob's org-B trend report (once org B meets Part S.1 minimum group size 10) has 0 leakage from org A.
    for (let i = 1; i <= 9; i++) {
      await env.server.person(`org-b-member-${i}`, "member", orgB);
    }
    const bobTrends = (await capability("admin.report.trends", { days: 7 }, bob)).body as OrganizationTrendReport;
    assert.equal(bobTrends.workspace, orgB);
    assert.ok(bobTrends.totals);
    assert.equal(bobTrends.totals.failedSignIns, 0);
  });
}
