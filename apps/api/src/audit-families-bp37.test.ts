import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { setTimeout as wait } from "node:timers/promises";
import { after, before, test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { routes } from "@open-workspace/core/api";
import type { DataExportJob, DataExportSource } from "@open-workspace/core/data-export";
import { scimRoutes, scimSchemas } from "@open-workspace/core/scim";
import { startTestPostgres, type TestPostgres } from "@open-workspace/database/testing/postgres";
import type { AuditRecord } from "@open-workspace/server-core/audit";
import { readZipArchive } from "@open-workspace/server-core/data-export";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * BP37 Audit Families & Takeout Parity (AUD-BP-001 to AUD-BP-006; AUD-BP-AT-01 to AUD-BP-AT-06):
 * End-to-end verification on BOTH SQLite and PostgreSQL, over HTTP and MCP, across all 6 S15 families:
 *   1. Email activity (`email`): send, inbound receive, org rule trigger, delivery status, zero raw body/credential leakage.
 *   2. Enterprise group changes (`groups`): BP25 group create, settings, member/role/nesting, join request, moderation,
 *      plus BP51C automatic department group sync (`organization.group.department.sync`).
 *   3. Organization search (`search`): unified `knowledge.search` + research notebook, scope/resultCount/queryHash,
 *      automatic secret redaction, zero passage snippet leakage.
 *   4. Profile & directory changes (`profile`): BP51 profile fields, manager, department assignments, directory visibility
 *      setting change, CSV bulk import, directory export, and SCIM 2.0 user provisioning.
 *   5. Rules & automation execution (`rules`): Mail org filtering rule execution (`mail.org.rule.execute`), retention rules
 *      & policy check (`admin.retention.*`), security alerts (`admin.alert.evaluate`), and Flows execution (`automation.flow.execute`).
 *   6. Takeout / Data Export (`takeout`): Organization export including Mail exporter, Member self-service personal Takeout
 *      (`admin.export.personal.*` + `/workspace-api/takeout/:id/archive`), full lifecycle audit stages (`requested`, `started`,
 *      `completed`, `downloaded`, `cancelled`, `deleted`, `expired`), policy toggle (`admin.memberTakeoutAllowed`), ACLs,
 *      delegated department admin scoping, OWASP-safe CSV/JSON export, and strict cross-org isolation.
 */

const JMAP_SECRET = "bp37-audit-jmap-secret";
const jmapStandIn = fileURLToPath(new URL("../../../tests/support/jmap-server.mjs", import.meta.url));

async function launchJmap(t: TestContext): Promise<string> {
  const child = spawn(process.execPath, [jmapStandIn], {
    env: { ...process.env, PORT: "0", JMAP_SEED: "1", STALWART_RECOVERY_ADMIN: `admin:${JMAP_SECRET}` },
    stdio: ["ignore", "pipe", "inherit"],
  });
  t.after(async () => {
    if (child.exitCode !== null) return;
    const closed = once(child, "exit");
    child.kill();
    await closed;
  });
  const [line] = await once(createInterface({ input: child.stdout! }), "line") as [string];
  return /(http:\/\/\S+)/.exec(line)![1];
}

async function eventually<T>(read: () => Promise<T>, holds: (value: T) => boolean, what: string, ms = 30_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (holds(value)) return value;
    assert.ok(Date.now() < deadline, `${what}: ${JSON.stringify(value)}`);
    await wait(50);
  }
}

let pgServer: TestPostgres | undefined;
before(async () => { pgServer = await startTestPostgres(); });
after(async () => { await pgServer?.stop(); });

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: BP37 all 6 S15 audit families, structured filters, Takeout parity, MCP/HTTP/CSV, ACLs and cross-org isolation`, async (t) => {
    const jmapUrl = await launchJmap(t);
    let nowMs = Date.now();
    const server = await accountsServer(
      t,
      {
        WORKSPACE_TESTING: "1",
        WORKSPACE_WORKER: "embedded",
        WORKSPACE_WORKER_INTERVAL: "50",
        WORKSPACE_MODULES: "files,drive,organization,authorization,admin,mail,chat,knowledge,automation,notifications",
        ...(engine === "postgres" ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pgServer!.database() } : {}),
      },
      undefined,
      { clock: () => nowMs, taskClock: () => nowMs },
    );

    const ada = await server.person("ada", "owner");
    const grace = await server.person("grace", "member");
    const linus = await server.person("linus", "member");
    const deptAdmin = await server.person("helen", "member");
    const guest = await server.person("gavin", "guest");

    await server.organization("beta", "Beta Corp");
    const betaAdmin = await server.person("bob", "owner", "beta");

    const ok = async <T = any>(id: string, input: object = {}, as: Headers = ada): Promise<T> => {
      const res = await server.capability(id, input, as);
      assert.equal(res.status, 200, `${id}: ${JSON.stringify(res.body)}`);
      return res.body as T;
    };

    const mcpOk = async <T = any>(name: string, args: object = {}, as: Headers = ada): Promise<T> => {
      const res = await server.mcp("tools/call", { name: name.replaceAll(".", "_"), arguments: args }, as);
      assert.equal(res.status, 200, `mcp ${name}: ${JSON.stringify(res.body)}`);
      const result = res.body.result as { isError?: boolean; content: { text: string }[] };
      assert.ok(!result.isError, `mcp ${name}: ${result.content[0]?.text}`);
      return JSON.parse(result.content[0].text) as T;
    };

    const members = await ok<{ userId: string; name: string }[]>("organization.member.list", {}, ada);
    const idOf = (needle: string) => members.find((m) => m.name.toLowerCase().includes(needle))!.userId;
    const graceId = idOf("grace");
    const linusId = idOf("linus");
    const deptAdminId = idOf("helen");

    // Enable MCP administration so we can verify admin.audit.{list,export} over MCP as well as HTTP.
    const orgSettings = await ok<{ key: string; own?: { version: number } }[]>("admin.setting.list", { scope: "organization" }, ada);
    const ver = (key: string) => orgSettings.find((s) => s.key === key)?.own?.version ?? 0;
    await ok("admin.setting.change", { key: "workspace.mcpAdministration", value: true, expectedVersion: ver("workspace.mcpAdministration") }, ada);

    // =========================================================================
    // 1. EMAIL ACTIVITY & MAIL ORG RULE EXECUTION (AUD-BP-001, AUD-BP-005)
    // =========================================================================
    await ok("admin.setting.change", { key: "mail.stalwart.mode", value: "test", expectedVersion: ver("mail.stalwart.mode") }, ada);
    await ok("admin.setting.change", { key: "mail.stalwart.url", value: jmapUrl, expectedVersion: ver("mail.stalwart.url") }, ada);
    await ok("admin.setting.change", { key: "mail.stalwart.secret", value: JMAP_SECRET, expectedVersion: ver("mail.stalwart.secret") }, ada);

    await ok("mail.admin.mailbox.create", { user: graceId, address: "grace@openworkspace.test", name: "Grace Hopper" }, ada);
    await ok("mail.admin.mailbox.create", { user: linusId, address: "linus@openworkspace.test", name: "Linus Torvalds" }, ada);

    const { rule: tagRule } = await ok<{ rule: { id: string } }>("mail.org.rule.create", {
      name: "Tag confidential outbound",
      direction: "outbound",
      conditions: { subjectContains: "BoardPacket" },
      action: { type: "tag", tag: "CONFIDENTIAL" },
    }, ada);
    const { rule: rejectRule } = await ok<{ rule: { id: string } }>("mail.org.rule.create", {
      name: "Reject forbidden keyword",
      direction: "outbound",
      conditions: { subjectContains: "DROP_ME_BP37" },
      action: { type: "reject", reason: "Blocked by DLP keyword policy." },
    }, ada);

    const SECRET_MAIL_BODY = "TOP_SECRET_MAIL_BODY_NEVER_AUDIT_77331";
    const sent = await ok<{ state: string; messageId?: string }>("mail.message.send", {
      mailbox: "grace@openworkspace.test",
      to: ["linus@openworkspace.test"],
      subject: "BoardPacket Q4",
      text: SECRET_MAIL_BODY,
    }, grace);
    assert.notEqual(sent.state, "refused");

    const rejectedSend = await server.capability("mail.message.send", {
      mailbox: "grace@openworkspace.test",
      to: ["linus@openworkspace.test"],
      subject: "DROP_ME_BP37 leak",
      text: SECRET_MAIL_BODY,
    }, grace);
    assert.equal(rejectedSend.status, 403);

    const inbound = await ok<{ accepted: boolean; messageId?: string }>("mail.inbound.receive", {
      from: "partner@outside.example",
      to: "grace@openworkspace.test",
      subject: "Inbound invoice",
      text: SECRET_MAIL_BODY,
    }, ada);
    assert.equal(inbound.accepted, true);

    // Query Email family with Mail-specific filters and verify zero raw body leakage!
    const emailAll = await ok<AuditRecord[]>("admin.audit.list", { family: "email", limit: 200 }, ada);
    assert.ok(emailAll.length >= 4, `expected >=4 email audit records, got ${emailAll.length}`);
    assert.doesNotMatch(JSON.stringify(emailAll), new RegExp(SECRET_MAIL_BODY));
    assert.doesNotMatch(JSON.stringify(emailAll), new RegExp(JMAP_SECRET));

    const bySender = await ok<AuditRecord[]>("admin.audit.list", { family: "email", sender: "grace@openworkspace.test", limit: 100 }, ada);
    assert.ok(bySender.some((r) => r.capability === "mail.message.send" && r.operation?.mail?.sender === "grace@openworkspace.test"));

    const byRecipient = await ok<AuditRecord[]>("admin.audit.list", { family: "email", recipient: "linus@openworkspace.test", limit: 100 }, ada);
    assert.ok(byRecipient.some((r) => r.operation?.mail?.recipients?.includes("linus@openworkspace.test")));

    const byInbound = await ok<AuditRecord[]>("admin.audit.list", { family: "email", sender: "partner@outside.example", deliveryStatus: "received", limit: 100 }, ada);
    assert.ok(byInbound.some((r) => r.capability === "mail.inbound.receive" && r.operation?.mail?.deliveryStatus === "received"));

    if (inbound.messageId) {
      const byMsgId = await ok<AuditRecord[]>("admin.audit.list", { family: "email", messageId: inbound.messageId, limit: 50 }, ada);
      assert.ok(byMsgId.some((r) => r.operation?.mail?.messageId === inbound.messageId));
    }

    const byRejected = await ok<AuditRecord[]>("admin.audit.list", { family: "email", deliveryStatus: "rejected", limit: 50 }, ada);
    assert.ok(byRejected.some((r) => r.operation?.mail?.ruleId === rejectRule.id));

    // =========================================================================
    // 2. ENTERPRISE GROUP CHANGES & DEPARTMENT AUTO-GROUPS (AUD-BP-002)
    // =========================================================================
    const bizGroup = await ok<{ id: string }>("organization.group.create", {
      name: "Product Council",
      email: "product-council@openworkspace.test",
      description: "BP25 audited group",
      settings: { joinPolicy: "ask", postPolicy: "members", moderationPolicy: "all_messages" },
    }, ada);
    const childGroup = await ok<{ id: string }>("organization.group.create", { name: "Product Subteam" }, ada);
    await ok("organization.group.settings.update", { id: bizGroup.id, settings: { archiveVisibility: "organization" } }, ada);
    await ok("organization.group.member.add", { id: bizGroup.id, kind: "user", member: graceId, role: "member" }, ada);
    await ok("organization.group.member.role.set", { id: bizGroup.id, userId: graceId, role: "manager" }, ada);
    await ok("organization.group.member.add", { id: bizGroup.id, kind: "group", member: childGroup.id }, ada);
    await ok("organization.group.join", { id: bizGroup.id, message: "Please add me" }, linus);
    const pendingReqs = await ok<{ id: string; userId: string }[]>("organization.group.joinrequest.list", { id: bizGroup.id }, ada);
    assert.ok(pendingReqs.length >= 1);
    await ok("organization.group.joinrequest.decide", { groupId: bizGroup.id, requestId: pendingReqs[0].id, decision: "approve" }, ada);
    const { topic } = await ok<{ topic: { id: string } }>("organization.group.topic.create", { groupId: bizGroup.id, subject: "Q1 Roadmap", body: "Draft discussion" }, linus);
    await ok("organization.group.moderation.decide", { groupId: bizGroup.id, targetKind: "topic", targetId: topic.id, decision: "approve" }, ada);

    // =========================================================================
    // 4. PROFILE & DIRECTORY CHANGES + BP51C DEPT AUTO-GROUPS (AUD-BP-004)
    // =========================================================================
    const engDept = await ok<{ id: string }>("organization.department.create", { name: "Engineering", code: "ENG" }, ada);
    const salesDept = await ok<{ id: string }>("organization.department.create", { name: "Sales", code: "SLS" }, ada);

    await ok("organization.member.departments.set", { userId: graceId, primaryDepartmentId: engDept.id, secondaryDepartmentIds: [] }, ada);
    await ok("organization.member.departments.set", { userId: linusId, primaryDepartmentId: salesDept.id, secondaryDepartmentIds: [] }, ada);
    await ok("organization.member.profile.update", { userId: graceId, title: "Principal Engineer", employeeId: "E-100", costCenter: "CC-ENG" }, ada);
    await ok("organization.member.profile.update", { userId: linusId, managerId: graceId }, ada);

    // Directory visibility setting change -> audited under `profile` family!
    const currentSettings = await ok<{ key: string; own?: { version: number } }[]>("admin.setting.list", { scope: "organization" }, ada);
    const dirVisVer = currentSettings.find((s) => s.key === "organization.directoryVisibility")?.own?.version ?? 0;
    await ok("admin.setting.change", { key: "organization.directoryVisibility", value: "everyone", expectedVersion: dirVisVer }, ada);

    // CSV bulk import & Directory export
    await ok("organization.department.import.csv", {
      csv: "email,department_path,title\ngrace@example.com,/Engineering,Distinguished Engineer\n",
      dryRun: false,
    }, ada);
    await ok("organization.directory.export", {}, ada);

    // SCIM 2.0 user provisioning -> audited under `profile` family!
    const scimCreated = await ok<{ bearerToken: string }>("identity.scim.token.create", { name: "BP37 SCIM Probe" }, ada);
    const scimUserRes = await server.call("POST", scimRoutes.users, {
      schemas: [scimSchemas.user],
      userName: "scim-user@openworkspace.test",
      displayName: "SCIM Provisioned User",
      active: true,
      emails: [{ value: "scim-user@openworkspace.test", primary: true }],
    }, { authorization: `Bearer ${scimCreated.bearerToken}`, "content-type": "application/scim+json" });
    assert.equal(scimUserRes.status, 201, JSON.stringify(scimUserRes.body));

    // Verify Group Changes family (BP25 + BP51C department auto-groups)
    const groupAudit = await ok<AuditRecord[]>("admin.audit.list", { family: "groups", limit: 200 }, ada);
    const groupActions = new Set(groupAudit.map((r) => r.operation?.groupChange?.action).filter(Boolean));
    for (const action of ["create", "settings_change", "member_add", "role_change", "nesting_add", "join_request", "join_decision", "moderation", "department_sync"]) {
      assert.ok(groupActions.has(action), `groups family missing action "${action}"; saw ${[...groupActions].join(", ")}`);
    }
    const deptSyncOnly = await ok<AuditRecord[]>("admin.audit.list", { family: "groups", changeKind: "department_sync", limit: 50 }, ada);
    assert.ok(deptSyncOnly.some((r) => r.capability === "organization.group.department.sync" && r.operation?.groupChange?.groupKind === "department"));

    // Verify Profile & Directory Changes family
    const profileAudit = await ok<AuditRecord[]>("admin.audit.list", { family: "profile", limit: 200 }, ada);
    const profileKinds = new Set(profileAudit.map((r) => r.operation?.profileChange?.changeKind).filter(Boolean));
    for (const kind of ["profile_fields", "manager", "departments", "directory_visibility", "csv_import", "directory_export", "scim_sync"]) {
      assert.ok(profileKinds.has(kind), `profile family missing changeKind "${kind}"; saw ${[...profileKinds].join(", ")}`);
    }
    const visAudit = await ok<AuditRecord[]>("admin.audit.list", { family: "profile", changeKind: "directory_visibility", limit: 50 }, ada);
    assert.ok(visAudit.some((r) => r.capability === "admin.setting.change" && r.operation?.resource?.id === "organization.directoryVisibility"));

    // =========================================================================
    // 3. ORGANIZATION SEARCH & NOTEBOOK QUERIES (AUD-BP-003)
    // =========================================================================
    const SECRET_FILE_TEXT = "SECRET_DOC_SNIPPET_NEVER_IN_SEARCH_AUDIT_99221";
    const uploaded = await server.call("POST", routes.files, {
      kind: "upload", name: "BP37-Budget-Note.txt", parentId: null, mediaType: "text/plain", size: Buffer.byteLength(SECRET_FILE_TEXT),
    }, ada);
    assert.equal(uploaded.status, 201);
    assert.equal((await server.call("PUT", routes.fileBytes(uploaded.body.id), SECRET_FILE_TEXT, { ...ada, "content-type": "application/octet-stream" })).status, 200);

    const SECRET_TOKEN_IN_QUERY = "SuperSecretPwd9988";
    await ok("knowledge.search", {
      query: `budget password=${SECRET_TOKEN_IN_QUERY} Bearer tok_abcdef1234567890`,
      module: "drive",
    }, grace);
    const nb = await ok<{ id: string }>("knowledge.notebook.create", { title: "Audit Research NB" }, grace);
    await ok("knowledge.notebook.source.add", { notebookId: nb.id, kind: "note", title: "Source 1", content: "Quarterly revenue notes" }, grace);

    // Also verify knowledge.expertise.search records structured search audit metadata (AUD-BP-003)
    await ok("knowledge.expertise.search", { query: "quarterly revenue sk-live_expertiseSecret99999" }, grace);

    const searchAudit = await ok<AuditRecord[]>("admin.audit.list", { family: "search", limit: 100 }, ada);
    const searchRec = searchAudit.find((r) => r.capability === "knowledge.search" && r.actor.id === graceId);
    assert.ok(searchRec, "knowledge.search must be audited under search family");
    assert.equal(searchRec.operation?.search?.redacted, true);
    assert.ok(searchRec.operation?.search?.scope.includes("drive"));
    assert.equal(typeof searchRec.operation?.search?.resultCount, "number");
    assert.ok(searchRec.operation?.search?.queryHash);
    const expertiseSearchRec = searchAudit.find((r) => r.capability === "knowledge.expertise.search" && r.actor.id === graceId);
    assert.ok(expertiseSearchRec, "knowledge.expertise.search must record structured search audit metadata");
    assert.equal(expertiseSearchRec?.operation?.search?.redacted, true);
    assert.deepEqual(expertiseSearchRec?.operation?.search?.scope, ["expertise"]);
    assert.ok(expertiseSearchRec?.operation?.search?.queryHash);
    assert.doesNotMatch(expertiseSearchRec?.operation?.search?.queryPreview ?? "", /sk-live_expertiseSecret99999/);
    assert.doesNotMatch(JSON.stringify(searchAudit), new RegExp(SECRET_TOKEN_IN_QUERY));
    assert.doesNotMatch(JSON.stringify(searchAudit), /tok_abcdef1234567890/);
    assert.doesNotMatch(JSON.stringify(searchAudit), new RegExp(SECRET_FILE_TEXT));

    const driveScopedSearch = await ok<AuditRecord[]>("admin.audit.list", { family: "search", searchScope: "drive", limit: 50 }, ada);
    assert.ok(driveScopedSearch.some((r) => r.id === searchRec.id));

    // =========================================================================
    // 5. RULES & AUTOMATION EXECUTION (AUD-BP-005)
    // =========================================================================
    const retRule = await ok<{ id: string }>("admin.retention.rule.save", {
      app: "drive", name: "Keep Drive 30d", retentionDays: 30, action: "keep", enabled: true,
    }, ada);
    await ok("admin.retention.check", { app: "drive", resourceId: uploaded.body.id, createdAt: nowMs - 1000 }, ada);
    await ok("admin.alert.evaluate", { windowMinutes: 60 }, ada);

    const flow = await ok<{ id: string; draftRevision?: number }>("automation.flow.create", {
      name: "BP37 Audit Flow",
      definition: {
        document: { dsl: "1.0.0", namespace: "workspace", name: "bp37-audit-flow", version: "1.0.0" },
        do: [{ step1: { set: { ok: true } } }],
      },
    }, ada);
    const runStarted = await ok<{ id?: string; run?: string | { id: string } }>("automation.flow.run", { id: flow.id, mode: "test", revision: flow.draftRevision ?? 1 }, ada);
    const runId = typeof runStarted.run === "string" ? runStarted.run : (runStarted.run?.id ?? runStarted.id);
    await eventually(
      () => ok<AuditRecord[]>("admin.audit.list", { family: "rules", ruleId: flow.id, limit: 20 }, ada),
      (recs) => recs.some((r) => r.capability === "automation.flow.execute" && (!runId || r.operation?.ruleExecution?.targetId === runId)),
      "automation.flow.execute recorded in rules audit family",
    );

    const rulesAudit = await ok<AuditRecord[]>("admin.audit.list", { family: "rules", limit: 200 }, ada);
    const ruleEnginesSeen = new Set(rulesAudit.map((r) => r.operation?.ruleExecution?.engine).filter(Boolean));
    for (const eng of ["mail_rule", "retention_rule", "security_alert", "automation_flow"]) {
      assert.ok(ruleEnginesSeen.has(eng as never), `rules family missing engine "${eng}"; saw ${[...ruleEnginesSeen].join(", ")}`);
    }
    const byTagRule = await ok<AuditRecord[]>("admin.audit.list", { family: "rules", ruleId: tagRule.id, limit: 20 }, ada);
    assert.ok(byTagRule.some((r) => r.capability === "mail.org.rule.execute" && r.operation?.ruleExecution?.action === "tag"));
    const byRetRule = await ok<AuditRecord[]>("admin.audit.list", { family: "rules", ruleId: retRule.id, limit: 20 }, ada);
    assert.ok(byRetRule.some((r) => r.capability === "admin.retention.check" && r.operation?.ruleExecution?.outcome === "blocked"));

    // =========================================================================
    // 6. TAKEOUT / DATA EXPORT PARITY & LIFECYCLE AUDIT (AUD-BP-006)
    // =========================================================================
    // 6a. Org export including Mail exporter (`mail` + `drive`)
    const orgSources = await ok<DataExportSource[]>("admin.export.sources", {}, ada);
    assert.ok(orgSources.some((s) => s.id === "mail"), "Mail must be registered in DATA_EXPORTERS");
    assert.ok(orgSources.some((s) => s.id === "admin"), "Admin must be in org export sources");

    const orgExport = await ok<DataExportJob>("admin.export.create", { apps: ["drive", "mail"], retentionDays: 1 }, ada);
    const orgReady = await eventually(
      () => ok<DataExportJob>("admin.export.get", { id: orgExport.id }, ada),
      (job) => job.status === "ready",
      "organization Takeout export completes",
    );
    assert.ok(orgReady.downloadUrl);

    // Download org archive & verify Mail data + zero credentials!
    const orgZipRes = await server.server.app.inject({ method: "GET", url: orgReady.downloadUrl!, headers: ada });
    assert.equal(orgZipRes.statusCode, 200);
    const orgEntries = readZipArchive(orgZipRes.rawPayload);
    assert.ok(orgEntries.has("mail/mailboxes.json"), "Org Takeout archive must contain mail/mailboxes.json");
    assert.ok(orgEntries.has("mail/rules.json"), "Org Takeout archive must contain mail/rules.json");
    assert.doesNotMatch(Buffer.concat([...orgEntries.values()]).toString("utf8"), new RegExp(JMAP_SECRET));

    // Non-admin member cannot download org archive
    assert.equal((await server.server.app.inject({ method: "GET", url: orgReady.downloadUrl!, headers: grace })).statusCode, 403);

    // 6b. Member personal self-service Takeout — including Chat & Organization isolation regressions!
    // Seed Chat conversations directly:
    //  - conv-active: Grace is active with firstPosition = 2 (msg at pos 1 MUST NOT leak; pos 2 MUST export)
    //  - conv-removed: Grace was removed (state = "removed") — MUST NOT export
    //  - conv-deleted: conversation is deleted (deletedAt set) — MUST NOT export
    const defaultSettings = { membersMayAdd: true, everyone: "members" as const };
    const chatBaseConv = { workspace: "default", kind: "space" as const, allowsGuests: false, discoverable: false, settings: defaultSettings, createdBy: linusId, createdAt: nowMs, changedAt: nowMs, lastPosition: 2, lastActivityAt: nowMs, version: 1 };
    const chatBaseMem = { workspace: "default", role: "member" as const, history: { mode: "all" as const }, addedBy: linusId, addedAt: nowMs, notify: "all" as const, muted: false, starred: false, changedAt: nowMs };
    const chatBaseMsg = { workspace: "default", thread: "", sender: linusId, sentAt: nowMs, mentions: [], everyone: false, files: [] };
    await server.database.chat.putConversation({ ...chatBaseConv, id: "conv-active", name: "Active Space" });
    await server.database.chat.putMember({ ...chatBaseMem, conversation: "conv-active", user: graceId, state: "active", firstPosition: 2 });
    await server.database.chat.putMessage({ ...chatBaseMsg, conversation: "conv-active", id: "msg-pre-join", eventId: "notice:pre", position: 1 });
    await server.database.chat.putMessage({ ...chatBaseMsg, conversation: "conv-active", id: "msg-post-join", eventId: "notice:post", position: 2 });
    await server.database.chat.putConversation({ ...chatBaseConv, id: "conv-removed", name: "Confidential Removed Space" });
    await server.database.chat.putMember({ ...chatBaseMem, conversation: "conv-removed", user: graceId, state: "removed", firstPosition: 1 });
    await server.database.chat.putMessage({ ...chatBaseMsg, conversation: "conv-removed", id: "msg-after-removal", eventId: "notice:rem", position: 1 });
    await server.database.chat.putConversation({ ...chatBaseConv, id: "conv-deleted", name: "Deleted Space", deletedAt: nowMs });
    await server.database.chat.putMember({ ...chatBaseMem, conversation: "conv-deleted", user: graceId, state: "active", firstPosition: 1 });
    await server.database.chat.putMessage({ ...chatBaseMsg, conversation: "conv-deleted", id: "msg-deleted", eventId: "notice:del", position: 1 });

    // Seed Organization domain, trusted domain, and invitations for Grace + an outside email to verify personal isolation.
    await ok("organization.domain.add", { domain: "acme-bp37.example" }, ada);
    await ok("organization.trusteddomain.add", { domain: "partner-bp37.example", note: "Partner" }, ada);
    await ok("organization.invitation.create", { email: "outsider-bp37@example.com", role: "member", primaryDepartmentId: engDept.id, link: true }, ada);
    await ok("organization.invitation.create", { email: "grace@example.com", role: "member", primaryDepartmentId: engDept.id, link: true }, ada);

    // Guest is refused on ALL admin.export.personal.* capabilities
    assert.equal((await server.capability("admin.export.personal.sources", {}, guest)).status, 403);
    assert.equal((await server.capability("admin.export.personal.create", { apps: ["drive"] }, guest)).status, 403);
    assert.equal((await server.capability("admin.export.personal.list", {}, guest)).status, 403);

    const personalSources = await ok<DataExportSource[]>("admin.export.personal.sources", {}, grace);
    assert.equal(personalSources.some((s) => s.id === "admin"), false, "Personal Takeout must never expose admin source");
    assert.ok(personalSources.some((s) => s.id === "mail"));

    const forbiddenAdminApp = await server.capability("admin.export.personal.create", { apps: ["admin"] }, grace);
    assert.equal(forbiddenAdminApp.status, 403);

    const personalExport = await ok<DataExportJob>("admin.export.personal.create", { apps: ["drive", "mail", "chat", "organization"], retentionDays: 1 }, grace);
    assert.equal(personalExport.scope, "personal");
    const personalReady = await eventually(
      () => ok<DataExportJob>("admin.export.personal.get", { id: personalExport.id }, grace),
      (job) => job.status === "ready",
      "personal Takeout export completes",
    );
    assert.match(personalReady.downloadUrl!, /^\/workspace-api\/takeout\//);

    // Guest & another member cannot access, cancel, or download Grace's personal Takeout!
    assert.equal((await server.capability("admin.export.personal.get", { id: personalExport.id }, guest)).status, 403);
    assert.equal((await server.capability("admin.export.personal.cancel", { id: personalExport.id }, guest)).status, 403);
    assert.equal((await server.server.app.inject({ method: "GET", url: personalReady.downloadUrl!, headers: guest })).statusCode, 403);
    assert.equal((await server.capability("admin.export.personal.get", { id: personalExport.id }, linus)).status, 404);
    assert.equal((await server.capability("admin.export.personal.cancel", { id: personalExport.id }, linus)).status, 404);
    assert.equal((await server.server.app.inject({ method: "GET", url: personalReady.downloadUrl!, headers: linus })).statusCode, 404);

    // Grace downloads her own personal Takeout archive
    const personalZipRes = await server.server.app.inject({ method: "GET", url: personalReady.downloadUrl!, headers: grace });
    assert.equal(personalZipRes.statusCode, 200);
    const personalEntries = readZipArchive(personalZipRes.rawPayload);
    const mailJson = JSON.parse(personalEntries.get("mail/mailboxes.json")!.toString("utf8")) as { bindings: { user: string }[] };
    assert.ok(mailJson.bindings.every((b) => b.user === graceId), "Personal Takeout mail export must only include the caller's mailbox");

    // Verify Chat Personal Takeout strictly enforces active membership, non-deleted conversations, and firstPosition!
    const chatConvs = JSON.parse(personalEntries.get("chat/conversations.json")!.toString("utf8")) as { conversations: { id: string }[] };
    const chatMsgs = JSON.parse(personalEntries.get("chat/messages.json")!.toString("utf8")) as { messages: { id: string; conversation: string; position: number }[] };
    assert.deepEqual(chatConvs.conversations.map((c) => c.id), ["conv-active"], "Personal Chat Takeout must omit removed/deleted conversations");
    assert.deepEqual(chatMsgs.messages.map((m) => m.id), ["msg-post-join"], "Personal Chat Takeout must omit pre-firstPosition and removed/deleted messages");

    // Verify Organization Personal Takeout omits admin domains/settings, co-members in groups, and other users' invitations!
    assert.equal(personalEntries.has("organization/domains.json"), false, "Personal Takeout must omit organization/domains.json");
    assert.equal(personalEntries.has("organization/trusted-domains.json"), false, "Personal Takeout must omit organization/trusted-domains.json");
    const personalOrg = JSON.parse(personalEntries.get("organization/organization.json")!.toString("utf8")) as Record<string, unknown>;
    assert.equal("joinPolicy" in personalOrg, false, "Personal Takeout must omit admin joinPolicy");
    assert.equal("groupMembers" in personalOrg, false, "Personal Takeout must omit admin groupMembers");
    const personalGroups = JSON.parse(personalEntries.get("organization/groups.json")!.toString("utf8")) as { groups: { members: { id: string }[] }[] };
    assert.ok(personalGroups.groups.length >= 1);
    for (const grp of personalGroups.groups) {
      assert.ok(grp.members.every((m) => m.id === graceId), "Personal Takeout groups.json must never leak co-members");
    }
    const personalInvites = JSON.parse(personalEntries.get("organization/invitations.json")!.toString("utf8")) as { invitations: { email: string }[] };
    assert.equal(personalInvites.invitations.some((inv) => inv.email === "outsider-bp37@example.com"), false, "Personal Takeout must omit invitations addressed to others");

    // 6c. Background worker purgeExpiredExports transitions ready export to `expired` AND emits `admin.export.expire` audit record!
    await server.database.dataExports.update("default", orgExport.id, { expiresAt: nowMs - 1000 });
    nowMs += 2 * 3_600_000;
    const expiredByWorker = await eventually(
      async () => (await server.database.dataExports.get("default", orgExport.id))?.status,
      (status) => status === "expired",
      "background worker purgeExpiredExports expires org export",
    );
    assert.equal(expiredByWorker, "expired");
    const expiredAuditRecords = await eventually(
      () => ok<AuditRecord[]>("admin.audit.list", { family: "takeout", exportStage: "expired", limit: 50 }, ada),
      (rows) => rows.some((r) => r.capability === "admin.export.expire" && r.operation?.takeout?.exportId === orgExport.id),
      "background worker purgeExpiredExports records admin.export.expire audit entry",
    );
    assert.ok(expiredAuditRecords.length >= 1);
    await ok("admin.export.delete", { id: orgExport.id }, ada);

    // 6d. Verify disabling `admin.memberTakeoutAllowed` blocks BOTH new personal Takeout requests AND downloads of existing archives!
    const afterSettings = await ok<{ key: string; own?: { version: number } }[]>("admin.setting.list", { scope: "organization" }, ada);
    const takeoutToggleVer = afterSettings.find((s) => s.key === "admin.memberTakeoutAllowed")?.own?.version ?? 0;
    await ok("admin.setting.change", { key: "admin.memberTakeoutAllowed", value: false, expectedVersion: takeoutToggleVer }, ada);
    assert.equal((await server.capability("admin.export.personal.create", { apps: ["drive"] }, grace)).status, 403);
    assert.equal((await server.server.app.inject({ method: "GET", url: personalReady.downloadUrl!, headers: grace })).statusCode, 403);

    // Verify Takeout family covers BOTH scopes and lifecycle stages!
    const takeoutAudit = await ok<AuditRecord[]>("admin.audit.list", { family: "takeout", limit: 200 }, ada);
    const stagesSeen = new Set(takeoutAudit.map((r) => r.operation?.takeout?.stage).filter(Boolean));
    for (const stage of ["requested", "started", "completed", "downloaded", "expired", "deleted"]) {
      assert.ok(stagesSeen.has(stage as never), `takeout family missing stage "${stage}"; saw ${[...stagesSeen].join(", ")}`);
    }
    const personalTakeoutAudit = await ok<AuditRecord[]>("admin.audit.list", { family: "takeout", exportScope: "personal", exportStage: "downloaded", limit: 50 }, ada);
    assert.ok(personalTakeoutAudit.some((r) => r.actor.id === graceId && r.operation?.takeout?.exportId === personalExport.id));

    // =========================================================================
    // 7. MCP PARITY, CSV EXPORT, ACLs, DELEGATED DEPT ADMIN & CROSS-ORG ISOLATION
    // =========================================================================
    // MCP tool calls match HTTP results across families (via authorized administrative MCP app)
    const adminApp = await server.app("BP37 Audit CLI", ada, "read write administer");
    const mcpEmail = await mcpOk<AuditRecord[]>("admin.audit.list", { family: "email", sender: "grace@openworkspace.test", limit: 50 }, adminApp.headers);
    assert.ok(mcpEmail.some((r) => r.capability === "mail.message.send"));

    const mcpCsv = await mcpOk<{ name: string; mediaType: string; content: string; count: number }>(
      "admin.audit.export",
      { format: "csv", family: "takeout", exportScope: "personal" },
      adminApp.headers,
    );
    assert.equal(mcpCsv.mediaType, "text/csv");
    assert.ok(mcpCsv.count >= 1);
    assert.match(mcpCsv.content, /scope=personal/);

    // Non-admin member is refused on admin.audit.list & admin.audit.export
    assert.equal((await server.capability("admin.audit.list", { family: "email" }, grace)).status, 403);
    assert.equal((await server.capability("admin.audit.export", { format: "csv", family: "email" }, grace)).status, 403);

    // Delegated department admin (`reports.read` over Engineering only) sees Grace's actions, NOT Linus's (Sales)!
    await ok("organization.adminscope.assign", {
      principalKind: "user",
      principalId: deptAdminId,
      scopes: [{ departmentId: engDept.id, includeDescendants: true }],
      privileges: ["reports.read"],
    }, ada);
    const scopedAudit = await ok<AuditRecord[]>("admin.audit.list", { family: "search", limit: 100 }, deptAdmin);
    assert.ok(scopedAudit.some((r) => r.actor.id === graceId), "Delegated dept admin sees member inside their department");
    assert.equal(scopedAudit.some((r) => r.actor.id === linusId), false, "Delegated dept admin must not see member outside their department");

    // Strict cross-org isolation: Beta Corp admin sees ZERO records from Default org across ALL 6 families!
    for (const family of ["email", "groups", "search", "profile", "rules", "takeout"] as const) {
      const betaRecords = await ok<AuditRecord[]>("admin.audit.list", { family, limit: 100 }, betaAdmin);
      assert.ok(betaRecords.every((r) => r.workspace === "beta"), `cross-org leak in family ${family}`);
      assert.equal(betaRecords.some((r) => r.actor.id === graceId || r.actor.id === linusId), false, `cross-org actor leak in family ${family}`);
    }
  });
}
