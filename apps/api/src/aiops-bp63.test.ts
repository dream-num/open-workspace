import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { adminRoleCapabilities, prebuiltAdminRoleIds } from "@open-workspace/core/admin-roles";
import {
  aiopsCapabilities,
  aiopsEvents,
  EMERGENCY_STOP_ROUTE,
  opsRunbookSkills,
  type CorrelateSignalsResult,
  type EmergencyStopState,
  type Incident,
  type IncidentDiagnosisResult,
  type IncidentRemediationResult,
  type PatrolRun,
  type RunbookEffectivenessStat,
  type SettingExplanation,
} from "@open-workspace/core/aiops";
import { departmentCapabilities } from "@open-workspace/core/departments";
import { ADMIN_CONTEXT_PROVIDER, CONTEXT_PROTOCOL } from "@open-workspace/core/surface";
import { copilotScenario } from "./copilot-testing.ts";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * Part O AIOps (BP63) dual-DB (SQLite + PostgreSQL) acceptance tests across HTTP and MCP:
 * 1. Correlated incidents (expiring mail cert + rising bounces + changed DNS/DKIM -> 1 incident),
 *    strict privilege-based routing via `ADMIN_PRIVILEGES.whoCan` (unrelated admins get no notice
 *    and 403), `ops-mail-delivery` read-only diagnosis + human-confirmed remediation + post-action
 *    verification + runbook effectiveness stats & revision proposal, 3 outbox events, and MCP parity.
 * 2. Rich Admin Context (`ContextEnvelope` with `adminContext`) & `admin.context.explainSetting`
 *    returning exact source layer, lock layer, lock reason, and layer precedence trace.
 * 3. Org-wide Emergency Stop (Super admin & Security allowed, audited; Services / Audit reader /
 *    regular member / non-administer delegated app refused 403; pauses proactive agent wakes and
 *    automatic AIOps patrol & remediation while active; resumes immediately once lifted).
 * 4. Daily patrol with linear disk-full ETA prediction ("Disk full in about N days at this rate")
 *    routed strictly to storage privilege holders, plus all 10 `ops-*` runbook skills exposed to
 *    administrators and hidden from non-administrators.
 */

const MODULES = "files,drive,office,admin,organization,authorization,localization,notifications,mail,models,modelsfixture,copilot";

async function setupServer(context: TestContext, db: Record<string, string>) {
  const server = await accountsServer(context, {
    ...db,
    WORKSPACE_TESTING: "1",
    WORKSPACE_MODULES: MODULES,
  });
  const { capability, database, mcp, call } = server;
  await database.accounts.addAdministrator("ada@example.com", Date.now());
  const ada = await server.person("ada", "owner");
  await database.accounts.claimAdministrator("ada@example.com", "ada");

  const ok = async <T = Record<string, unknown>>(id: string, input: object, who: Headers): Promise<T> => {
    const answer = await capability(id, input, who);
    assert.equal(answer.status, 200, `${id} failed (${answer.status}): ${JSON.stringify(answer.body)}`);
    return answer.body as T;
  };

  const mcpTool = async <T = Record<string, unknown>>(name: string, args: object, headers: Headers) => {
    const response = await mcp("tools/call", { name, arguments: args }, headers);
    assert.equal(response.status, 200, `MCP ${name}: ${JSON.stringify(response.body)}`);
    const result = response.body.result as { isError?: boolean; structuredContent?: unknown; content?: { text: string }[] };
    let value: unknown = result.structuredContent;
    if (value === undefined && result.content?.[0]?.text) {
      try { value = JSON.parse(result.content[0].text); } catch { value = result.content[0].text; }
    }
    return { value: value as T, isError: Boolean(result.isError) };
  };

  return { ...server, ada, ok, mcpTool, call };
}

copilotScenario(
  "Part O.2/O.4/O.6: mail cert expiry + bounces + DNS change correlate into 1 incident routed strictly to mail privilege holders, diagnose/remediate/verify, flag failing runbook for revision, emit 3 outbox events, and work over MCP",
  async (context, db) => {
    const { ada, person, ok, capability, mcp, mcpTool, database } = await setupServer(context, db);
    const mailAdmin = await person("mailadmin", "member");
    const secAdmin = await person("secadmin", "member");
    const otherAdmin = await person("otheradmin", "member");
    const member = await person("member1", "member");

    // Create custom role holding ONLY mail.policy.manage for mailAdmin.
    const mailRole = await ok<{ id: string }>(adminRoleCapabilities.create.id, {
      name: "Mail Deliverability Admin",
      description: "Manages mail deliverability and transport policies",
      privileges: ["mail.policy.manage"],
    }, ada);
    await ok(adminRoleCapabilities.assignmentAssign.id, {
      roleId: mailRole.id,
      principalKind: "user",
      principalId: "mailadmin",
      scopeKind: "organization",
    }, ada);

    // Assign prebuilt Security role to secAdmin (has admin.security.manage & admin.incidents.manage, NOT mail.policy.manage).
    await ok(adminRoleCapabilities.assignmentAssign.id, {
      roleId: prebuiltAdminRoleIds[4], // prebuilt:security
      principalKind: "user",
      principalId: "secadmin",
      scopeKind: "organization",
    }, ada);

    // Assign unrelated custom role holding ONLY groups.manage to otherAdmin.
    const groupsOnlyRole = await ok<{ id: string }>(adminRoleCapabilities.create.id, {
      name: "Groups Only Admin",
      description: "Manages groups only",
      privileges: ["organization.groups.manage"],
    }, ada);
    await ok(adminRoleCapabilities.assignmentAssign.id, {
      roleId: groupsOnlyRole.id,
      principalKind: "user",
      principalId: "otheradmin",
      scopeKind: "organization",
    }, ada);

    // 1. Ingest 3 related mail signals within the 30-minute correlation window.
    const t0 = Date.now();
    const first = await ok<CorrelateSignalsResult>(aiopsCapabilities.incidentCorrelate.id, {
      signals: [{
        kind: "mail.tls_expiring",
        title: "Mail TLS certificate expires in 5 days",
        summary: "SMTP STARTTLS certificate expires soon.",
        severity: "p1",
        occurredAt: t0,
        source: "cert_monitor",
      }],
    }, ada);
    assert.equal(first.created, true);
    assert.equal(first.incident.component, "mail.delivery");
    assert.equal(first.incident.runbookSkill, "ops-mail-delivery");
    assert.equal(first.incident.requiredPrivilege, "mail.policy.manage");
    assert.equal(first.incident.evidence.length, 1);

    const second = await ok<CorrelateSignalsResult>(aiopsCapabilities.incidentCorrelate.id, {
      signals: [{
        kind: "mail.bounce_spike",
        title: "Outbound mail bounce rate jumped to 18%",
        summary: "Hard bounces spiked across external recipients.",
        severity: "p0",
        occurredAt: t0 + 5 * 60_000,
        source: "mail_gateway",
      }],
    }, ada);
    assert.equal(second.created, false, "second signal within window must correlate into existing incident");
    assert.equal(second.incident.id, first.incident.id);
    assert.equal(second.incident.severity, "p0", "severity escalates to p0");
    assert.equal(second.incident.evidence.length, 2);

    const third = await ok<CorrelateSignalsResult>(aiopsCapabilities.incidentCorrelate.id, {
      signals: [{
        kind: "mail.dns_dkim_changed",
        title: "DKIM TXT record changed on primary domain",
        summary: "DNS TXT lookup no longer matches configured DKIM public key.",
        severity: "p1",
        occurredAt: t0 + 12 * 60_000,
        source: "dns_checker",
      }],
    }, ada);
    assert.equal(third.created, false, "third signal within window must merge into the same single incident");
    assert.equal(third.incident.id, first.incident.id);
    assert.equal(third.incident.evidence.length, 3);

    // 2. Strict privilege-based routing (O.6): ONLY mail privilege holders (ada & mailadmin), NEVER unrelated admins!
    assert.ok(first.routedUserIds.includes("mailadmin"), `mailadmin must be routed: ${JSON.stringify(first.routedUserIds)}`);
    assert.ok(!first.routedUserIds.includes("secadmin"), `secadmin must NOT receive mail incident: ${JSON.stringify(first.routedUserIds)}`);
    assert.ok(!first.routedUserIds.includes("otheradmin"), `otheradmin must NOT receive mail incident: ${JSON.stringify(first.routedUserIds)}`);
    assert.ok(!first.routedUserIds.includes("member1"), "regular member must NOT be routed");

    // Verify notification delivery went ONLY to routed holders.
    const mailAdminNotices = await ok<{ notifications: { app: string; title: string; resource?: { type: string; id: string } }[] }>("notifications.notification.list", { limit: 20 }, mailAdmin);
    assert.ok(
      mailAdminNotices.notifications.some((n) => n.app === "admin" && n.resource?.id === first.incident.id),
      `mailadmin must receive notification for mail incident: ${JSON.stringify(mailAdminNotices.notifications)}`,
    );
    const otherAdminNotices = await ok<{ notifications: { app: string; resource?: { type: string; id: string } }[] }>("notifications.notification.list", { limit: 20 }, otherAdmin);
    assert.equal(
      otherAdminNotices.notifications.filter((n) => n.resource?.id === first.incident.id).length,
      0,
      "unrelated admin must receive ZERO notifications for mail incident",
    );

    // Verify access isolation on incident list / get.
    const mailAdminList = await ok<Incident[]>(aiopsCapabilities.incidentList.id, {}, mailAdmin);
    assert.equal(mailAdminList.length, 1);
    assert.equal(mailAdminList[0].id, first.incident.id);

    const secAdminList = await ok<Incident[]>(aiopsCapabilities.incidentList.id, {}, secAdmin);
    assert.equal(secAdminList.length, 0, "Security admin without mail privilege must not see mail incident");
    const secAdminGet = await capability(aiopsCapabilities.incidentGet.id, { id: first.incident.id }, secAdmin);
    assert.equal(secAdminGet.status, 403, "Security admin without mail privilege gets 403 on mail incident");

    const otherAdminGet = await capability(aiopsCapabilities.incidentGet.id, { id: first.incident.id }, otherAdmin);
    assert.equal(otherAdminGet.status, 403);
    const memberList = await capability(aiopsCapabilities.incidentList.id, {}, member);
    assert.equal(memberList.status, 403);

    // 3. Acknowledge, assign, and run read-only diagnosis as mailAdmin.
    const acked = await ok<Incident>(aiopsCapabilities.incidentAcknowledge.id, { id: first.incident.id, note: "Investigating mail transport" }, mailAdmin);
    assert.equal(acked.state, "investigating");

    const diagnosis = await ok<IncidentDiagnosisResult>(aiopsCapabilities.incidentDiagnose.id, { id: first.incident.id }, mailAdmin);
    assert.equal(diagnosis.runbookSkill, "ops-mail-delivery");
    assert.equal(diagnosis.requiredPrivilege, "mail.policy.manage");
    assert.ok(diagnosis.readOnlyChecks.length >= 2, "must execute read-only checks");
    assert.ok(diagnosis.likelyCauses.length >= 1, "must list likely causes");
    assert.ok(diagnosis.proposedPlan.length >= 1, "must propose human-confirmed remediation steps");
    assert.ok(diagnosis.proposedPlan.every((step) => step.requiresConfirmation === true && Boolean(step.effectPreview) && Boolean(step.verifyCheck)));

    const stepId = diagnosis.proposedPlan[0].stepId;

    // 4. Remediation MUST refuse without explicit human confirmation.
    const unconfirmed = await capability(aiopsCapabilities.incidentRemediate.id, {
      id: first.incident.id,
      stepId,
      confirmed: false,
    }, mailAdmin);
    assert.equal(unconfirmed.status, 412, "unconfirmed remediation must fail precondition (412)");

    // Confirmed remediation executes, verifies recovery, and records stats.
    const remediated = await ok<IncidentRemediationResult>(aiopsCapabilities.incidentRemediate.id, {
      id: first.incident.id,
      stepId,
      confirmed: true,
      verificationOutcome: "pass",
    }, mailAdmin);
    assert.equal(remediated.verified, true);
    assert.equal(remediated.incident.state, "mitigated");
    assert.equal(remediated.runbookStats.attempts, 1);
    assert.equal(remediated.runbookStats.successes, 1);
    assert.equal(remediated.runbookStats.failures, 0);
    assert.equal(remediated.revisionProposed, false);

    // Repeated failed verifications flag the runbook skill for revision (Part O.4).
    await ok<IncidentRemediationResult>(aiopsCapabilities.incidentRemediate.id, {
      id: first.incident.id,
      stepId,
      confirmed: true,
      verificationOutcome: "fail",
    }, mailAdmin);
    const secondFail = await ok<IncidentRemediationResult>(aiopsCapabilities.incidentRemediate.id, {
      id: first.incident.id,
      stepId,
      confirmed: true,
      verificationOutcome: "fail",
    }, mailAdmin);
    assert.equal(secondFail.verified, false);
    assert.equal(secondFail.runbookStats.attempts, 3);
    assert.equal(secondFail.runbookStats.failures, 2);
    assert.equal(secondFail.revisionProposed, true, "runbook must be flagged for revision after repeated failures");
    assert.ok(secondFail.runbookStats.revisionProposedAt, "revisionProposedAt timestamp must be persisted");

    // 5. Resolve incident.
    const resolved = await ok<Incident>(aiopsCapabilities.incidentResolve.id, {
      id: first.incident.id,
      summary: "Renewed mail TLS certificate and restored DKIM TXT record.",
    }, mailAdmin);
    assert.equal(resolved.state, "resolved");
    assert.equal(resolved.resolvedBy, "mailadmin");
    assert.ok(resolved.resolvedAt);

    const fetched = await ok<{ incident: Incident; runbookStats?: RunbookEffectivenessStat }>(
      aiopsCapabilities.incidentGet.id,
      { id: first.incident.id },
      mailAdmin,
    );
    assert.equal(fetched.incident.state, "resolved");
    assert.equal(fetched.runbookStats?.failures, 2);
    assert.ok(fetched.runbookStats?.revisionProposedAt);

    // 6. Verify all 3 exact outbox events were published inside atomically(...).
    const outboxEvents = await database.work.outbox.list({ workspace: "default", limit: 100 });
    const emittedTypes = new Set(outboxEvents.map((event) => event.type));
    assert.ok(emittedTypes.has(aiopsEvents.opened.type), `missing ${aiopsEvents.opened.type}`);
    assert.ok(emittedTypes.has(aiopsEvents.changed.type), `missing ${aiopsEvents.changed.type}`);
    assert.ok(emittedTypes.has(aiopsEvents.resolved.type), `missing ${aiopsEvents.resolved.type}`);

    // 7. MCP parity: hidden for non-admin by default, and usable over MCP when workspace.mcpAdministration is on.
    const nonAdminMcpTools = ((await mcp("tools/list", {}, member)).body.result as { tools: { name: string }[] }).tools.map((t) => t.name);
    assert.ok(!nonAdminMcpTools.includes("admin_incident_list"), "admin_incident_list must not leak into non-admin MCP");
    assert.ok(!nonAdminMcpTools.includes("admin_emergencystop_activate"), "admin_emergencystop_activate must not leak into non-admin MCP");

    await ok("admin.setting.change", { key: "workspace.mcpAdministration", value: true, expectedVersion: 0 }, ada);
    const mcpListed = await mcpTool<Incident[]>("admin_incident_list", { state: "resolved" }, ada);
    assert.equal(mcpListed.isError, false);
    assert.ok(mcpListed.value.some((inc) => inc.id === first.incident.id), "MCP admin_incident_list returns resolved incident");
  },
);

copilotScenario(
  "Part O.5: admin.context.explainSetting returns exact source layer & lock, and copilot.context.resolve preserves rich Admin ContextEnvelope",
  async (context, db) => {
    const { ada, ok } = await setupServer(context, db);

    // Create a department and lock a setting at the organization layer.
    const dept = await ok<{ id: string }>(departmentCapabilities.create.id, { name: "Engineering" }, ada);
    await ok("admin.setting.change", {
      key: "files.maxUploadMegabytes",
      value: 25,
      lock: "Bandwidth ceiling set by IT security",
      expectedVersion: 0,
    }, ada);

    // Ask "why does this setting not apply?" from the department scope.
    const explanation = await ok<SettingExplanation>(aiopsCapabilities.explainSetting.id, {
      key: "files.maxUploadMegabytes",
      scope: "department",
      departmentId: dept.id,
    }, ada);
    assert.equal(explanation.key, "files.maxUploadMegabytes");
    assert.equal(explanation.effectiveValue, 25);
    assert.equal(explanation.effectiveSource, "organization");
    assert.equal(explanation.locked, true);
    assert.equal(explanation.lockLayer, "organization");
    assert.equal(explanation.lockReason, "Bandwidth ceiling set by IT security");
    assert.ok(explanation.layers.some((layer) => layer.layer === "organization" && layer.active && layer.lock === "Bandwidth ceiling set by IT security"));
    assert.match(explanation.reason, /locked/i);

    // Verify Copilot's context resolver preserves the full structured AdminSurfaceContext.
    const resolved = await ok<{
      sight: string;
      providerId: string;
      adminContext?: {
        app: string;
        page: string;
        selectedSettingKey?: string;
        settingSource?: string;
        settingLocked?: boolean;
        selectedDepartmentId?: string;
      };
    }>("copilot.context.resolve", {
      context: {
        schemaVersion: CONTEXT_PROTOCOL,
        contextId: "ctx-admin-setting-1",
        workspaceId: "default",
        capturedAt: Date.now(),
        moduleId: "admin",
        surfaceId: "#/admin/files",
        providerId: ADMIN_CONTEXT_PROVIDER,
        resources: [],
        adminContext: {
          app: "admin",
          page: "files",
          selectedSettingKey: "files.maxUploadMegabytes",
          settingSource: "organization",
          settingLocked: true,
          selectedDepartmentId: dept.id,
        },
      },
    }, ada);
    assert.equal(resolved.sight, "content");
    assert.equal(resolved.providerId, ADMIN_CONTEXT_PROVIDER);
    assert.equal(resolved.adminContext?.selectedSettingKey, "files.maxUploadMegabytes");
    assert.equal(resolved.adminContext?.settingSource, "organization");
    assert.equal(resolved.adminContext?.settingLocked, true);
    assert.equal(resolved.adminContext?.selectedDepartmentId, dept.id);
  },
);

copilotScenario(
  "Part O.6: Org-wide Emergency Stop restricts control to Super admin & Security, records audit, pauses proactive wakes & AIOps actions, and resumes when lifted",
  async (context, db) => {
    const { ada, person, app, ok, capability, call } = await setupServer(context, db);
    const secAdmin = await person("secadmin", "member");
    const svcAdmin = await person("svcadmin", "member");
    const auditReader = await person("auditreader", "member");
    const member = await person("member1", "member");

    await ok(adminRoleCapabilities.assignmentAssign.id, {
      roleId: prebuiltAdminRoleIds[4], // prebuilt:security
      principalKind: "user",
      principalId: "secadmin",
      scopeKind: "organization",
    }, ada);
    await ok(adminRoleCapabilities.assignmentAssign.id, {
      roleId: prebuiltAdminRoleIds[5], // prebuilt:services
      principalKind: "user",
      principalId: "svcadmin",
      scopeKind: "organization",
    }, ada);
    await ok(adminRoleCapabilities.assignmentAssign.id, {
      roleId: prebuiltAdminRoleIds[6], // prebuilt:audit_reader
      principalKind: "user",
      principalId: "auditreader",
      scopeKind: "organization",
    }, ada);

    // Delegated OAuth app for Super admin WITHOUT `administer` scope must be refused 403.
    const delegatedNoAdmin = await app("Non-admin CLI", ada, "read write");

    // Unauthorized roles must get 403.
    for (const [label, who] of [
      ["Services role", svcAdmin],
      ["Audit reader role", auditReader],
      ["Regular member", member],
      ["Delegated app without administer", delegatedNoAdmin.headers],
    ] as const) {
      const res = await capability(aiopsCapabilities.emergencyStopActivate.id, { reason: "Unauthorized attempt" }, who);
      assert.equal(res.status, 403, `${label} must receive 403 on emergency stop activate, got ${res.status}`);
    }

    // Create an open incident so we can test remediation blocking while Emergency Stop is active.
    const corr = await ok<CorrelateSignalsResult>(aiopsCapabilities.incidentCorrelate.id, {
      signals: [{ kind: "queue.backlog_high", title: "Worker queue depth spiked", severity: "p1" }],
    }, ada);
    const diag = await ok<IncidentDiagnosisResult>(aiopsCapabilities.incidentDiagnose.id, { id: corr.incident.id }, ada);

    // Security admin activates Emergency Stop.
    const activated = await ok<EmergencyStopState>(aiopsCapabilities.emergencyStopActivate.id, {
      reason: "Suspicious automated behavior under investigation",
    }, secAdmin);
    assert.equal(activated.active, true);
    assert.equal(activated.activatedBy, "secadmin");
    assert.equal(activated.reason, "Suspicious automated behavior under investigation");

    // Workspace shell route exposes active banner state to all signed-in members.
    const bannerForMember = await call("GET", EMERGENCY_STOP_ROUTE, undefined, member);
    assert.equal(bannerForMember.status, 200);
    assert.equal(bannerForMember.body.active, true);
    assert.equal(bannerForMember.body.reason, "Suspicious automated behavior under investigation");

    // Initialize member's Workspace Agent before checking proactive wake status.
    await ok("copilot.agent.get", {}, member);

    // While active: proactive agent wakes pause immediately.
    const agentStatus = await ok<{ state: string; reason?: string }>("copilot.agent.status", {}, member);
    assert.equal(agentStatus.state, "stopped");
    assert.match(agentStatus.reason ?? "", /emergency stop/i);

    const wakeRefused = await capability("copilot.agent.wake", {}, member);
    assert.equal(wakeRefused.status, 409, `copilot.agent.wake must be refused 409 while Emergency Stop active, got ${wakeRefused.status}`);

    // While active: daily patrol skips and remediation is blocked (409).
    const pausedPatrol = await ok<PatrolRun>(aiopsCapabilities.patrolRun.id, {}, ada);
    assert.equal(pausedPatrol.status, "paused_emergency_stop");
    assert.equal(pausedPatrol.incidentsOpened, 0);

    const blockedRemediation = await capability(aiopsCapabilities.incidentRemediate.id, {
      id: corr.incident.id,
      stepId: diag.proposedPlan[0].stepId,
      confirmed: true,
    }, ada);
    assert.equal(blockedRemediation.status, 409, "remediation must be refused 409 while Emergency Stop is active");

    // Services role still cannot lift Emergency Stop.
    const svcLift = await capability(aiopsCapabilities.emergencyStopLift.id, {}, svcAdmin);
    assert.equal(svcLift.status, 403);

    // Super admin lifts Emergency Stop.
    const lifted = await ok<EmergencyStopState>(aiopsCapabilities.emergencyStopLift.id, { note: "All clear" }, ada);
    assert.equal(lifted.active, false);
    assert.equal(lifted.liftedBy, "ada");

    const bannerAfterLift = await call("GET", EMERGENCY_STOP_ROUTE, undefined, member);
    assert.equal(bannerAfterLift.status, 200);
    assert.equal(bannerAfterLift.body.active, false);

    // Patrol and remediation resume immediately once lifted.
    const resumedPatrol = await ok<PatrolRun>(aiopsCapabilities.patrolRun.id, {}, ada);
    assert.notEqual(resumedPatrol.status, "paused_emergency_stop");

    const resumedRemediate = await ok<IncidentRemediationResult>(aiopsCapabilities.incidentRemediate.id, {
      id: corr.incident.id,
      stepId: diag.proposedPlan[0].stepId,
      confirmed: true,
    }, ada);
    assert.equal(resumedRemediate.verified, true);

    // Agent status is no longer blocked by Emergency Stop.
    const agentStatusAfter = await ok<{ state: string; reason?: string }>("copilot.agent.status", {}, member);
    assert.doesNotMatch(agentStatusAfter.reason ?? "", /emergency stop/i);

    // Both activate and lift are recorded in the audit log.
    const auditEntries = await ok<{ capability: string; actor: { id: string }; operation?: { ruleExecution?: { ruleId?: string; action?: string } } }[]>(
      "admin.audit.list",
      { ruleId: "emergency_stop", limit: 20 },
      ada,
    );
    assert.ok(
      auditEntries.some((entry) => entry.capability === aiopsCapabilities.emergencyStopActivate.id && entry.actor.id === "secadmin"),
      "Emergency Stop activation by secadmin must be audited",
    );
    assert.ok(
      auditEntries.some((entry) => entry.capability === aiopsCapabilities.emergencyStopLift.id && entry.actor.id === "ada"),
      "Emergency Stop lift by ada must be audited",
    );
  },
);

copilotScenario(
  "Part O.3/O.4: Daily patrol predicts disk-full date routed to storage holders, and all 10 ops-* runbook skills are exposed to admins only",
  async (context, db) => {
    const { ada, person, ok } = await setupServer(context, db);
    const storageAdmin = await person("storageadmin", "member");
    const groupsAdmin = await person("groupsadmin", "member");
    const member = await person("member1", "member");

    const storageRole = await ok<{ id: string }>(adminRoleCapabilities.create.id, {
      name: "Storage Admin",
      description: "Manages disk and storage quotas",
      privileges: ["admin.storage.manage"],
    }, ada);
    await ok(adminRoleCapabilities.assignmentAssign.id, {
      roleId: storageRole.id,
      principalKind: "user",
      principalId: "storageadmin",
      scopeKind: "organization",
    }, ada);
    await ok(adminRoleCapabilities.assignmentAssign.id, {
      roleId: prebuiltAdminRoleIds[2], // prebuilt:groups
      principalKind: "user",
      principalId: "groupsadmin",
      scopeKind: "organization",
    }, ada);

    // Run daily patrol with linear disk growth samples (50% -> 60% -> 70% over 4 days => ~6 days remaining).
    const day = 24 * 60 * 60 * 1000;
    const now = Date.now();
    const patrol = await ok<PatrolRun>(aiopsCapabilities.patrolRun.id, {
      diskSamples: [
        { at: now - 4 * day, usedBytes: 500_000_000, totalBytes: 1_000_000_000 },
        { at: now - 2 * day, usedBytes: 600_000_000, totalBytes: 1_000_000_000 },
        { at: now, usedBytes: 700_000_000, totalBytes: 1_000_000_000 },
      ],
    }, ada);

    assert.equal(patrol.status, "incidents_opened");
    assert.ok(patrol.incidentsOpened >= 1);
    const diskPred = patrol.predictions.find((p) => p.kind === "disk_full");
    assert.ok(diskPred, "daily patrol must emit disk_full prediction");
    assert.match(diskPred.summary, /Disk full in about \d+ days? at this rate/i);
    assert.match(diskPred.projectedAt, /^\d{4}-\d{2}-\d{2}/);
    assert.equal(diskPred.requiredPrivilege, "admin.storage.manage");
    assert.equal(diskPred.runbookSkill, "ops-disk-and-storage");
    assert.ok(diskPred.routedUserIds.includes("storageadmin"), "storage admin must be routed");
    assert.ok(!diskPred.routedUserIds.includes("groupsadmin"), "unrelated groups admin must NOT be routed");

    // Verify patrol history is persisted.
    const history = await ok<PatrolRun[]>(aiopsCapabilities.patrolList.id, { limit: 10 }, ada);
    assert.ok(history.some((entry) => entry.id === patrol.id));

    // Verify ALL 10 operations runbook skills are listed & readable by admins, and hidden from non-admins.
    const adminSkills = await ok<{ name: string }[]>("workspace.skills.list", {}, ada);
    const adminSkillNames = new Set(adminSkills.map((s) => s.name));
    for (const skillId of opsRunbookSkills) {
      assert.ok(adminSkillNames.has(skillId), `admin must see operations runbook skill ${skillId}`);
      const skillDoc = await ok<{ name: string; text: string }>("workspace.skills.get", { name: skillId }, ada);
      assert.equal(skillDoc.name, skillId);
      assert.match(skillDoc.text, /ask_for_plan/i, `${skillId} must require ask_for_plan before mutating remediation`);
    }

    const memberSkills = await ok<{ name: string }[]>("workspace.skills.list", {}, member);
    const memberSkillNames = new Set(memberSkills.map((s) => s.name));
    for (const skillId of opsRunbookSkills) {
      assert.ok(!memberSkillNames.has(skillId), `regular member must NOT see admin runbook skill ${skillId}`);
    }
  },
);
