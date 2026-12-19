import { sqliteMeetingSummaries } from "../sqlite/minutes.ts";
import { postgresMeetingSummaries } from "../postgres/minutes.ts";
import { sqliteRecordings } from "../sqlite/recording.ts";
import { postgresRecordings } from "../postgres/recording.ts";
import { sqliteTranscripts } from "../sqlite/transcription.ts";
import { postgresTranscripts } from "../postgres/transcription.ts";
import { sqliteMeet } from "../sqlite/meet.ts";
import { postgresMeet } from "../postgres/meet.ts";
import { defaultCallPolicy } from "@open-workspace/core/call";
import { postgresRtc } from "../postgres/rtc.ts";
import { sqliteRtc } from "../sqlite/rtc.ts";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import * as postgresSDK from "@univerjs-pro/collaboration-database-postgres";
import { postgresCollaboration } from "../postgres/collaboration.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTestDirectory } from "../testing/directory.ts";
import { after, test } from "node:test";
import Database from "libsql";
import { postgresAccess } from "../postgres/access.ts";
import { postgresDecisionRights, sqliteDecisionRights } from "../authorization-decision-rights.ts";
import { postgresProjectInitiationPolicy, sqliteProjectInitiationPolicy } from "../authorization-goal-policy.ts";
import { postgresProjectMaterials, sqliteProjectMaterials } from "../projects.ts";
import { postgresProjects, sqliteProjects } from "../project-store.ts";
import { postgresAccounts } from "../postgres/accounts.ts";
import { postgresScim } from "../postgres/scim.ts";
import { postgresSso } from "../postgres/sso.ts";
import { postgresApps } from "../postgres/apps.ts";
import { postgresChat } from "../postgres/chat.ts";
import { postgresPlatformSchedules } from "../postgres/chat-platform-schedules.ts";
import { sqlitePlatformSchedules } from "../sqlite/chat-platform-schedules.ts";
import { sqliteContacts } from "../sqlite/contacts.ts";
import { postgresContacts } from "../postgres/contacts.ts";
import { postgresChatPlatforms } from "../postgres/chat-platforms.ts";
import { postgresGlossaries } from "../postgres/glossaries.ts";
import { sqliteGlossaries } from "../sqlite/glossaries.ts";
import { postgresLanguagePacks } from "../postgres/language-packs.ts";
import { sqliteLanguagePacks } from "../sqlite/language-packs.ts";
import { postgresConfig } from "../postgres/config.ts";
import { postgresCopilot } from "../postgres/copilot.ts";
import { postgresAiFeedback } from "../postgres/ai-feedback.ts";
import { postgresCalendarCoexistence } from "../postgres/calendar-coexistence.ts";
import { openPostgres } from "../postgres/database.ts";
import { postgresFiles } from "../postgres/files.ts";
import type { ModelBudgetReservation } from "@open-workspace/models-server/repository";
import { postgresModels } from "../postgres/models.ts";
import { postgresLearning } from "../postgres/learning.ts";
import { postgresProcessOps } from "../postgres/process-ops.ts";
import { postgresAiDisclosure } from "../postgres/ai-disclosure.ts";
import { postgresPendingChanges } from "../postgres/pending-changes.ts";
import { sqlitePendingChanges } from "../sqlite/pending-changes.ts";
import { postgresApprovals } from "../postgres/approvals.ts";
import { postgresProjectRecords } from "../postgres/project-records.ts";
import { postgresDecisionEvidence, sqliteDecisionEvidence } from "../project-evidence.ts";
import { postgresDecisionStances, sqliteDecisionStances } from "../project-stances.ts";
import { postgresDecisionBriefs, sqliteDecisionBriefs } from "../project-briefs.ts";
import { postgresProjectGovernance, sqliteProjectGovernance } from "../project-governance.ts";
import { postgresDecisionTime, sqliteDecisionTime } from "../project-time.ts";
import { postgresProjectPolicies, sqliteProjectPolicies } from "../project-policies.ts";
import { postgresEvidenceExtraction, sqliteEvidenceExtraction } from "../evidence-extraction.ts";
import { postgresFeatureSuites, sqliteFeatureSuites } from "../feature-suites.ts";
import { postgresProductFeedback, sqliteProductFeedback } from "../product-feedback.ts";
import { postgresCrossSystemOutcomes, sqliteCrossSystemOutcomes } from "../cross-system-outcomes.ts";
import { postgresCrossSystemTraces, sqliteCrossSystemTraces } from "../cross-system-traces.ts";
import { postgresOutsideHealthTelemetry, sqliteOutsideHealthTelemetry } from "../outside-health-telemetry.ts";
import { postgresProcessStandards, sqliteProcessStandards } from "../process-standards.ts";
import { postgresSites } from "../postgres/sites.ts";
import { postgresNotifications } from "../postgres/notifications.ts";
import { workspaceMigrations, workspaceTables } from "../schema/index.ts";
import { sqliteAccess } from "../sqlite/access.ts";
import { sqliteAccounts } from "../sqlite/accounts.ts";
import { sqliteScim } from "../sqlite/scim.ts";
import { sqliteSso } from "../sqlite/sso.ts";
import { sqliteApps } from "../sqlite/apps.ts";
import { sqliteDelegations } from "../sqlite/delegations.ts";
import { sqliteAutomation } from "../sqlite/automation.ts";
import { postgresAutomation } from "../postgres/automation.ts";
import { sqliteChat } from "../sqlite/chat.ts";
import { postgresPlatformGrants } from "../postgres/chat-platform-grants.ts";
import { sqlitePlatformGrants } from "../sqlite/chat-platform-grants.ts";
import { sqliteChatPlatforms } from "../sqlite/chat-platforms.ts";
import { sqliteChatTargets } from "../sqlite/chat-targets.ts";
import { postgresChatTargets } from "../postgres/chat-targets.ts";
import { sqliteCollaboration } from "../sqlite/collaboration.ts";
import { sqliteConfig } from "../sqlite/config.ts";
import { sqliteCopilot } from "../sqlite/copilot.ts";
import { sqliteAiFeedback } from "../sqlite/ai-feedback.ts";
import { sqliteCalendarCoexistence } from "../sqlite/calendar-coexistence.ts";
import { openDatabase } from "../sqlite/database.ts";
import { sqliteFiles } from "../sqlite/files.ts";
import { postgresKnowledge } from "../postgres/knowledge.ts";
import { sqliteKnowledge } from "../sqlite/knowledge.ts";
import { sqliteModels } from "../sqlite/models.ts";
import { sqliteLearning } from "../sqlite/learning.ts";
import { sqliteProcessOps } from "../sqlite/process-ops.ts";
import { sqliteAiDisclosure } from "../sqlite/ai-disclosure.ts";
import { cloneDefaultStyles } from "@open-workspace/core/ai-disclosure";
import { sqliteApprovals } from "../sqlite/approvals.ts";
import { sqliteProjectRecords } from "../sqlite/project-records.ts";
import { sqliteSites } from "../sqlite/sites.ts";
import { sqliteNotifications } from "../sqlite/notifications.ts";
import { startTestPostgres, type TestPostgres } from "../testing/postgres.ts";
import { sqliteOrganization } from "../sqlite/organization.ts";
import { postgresOrganization } from "../postgres/organization.ts";
import { sqliteDataExports } from "../sqlite/data-export.ts";
import { postgresDataExports } from "../postgres/data-export.ts";
import { sqliteExportImports } from "../sqlite/export-import.ts";
import { postgresExportImports } from "../postgres/export-import.ts";
import { emptyExportImportCounts } from "@open-workspace/core/export-import";
import { defaultSpecialCases, defaultTimeoutConfig } from "@open-workspace/core/approvals";
import { sqliteOffice } from "../sqlite/office.ts";
import { postgresOffice } from "../postgres/office.ts";
import { sqliteSecurityAlerts } from "../sqlite/security-alerts.ts";
import { postgresSecurityAlerts } from "../postgres/security-alerts.ts";
import { sqliteAiops } from "../sqlite/aiops.ts";
import { postgresAiops } from "../postgres/aiops.ts";
import { sqliteRetention } from "../sqlite/retention.ts";
import { postgresRetention } from "../postgres/retention.ts";
import { sqliteStorageQuota } from "../sqlite/storage-quota.ts";
import { postgresStorageQuota } from "../postgres/storage-quota.ts";
import { sqliteTodos } from "../sqlite/todos.ts";
import { postgresTodos } from "../postgres/todos.ts";
import { sqliteMail } from "../sqlite/mail.ts";
import { postgresMail } from "../postgres/mail.ts";
import { sqliteForms } from "../sqlite/forms.ts";
import { postgresForms } from "../postgres/forms.ts";
import { defaultPostSubmit, defaultPublishing, defaultQuizConfig, defaultTheme } from "@open-workspace/forms-contracts";
import { databaseHolds, moveToPostgres } from "./move.ts";

/* Moving an installation from SQLite to PostgreSQL (move.ts): what was kept is there afterwards, read the same way. */

const weeklySchedule = { id: "weekly", installationId: "active", conversation: "channel", serviceAccount: "sa", sourceId: "folder",
  kind: "weekly_report", schedule: { start: "2026-11-01T09:00", timeZone: "Asia/Tokyo", recurrence: "FREQ=WEEKLY",
    dst: { skipped: "skip", repeated: "earlier" } } } as const;

let server: Promise<TestPostgres> | undefined;
async function targetDatabase() {
  server ??= startTestPostgres();
  return (await server).database();
}
after(async () => { await (await server)?.stop(); });

const directories: string[] = [];
after(() => { for (const directory of directories) removeTestDirectory(directory); });

function budgetHold(id: string, at: number): ModelBudgetReservation {
  const date = new Date(at);
  return { id, workspace: "default", actor: "u-ada", meter: "service", month: Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1),
    at, expiresAt: at + 60_000, estimateMicros: 20, place: { type: "rtc.call", id: "call-move" } };
}

async function seeded() {
  const directory = mkdtempSync(join(tmpdir(), "workspace-move-"));
  directories.push(directory);
  const database = openDatabase(directory, workspaceMigrations);
  const files = sqliteFiles(database);
  // A person already deleted the guide. Its enrollment still identifies the original sheet.
  await files.claimFirstDayPair("default", "u-ada", { guide: "deleted-guide", checklist: "sheet" });
  await files.withdrawFirstDay("default", "skipped-samples");
  await files.rememberMinutesDocument("default", "u-ada", "meeting-notes", 4, "deleted-minutes-doc");
  const accounts = sqliteAccounts(database);
  const now = 1_795_178_678_700;
  const contacts = sqliteContacts(database);
  await contacts.archive("default", "u-ada", {
    reason: "deleted", deletedAt: now,
    contact: { id: "archived-1", version: 2, name: { full: "Avery Example" }, emails: ["avery@example.test"],
      phones: [], addresses: [], sources: [{ provider: "personal", id: "archived-1" }] },
  });
  await contacts.dismissPair("default", "u-ada", JSON.stringify(["contact-a", "contact-b"]));
  await files.put("default", "u-ada", { id: "folder", name: "Studio", kind: "folder", parentId: null, createdAt: now, modifiedAt: now, starred: true });
  await files.put("default", "u-ada", { id: "sheet", name: "Budget", kind: "sheet", parentId: "folder", createdAt: now + 1, modifiedAt: now + 2, savedAt: now + 2, preview: "Item\tCost" });
  await files.putContent("default", "sheet", { kind: "snapshot", body: '{"id":"sheet"}' });
  // OD1: a part the sheet owns (migration 826), with a size past 32 bits.
  await files.putPart("default", { fileId: "sheet", name: "c".repeat(64), sha256: "c".repeat(64), size: 5_000_000_000, mediaType: "image/png", fileName: "chart.png", blob: "sheet.part-1", createdBy: "u-ada", createdAt: now + 3 });
  // OD2: a part of the sheet that Ada is freeing (migration 842), with the bytes it still has.
  await files.putPart("default", { fileId: "sheet", name: "d".repeat(64), sha256: "d".repeat(64), size: 20, mediaType: "image/png", blob: "sheet.part-2", createdBy: "u-ada", createdAt: now + 3, offeredAt: now + 4 });
  await files.freeParts("default", "sheet", ["d".repeat(64)], "u-ada", now + 5);
  // OD3: an upload folder by app and place, and where the sheet was sent (migration 840), with a time past 32 bits.
  await files.claimUploadFolder("default", "u-ada", "chat", "conversation-1", "folder");
  await files.recordSent("default", "sheet", { app: "chat", place: "conversation-1", resource: "chat.conversation", name: "Studio", by: "u-ada", at: now + 7 });
  // BP55 Step 1: Drive file version, approval lock, approval request, step and immutable history (migration 600).
  await files.putFileVersion("default", {
    id: "ver-move-1", fileId: "sheet", versionNumber: 1, contentRevision: now + 2,
    contentHash: "a".repeat(64), size: 14, createdBy: "u-ada", createdAt: now + 2, note: "Initial",
  });
  await files.putFileLock("default", {
    fileId: "sheet", locked: true, lockedBy: "u-grace", lockedAt: now + 5,
    lockReason: "approved", lockedForApprovalId: "appr-move-1", note: "Approved",
  });
  await files.putFileApproval("default", {
    id: "appr-move-1", fileId: "sheet", status: "approved", mode: "sequential",
    versionNumber: 1, versionId: "ver-move-1", contentRevision: now + 2, contentHash: "a".repeat(64),
    requestedBy: "u-ada", message: "Please approve Q4 budget", dueAt: now + 86_400_000,
    lockOnRequest: false, resetCount: 0, approvalSummary: "Approved by Grace on 2026-12-06, version 1",
    createdAt: now + 3, updatedAt: now + 5, completedAt: now + 5,
  });
  await files.putFileApprovalStep("default", {
    id: "step-move-1", approvalId: "appr-move-1", stepOrder: 0, targetKind: "user",
    targetId: "u-grace", targetLabel: "Grace", requireAll: false, resolvedUserIds: ["u-grace"],
    decision: "approved", comment: "Looks great", decidedBy: "u-grace", decidedAt: now + 5, memberDecisions: [],
  });
  await files.addFileApprovalHistory("default", {
    id: "hist-move-1", approvalId: "appr-move-1", fileId: "sheet", versionNumber: 1,
    eventKind: "completed", actorId: "u-grace", detail: { summary: "Approved by Grace on 2026-12-06, version 1" },
    createdAt: now + 5,
  });
  await files.put("default", "u-grace", { id: "upload", name: "notes.txt", kind: "upload", parentId: null, createdAt: now, modifiedAt: now, mediaType: "text/plain", size: 12 });
  await files.putContent("default", "upload", { kind: "bytes", mediaType: "text/plain" });
  await files.atomically(async (store) => {
    await store.put("default", "u-ada", { id: "project", name: "Team", kind: "project", parentId: null, createdAt: now + 3, modifiedAt: now + 3 });
    await store.createTeamDrive("default", "project", "u-ada");
    await store.putTeamDriveMember("default", "project", "u-grace", null);
    const [drive] = await store.teamDrives("default", "u-ada");
    await store.putTeamDriveSettings("default", { ...drive, settings: { ...drive.settings, allowViewerCopies: false } });
    await store.putTeamDriveGovernance("default", "project", {
      ownerDepartmentId: "dept-eng",
      defaultAudience: "departments",
      defaultAudienceRole: "viewer",
      defaultDepartmentIds: ["dept-eng"],
      accessApproval: {
        approverSource: "department_heads",
        requiredApprovals: 2,
        approverUserIds: [],
        departmentId: null,
        allowCrossDepartmentRequests: true,
        allowCrossOrganizationRequests: false,
      },
      publishApproval: {
        enabled: true,
        approverSource: "drive_managers",
        requiredApprovals: 2,
        approverUserIds: [],
        departmentId: null,
        defaultLabelId: null,
        lockOnPublish: true,
      },
    }, drive.settingsVersion + 1);
  });
  await files.putPublishSubmission({
    id: "pub-move-1",
    workspace: "default",
    requestId: "req-pub-move-1",
    sourceFileId: "sheet",
    sourceFileName: "Budget",
    sourceRevision: now + 2,
    targetDriveId: "project",
    targetDriveName: "Team",
    submitterId: "u-ada",
    submitterName: "Ada",
    note: "Ready to publish Q4 budget",
    status: "waiting",
    requiredApprovals: 2,
    approvedCount: 1,
    createdAt: now + 4,
    updatedAt: now + 5,
  });
  // Ada shares her folder with Grace, who stars it; Ada keeps its people's list to editors.
  const access = sqliteAccess(database);
  await access.putGrant("default", { type: "drive.file", resource: "folder", subject: { kind: "user", id: "u-grace" }, role: "commenter", grantedBy: "u-ada", grantedAt: now });
  await access.putSetting("default", { type: "drive.file", resource: "folder", key: "collaborators.view", value: "editor", changedBy: "u-ada", changedAt: now }, 0);
  await access.putPart("default", {
    type: "office.part", id: "protected-total", parent: "sheet", kind: "sheet.range", name: "Totals", line: { edit: "named" },
    createdBy: "u-ada", createdAt: now, changedBy: "u-ada", changedAt: now, version: 1,
  }, 0);
  // BP74: Decision rights rules, atomic daily cap + usage, and AX1 agent decision delegation in unified authorization.
  const decisionRights = sqliteDecisionRights(database);
  await decisionRights.putRule({
    id: "dr-rule-move-1",
    workspaceId: "default",
    decisionTypeId: "expense-exception",
    name: "Expense exceptions up to 500",
    priority: 10,
    departmentId: "dept-eng",
    includeDescendants: true,
    condition: { departmentId: "dept-eng", includeDescendants: true, maxAmount: 500, currency: "USD" },
    deciders: [{ kind: "user", id: "u-ada" }],
    consulted: [{ kind: "user", id: "u-grace" }],
    informed: [],
    agentDecision: "with_review",
    createdBy: "u-ada",
    updatedBy: "u-ada",
    createdAt: now,
    updatedAt: now,
    version: 1,
  });
  await decisionRights.consumeWithoutReviewDailyCap({
    workspaceId: "default",
    scopeKey: "expense-exception::u-ada",
    dayKey: "2026-12-09",
    dailyCap: 5,
    usage: {
      id: "dr-usage-move-1",
      workspaceId: "default",
      decisionId: "dec-move-1",
      decisionTypeId: "expense-exception",
      ruleId: "dr-rule-move-1",
      scopeKey: "expense-exception::u-ada",
      dayKey: "2026-12-09",
      mode: "without_review",
      agentId: "agent:move-1",
      delegatingUserId: "u-ada",
      delegationId: "dr-del-move-1",
      amount: 250,
      currency: "USD",
      metadata: { source: "move-test" },
      createdAt: now,
    },
  });
  await decisionRights.putDelegation({
    id: "dr-del-move-1",
    workspaceId: "default",
    delegatingUserId: "u-ada",
    agentId: "agent:move-1",
    decisionTypeId: "expense-exception",
    departmentId: "dept-eng",
    maxAmount: 500,
    currency: "USD",
    allowWithoutReview: false,
    status: "active",
    createdAt: now,
    updatedAt: now,
    version: 1,
  });
  await files.putMark("default", "u-grace", "folder", { starred: true });
  await accounts.putUser({ id: "u-ada", name: "Ada", email: "ada@example.com" }, now);
  await accounts.link("https://issuer", "ada", "u-ada");
  database.prepare("INSERT INTO memberships (workspace_id, user_id, role, state, source, joined_at) VALUES ('default', 'u-ada', 'owner', 'active', 'first', ?)").run(now);
  const organization = sqliteOrganization(database);
  await organization.putGroup({ workspace: "default", id: "sales", name: "Sales", email: "sales@example.com", createdAt: now });
  await organization.addGroupMember("default", "sales", "user", "u-ada", "owner");
  await organization.putGroupSettings({
    workspace: "default", groupId: "sales", joinPolicy: "ask", postPolicy: "members", archiveVisibility: "organization",
    discoverable: true, collaborativeInbox: true, moderationPolicy: "new_members", distributionEnabled: true,
    updatedAt: now, updatedBy: "u-ada",
  });
  await organization.putGroupTopic({
    id: "topic-move-1", workspace: "default", groupId: "sales", subject: "Q4 Pipeline", authorId: "u-ada",
    moderationState: "approved", status: "in_progress", assigneeId: "u-ada", resolutionNote: "Tracking deals",
    createdAt: now, updatedAt: now + 5, lastPostAt: now + 5,
  });
  await organization.putGroupPost({
    id: "post-move-1", workspace: "default", groupId: "sales", topicId: "topic-move-1", authorId: "u-ada",
    body: "Initial pipeline update.", source: "web", moderationState: "approved", createdAt: now,
  });
  await organization.putGroupJoinRequest({
    id: "jr-move-1", workspace: "default", groupId: "sales", userId: "u-ada", message: "Join sales list",
    state: "approved", reviewedBy: "u-ada", reviewedAt: now + 2, createdAt: now,
  });
  await organization.putTargetAudience({
    id: "aud-move-1", workspace: "default", name: "All Sales", description: "Sales team audience",
    groupIds: ["sales"], departmentTargets: [], entireOrganization: false, isDefault: true,
    createdBy: "u-ada", createdAt: now, updatedAt: now,
  });
  await organization.putGroup({ workspace: "default", id: "dept-group:dept-eng:subtree", name: "Engineering and below", createdAt: now, kind: "department", departmentId: "dept-eng", includeDescendants: true });
  await organization.setGroupUserMembers("default", "dept-group:dept-eng:subtree", ["u-ada"]);
  await organization.putGroup({ workspace: "default", id: "dyn-vp-eng", name: "VP Engineering Dynamic", createdAt: now, kind: "dynamic" });
  await organization.putDynamicGroupRule({
    workspaceId: "default", groupId: "dyn-vp-eng",
    rule: { op: "eq", attribute: "title", value: "VP Engineering" },
    expression: 'title == "VP Engineering"',
    lastEvaluatedAt: now, memberCount: 1, updatedAt: now, updatedBy: "u-ada",
  });
  await organization.setGroupUserMembers("default", "dyn-vp-eng", ["u-ada"]);
  await organization.putMemberCustomAttribute({
    workspaceId: "default", userId: "u-ada", key: "clearance", value: "L3", updatedAt: now, updatedBy: "u-ada",
  });
  await organization.putTrustedDomain("default", { domain: "partner.example", note: "Trusted partner", addedBy: "u-ada", addedAt: now });
  await organization.createDepartment({ id: "dept-eng", workspaceId: "default", parentId: null, name: "Engineering", code: "ENG", sortOrder: 0, path: "/dept-eng", state: "active", createdAt: now, updatedAt: now, version: 1 });
  await organization.setDepartmentChatSpace("default", "dept-eng", "space-eng-1", true, now + 1, 2);
  await organization.createDepartment({ id: "dept-core", workspaceId: "default", parentId: "dept-eng", name: "Core", code: "ENG-CORE", sortOrder: 0, path: "/dept-eng/dept-core", state: "active", createdAt: now, updatedAt: now, version: 1 });
  await organization.setDepartmentHeads("default", "dept-eng", ["u-ada"]);
  await organization.setMemberDepartments("default", "u-ada", "dept-core", ["dept-eng"], now);
  await organization.updateMemberProfile("default", "u-ada", { title: "VP Engineering", employeeId: "E-001", costCenter: "CC-ENG" });
  await organization.putAdminScope({ id: "scope-eng", workspaceId: "default", principalKind: "user", principalId: "u-ada", role: "department_admin", scopes: [{ departmentId: "dept-eng", includeDescendants: true }], privileges: ["departments.manage", "settings.department"], createdAt: now, createdBy: "u-ada", updatedAt: now, version: 1 });
  // BP57 admin roles, scoped role assignments, functional org roles, holders (dept + root), and SoD conflict.
  await organization.createAdminRole({
    id: "ar-move-1", workspaceId: "default", name: "Sales Chat Ops", description: "Chat policy and audit for Sales",
    prebuilt: false, privileges: ["chat.policy.manage", "audit.read"], departmentScopable: true,
    createdAt: now, createdBy: "u-ada", updatedAt: now, version: 1,
  });
  await organization.saveAdminRoleAssignment({
    id: "ara-move-1", workspaceId: "default", roleId: "ar-move-1", principalKind: "user", principalId: "u-ada",
    scopeKind: "department", scopes: [{ departmentId: "dept-eng", includeDescendants: true }],
    createdAt: now, createdBy: "u-ada", updatedAt: now, version: 1,
  });
  await organization.createOrgRole({
    id: "or-fin", workspaceId: "default", name: "Finance partner", description: "Finance approver",
    approvalLimit: { amount: 50000, currency: "USD" }, attributes: { tier: "regional" },
    createdAt: now, createdBy: "u-ada", updatedAt: now, version: 1,
  });
  await organization.createOrgRole({
    id: "or-bud", workspaceId: "default", name: "Budget owner", description: "Budget requester",
    createdAt: now, createdBy: "u-ada", updatedAt: now, version: 1,
  });
  await organization.putOrgRoleHolder({
    id: "orh-move-1", workspaceId: "default", roleId: "or-fin", departmentId: "dept-eng", userId: "u-ada",
    scope: "department_and_below", createdAt: now, createdBy: "u-ada", updatedAt: now,
  });
  await organization.putOrgRoleHolder({
    id: "orh-move-root", workspaceId: "default", roleId: "or-fin", departmentId: null, userId: "u-ada",
    scope: "department_and_below", createdAt: now, createdBy: "u-ada", updatedAt: now,
  });
  await organization.putOrgRoleConflict({
    id: "orc-move-1", workspaceId: "default", roleAId: "or-bud", roleBId: "or-fin", reason: "Requester cannot approve own spend",
    createdAt: now, createdBy: "u-ada",
  });
  await accounts.putSession("session", "u-ada", now, now + 1000);
  await accounts.putAttempt({ state: "state", method: "oidc", memo: "{}", returnTo: "", createdAt: now });
  await accounts.addAdministrator("ada@example.com", now);
  await accounts.claimAdministrator("ada@example.com", "u-ada");
  const sso = sqliteSso(database);
  await sso.create({
    id: "idp-move", workspace: "default", protocol: "saml", name: "Acme SAML", enabled: true, domains: ["acme.example"],
    idpEntityId: "https://idp.acme.example/metadata", ssoUrl: "https://idp.acme.example/sso",
    certificatePem: "-----BEGIN CERTIFICATE-----\nMOVE\n-----END CERTIFICATE-----", version: 1, createdBy: "u-ada", createdAt: now, updatedAt: now,
  });
  await sso.claimAssertion("idp-move", "_moved-assertion", now + 60_000, now);
  const scim = sqliteScim(database);
  await scim.createToken({
    id: "scim-tok-move", workspace: "default", name: "Okta Move", prefix: "owscim_scim-tok",
    salt: "0011223344556677", tokenHash: "deadbeef00112233445566778899aabb", createdBy: "u-ada", createdAt: now,
  });
  await scim.putMapping({
    workspace: "default", resourceType: "User", resourceId: "u-ada", externalId: "okta-ext-ada", updatedAt: now,
  });
  // Ada let an app act for her, which the organization trusts.
  const apps = sqliteApps(database);
  await apps.putClient({ id: "app", name: "Notes app", redirectUris: ["http://127.0.0.1/callback"], createdAt: now });
  await apps.setPolicy("default", "app", "trusted", "u-ada", now, {
    audience: { everyone: false, users: ["u-ada"], groups: ["g-eng"], departments: ["dept-eng"] },
    allowedToolsets: ["drive", "office"],
    readOnly: true,
    blockedSensitivityLabels: ["Confidential"],
  });
  await apps.putGrant({ id: "grant", workspace: "default", userId: "u-ada", clientId: "app", scopes: ["read"], createdAt: now });
  await apps.putGrantItem({ id: "item", grant: "grant", acts: ["read"], resource: { kind: "drive.file", id: "sheet" },
    confirm: false, source: "consent", grantedBy: "u-ada", createdAt: now }, true);
  await apps.putCode({ id: "code", kind: "code", clientId: "app", scopes: ["read"], state: "approved", grantId: "grant", createdAt: now, expiresAt: now + 1000 });
  await apps.putToken("token", "grant", "access", now, now + 1000);
  assert.equal(await apps.approveTaskOnce("default", "mention-task"), true);
  // Ada appointed her agent to host one call, and a request made under the appointment is bound to it (AX1).
  const delegations = sqliteDelegations(database);
  assert.equal(await delegations.add({ id: "delegation", workspace: "default", place: { type: "rtc.call", id: "call" }, role: "host", agent: { kind: "personal", id: "agent-ada", name: "Mochi", person: "u-ada" },
    appointedBy: "u-ada", free: ["rtc.hand.lower"], ask: ["rtc.participant.remove"], never: [], source: "consent", startsAt: now, expiresAt: now + 1000, revision: 1 }, now), true);
  assert.equal(await delegations.bind("default", "request:q1", "delegation", now), "delegation");
  await sqliteAutomation(database).addMentionTask({ id: "mention-task", workspace: "default", conversation: "room", thread: "root", message: "root",
    author: "u-ada", connector: "agent", files: [], state: "queued", sequence: 0, createdAt: now, grantExpiresAt: now + 1000,
    reach: { capability: "automation.mentiontask.dispatch", channel: "automation", items: [], targets: [], uses: [] } });
  // BP52 data sync tables (migration 585): connection, published node, version, parent+child grant (self-FK), schema baseline & freshness.
  const auto = sqliteAutomation(database);
  await auto.putDataConnection({
    id: "dc-move-1", workspace: "default", layer: "organization", name: "Warehouse Replica", description: "Read replica",
    kind: "postgres", address: "replica.internal:5432/analytics", config: { host: "replica.internal", port: 5432, database: "analytics", user: "ro" },
    accessMode: "read_only", allowAdhocSql: false, maxConcurrentQueries: 2,
    allowedRunWindow: { startHour: 22, endHour: 6, timezone: "UTC", daysOfWeek: [1, 2, 3, 4, 5] },
    enabled: true, runCount: 3, lastUsedAt: now + 5, version: 1, createdAt: now, createdBy: "u-ada", updatedAt: now, updatedBy: "u-ada",
  });
  await auto.putDataNode({
    id: "dn-move-1", workspace: "default", connectionId: "dc-move-1", layer: "organization",
    name: "Monthly Revenue", icon: "database", description: "Revenue by department", kind: "database_query", accessMode: "read",
    currentVersion: 1, enabled: true, adminContact: "data@example.com", createdAt: now, createdBy: "u-ada", updatedAt: now, updatedBy: "u-ada",
  });
  await auto.putDataNodeVersion({
    workspace: "default", nodeId: "dn-move-1", version: 1,
    spec: { queryTemplate: "SELECT dept, amount FROM revenue WHERE dept = :dept" },
    parameterSchema: [{ name: "minAmount", label: "Minimum", type: "number", required: false }],
    callerBindings: { dept: "caller.department" }, allowedTables: ["revenue"], allowedColumns: ["dept", "amount"],
    rowLimit: 500, sensitivityLabelId: "lbl-move-1", createdAt: now, createdBy: "u-ada",
  });
  await auto.putDataNodeGrant({
    id: "dng-parent", workspace: "default", nodeId: "dn-move-1", subjectKind: "department", subjectId: "dept-sales",
    includeDescendants: true, canRegrant: true, allowAdhocSql: false, grantedBy: "u-ada", grantedAt: now,
  });
  await auto.putDataNodeGrant({
    id: "dng-child", workspace: "default", nodeId: "dn-move-1", parentGrantId: "dng-parent",
    subjectKind: "department", subjectId: "dept-east", includeDescendants: false, canRegrant: false, allowAdhocSql: false,
    grantedBy: "u-ada", grantedAt: now + 1,
  });
  await auto.putDataSyncSchema({
    workspace: "default", flowId: "flow-move-1", stepKey: "syncStep",
    columns: [{ name: "amount", type: "number" }, { name: "dept", type: "string" }], updatedAt: now,
  });
  await auto.putFileSyncFreshness({
    workspace: "default", fileId: "sheet", flowId: "flow-move-1", flowName: "Revenue Sync",
    nodeId: "dn-move-1", nodeName: "Monthly Revenue", syncedAt: now + 10, rowCount: 42, status: "ok",
  });
  // BP52 Step C incoming webhook tables (migration 615): webhook endpoint and replay deduplication row.
  await auto.putIncomingWebhook({
    workspace: "default", id: "wh-move-1", flowId: "flow-move-1", token: "tok_move_public_1234567890abcdef",
    tokenHash: "b".repeat(64), secretRef: "secret:00000000-0000-4000-8000-000000000004",
    hmacMode: "standard_webhooks", hmacConfig: {}, payloadSchema: { type: "object", required: ["orderId"], properties: { orderId: { type: "string" } } },
    maxBodyBytes: 262_144, rateLimitPerMinute: 60, runAsKind: "owner", runAsId: "u-ada", runAsName: "Ada",
    enabled: true, createdBy: "u-ada", createdAt: now, updatedAt: now, rotatedAt: now + 5, lastTriggeredAt: now + 10,
  });
  await auto.claimIncomingWebhookReplay("default", "wh-move-1", "msg_move_1", now, now + 900_000);
  // BP60 Part N pending changes tables (migrations 645-647): pending_changes, prompt_injection_flags, office_direct_secretary_edits.
  const pending = sqlitePendingChanges(database);
  await pending.savePendingChange({
    id: "pc-move-1", workspaceId: "default", ownerUserId: "u-ada", worktreeId: "wt-move-1",
    targetKind: "drive.file", targetId: "sheet", targetLabel: "Budget", summary: "Updated Q4 totals",
    priority: "P1", computedFactsJson: JSON.stringify({ kind: "document", documentKind: "sheet", cellsChanged: 3, summaryLines: ["3 cells changed"] }),
    provenanceJson: JSON.stringify({ triggerKind: "schedule", outsideOrg: false, suggestedByContent: false }),
    requiresDetailReview: false, requireDetailReasonsJson: "[]", canUndo: true, status: "pending",
    shownSnapshotJson: JSON.stringify({ summary: "Updated Q4 totals", computedFacts: { kind: "document", summaryLines: ["3 cells changed"] }, provenance: { triggerKind: "schedule", outsideOrg: false, suggestedByContent: false }, requiresDetailReview: false, requireDetailReasons: [], canUndo: true, capturedAt: now }),
    fingerprint: "fp-move-1", storageBytes: 4096, changesRequestedCount: 0, editedBeforeConfirm: false, knownAt: now - 500, createdAt: now, updatedAt: now,
  });
  await pending.saveInjectionFlag({
    id: "inj-move-1", workspaceId: "default", sourceKind: "mail.message", sourceId: "msg-ext-1",
    outsideOrg: true, matchedRulesJson: JSON.stringify(["override_instructions"]),
    excerptRedacted: "[override_instructions] ignore previous instructions", contentHash: "sha256-move-1", status: "flagged", flaggedAt: now,
  });
  await pending.saveDirectSecretaryEdit({
    id: "dse-move-1", workspaceId: "default", fileId: "sheet", fileKind: "sheet", fileName: "Budget",
    userId: "u-ada", agentId: "agent-ada", agentName: "Mochi", capability: "office.sheet.write",
    beforeRevision: 1, afterRevision: 2, beforeSnapshotJson: JSON.stringify({ id: "sheet", sheets: {} }), createdAt: now,
  });
  // The organization has a service account, with a credential kept as a hash and a token made with it (K6).
  await apps.atomically(async (store) => {
    await store.createServiceAccount({
      id: "sa", workspace: "default", name: "Invoices import", purpose: "Brings invoices in", responsible: "u-ada", scopes: ["read", "write"], grantId: "sa-grant",
      state: "active", version: 1, createdBy: "u-ada", createdAt: now,
    });
    await store.putServiceCredential({ id: "sa-credential", accountId: "sa", kind: "secret", secretHash: "ab".repeat(32), createdBy: "u-ada", createdAt: now });
    await store.putToken("sa-token", "sa-grant", "access", now, now + 1000, "sa-credential");
  });
  const config = sqliteConfig(database);
  const change = { scope: "organization" as const, scopeId: "default", key: "files.maxUploadMegabytes", value: "16", lock: null, version: 1, changedBy: "u-ada", changedAt: now };
  await config.put(change);
  await config.record(change);
  await config.putSecret("s", "sealed", 1, now);
  await config.putExceptionOrder({ workspaceId: "default", key: "copilot.dailyBudget", groupIds: ["sales"], updatedBy: "u-ada", updatedAt: now, version: 1 });
  const platforms = sqliteChatPlatforms(database);
  const speaker = { platform: "slack", workspace: "team", user: "speaker" };
  await platforms.createLink("default", speaker, "u-ada", now);
  await platforms.useLink("default", speaker, now + 1);
  await platforms.issueLinkAddress("a".repeat(64), { organization: "default", speaker, expiresAt: now + 600_000 });
  const disabled = { id: "disabled", appName: "Example app", workspace: "default", platform: "slack", installation: "new-team", state: "off" as const, reason: "revoked" as const, revokedAt: now,
    credentials: {}, createdBy: "u-ada", createdAt: now, updatedAt: now };
  await platforms.create(disabled);
  const signingId = "00000000-0000-4000-8000-000000000002", tokenId = "00000000-0000-4000-8000-000000000003";
  await config.putSecret(signingId, "sealed-signing-fixture", 1, now);
  await config.putSecret(tokenId, "sealed-token-fixture", 1, now);
  await platforms.create({ ...disabled, reason: undefined, revokedAt: undefined, verifiedAt: now, id: "active", installation: "team", state: "active", botUserId: "bot",
    credentials: { signingSecret: { ref: "secret:" + signingId }, botToken: { ref: "secret:" + tokenId } } });
  await platforms.addPair({ installation: "active", conversation: "paired-channel", rule: "rule", outside: "100.000001", native: "native-root" });
  await platforms.claim({ installationId: "active", deliveryId: "early-reply", receivedAt: now, outcome: "private_message", state: "handed",
    privateMessage: { rule: "rule", version: 1, installationRevision: now, message: { installation: "team", conversation: "paired-channel",
      message: "101.000001", thread: "100.000001", speaker, text: "A reply", sentAt: now } } });
  // Chat targets (BR2): a webhook whose address and signing secret are references into the secrets, and a channel the
  // active installation reaches.
  const addressId = "00000000-0000-4000-8000-000000000004", signingSecretId = "00000000-0000-4000-8000-000000000005";
  await config.putSecret(addressId, "sealed-address-fixture", 1, now);
  await config.putSecret(signingSecretId, "sealed-target-signing-fixture", 1, now);
  const targets = sqliteChatTargets(database);
  await targets.create({ id: "target-hook", workspace: "default", platform: "feishu", connection: "webhook", kind: "conversation", name: "Sales",
    secrets: { address: { ref: "secret:" + addressId }, signingSecret: { ref: "secret:" + signingSecretId } }, addressKey: "a".repeat(64),
    audience: { who: "groups", groups: ["sales"] }, tested: { at: now, sent: true }, createdBy: "u-ada", createdAt: now, updatedAt: now }, "feishu · sales");
  await targets.create({ id: "target-channel", workspace: "default", platform: "slack", connection: "app", kind: "conversation", installation: "active",
    conversation: "C0SALES01", workspaceName: "Univer", name: "#sales", secrets: {}, audience: { who: "rules" }, createdBy: "u-ada", createdAt: now, updatedAt: now }, "univer slack · #sales");
  const teamsApp = "00000000-0000-4000-8000-000000000021", bot = "28:" + teamsApp;
  await platforms.create({ ...disabled, id: "teams-app", platform: "teams", installation: teamsApp, state: "active", reason: undefined, revokedAt: undefined,
    privateChannelMessages: true, privateChannelSince: now, botUserId: bot, credentials: { appId: { value: teamsApp }, appSecret: { ref: "secret:" + tokenId } } });
  const tenant = "00000000-0000-4000-8000-000000000022", team = "00000000-0000-4000-8000-000000000023", channel = "19:private@thread.tacv2";
  const teamsTarget = "00000000-0000-4000-8000-000000000024", nonce = "00000000-0000-4000-8000-000000000025";
  await targets.create({ id: teamsTarget, workspace: "default", platform: "teams", connection: "app", kind: "conversation", installation: "teams-app",
    conversation: [tenant, team, channel].join("/"), name: "Board", secrets: {}, audience: { who: "rules" }, createdBy: "u-ada", createdAt: now, updatedAt: now,
    write: { nonce, bot, consent: now, createdAt: now, state: "checking", marker: "00000000-0000-4000-8000-000000000026", search: { cursor: "fixture-next-page" },
      proof: { target: teamsTarget, nonce, channel, team, tenant, message: "1001", user: "00000000-0000-4000-8000-000000000027", at: now, route: "https://smba.trafficmanager.net/emea/" } } }, "microsoft teams · board");
  await sqlitePlatformSchedules(database).add("default", weeklySchedule, "2026-11-01T00:00:00Z");
  await platforms.claim({ installationId: "active", deliveryId: "event", receivedAt: now, outcome: "mention", state: "handed",
    mention: { installation: "team", speaker: { platform: "slack", workspace: "team", user: "speaker" },
      text: "Hello", conversation: "channel", deliveryId: "event", sentAt: now } });
  // A signature taken once, as a platform that signs only its time has it (AP10).
  await platforms.takeSignature("active", "d".repeat(64), now);
  // A kept connection's state and where it resumes, as its holder left them (BR6).
  const held = await platforms.holdConnection("active", "machine/process", now, now);
  const { reason: _starting, ...starting } = held!;
  await platforms.setConnection({ ...starting, state: "connected", since: now, resume: '{"key":"k","resume":"r"}', notes: ["public_bot"], updatedAt: now });
  const platformGrants = sqlitePlatformGrants(database);
  await apps.putClient({ id: "active", name: "Example app", redirectUris: [], createdAt: now });
  await apps.putGrant({ id: "platform-grant", workspace: "default", userId: "u-ada", clientId: "active", scopes: ["read", "write"], createdAt: now });
  await platformGrants.bindAddress("a".repeat(64), "active");
  await apps.putGrantItem({ id: "reply-item", grant: "platform-grant", acts: ["reply"], resource: { kind: "identity.app", id: "active" },
    confirm: false, source: "consent", grantedBy: "u-ada", createdAt: now });
  await platformGrants.bindLink("default", speaker, "platform-grant", "reply-item");
  await platformGrants.bindDelivery("active", "event", "reply-item");
  // A connection to a model provider with its key sealed, a model as its default, a use and one call of it.
  const models = sqliteModels(database);
  await models.putConnection({
    id: "c1", name: "Relay", preset: "openrouter", keyRef: "secret:00000000-0000-4000-8000-000000000001", private: false,
    limits: { concurrency: 2, timeoutMs: 60_000 }, enabled: true, version: 1, createdAt: now, changedAt: now, changedBy: "u-ada",
  });
  await models.putModel({ connection: "c1", model: "small", name: "Small", capabilities: ["chat"], corrected: false, enabled: true });
  await models.rest({ connection: "c1", model: "small" }, now + 60_000);
  await models.putDefault({ kind: "chat", model: { connection: "c1", model: "small" }, changedAt: now, changedBy: "u-ada" });
  await models.putRole({ workspace: "default", role: "chat", model: { connection: "c1", model: "small" }, version: 1, updatedBy: "u-ada", updatedAt: now });
  await models.putUse({ workspace: "default", use: "minutes.summary", enabled: false, followsRole: true, fallbacks: [], version: 1, changedAt: now, changedBy: "u-ada" });
  await models.putUse({ workspace: "default", use: "copilot.chat", enabled: true, followsRole: false, model: { connection: "c1", model: "small" }, fallbacks: [], overrideReason: "Pinned for move test", overrideBy: "u-ada", overrideAt: now, version: 1, changedAt: now, changedBy: "u-ada" });
  await models.putFeature({ workspace: "default", feature: "minutes.notes", enabled: true, noticed: true, version: 1, changedAt: now, changedBy: "u-ada" });
  await models.putArrival({ feature: "minutes.notes", arrivedAt: now, announced: false });
  await models.reserveBudget(budgetHold("paid", now), {});
  await models.reserveBudget(budgetHold("in-progress", now), {});
  await models.settleBudget("paid", {
    id: "u1", workspace: "default", at: now, actor: { id: "u-ada", name: "Ada", kind: "person" }, module: "minutes", use: "minutes.summary", connection: "c1",
    model: "small", operation: "generate", inputTokens: 10, outputTokens: 20, costMicros: 15, durationMs: 400, outcome: "done", requestId: "r1", attempt: 0, meter: "service",
    place: { type: "rtc.call", id: "call-move" },
  });
  // BP54 learning data tables (migrations 620-624): policies, opt-outs, captures, datasets, releases, samples, contributors, exports, erasures, evaluations, rollouts.
  const learning = sqliteLearning(database);
  await learning.putPolicy({ workspace: "default", scopeType: "organization", scopeId: "", app: "*", structureCapture: true, contentCapture: false, version: 1, updatedAt: now, updatedBy: "u-ada" });
  await learning.putOptOut({ workspace: "default", userId: "u-grace", structureOptOut: false, contentOptOut: true, reason: "prefer structure only", updatedAt: now });
  await learning.addCapture({
    id: "cap-move-1", workspace: "default", kind: "trajectory", app: "copilot", departmentId: "dept-eng", userId: "u-ada",
    captureMode: "structure_only", outcome: "approved", modelId: "small", provider: "openrouter",
    capabilityIds: ["drive.file.get"], objectTypes: ["Document"], approvals: [{ capability: "drive.file.get", decision: "approved", at: now }],
    timings: { startedAt: now, endedAt: now + 50, durationMs: 50 }, audience: "org_wide", sensitivityLabels: [], deletedSinceCapture: false, createdAt: now,
  });
  const dsDef = {
    id: "ds-move-1", workspace: "default", name: "Org Trajectories", description: "Tool trajectories", kinds: ["trajectories" as const],
    apps: ["copilot"], departments: ["dept-eng"], excludedProviders: ["openai"],
    deidentificationRules: { replacePerson: true, replaceMoney: true, replaceIdentifier: true },
    ontologyVersion: 2, version: 1, createdAt: now, createdBy: "u-ada", updatedAt: now, updatedBy: "u-ada",
  };
  await learning.putDataset(dsDef);
  await learning.putRelease({
    id: "rel-move-1", workspace: "default", datasetId: "ds-move-1", releaseNumber: 1, status: "exported",
    definitionSnapshot: dsDef, ontologyVersion: 2, deidentificationRules: dsDef.deidentificationRules,
    consentState: { structureCaptureDefault: true, contentCaptureEnabledScopes: [], optedOutUsersExcluded: 0, erasedUsersExcluded: 0 },
    stats: { totalCandidates: 1, includedCount: 1, excludedByProvider: 0, excludedByAudience: 0, excludedByHoldOrDeletion: 0, excludedBySensitivity: 0, excludedByOptOutOrErasure: 0, approvedSamples: 1, rejectedSamples: 0, pendingSamples: 0 },
    reviewers: [{ userId: "u-ada", name: "Ada", reviewedAt: now }], createdAt: now, createdBy: "u-ada", approvedAt: now, exportedAt: now,
  });
  await learning.putSample({
    id: "smp-move-1", workspace: "default", releaseId: "rel-move-1", sampleKind: "trajectories", captureId: "cap-move-1",
    sourceApp: "copilot", sourceDepartmentId: "dept-eng", captureMode: "structure_only",
    payload: { format: "trl_sft", messages: [{ role: "user", content: "Inspect Document" }, { role: "assistant", content: "Called drive.file.get" }] },
    placeholders: { Person: 0 }, reviewStatus: "approved", reviewedBy: "u-ada", reviewedAt: now, createdAt: now,
  });
  await learning.putContributor({ workspace: "default", releaseId: "rel-move-1", userId: "u-ada", sampleCount: 1 });
  await learning.putExport({
    id: "exp-move-1", workspace: "default", releaseId: "rel-move-1", target: "download", format: "trl_jsonl",
    targetConfig: {}, status: "completed", archiveKey: "learning-exp-move-1.zip", archiveSize: 1024,
    archiveSha256: "a".repeat(64), checksums: { "train.jsonl": "b".repeat(64) }, deliveryLocation: "/workspace-api/models/learning/exports/exp-move-1/download",
    createdAt: now, createdBy: "u-ada", completedAt: now,
  });
  await learning.addErasure({
    id: "era-move-1", workspace: "default", userId: "u-grace", requestedBy: "u-grace", reason: "erasure right",
    affectedReleases: [], exportedReleases: [], adminNotice: "No exported releases contained samples from u-grace.",
    capturesPurged: 0, createdAt: now,
  });
  await learning.putEvaluation({
    id: "eval-move-1", workspace: "default", name: "Eval v1", releaseId: "rel-move-1", useId: "minutes.summary",
    baselineModel: { connection: "c1", model: "small" }, candidateModel: { connection: "c1", model: "small" },
    status: "completed", metrics: { totalItems: 1, baselinePassRate: 1, candidatePassRate: 1, baselineAvgScore: 1, candidateAvgScore: 1, baselineAvgLatencyMs: 20, candidateAvgLatencyMs: 18, candidateWins: 0, baselineWins: 0, ties: 1 },
    items: [], createdAt: now, createdBy: "u-ada", completedAt: now,
  });
  await learning.putRollout({
    id: "roll-move-1", workspace: "default", useId: "minutes.summary", departmentId: "dept-eng",
    baselineModel: { connection: "c1", model: "small" }, candidateModel: { connection: "c1", model: "small" },
    evaluationId: "eval-move-1", percentage: 50, status: "active", version: 1, createdAt: now, createdBy: "u-ada", updatedAt: now, updatedBy: "u-ada",
  });
  // BP59 Process Operations + Learning Loop tables (migrations 665-674).
  const processOps = sqliteProcessOps(database);
  await processOps.putAiRelease({
    id: "airel-move-1", workspace: "default", versionNumber: 1, name: "Baseline Release v1", description: "Initial snapshot",
    status: "active",
    config: {
      roles: { chat: { model: { connection: "c1", model: "small" } } },
      useOverrides: {}, taskOverrides: {}, skills: {}, prompts: { "expense.pre_review": "v1" },
      secretaryRules: {}, pendingChangePolicy: {}, attentionPolicy: {}, softwareVersion: "0.1.0",
    },
    createdBy: "u-ada", createdAt: now, promotedAt: now,
  });
  await processOps.putReplay({
    id: "rep-move-1", workspace: "default", releaseId: "airel-move-1", status: "passed",
    budgetEstimateUsd: 0.25, actualCostUsd: 0.21, caseCount: 7,
    tolerance: { maxAccuracyDrop: 0.02, maxRubricDrop: 0.05, maxOutcomeDrop: 0.02, minPairwiseWinOrTieRate: 0.45 },
    scores: {
      overallBaselineAccuracy: 0.95, overallCandidateAccuracy: 0.96, overallBaselineRubric: 0.9, overallCandidateRubric: 0.91,
      overallBaselineOutcome: 0.95, overallCandidateOutcome: 0.96, candidateWins: 2, baselineWins: 0, ties: 5,
      interceptedSideEffects: 7, realSideEffectsExecuted: 0, capturedCasesCount: 0, simulatedCasesCount: 7, byProcess: [],
    },
    failingCases: [], passed: true, ranBy: "u-ada", ranAt: now,
  });
  await processOps.putReleaseRollout({
    id: "rroll-move-1", workspace: "default", releaseId: "airel-move-1", mode: "department", departmentIds: ["dept-eng"],
    guardrails: { processSlug: "expense-claim", minFirstPassYield: 0.85 }, status: "promoted",
    startedBy: "u-ada", startedAt: now, endedAt: now + 10,
  });
  await processOps.addCallTrace({
    id: "trace-move-1", workspace: "default", useId: "copilot.chat", taskId: "task-move-1", processId: "proc-move-1",
    stepName: "pre_review", correlationId: "corr-move-1", releaseId: "airel-move-1", connectionId: "c1", modelId: "small",
    departmentId: "dept-eng", latencyMs: 120, tokensIn: 100, tokensOut: 40, costUsd: 0.001, status: "done",
    fallbackUsed: false, redactedIo: { promptSummary: "Check [MONEY_1]", outputSummary: "approve", redacted: true }, createdAt: now,
  });
  await processOps.putTask({
    id: "task-move-1", workspace: "default", useId: "copilot.chat", name: "Expense Pre-Review", description: "Checks expense policy",
    inputSchema: { type: "object" }, outputSchema: { type: "object" }, metricName: "routing_accuracy",
    ownerUserId: "u-ada", constraints: { privateOnly: false, costCeilingUsd: 0.05 }, createdAt: now, updatedAt: now,
  });
  await processOps.putProcess({
    id: "proc-move-1", workspace: "default", slug: "expense-claim", name: "Expense Claim", sourceKind: "declared",
    sourceRefId: "tmpl-move-1", slo: { maxCycleTimeMs: 86_400_000, minFirstPassYield: 0.9 },
    steps: [{ id: "pre_review", name: "Pre-Review", app: "approvals", aiTaskId: "task-move-1", transitionsTo: ["approve"] }],
    createdAt: now, updatedAt: now,
  });
  await processOps.addProcessInstance({
    id: "pinst-move-1", workspace: "default", correlationId: "corr-move-1", processId: "proc-move-1", departmentId: "dept-eng",
    participantCount: 1, startedAt: now, completedAt: now + 60_000, dueAt: now + 3_600_000, reworkCount: 0,
    modelCostUsd: 0.001, satisfactionScore: 4.8, outcome: "completed", stepDurationsMs: { pre_review: 15_000 },
  });
  await processOps.putProposal({
    id: "prop-move-1", workspace: "default", kind: "flow", targetScope: "personal", targetUserId: "u-ada",
    patternKey: "monday:weekly-sales-report", title: "Automate weekly sales report", description: "4 Mondays running",
    draftPayload: { schedule: "FREQ=WEEKLY;BYDAY=MO" }, evidenceCount: 4, status: "proposed", createdAt: now,
  });
  await processOps.putConsentAck({
    workspace: "default", departmentId: "dept-eng", acknowledgedBy: "u-ada",
    euWorksCouncilConfirmed: true, jpAppiNoticeConfirmed: true, acknowledgedAt: now,
  });
  await processOps.putTrainedAsset({
    id: "asset-move-1", workspace: "default", name: "Expense Pre-Review LoRA v1", baseModel: "Qwen2.5-7B-Instruct",
    baseLicense: "Apache-2.0", sensitivityLabelId: "label-restricted", encryptedRef: "enc://models/asset-move-1",
    status: "evaluated", registeredBy: "u-ada", evaluatedBy: "u-ada", evaluatedAt: now + 5, evaluationRef: "rep-move-1", createdAt: now,
  });
  // BP65 AI disclosure tables (migrations 675-676): policies, own-view prefs, provenance records, editor text marks.
  const aiDisclosure = sqliteAiDisclosure(database);
  await aiDisclosure.putPolicy({
    workspace: "default", explicitEnabled: true, implicitEnabled: true, interactionEnabled: true,
    styles: cloneDefaultStyles(), serviceProviderCode: "OW-MOVE-2026", updatedAt: now, updatedBy: "u-ada",
  });
  await aiDisclosure.putUserPreferences({
    workspace: "default", userId: "u-ada", hideBadgesOwnView: false, updatedAt: now,
  });
  await aiDisclosure.putRecord({
    id: "disc-move-1", workspace: "default", resourceType: "drive.file", resourceId: "sheet",
    contentKind: "media", modelUse: "office.illustration", standards: ["c2pa", "gb45438"],
    humanEdited: false, sourceOrigin: "generated", explicitLabel: "AI-generated",
    serviceProviderCode: "OW-MOVE-2026", createdAt: now, updatedAt: now,
  });
  await aiDisclosure.putTextMark("default", {
    id: "mark-move-1", fileId: "sheet", blockKey: "p-1", excerpt: "Generated summary",
    modelUse: "office.draft", generatedAt: new Date(now).toISOString(), humanEdited: false, revision: 1,
  }, { createdAt: now, updatedAt: now });
  // BP69 AI output feedback tables (migrations 690-693): feedback, requests, prompts, prefs, output registry, chat links.
  const aiFeedback = sqliteAiFeedback(database);
  await aiFeedback.putOutput({
    workspace: "default", outputId: "out-move-1", outputKind: "meeting_minutes", app: "minutes",
    useId: "minutes.summary", taskId: "minutes.summarize", modelId: "gpt-move", skillId: "skill-move-1",
    knowledgeSources: ["drive.file:sheet"], releaseId: "rel-move-1", processId: "proc-move-1",
    processStep: "summarize", correlationId: "corr-move-1", recipientUserId: "u-ada",
    outputTextRedacted: "Summary for [PERSON_1]", createdAt: now,
  });
  await aiFeedback.putChatPlatformLink({
    workspace: "default", installationId: "inst-move-1", conversation: "C-MOVE-1",
    platformMessageId: "1800000001.000100", outputId: "out-move-1", outputKind: "chat_platform_reply",
    runId: "run-move-1", createdAt: now,
  });
  await aiFeedback.putUserPreferences({
    workspace: "default", userId: "u-ada", requestsEnabled: true, updatedAt: now,
  });
  await aiFeedback.putRequest({
    id: "freq-move-1", workspace: "default", status: "active", askerLabel: "IT", createdBy: "u-ada",
    targetKind: "feature", targetId: "minutes", targetLabel: "Meeting minutes",
    targetDepartments: ["dept-eng"], targetGroups: ["sales"],
    startsAt: now, endsAt: now + 86_400_000, maxPerPerson: 2, questionText: "How helpful were these minutes?",
    createdAt: now, updatedAt: now,
  });
  await aiFeedback.putPrompt({
    id: "fprompt-move-1", workspace: "default", requestId: "freq-move-1", userId: "u-ada",
    outputId: "out-move-1", status: "answered", promptedAt: now + 10, resolvedAt: now + 20,
  });
  await aiFeedback.insertFeedback({
    id: "fb-move-1", workspace: "default", userId: "u-ada", departmentId: "dept-core",
    outputId: "out-move-1", outputKind: "meeting_minutes", level: 3, channel: "page",
    verdict: "bad", reasons: ["inaccurate"], note: "Missed the budget decision",
    outputSnapshot: { text: "Summary for [PERSON_1]", redacted: true, app: "minutes" },
    useId: "minutes.summary", taskId: "minutes.summarize", modelId: "gpt-move", skillId: "skill-move-1",
    knowledgeSources: ["drive.file:sheet"], releaseId: "rel-move-1", processId: "proc-move-1",
    processStep: "summarize", correlationId: "corr-move-1", requestId: "freq-move-1",
    evalCandidateState: "accepted", evalCaseId: "eval-move-1", expectedGuidance: "Include final budget figure",
    createdAt: now + 20,
  });
  // BP81 calendar coexistence tables (migrations 710-711): provider connections, external accounts, minimal busy-span cache.
  const calCoex = sqliteCalendarCoexistence(database);
  await calCoex.putProviderConnection({
    id: "cal-conn-move-1", workspace: "default", kind: "microsoft", displayName: "Contoso M365",
    endpointUrl: "https://graph.microsoft.com", clientId: "m365-client-move", secretSealed: "secret:00000000-0000-0000-0000-000000000710",
    abilities: { readEvents: true, writeEvents: true, freeBusy: true, invitations: true, rooms: true, changeNotifications: true },
    orgWriteAllowed: true, enabled: true, createdBy: "u-ada", createdAt: now, updatedAt: now + 5,
  });
  await calCoex.putExternalAccount({
    id: "cal-acct-move-1", workspace: "default", userId: "u-ada", connectionId: "cal-conn-move-1",
    externalAccountLabel: "ada@contoso.test", credentialSealed: "secret:00000000-0000-0000-0000-000000000711",
    userWriteEnabled: true, status: "connected", lastSyncedAt: now + 10, createdAt: now + 1, updatedAt: now + 10,
  });
  await calCoex.replaceExternalBusySpans("default", "cal-acct-move-1", "u-ada", { from: now, to: now + 7_200_000 }, [
    { startAt: now + 600_000, endAt: now + 3_600_000, busyKind: "meeting", fetchedAt: now + 10, expiresAt: now + 86_400_000 },
  ]);
  await calCoex.putProviderConnection({
    id: "cal-google-move", workspace: "default", kind: "google", displayName: "Google Calendar",
    abilities: { readEvents: true, writeEvents: true, freeBusy: true, invitations: true, rooms: false, changeNotifications: false },
    orgWriteAllowed: true, enabled: true, createdBy: "u-ada", createdAt: now, updatedAt: now,
  });
  await calCoex.putExternalAccount({
    id: "google-account-move", workspace: "default", userId: "u-ada", connectionId: "cal-google-move",
    externalAccountLabel: "ada@example.test", userWriteEnabled: true, status: "connected", createdAt: now, updatedAt: now,
  });
  await calCoex.putGoogleEventLink({
    workspace: "default", accountId: "google-account-move", eventId: "removed-meeting", googleId: "remote-meeting",
    etag: "remote-revision", version: 4, cancelRequested: true,
  });
  // BP55 Step 2 approvals tables (migrations 635-639): templates, versions, requests, steps, comments, chat cards, away delegates, agent delegations.
  const approvals = sqliteApprovals(database);
  await approvals.putTemplate({
    id: "tmpl-move-1", workspaceId: "default", slug: "expense-move", name: "Expense Move", description: "Expense claim",
    category: "finance", status: "published", activeVersion: 1, scopeDepartmentId: null,
    departmentOverrides: [], submitterAudience: { kind: "everyone" },
    formSchema: { amountFieldId: "total", defaultCurrency: "USD", fields: [{ id: "total", label: "Total", type: "currency", required: true }] },
    chainSpec: { nodes: [{ id: "s1", kind: "step", label: "Manager", mode: "any_one", target: { kind: "manager", level: 1 } }] },
    specialCases: defaultSpecialCases(), timeoutConfig: defaultTimeoutConfig(),
    reportingBaseFileId: null, reportingBaseTableId: null, templateAdminIds: ["u-ada"], flowId: null,
    createdBy: "u-ada", createdAt: now, updatedAt: now, publishedAt: now,
  });
  await approvals.putTemplateVersion({
    id: "tmplv-move-1", workspaceId: "default", templateId: "tmpl-move-1", versionNumber: 1, name: "Expense Move",
    description: "Expense claim",
    formSchema: { amountFieldId: "total", defaultCurrency: "USD", fields: [{ id: "total", label: "Total", type: "currency", required: true }] },
    chainSpec: { nodes: [{ id: "s1", kind: "step", label: "Manager", mode: "any_one", target: { kind: "manager", level: 1 } }] },
    specialCases: defaultSpecialCases(), timeoutConfig: defaultTimeoutConfig(),
    departmentOverrides: [], submitterAudience: { kind: "everyone" }, flowId: null, createdBy: "u-ada", createdAt: now,
  });
  await approvals.putRequest({
    id: "areq-move-1", workspaceId: "default", templateId: "tmpl-move-1", templateVersion: 1, subjectKind: "template",
    subjectRefId: null, title: "Q4 Travel", requesterId: "u-ada", requesterDepartmentId: "dept-core", status: "pending",
    formValues: { total: 12000 }, attachments: [], copyToUserIds: [], currentStepIndex: 0, resolvedChain: {},
    resubmissionCount: 0, createdAt: now, updatedAt: now, completedAt: null,
  });
  await approvals.putStep({
    id: "astep-move-1", workspaceId: "default", requestId: "areq-move-1", stepOrder: 0, label: "Manager",
    mode: "any_one", status: "active", targetSpec: { kind: "users", userIds: ["u-grace"] },
    assignedUserIds: ["u-grace"], assignedMeta: [{ userId: "u-grace" }], activeAt: now, dueAt: now + 86_400_000,
    remindedAt: null, escalatedAt: null, decisions: [], ap3RequestId: null, notes: [],
  });
  await approvals.addComment({
    id: "acom-move-1", workspaceId: "default", requestId: "areq-move-1", authorId: "u-ada",
    body: "Please review Q4 travel", kind: "comment", createdAt: now + 1,
  });
  await approvals.putChatCard({
    workspaceId: "default", messageId: "acard-msg-1", conversationId: "studio", requestId: "areq-move-1",
    stepId: "astep-move-1", recipientUserId: "u-grace", createdAt: now + 2,
  });
  await approvals.putAwayDelegate({
    workspaceId: "default", userId: "u-grace", delegateUserId: "u-ada", startsAt: now, endsAt: now + 86_400_000,
    reason: "Annual leave", active: true, updatedAt: now,
  });
  await approvals.putAgentDelegation({
    id: "adel-move-1", workspaceId: "default", userId: "u-grace", templateId: "tmpl-move-1", agentId: null,
    allowApprove: true, allowDecline: false, maxAmount: 500, currency: "USD", expiresAt: now + 86_400_000,
    active: true, createdAt: now, updatedAt: now,
  });
  // BP73 decisions tables (migrations 705-707): decisions, options, option versions, materials, actions, source links, proposals.
  const decisions = sqliteProjectRecords(database);
  const decNowIso = new Date(now).toISOString();
  await decisions.putDecision({
    id: "dec-move-1", workspaceId: "default", question: "Choose supplier A or B for Q1?", typeId: "supplier_selection",
    state: "open", sourcePath: "manual", source: { path: "manual", module: "projects" }, ownerId: "u-ada",
    deciderIds: ["u-ada"], consultedIds: ["u-grace"], informedIds: [], deadlineAt: new Date(now + 86_400_000).toISOString(),
    chosenOptionId: null, chosenOptionVersion: null, decidedBy: null, decidedByKind: null, decidedAt: null,
    rationale: null, rationaleDraftedByAi: false, conditions: [], scope: "this_case_only", reversibility: "reversible",
    departmentId: "dept-eng", projectId: "project", sensitivityLabelId: null, expectedOutcome: "On-time Q1 supply",
    time: { deadlineAt: new Date(now + 86_400_000).toISOString() },
    contextCompleteness: { score: 0.8, workspaceItemsCount: 1, outsideReferencesCount: 0, bySourcePath: { manual: 1 }, knownGaps: [], partialOutsideWorkspace: false },
    reopenCount: 0, recommendations: [], agentDecision: null, policiesApplied: [], exceptions: [], assumptions: [],
    dependsOnIds: [], outcomeSteps: [], fields: { quarter: "Q1" }, version: 1, createdBy: "u-ada", createdAt: now, updatedAt: now,
  });
  await decisions.putOption({
    id: "dopt-move-1", workspaceId: "default", decisionId: "dec-move-1", title: "Supplier B",
    currentVersion: 2, createdAt: now, updatedAt: now + 2,
  });
  await decisions.putOptionVersion({
    id: "doptv-move-1", workspaceId: "default", decisionId: "dec-move-1", optionId: "dopt-move-1",
    version: 1, summary: "80% SLA guarantee", cost: "$10,000", createdAt: now,
  });
  await decisions.putOptionVersion({
    id: "doptv-move-2", workspaceId: "default", decisionId: "dec-move-1", optionId: "dopt-move-1",
    version: 2, summary: "85% SLA guarantee with rush clause", risks: ["Lead time"], cost: "$10,500", needs: ["Legal sign-off"], createdAt: now + 2,
  });
  await decisions.putMaterial({
    id: "dmat-move-1", workspaceId: "default", decisionId: "dec-move-1", kind: "sheet", title: "Budget",
    knownAt: decNowIso, sourceResourceType: "drive.file", sourceResourceId: "sheet", sourcePath: "manual",
    stale: false, addedBy: "u-ada", addedAt: now + 3,
  });
  await decisions.putAction({
    id: "dact-move-1", workspaceId: "default", decisionId: "dec-move-1", kind: "approval", title: "Q4 Travel",
    resource: { workspace: "default", type: "approvals.request", id: "areq-move-1" },
    driver: "workspace", driverName: "approvals", status: "pending", gradedOutcome: "unknown",
    linkedBy: "u-ada", linkedAt: now + 4,
  });
  await decisions.putSourceLink({
    id: "dsrc-move-1", workspaceId: "default", decisionId: "dec-move-1", sourceKind: "approval",
    sourceModule: "approvals", sourceType: "approvals.request", sourceId: "areq-move-1",
    externalSourceKey: "approval:areq-move-1", createdAt: now + 4, updatedAt: now + 4,
  });
  await decisions.putProposal({
    id: "dprop-move-1", workspaceId: "default", status: "pending", sourceKind: "minutes",
    sourceModule: "minutes", sourcePath: "model",
    sourceRef: { workspace: "default", type: "minutes.summary", id: "sum-move-1" },
    externalSourceKey: "minutes:sum-move-1:0", question: "Adopt quarterly vendor audits?",
    ownerId: "u-ada", deciderIds: ["u-ada"], consultedIds: ["u-grace"], informedIds: [],
    participantIds: ["u-ada", "u-grace"], options: [{ title: "Approve", summary: "Run audits every quarter" }],
    materials: [{ kind: "minutes", title: "Meeting minutes", knownAt: decNowIso }],
    confirmAsDecided: true, createdBy: "u-ada", createdAt: now + 5, updatedAt: now + 5,
  });
  // BP89 decision evidence & recommendation labels tables (migrations 715-717).
  const decisionEvidence = sqliteDecisionEvidence(database);
  await decisionEvidence.insertEvidence({
    id: "dev-move-1", workspaceId: "default", decisionId: "dec-move-1", kind: "position",
    stance: "agree_with_conditions", optionId: "dopt-move-1", optionVersion: 2,
    anchor: {
      resource: { workspace: "default", type: "drive.file", id: "sheet" },
      anchor: { kind: "comment", subUnitId: "sheet-1", threadId: "th-1", commentId: "cm-1", quote: { exact: "85% is fine, this order only" } },
      revision: "rev-1",
    },
    quote: { exact: "85% is fine, this order only" },
    authorId: "u-grace", authorKind: "person", validFrom: now + 5, validTo: null, recordedAt: now + 5, supersededAt: null,
    assertion: "stated", conditions: ["This order only", "Full year paid in advance"], scope: "this_case_only",
    provenance: {
      wasAttributedTo: "u-grace",
      wasGeneratedBy: { kind: "person_act", actorId: "u-grace" },
      wasDerivedFrom: [],
      generatedAtTime: new Date(now + 5).toISOString(),
      assertion: "stated",
    },
    summary: "Manager agreed with prepayment condition.",
  });
  await decisionEvidence.putRecommendationLabel({
    id: "drl-move-1", workspaceId: "default", decisionId: "dec-move-1", recommendationId: "rec-move-1",
    optionId: "dopt-move-1", recommendedVersion: 1, chosenOptionId: "dopt-move-1", chosenVersion: 2,
    adoptionLabel: "modified_then_adopted",
    preferencePair: { optionId: "dopt-move-1", recommendedVersion: 1, finalVersion: 2, proposingEvidenceId: "dev-move-1" },
    byId: "agent:sales", byKind: "agent", onBehalfOf: "u-ada", decidedAt: now + 6, recordedAt: now + 6,
  });
  // BP77 cross-system stage timings, graded outcomes, and bitemporal outcome ladder steps (migrations 725-727).
  const crossOutcomes = sqliteCrossSystemOutcomes(database);
  await crossOutcomes.putStageTiming({
    id: "stg-move-1", workspaceId: "default", correlationId: "corr-move-1", decisionId: "dec-move-1",
    flowRunId: "run-move-1", stepKey: "draft-proposal", stageTimeClass: "model_processing",
    durationMs: 1250, startedAt: now, endedAt: now + 1250, modelUse: "copilot.chat",
    metadata: { departmentId: "dept-eng" },
  });
  await crossOutcomes.putGradedOutcome({
    id: "out-move-1", workspaceId: "default", correlationId: "corr-move-1", decisionId: "dec-move-1",
    connectionId: "crm-conn-1", operationId: "quotes.create", confirmationMethod: "erp_business_event",
    gradedOutcome: "completed_in_business_terms", receipt: { invoiceId: "inv-42" },
    externalRecord: { label: "Quote 42", recordId: "q-42", href: "https://crm.example/q-42", systemName: "CRM", connectionId: "crm-conn-1", lastSeenStatus: "paid", lastSeenAt: decNowIso },
    validFrom: now + 2000, recordedAt: now + 2500, aiOutputId: "ai-out-move-1", taskId: "task-move-1",
  });
  await crossOutcomes.putOutcomeStep({
    id: "ostep-move-1", workspaceId: "default", decisionId: "dec-move-1", stepKey: "accepted_by_customer",
    stepOrder: 3, label: "Accepted by customer", gradedOutcome: "accepted", status: "reached",
    validFrom: now + 3000, recordedAt: now + 3000, actorId: "u-ada", actorKind: "person",
    metadata: { source: "crm" },
  });
  // BP78 cross-system trace spans, external record references, and declared process drivers (migrations 745-746).
  const crossTraces = sqliteCrossSystemTraces(database);
  await crossTraces.putSpan({
    id: "span-move-1", workspaceId: "default",
    traceId: "4bf92f3577b34da6a3ce929d0e0e4736", spanId: "00f067aa0ba902b7",
    correlationId: "corr-move-1", traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
    direction: "outbound", channel: "http", operationName: "crm.opportunity.get",
    connectionId: "crm-conn-1", decisionId: "dec-move-1", flowRunId: "run-move-1",
    stageTimeClass: "outside_call", status: "ok", startedAt: now, endedAt: now + 320, durationMs: 320,
    externalRecord: { label: "Opp 101", recordId: "opp-101", connectionId: "crm-conn-1", systemName: "CRM", lastSeenStatus: "Negotiation", lastSeenAt: decNowIso },
    metadata: { httpStatus: 200 },
  });
  await crossTraces.upsertExternalReference({
    id: "extref-move-1", workspaceId: "default", connectionId: "crm-conn-1", systemName: "CRM",
    recordType: "opportunity", recordId: "opp-101", displayLabel: "Acme Q4 Renewal", field: "discount_pct",
    href: "https://crm.example/opps/opp-101", lastSeenStatus: "Negotiation", lastSeenAt: decNowIso,
    decisionId: "dec-move-1", correlationId: "corr-move-1", createdAt: now, updatedAt: now + 100, createdBy: "u-ada",
  });
  await crossTraces.upsertDriver({
    id: "drv-move-1", workspaceId: "default", targetKind: "flow", targetId: "flow-erp-1",
    driverKind: "outside_system", driverSystemName: "SAP ERP", connectionId: "erp-conn-1",
    startHandover: { kind: "webhook", name: "erp.purchase.review" },
    endHandover: { kind: "cloudevent", name: "automation.driver.handoverCompleted", eventType: "automation.driver.handoverCompleted" },
    handoverState: "completed_reported", completedAt: now + 500, completionReceipt: { purchaseOrderId: "PO-99" },
    createdAt: now, updatedAt: now + 500,
  });
  // BP79 outside connection health, breaker held runs, and optional OTel GenAI telemetry (migrations 805-806).
  const outsideHealth = sqliteOutsideHealthTelemetry(database);
  await outsideHealth.upsertHealth({
    workspaceId: "default", connectionId: "crm-conn-1", breakerState: "open", failureThreshold: 3, openDurationMs: 60_000,
    consecutiveFailures: 3, rollingSuccessCount: 12, rollingErrorCount: 3, rollingLatencySumMs: 4200, rollingLatencyCount: 15,
    credentialIssueKind: "oauth_refresh_error", credentialIssueAt: now + 100, overdueCallbackCount: 2, syncLagMs: 1500,
    stewardUserIds: ["u-ada"], stewardGroupIds: ["sales"],
    outsideContact: { name: "Vendor NOC", email: "noc@vendor.example", note: "Manual escalation only" },
    activeIncidentId: "inc-move-1", openedAt: now + 200, nextProbeAt: now + 60_200, lastError: "503 upstream",
    lastCheckedAt: now + 200, updatedAt: now + 200,
  });
  await outsideHealth.addHeldRun({
    id: "held-move-1", workspaceId: "default", connectionId: "crm-conn-1", flowRunId: "run-move-1",
    taskId: "task-move-1", reason: "Circuit breaker open for CRM", heldAt: now + 250,
  });
  await outsideHealth.putAgentTelemetry({
    id: "oat-move-1", workspaceId: "default", agentId: "outside-agent-1", grantId: "grant", actorUserId: "u-ada",
    decisionId: "dec-move-1", correlationId: "corr-move-1", channel: "mcp", operationName: "drive.file.list",
    status: "ok", gradedOutcome: "completed_in_business_terms", feedbackVerdict: "positive",
    telemetryPresent: true, telemetryLabel: "otel_genai", genAiSystem: "openai", genAiRequestModel: "gpt-4o",
    genAiInputTokens: 320, genAiOutputTokens: 140, genAiCostUsd: 0.0042, durationMs: 410, recordedAt: now + 300,
    metadata: { source: "move-test" },
  });
  await outsideHealth.putAgentTelemetry({
    id: "oat-move-2", workspaceId: "default", agentId: "outside-agent-2", channel: "a2a", operationName: "crm.sync",
    status: "ok", gradedOutcome: "unknown", telemetryPresent: false, telemetryLabel: "no internal telemetry",
    recordedAt: now + 310,
  });
  // BP80 process standards imports & imported cases (migrations 810-811).
  const procStandards = sqliteProcessStandards(database);
  await procStandards.putImport({
    id: "psimp-move-1",
    workspaceId: "default",
    format: "ocel2_json",
    sourceName: "erp-order-to-cash.json",
    processId: "proc-move-1",
    eventCount: 2,
    objectCount: 1,
    caseCount: 1,
    warnings: ["Mapped external object type Order to ontology Order"],
    importedBy: "u-ada",
    importedAt: now + 600,
  });
  await procStandards.putImportedCase({
    id: "pscase-move-1",
    workspaceId: "default",
    importId: "psimp-move-1",
    processId: "proc-move-1",
    caseKey: "order-1001",
    events: [
      { id: "ev-1", activity: "Receive Order", time: decNowIso, actor: "actor_1" },
      { id: "ev-2", activity: "Confirm Shipment", time: decNowIso, actor: "actor_2" },
    ],
    objects: [{ id: "obj-order-1001", type: "Order", ontologyType: "Order" }],
    outcomeStatus: "completed_in_business_terms",
    startedAt: now + 100,
    endedAt: now + 500,
    actors: ["actor_1", "actor_2"],
    departmentId: "dept-eng",
    metadata: { source: "ocel2_json" },
  });
  // BP90 decision stances tables (migrations 730-731): stance proposals, bitemporal stances, consulted reminders.
  const decisionStances = sqliteDecisionStances(database);
  await decisionStances.putProposal({
    id: "dsp-move-1", workspaceId: "default", decisionId: "dec-move-1", optionId: "dopt-move-1", optionVersion: 2,
    sourceKind: "chat_message", sourceId: "studio:report",
    anchor: { resource: { workspace: "default", type: "chat.message", id: "report" }, anchor: { kind: "message", conversation: "studio" }, revision: "1" },
    proposedBy: "u-ada", proposedAt: now + 6, sourcePlatform: "workspace:chat",
  });
  await decisionStances.insertStance({
    id: "dst-move-1", workspaceId: "default", decisionId: "dec-move-1", proposalId: "dsp-move-1", optionId: "dopt-move-1", optionVersion: 2,
    userId: "u-grace", stance: "agree_with_conditions", conditionText: "only with prepayment",
    anchor: { resource: { workspace: "default", type: "chat.message", id: "report" }, anchor: { kind: "message", conversation: "studio" }, revision: "1" },
    assertion: "stated", sourcePlatform: "workspace:chat", validFrom: now + 7, recordedAt: now + 7,
  });
  await decisionStances.claimConsultedReminder({
    workspaceId: "default", decisionId: "dec-move-1", proposalId: "dsp-move-1", userId: "u-grace",
    attentionItemId: "projects.stance.consulted:dec-move-1:dsp-move-1:u-grace", sentAt: now + 6,
  });
  // BP75 decision briefs, bitemporal rationale versions, and structured conditions (migrations 735-736).
  const decisionBriefs = sqliteDecisionBriefs(database);
  await decisionBriefs.putBrief({
    id: "dbrief-move-1", workspaceId: "default", decisionId: "dec-move-1", version: 1,
    generatedForUserId: "u-ada", generatedByKind: "model", modelUse: "projects.brief", modelId: "gpt-4.1",
    outputId: "out-brief-move-1", aiLabeled: true, knownAt: now + 8, templateKey: "default",
    brief: {
      question: "Approve Acme Q4 renewal discount?",
      optionsAndTradeoffs: [],
      citedPrecedents: [],
      applicablePoliciesInForce: [],
      sourcesWithKnownAtAndConflicts: [],
      knowledgeConflicts: [],
      unknowns: [],
      contextCompletenessGaps: [],
      partialOutsideWorkspace: false,
      redactedMaterialCount: 0,
      explicitConditions: [],
    },
    sourceAccessFingerprint: "fp-move-1", createdAt: now + 8, createdBy: "u-ada",
  });
  await decisionBriefs.insertRationaleVersion({
    id: "drat-move-1", workspaceId: "default", decisionId: "dec-move-1", version: 1,
    rationaleText: "Approved with full-year prepayment.", draftedByModel: true, outputId: "out-rat-move-1",
    editedByUser: true, authorId: "u-ada", validFrom: now + 9, validTo: null, recordedAt: now + 9, supersededAt: null,
  });
  await decisionBriefs.putCondition({
    id: "dcond-move-1", workspaceId: "default", decisionId: "dec-move-1", optionId: "dopt-move-1", optionVersion: 2,
    conditionText: "Full year paid in advance", watchable: true, watchStatus: "watching",
    sourceEvidenceId: null, scope: "this_case_only", effectiveUntil: null, policyId: "pol-discount",
    createdAt: now + 10, createdBy: "u-ada", supersededAt: null,
  });
  // BP76 decision governance tables (migrations 740-742): decision types, post-decision reviews, retention legal holds.
  const projectsGovernance = sqliteProjectGovernance(database);
  await projectsGovernance.upsertType({
    id: "dtype-move-1", workspaceId: "default", slug: "customer_discount", name: "Customer discount",
    description: "Standard customer discount approval type", examples: ["15% enterprise renewal discount"],
    requiredMaterials: ["Quote sheet"], formTemplateId: "form-move-1", briefTemplate: "## Summary",
    rationaleRequired: true, reviewPeriodDays: 30, defaultSensitivityLabelId: null, retentionRuleId: "ret-move-1",
    executionTargetKind: "approval_template", executionTargetId: "tmpl-move-1",
    outcomeSteps: [{ key: "approved", label: "Approved", order: 1 }, { key: "paid", label: "Paid", order: 2 }],
    approvalTemplateId: "tmpl-move-1", starterKey: "customer_discount", enabled: true,
    createdAt: now + 8, updatedAt: now + 8, updatedBy: "u-ada",
  });
  await projectsGovernance.putReview({
    id: "drev-move-1", workspaceId: "default", decisionId: "dec-move-1", dueAt: now + 30 * 86_400_000,
    broughtForwardReason: null, status: "due", verdict: null, expectedSummary: "Expected Q1 revenue uplift",
    actualSummary: "Quote accepted by customer", outcomeSnapshot: {
      completedSteps: [{ stepKey: "approved", label: "Approved", gradedOutcome: "completed_in_business_terms" }],
      failedSteps: [], pendingSteps: [], unknownSteps: [],
      actionsSummary: { total: 1, businessCompleted: 1, inProgress: 0, failed: 0, unknown: 0 },
      compiledAt: new Date(now + 9).toISOString(),
    },
    materialChanges: [], lessonsLearned: null, attentionItemId: "projects.review.due:drev-move-1",
    reviewedBy: null, reviewedAt: null, createdAt: now + 8, updatedAt: now + 9,
  });
  await projectsGovernance.putRetentionHold({
    id: "dhold-move-1", workspaceId: "default", decisionId: "dec-move-1", projectId: "project",
    holdId: "hold-move-1", retentionRuleId: "ret-move-1",
    pinnedMaterialVersions: [{
      decisionId: "dec-move-1", materialId: "dmat-move-1", kind: "sheet", title: "Budget",
      resourceType: "drive.file", resourceId: "sheet", revision: "1", knownAt: new Date(now + 5).toISOString(),
    }],
    reason: "Litigation hold on project Alpha decisions", placedBy: "u-ada", placedAt: now + 10,
    releasedAt: null, releasedBy: null,
  });
  // BP83-Lite decision time metadata (migration 815): deadline, option closing, validity window, supersession.
  const decisionTime = sqliteDecisionTime(database);
  await decisionTime.upsert({
    workspaceId: "default",
    decisionId: "dec-move-1",
    deadlineAt: now + 5 * 86_400_000,
    earliestOptionClosesAt: now + 2 * 86_400_000,
    elevateToP0Hours: 12,
    effectiveFrom: now,
    effectiveUntil: now + 90 * 86_400_000,
    renewalLeadDays: 14,
    supersedesDecisionId: null,
    supersededByDecisionId: null,
    deadlineAlertSentAt: null,
    renewalAlertSentAt: null,
    updatedAt: now + 10,
    updatedBy: "u-ada",
  });
  // BP84-Lite workspace policies in force, decision policy pins/exceptions, and user views (migrations 820-821).
  const projectPolicies = sqliteProjectPolicies(database);
  await projectPolicies.putPolicy({
    id: "pol-move-1", workspaceId: "default", slug: "travel-policy", title: "Travel Policy", category: "finance",
    driveFileId: "doc", pinnedFileVersion: "1", versionNumber: 1,
    summary: "Standard travel reimbursement limits.", rulesText: "Hotel limit is $200/night.",
    policyLimits: { hotel_per_night: "$200/night" }, status: "approved_locked",
    effectiveFrom: now - 86_400_000, effectiveUntil: null, supersedesPolicyId: null,
    ownerUserId: "u-ada", departmentIds: [], decisionTypeIds: ["dtype-move-1"],
    approvedBy: "u-ada", approvedAt: now - 86_400_000, approvalRequestId: null,
    createdAt: now - 86_400_000, updatedAt: now - 86_400_000,
  });
  await projectPolicies.putDecisionPin({
    id: "ppin-move-1", workspaceId: "default", decisionId: "dec-move-1", policyId: "pol-move-1",
    policyVersionNumber: 1, policyTitle: "Travel Policy", policyEffectiveFrom: now - 86_400_000,
    pinnedFileVersion: "1", isException: true, exceptionReason: "Client summit overflow rate",
    exceptionScope: "this_case_only", approvedByUserId: "u-ada", pinnedBy: "u-ada", pinnedAt: now + 11,
  });
  await projectPolicies.upsertUserView({
    workspaceId: "default", policySlug: "travel-policy", userId: "u-ada", lastSeenVersion: 1, lastSeenAt: now + 12,
  });
  // BP92 forward-only evidence extraction tables (migrations 750-751): places, runs, batched owner notifications.
  const evidenceExtraction = sqliteEvidenceExtraction(database);
  await evidenceExtraction.upsertPlace({
    workspaceId: "default", placeKey: "channel:studio", sourceKind: "chat_message",
    enabled: true, enabledAt: now + 10, disabledAt: null, updatedBy: "u-ada", updatedAt: now + 10,
  });
  await evidenceExtraction.insertRun({
    id: "erun-move-1", workspaceId: "default", placeKey: "channel:studio",
    modelUse: "knowledge.evidence_extract", modelId: "gpt-4.1-mini", releaseId: "rel-1",
    status: "completed", scannedCount: 4, skippedHistoricalCount: 1, proposedEvidenceCount: 2,
    proposedDecisionCount: 0, batchedAttentionIds: ["projects.extraction.batch:dec-move-1:u-ada:2026-12-09T10"],
    startedAt: now + 11, endedAt: now + 12,
  });
  await evidenceExtraction.upsertBatch({
    id: "ebatch-move-1", workspaceId: "default", decisionId: "dec-move-1", ownerUserId: "u-ada",
    attentionItemId: "projects.extraction.batch:dec-move-1:u-ada:2026-12-09T10",
    windowKey: "2026-12-09T10", proposedEvidenceIds: ["dev-move-1"], createdAt: now + 12, updatedAt: now + 12,
  });
  // BP93 workspace Feature Suites overrides (migration 800).
  const featureSuites = sqliteFeatureSuites(database);
  await featureSuites.putMany("default", [
    { suiteId: "projects.governance", enabled: true, updatedBy: "u-ada", updatedAt: now + 13 },
    { suiteId: "ai.extraction", enabled: true, updatedBy: "u-ada", updatedAt: now + 13 },
  ]);
  // BP82 product feedback issues (migration 825).
  const productFeedback = sqliteProductFeedback(database);
  await productFeedback.create("default", {
    id: "fb-move-1",
    workspaceId: "default",
    category: "usability",
    labels: ["feedback", "usability"],
    summary: "Decisions filter spacing",
    description: "Tighten spacing on the decision list filter bar.",
    pagePath: "#/projects",
    hasScreenshot: false,
    screenshotEdited: false,
    reporterIncluded: false,
    reporterUserId: null,
    reporterName: null,
    clientInfo: { viewport: "1440x900", locale: "en-US", theme: "light" },
    externalIssueUrl: null,
    createdAt: now + 14,
  });
  const chat = sqliteChat(database);
  await chat.setReceiptPreference("default", "u-ada", false);
  await chat.addEmoji("default", { id: "wave", name: "wave", creator: "u-ada", status: "approved", blob: "wave.gif" });
  await chat.putConversation({
    workspace: "default", id: "studio", kind: "space", name: "Studio", room: "!studio:matrix.test", allowsGuests: false, discoverable: false, historyEnabled: false,
    settings: { membersMayAdd: false, everyone: "managers" }, createdBy: "u-ada", createdAt: now, changedAt: now, lastPosition: 1, lastActivityAt: now, version: 1,
  });
  await chat.putSpaceGroups({
    workspace: "default", conversation: "studio", revision: 2, managed: [], removing: [],
    links: [{ groupId: "sales", mode: "incremental", add: true, remove: false, users: ["u-ada"] }],
  });
  await chat.putInvitation({
    workspace: "default", id: "inv-move-1", conversation: "studio", user: "u-grace", invitedBy: "u-ada", role: "member",
    history: { mode: "all" }, state: "pending", createdAt: now,
  });
  await chat.putMember({ workspace: "default", conversation: "studio", user: "u-ada", role: "manager", state: "active", firstPosition: 1,
    history: { mode: "all" }, addedAt: now, notify: "default", muted: false, conversationPausedUntil: now + 60_000, starred: false, changedAt: now });
  await chat.putSection({ workspace: "default", id: "sec-move-1", user: "u-ada", name: "Core", position: 0, collapsed: false, createdAt: now, changedAt: now });
  await chat.setSectionItem("default", "u-ada", "studio", "sec-move-1", now);
  await chat.putMessage({ workspace: "default", conversation: "studio", id: "report", eventId: "$report", position: await chat.nextPosition("default"),
    thread: "", sender: "u-ada", sentAt: now, mentions: ["u-grace"], everyone: false, files: ["sheet"] });
  const origin = { conversation: "source-room", message: "original", conversationName: "Planning", authorName: "Ada", sentAt: now };
  await chat.bindForward("default", "u-ada", "forward-report", "approved-preview");
  await chat.recordForward("default", "u-ada", "forward-report", { address: "room:studio", message: "report", origin });
  await chat.recordForward("default", "u-ada", "forward-report", { address: "outside:sales", task: "outbound-task", origin });
  await chat.putForwardingRule({ workspace: "default", sourceName: "Studio", version: 2, position: 12, activeSince: now,
    rule: { id: "sales-rule", source: { conversation: "studio" }, recipients: [{ kind: "target", id: "sales" }], direction: "one-way", state: "active",
      fields: ["text", "files"], createdBy: "u-ada", createdAt: now, changedAt: now }, destinations: [{ name: "Sales", recipient: { kind: "target", id: "sales" } }],
    pending: { message: "report", position: 13, task: "outbound-task" } });
  await chat.putStream("default", "checkpoint", now);
  const providerSeq = await chat.nextProviderSeq("default");
  await chat.putProviderEvent({
    workspace: "default", seq: providerSeq, room: "builtin:studio", eventId: "$ow_move_1", txKey: "msg:builtin:studio:u-ada:tx-move",
    type: "message", sender: "u-ada", at: now, payload: { message: { id: "report", text: "Moved built-in message", mentions: [], everyone: false, files: [] } },
    searchText: "moved built-in message",
  });
  await chat.putProviderMedia({
    workspace: "default", id: "voice-move-1", blobKey: "cv_voice-move-1", mediaType: "audio/wav", size: 128, createdAt: now,
  });
  await chat.putSpaceMeeting({
    workspace: "default", id: "studio-sync", conversation: "studio", thread: "report", state: "scheduled",
    title: "Studio sync", durationMinutes: 30, askedBy: "u-ada", invitees: ["u-ada"], agenda: "• Review studio",
    slots: [{ start: "2026-12-07T15:00:00.000Z", end: "2026-12-07T15:30:00.000Z" }], votes: { "0": ["u-ada"] },
    chosenSlot: 0, meetId: "meet-studio", calendarEventId: "evt-studio", pollMessageId: "report", createdAt: now, updatedAt: now, version: 1,
  });
  await chat.putPoll({
    workspace: "default", id: "studio-poll", conversation: "studio", messageId: "report", question: "Launch day?",
    options: ["Monday", "Tuesday"], multiple: false, anonymous: false, state: "open", createdBy: "u-ada", createdAt: now, version: 1,
  });
  await chat.replacePollVotes("default", "studio-poll", "u-ada", [0], now);
  await chat.putPollReceipt("default", "studio-poll", "u-ada");
  await chat.addPollAnonVotes("default", [{ workspace: "default", poll: "studio-poll", id: "anon-vote-move", optionIndex: 0 }]);
  await chat.putSurvey({
    workspace: "default", id: "studio-survey", conversation: "studio", messageId: "report", title: "Pulse",
    anonymous: true, state: "open", questions: [{ id: "q1", prompt: "Feedback", kind: "text" }], createdBy: "u-ada", createdAt: now, version: 1,
  });
  await chat.putSurveyReceipt("default", "studio-survey", "u-ada");
  await chat.addSurveyResponse({ workspace: "default", survey: "studio-survey", id: "anon-resp-move", answers: [{ questionId: "q1", text: "Solid" }] });
  await chat.putStandupConfig({
    workspace: "default", conversation: "studio", enabled: true, time: "09:30", cutoffMinutes: 60, remindAfterMinutes: 30,
    questions: ["Yesterday?", "Today?", "Blockers?"], participants: [], updatedBy: "u-ada", updatedAt: now, version: 1,
  });
  await chat.putStandupRound({
    workspace: "default", id: "studio-standup-1", conversation: "studio", date: "2026-12-07", state: "collecting",
    questions: ["Yesterday?", "Today?", "Blockers?"], expected: ["u-ada"], off: [],
    askedAt: now, remindAt: now + 1800_000, cutoffAt: now + 3600_000, createdAt: now, version: 1,
  });
  await chat.putStandupPrompt({ workspace: "default", round: "studio-standup-1", conversation: "studio", user: "u-ada", promptedAt: now });
  await models.addUsage({
    id: "speech", workspace: "default", at: now, actor: { id: "u-ada", name: "Ada", kind: "person" }, module: "minutes", use: "minutes.voice", connection: "c1",
    model: "whisper", operation: "transcribe", audioSeconds: 12.75, durationMs: 500, outcome: "done", requestId: "r2", attempt: 0, meter: "service",
  });
  // A Site with one version of one page, whose bytes are kept once by their hash.
  const sites = sqliteSites(database);
  const ada = { id: "u-ada", name: "Ada" };
  await files.put("default", "u-ada", { id: "site", name: "Team site", kind: "site", parentId: null, createdAt: now + 4, modifiedAt: now + 4 });
  await files.put("default", "u-ada", { id: "photo", name: "Badge.svg", kind: "upload", parentId: null, createdAt: now + 5, modifiedAt: now + 5, mediaType: "image/svg+xml" });
  const media = { path: "badge.svg", driveFile: "photo", hash: "h2", type: "image/svg+xml", size: 11 };
  await files.putContent("default", "photo", { kind: "bytes", blob: "photo.v1", sha256: media.hash, size: media.size, mediaType: media.type });
  assert.equal(await sites.retainFile("default", "site", { source: "photo", key: "photo.v1", hash: media.hash }), true);
  await sites.addRelease({ workspace: "default", id: "first", site: "site", number: 1, version: 1, publishedAt: now, publishedBy: ada, via: null, restoredFrom: null, media: [media] });
  await sites.addProject({ workspace: "default", id: "site", version: 1, address: "team", editorsPublish: false, release: "first", createdAt: now, createdBy: ada, updatedAt: now, updatedBy: ada });
  await sites.putBlob("default", "h1", Buffer.from("<h1>Team</h1>").toString("base64"), 13);
  await sites.addVersion({ workspace: "default", site: "site", version: 1, files: [{ path: "index.html", size: 13, type: "text/html", hash: "h1" }, media], settings: { theme: null, navigation: [], logo: null }, createdAt: now, createdBy: ada, via: null });
  // A conversation with Copilot, with one turn that read the sheet.
  await sqliteGlossaries(database).put("default", { id: "terms", from: "en", to: "fr", version: 3, terms: [{ source: "Workshop", target: "Atelier" }] });
  await sqliteLanguagePacks(database).add("default", {
    version: { locale: "en-US", version: 1, kind: "override", hash: "a".repeat(64), entries: 1, reviewed: 1, publishedBy: "ada", publishedAt: "2026-11-25T08:00:00.000Z" },
    entries: { "drive.moveToTrash": { source: "Move to trash", text: "Move to bin", reviewed: true } },
  });
  const copilot = sqliteCopilot(database);
  await copilot.putSession({ id: "s1", workspace: "default", user: "u-ada", title: "Budget questions", createdAt: now, updatedAt: now + 5 });
  await copilot.putRun({
    id: "r1", session: "s1", workspace: "default", user: "u-ada", state: "done", prompt: "Sum the costs", input: "voice", answer: "1300.", target: { resource: { workspace: "default", type: "drive.file", id: "sheet" }, name: "Budget", revision: now + 2 },
    profileVersion: "p1", provider: "pi", use: "copilot.chat", startedAt: now + 1, endedAt: now + 5, artifacts: [],
    steps: [{ call: "c1", capability: "office.sheet.read", effect: "none", title: "Reads cells of a spreadsheet.", target: true, outcome: "done", at: now + 2, endedAt: now + 3 }],
  });
  await copilot.putPlaceMemory({
    workspace: "default", placeKind: "meeting_series", placeId: "moved-meeting", id: "pm1", category: "decision",
    text: "Ship release 2.0 on Friday.", provenance: { sourceKind: "manual", writtenBy: "u-ada", writtenByKind: "person" },
    version: 1, createdAt: now, updatedAt: now + 1,
  });
  const automation = sqliteAutomation(database);
  await automation.putConnector({
    id: "conn-move", workspace: "default", kind: "code", category: "code", name: "Local repo", address: "local://code",
    signIn: { kind: "none" },
    audience: { everyone: false, people: ["u-ada"], groups: [], places: [] },
    addedBy: { id: "u-ada", name: "Ada" },
    operations: [{ name: "query", title: "Code search", reads: true, state: "allowed", input: { type: "object" }, seenAt: now }],
    data: { kinds: ["general"], private: true, region: "organization" },
    outboundWorkspaceContent: "titles",
    enabled: true, code: { sourceType: "upload", fileCount: 1, totalBytes: 18 },
    codeFiles: [{ path: "src/app.ts", content: "export const v = 1;", size: 19 }],
    version: 1, createdAt: now, changedAt: now + 1, changedBy: "u-ada",
  });
  await automation.recordConnectionUsage("default", "conn-move", "dept-eng", "2026-12", now + 2);
  await copilot.putGem({
    id: "gem-move", workspace: "default", scope: "organization", ownerId: "u-ada", ownerName: "Ada",
    name: "Launch Specialist", description: "Checks launch readiness", instructions: "Cite every claim.",
    sourceFiles: ["sheet"], connectorIds: ["conn-move"], apps: ["drive", "office"],
    createdAt: now, updatedAt: now + 1, version: 1,
  });
  await copilot.putResearchReport({
    id: "rep-move", workspace: "default", userId: "u-ada", query: "Q4 budget", title: "Q4 Budget Report",
    summary: "Budget totals 1300.", sections: [{ heading: "Overview", body: "Verified.", citationIds: ["c1"] }],
    citations: [{ id: "c1", source: "drive", title: "Budget", excerpt: "Item Cost" }],
    sourcesUsed: ["drive"], createdAt: now, updatedAt: now + 1,
  });
  await copilot.putDailyBriefing({
    id: "brief-move", workspace: "default", userId: "u-ada", day: "2026-12-05",
    summary: "One meeting and one task today.", script: "Good morning. You have one meeting and one task today.",
    highlights: [{ app: "todos", title: "Prepare launch deck", detail: "Open task" }],
    appsIncluded: ["todos"], spoken: false, speechUnavailableReason: "No speech model configured.", createdAt: now + 2,
  });
  const knowledge = sqliteKnowledge(database);
  const resource = { workspace: "default", type: "drive.file", id: "sheet" };
  await knowledge.replace(resource, await knowledge.begin(resource), {
    resource, module: "drive", places: [{ ...resource, id: "folder" }],
    passages: [{ passage: { id: "sheet-cell-v1", resource, anchor: { kind: "cell", sheetId: "budget", row: 1, column: 1 },
      revision: "11", language: "en", updatedAt: now - 10_000, text: "Budget draft" }, words: ["budget", "draft"] }],
    documentVersion: "11",
    recordedAt: now - 10_000,
  });
  await knowledge.replace(resource, await knowledge.begin(resource), {
    resource, module: "drive", places: [{ ...resource, id: "folder" }],
    passages: [{ passage: { id: "sheet-cell", resource, anchor: { kind: "cell", sheetId: "budget", row: 1, column: 1 },
      revision: "12", language: "en", updatedAt: now, text: "Budget", people: ["u-ada"] }, words: ["budget"], vector: { model: "small", connection: "c1", values: [1, 0] } }],
    checkpoint: "main:12",
    documentVersion: "12",
    recordedAt: now,
    // A fact of the graph taken from the sheet: who made it.
    facts: [{ id: "wrote", type: "authorOf", module: "files", origin: "module", from: { id: "ada", type: "Person", principal: "u-ada" }, to: { id: "budget", type: "Document", resource } }],
  });
  await knowledge.insertFact?.({
    id: "fact-move-1", workspace: "default", factKey: "Document:budget:price", subjectId: "budget", subjectType: "Document",
    predicate: "price", valueText: "$55/seat", sourceResource: resource, sourceModule: "drive", origin: "module",
    sourceTime: now, validFrom: now - 5_000, validTo: null, recordedAt: now, supersededAt: null,
    extracted: false, conflictGroupId: "conf-move-1", inConflict: true, createdBy: "u-ada",
  });
  await knowledge.saveConflict?.({
    id: "conf-move-1", workspace: "default", factKey: "Document:budget:price", entityId: "budget", entityType: "Document",
    predicate: "price", status: "open", factIds: ["fact-move-1"], overlapStart: now - 5_000, overlapEnd: null,
    assignedToOwnerId: "u-ada", createdAt: now, updatedAt: now,
  });
  await knowledge.setContribution("default", "u-ada", "ada", "wrote", true, async () => {});
  await knowledge.claimOcr("default", "invoice", "upload-v1", "recognition-worker", Date.now());
  assert.equal(await knowledge.recordOcr("default", "invoice", "upload-v1", "recognition-worker", "/analyzeResults/one"), true);
  const searchStart = await knowledge.searchCheckpoint("default", "cluster");
  const [indexed] = await knowledge.searchChanges("default", searchStart, 1);
  assert.ok(indexed);
  await knowledge.saveSearchCheckpoint("default", "cluster", searchStart, indexed);
  await knowledge.setEnabled({ workspace: "default", module: "mail" }, false);
  const report = { id: "org.report", kind: "type" as const, source: "Document", description: "A team report" };
  await knowledge.writeMappings("default", 0, [report], true, async () => {});
  await knowledge.writeMappings("default", 1, [{ ...report, description: "A revised team report" }], false, async () => {});
  await knowledge.createNotebook({ id: "nb-move", workspace: "default", owner: "u-ada", title: "Budget Research", description: "Q4 notes", version: 1, createdAt: now, updatedAt: now });
  await knowledge.addNotebookSource({ id: "nbs-1", notebookId: "nb-move", workspace: "default", kind: "resource", title: "Budget", resource, addedBy: "u-ada", addedAt: now + 1 }, "u-ada", now + 1);
  await knowledge.addNotebookNote({ id: "nbn-1", notebookId: "nb-move", workspace: "default", kind: "briefing", title: "Budget briefing", content: "Total is 1300 [1].", citations: [{ number: 1, sourceId: "nbs-1", sourceTitle: "Budget", resource, excerpt: "Budget" }], createdBy: "u-ada", createdAt: now + 2, updatedAt: now + 2 }, "u-ada", now + 2);
  // Something Ada was told, what she chose for one app, her phone, and that it was sent there.
  const notifications = sqliteNotifications(database);
  await notifications.add({
    id: "n1", workspace: "default", user: "u-ada", key: "place:drive.file:f1:comment:c1", app: "office", category: "mention",
    title: { id: "notifications.mention.title", params: { actor: { person: "u-ada" }, where: "comment" } }, link: "/d/f1", resource: { type: "drive.file", id: "f1" },
    actor: { id: "u-ada", name: "Ada" }, urgency: "normal", at: now,
  });
  await notifications.putPreference({ workspace: "default", user: "u-ada", app: "chat", inApp: true, push: false, changedAt: now });
  await notifications.putResourceSubscription({ workspace: "default", user: "u-ada", resourceType: "drive.file", resourceId: "f1", comments: "all", edits: "all", updatedAt: now });
  await notifications.putDevice({ id: "d1", workspace: "default", user: "u-ada", service: "apns", token: "token", voipToken: "voip", appId: "org.example.workspace", name: "Ada's iPhone", createdAt: now, seenAt: now });
  await notifications.putDelivery({ notification: "n1", device: "d1", state: "sent", at: now });
  // A mention of hers whose person is not told yet: it is still held, and still due, after the move (MN1).
  await notifications.putMention({
    id: "pm1", workspace: "default", user: "u-bob", author: "u-ada", key: "place:drive.file:f1:comment:c2", app: "office", resource: { type: "drive.file", id: "f1" }, anchor: { kind: "comment", id: "c2" },
    readable: true, request: { recipients: ["u-bob"], app: "office", category: "mention", key: "place:drive.file:f1:comment:c2", title: { id: "notifications.mention.title", params: { actor: { person: "u-ada" }, where: "comment" } } },
    origin: { actor: { id: "u-ada", name: "Ada", kind: "person" }, requestId: "r-move" }, state: "held", order: 7, createdAt: now, dueAt: now + 5_000,
  });
  await notifications.putAttentionItem({
    workspaceId: "default", id: "n1", userId: "u-ada", app: "office", kind: "notifications.mention",
    level: "P1", baseLevel: "P2", levelReason: "Mentioned in Q4 budget review", decision: true, state: "presented",
    deadlineAt: now + 3_600_000, actionsJson: JSON.stringify([{ id: "confirm", label: "Confirm", capability: "notifications.notification.read", fingerprint: "fp-move-1", primary: true }]),
    requiresDetailReview: false, accountText: "Secretary summarized the comment.", factsJson: JSON.stringify({ kind: "request", summaryLines: ["1 comment waiting"] }),
    evidenceJson: JSON.stringify([{ label: "Budget sheet", link: "/d/f1", status: "ok" }]),
    effectJson: JSON.stringify({ canUndo: true, summary: "Marks comment handled" }),
    secondLevelLinksJson: JSON.stringify([{ kind: "document", label: "Open the document", href: "/d/f1" }]),
    canUndo: true, provenanceJson: JSON.stringify({ triggerKind: "person", outsideOrg: false, suggestedByContent: false }),
    escalatedCount: 0, presentedAt: now + 5, popupSuppressed: false, createdAt: now, updatedAt: now + 5,
  });
  await notifications.addAttentionHistory({
    workspaceId: "default", id: "att-hist-1", itemId: "n1", at: now, event: "created", actorId: "u-ada", actorName: "Ada", via: "app",
    detailJson: JSON.stringify({ level: "P1" }),
  });
  await notifications.putAttentionPreferences({
    workspaceId: "default", userId: "u-ada", allowP0OutsideHours: true, cardCollapseSeconds: 30,
    desktopKindsJson: JSON.stringify(["approvals.request.pending"]), digestTimesJson: JSON.stringify(["09:00", "17:00"]),
    digestMail: false, mutedKindsJson: JSON.stringify([]), kindAdjustmentsJson: JSON.stringify({}), delegateUserId: "u-grace", updatedAt: now,
  });
  await notifications.addAttentionMetricEvent({
    workspaceId: "default", id: "att-met-1", itemId: "n1", userId: "u-ada", departmentId: "dept-eng",
    kind: "notifications.mention", level: "P1", eventType: "presented", openedBeforeDecide: false, day: "2026-11-20", at: now + 5,
  });
  await notifications.upsertP0CapAlert({
    workspaceId: "default", id: "p0-cap-1", day: "2026-11-20", userKey: "hash-u-ada", p0Count: 6, cap: 5,
    topKindsJson: JSON.stringify(["admin.incident"]), createdAt: now + 10,
  });
  await sqliteRecordings(database).atomically(store => store.add({ id: "recording", workspace: "default", call: "call", origin: { type: "meet.meeting", id: "meeting" },
    mode: "audio", quality: "screen_hd", state: "ready", startedBy: { id: "u-ada", name: "Ada" }, operationId: "capture", requestedAt: now, startedAt: now,
    originTimeZone: "Europe/Paris", endedAt: now + 1000, updatedAt: now + 1000, revision: 3, objects: [], tracks: [], marks: [], gaps: [] }));
  await sqliteTranscripts(database).add({ id: "transcript", workspace: "default", owner: "u-ada", call: "call", task: "transcript", sourceRevision: 3, revision: 3, originalRevision: 2, edited: { by: "u-ada", at: now }, state: "ready",
    recordingRef: { workspace: "default", type: "recording.recording", id: "recording" }, language: "en", completedTracks: ["mic"],
    segments: [{ segmentId: "mic:0", sourceTrack: "mic", text: "Lunch", language: "en", speaker: { endpointId: "room-mic" }, startMs: 1010, endMs: 1080 }] });
  await sqliteTranscripts(database).remember("default", "transcript", 3, { segmentId: "mic:0", text: "Launch" });
  await sqliteMeetingSummaries(database).add({ id: "minutes", workspace: "default", owner: "u-ada", call: "call", task: "minutes", sourceRevision: 2, revision: 2, state: "ready",
    transcriptRef: { workspace: "default", type: "transcription.transcript", id: "transcript" },
    structuredResult: [{ kind: "topic", text: "Launch", evidence: [{ transcriptRevision: 2, segmentId: "mic:0", startMs: 1010, endMs: 1080 }] }] });
  const meet = sqliteMeet(database);
  await meet.putMeeting({ id: "moved-meeting", workspace: "default", host: "u-ada", code: "abc-defg-hij", cohosts: [], invitees: ["grace"], timeZone: "Asia/Shanghai", access: "restricted", guests: false, autoCapture: { recording: true, transcript: true, notes: false, quality: "screen_hd" }, createdBy: "u-ada", createdAt: now, revision: 1 });
  await meet.putExternalInvite({ id: "ext-move", workspace: "default", meeting: "moved-meeting", email: "guest@partner.example", name: "Partner", invitedBy: "u-ada", invitedAt: now + 10 });
  await meet.putUserPreferences({ workspace: "default", user: "u-ada", noiseSuppression: true, studioSound: true, appearanceTouchUp: "subtle", lightingAdjustment: true, recordingQuality: "high", updatedAt: now + 20 });
  await meet.putMessage({ id: "msg", workspace: "default", call: "call", meeting: "moved-meeting", author: "u-ada", authorName: "Ada", text: "Hello", at: now });
  await meet.putAgenda("call:call", {
    workspace: "default", meeting: "moved-meeting", call: "call", goal: "Q4 launch", phase: "closed", autoAdvance: false,
    items: [{ id: "a1", title: "Budget", minutes: 10, status: "done", decisions: [{ id: "d1", text: "Approved", confirmed: true, recordedAt: now, recordedBy: "u-ada" }], actions: [] }],
    parked: [{ id: "pk1", text: "Hiring timeline", raisedBy: "grace", raisedByName: "Grace", at: now }],
    revision: 2, updatedAt: now,
  });
  await meet.putCallAnswer({ id: "ans", workspace: "default", call: "call", visibility: "public", channel: "voice", status: "answered", askedBy: "grace", askedByName: "Grace", agentId: "agent-ada", agentName: "Mochi · Ada's agent", question: "What is the budget?", answer: "Budget is 100.", citations: [{ id: "c1", kind: "file", title: "Budget", excerpt: "Item Cost" }], at: now + 50 });
  await meet.putOpenQuestion({ id: "oq", workspace: "default", call: "call", question: "When do we ship?", askedBy: "grace", askedByName: "Grace", notedBy: "u-ada", notedByName: "Ada", at: now + 60 });
  await meet.putMinutesPost({ workspace: "default", summary: "minutes", meeting: "moved-meeting", call: "call", conversation: "studio", thread: "report", host: "u-ada", state: "posted", share: "viewer", reviewBeforePost: false, file: "sheet", message: "report", summaryRevision: 2, createdAt: now + 70, updatedAt: now + 70, postedAt: now + 70 });
  await meet.putActionFollowup({ id: "fu-1", workspace: "default", meeting: "moved-meeting", call: "call", summary: "minutes", todoId: "todo-1", host: "u-ada", owner: "grace", title: "Ship release", dueDate: "2026-12-10", state: "following", followUntil: now + 30 * 86_400_000, createdAt: now + 75, updatedAt: now + 75 });
  await meet.putAttendeeAgent({ workspace: "default", meeting: "moved-meeting", person: "grace", personName: "Grace", agentId: "agent-grace", agentName: "Pico", enabled: true, preparedUpdate: "QA is green.", call: "call", delegation: "d-att", updatedAt: now + 70 });
  await meet.putAttendeeNotes({ id: "an1", workspace: "default", call: "call", meeting: "moved-meeting", meetingTitle: "Launch", person: "grace", agentId: "agent-grace", agentName: "Pico", preparedUpdate: "QA is green.", spokeUpdate: true, spokenText: "QA is green.", leftReason: "call_ended", items: [{ id: "ni1", kind: "question", speaker: "Ada", text: "Can Grace share the QA report?", at: now + 80 }], summary: "1 question for Grace.", createdAt: now + 70, updatedAt: now + 90, deliveredAt: now + 90 });
  const rtc = sqliteRtc(database);
  await rtc.putCall({ id: "call", workspace: "default", originType: "meet.meeting", originId: "moved-meeting", mode: "meeting", state: "ended",
    createdBy: "u-ada", createdAt: now, startedAt: now, endedAt: now + 5000, policy: defaultCallPolicy, policyRevision: 1, revision: 3, mediaEpoch: 0 });
  await rtc.putAttendanceSetting("default", "call", { enabled: true, version: 1 });
  await rtc.putParticipant({ id: "participant", workspace: "default", call: "call", user: "grace", name: "Grace", role: "participant",
    admission: "left", source: "meeting.invitee", reason: "Invited to the meeting", joinedAt: now + 1000, leftAt: now + 5000,
    stopped: { audio: false, video: false, screen: false }, revision: 2 });
  const endpoint = { id: "desktop", workspace: "default", call: "call", participant: "participant", user: "grace",
    clientKind: "page", mode: "publish", state: "connected", deviceRef: "desktop", connectionEpoch: 1, protocolVersion: 1,
    createdAt: now + 1000, seenAt: now + 1000 } as const;
  await rtc.putEndpoint(endpoint);
  await rtc.openAttendance(endpoint, "observed-grace", now + 1000);
  await rtc.putEndpoint({ ...endpoint, state: "left", seenAt: now + 5000, leftAt: now + 5000 });
  await rtc.closeAttendance("default", "call", now + 5000, endpoint.id);
  await sqliteDataExports(database).create({
    id: "export-1", workspace: "default", status: "ready", apps: ["drive", "chat"],
    requestedBy: { id: "u-ada", name: "Ada" }, taskId: "task-export-1", createdAt: now,
    startedAt: now + 100, completedAt: now + 500, expiresAt: now + 86_400_000,
    archiveKey: "default-export-1.zip", archiveSize: 1024, archiveSha256: "e".repeat(64), fileCount: 2,
  });
  await sqliteExportImports(database).createJob({
    id: "import-move-1", workspace: "default", sourceRequested: "auto", sourceDetected: "google_takeout",
    archiveName: "takeout.zip", status: "completed", requestedBy: { id: "u-ada", name: "Ada" },
    targetUser: { id: "u-ada", name: "Ada" }, destinationFolderName: "Google Takeout Import",
    convertOffice: true, taskId: "task-import-1",
    counts: { ...emptyExportImportCounts(), totalItems: 1, willImport: 1, driveFiles: 1, succeeded: 1, importedRecords: 1, estimatedDriveBytes: 64 },
    warnings: [], createdAt: now, startedAt: now + 50, completedAt: now + 200,
  }, [{
    id: "import-item-1", jobId: "import-move-1", index: 0, sourcePath: "Takeout/Drive/Readme.md",
    kind: "drive_file", targetApp: "drive", targetPath: "Google Takeout Import/Readme.md",
    targetKind: "upload", mediaType: "text/markdown", sizeBytes: 64, estimatedCount: 1,
    status: "succeeded", createdId: "file-moved-1", createdCount: 1,
  }]);
  await sqliteSecurityAlerts(database).upsert({
    id: "alert-move-1", workspace: "default", kind: "saml_sso_failure", severity: "high", status: "acknowledged",
    title: "SAML sign-in failure", summary: "SAML assertion signature check failed.",
    dedupeKey: "saml_sso_failure:idp-move:1", actorId: "u-ada", actorName: "Ada",
    resourceType: "identity.ssoprovider", resourceId: "idp-move", eventCount: 2,
    firstSeenAt: now, lastSeenAt: now + 200, assignee: "u-ada", resolutionNote: "Reviewing certificate.",
    updatedBy: "u-ada", updatedAt: now + 300, auditFilter: { kind: "identity.saml.", resource: "idp-move" },
  });
  const aiops = sqliteAiops(database);
  await aiops.saveIncident({
    id: "inc-move-1", workspaceId: "default", title: "Mail delivery degraded", severity: "p0", state: "investigating",
    component: "mail.delivery", requiredPrivilege: "mail.policy.manage", ownerUserId: "u-ada", routedUserIds: ["u-ada"],
    runbookSkill: "ops-mail-delivery", correlationKey: "mail.delivery", diagnosisSummary: "DKIM mismatch and expiring TLS cert.",
    timeline: [{ id: "tl-1", at: now, kind: "opened", actorId: "u-ada", summary: "Opened incident from correlated signals." }],
    evidence: [{ id: "ev-1", kind: "mail.bounce_spike", title: "Rising bounces", summary: "Bounce rate 12%", source: "mail", observedAt: now }],
    actions: [{ id: "act-1", at: now + 100, actorId: "u-ada", runbookSkill: "ops-mail-delivery", stepId: "verify-dns", title: "Verify DNS", status: "verified", verified: true, verificationSummary: "DNS verified" }],
    linkedAlertIds: ["alert-move-1"], createdAt: now, updatedAt: now + 100,
  });
  await aiops.saveRunbookStat({
    workspaceId: "default", runbookSkill: "ops-mail-delivery", attempts: 3, successes: 2, failures: 1,
    successRate: 0.6667, updatedAt: now + 100,
  });
  await aiops.savePatrolRun({
    id: "patrol-move-1", workspaceId: "default", ranAt: now + 200,
    checks: [{ id: "chk-disk", area: "disk", status: "warning", title: "Disk usage", summary: "75% used", requiredPrivilege: "admin.storage.manage", runbookSkill: "ops-disk-and-storage", routedUserIds: ["u-ada"] }],
    predictions: [{ id: "pred-disk", kind: "disk_full", title: "Disk full projection", summary: "Disk full in about 20 days at this rate.", daysRemaining: 20, projectedAt: "2026-12-26T00:00:00.000Z", requiredPrivilege: "admin.storage.manage", runbookSkill: "ops-disk-and-storage", routedUserIds: ["u-ada"], severity: "p1" }],
    incidentsOpened: 1, status: "incidents_opened",
  });
  await aiops.saveEmergencyStop({
    workspaceId: "default", active: true, reason: "Containment drill", activatedBy: "u-ada", activatedAt: now + 300, updatedAt: now + 300,
  });
  const retention = sqliteRetention(database);
  await retention.saveRule({
    id: "rule-move-1", workspace: "default", app: "chat", name: "Chat 30d expiry",
    retentionDays: 30, action: "expire", enabled: true, scope: "studio",
    createdBy: "u-ada", createdAt: now, updatedBy: "u-ada", updatedAt: now,
  });
  await retention.createHold({
    id: "hold-move-1", workspace: "default", name: "Audit hold 2026", app: "chat",
    targetUsers: ["u-ada"], targetResources: ["studio"], reason: "Litigation hold",
    state: "active", createdBy: "u-ada", createdAt: now + 50,
  });
  const storageQuota = sqliteStorageQuota(database);
  await storageQuota.saveConfig({
    workspace: "default", perSeatBytes: 5 * 1024 ** 4, extraPoolBytes: 1024 ** 4,
    defaultUserLimitBytes: 500 * 1024 ** 3, warningPercent: 80, criticalPercent: 95,
    enforceHardLimit: true, updatedBy: "u-ada", updatedAt: now,
  });
  await storageQuota.putUserLimit({
    workspace: "default", userId: "u-ada", limitBytes: 250 * 1024 ** 3, note: "Admin cap", updatedBy: "u-ada", updatedAt: now + 10,
  });
  await storageQuota.putDriveLimit({
    workspace: "default", driveId: "project", limitBytes: 100 * 1024 ** 3, note: "Team cap", updatedBy: "u-ada", updatedAt: now + 20,
  });
  await storageQuota.putUsageSnapshot({
    workspace: "default", app: "mail", subjectKind: "user", subjectId: "u-ada", bytes: 8192, itemCount: 4, updatedAt: now + 30,
  });
  await files.createLabelDefinition("default", {
    id: "lbl-move-1", name: "Classification", description: "Sensitivity label", color: "blue",
    fields: [{ id: "tier", name: "Tier", type: "selection", required: true, options: [{ id: "internal", label: "Internal" }] }],
    rules: { noExternalSharing: true, noDownload: true },
    state: "active", version: 1, createdAt: now, createdBy: "u-ada", updatedAt: now, updatedBy: "u-ada",
  });
  await files.putFileLabel("default", {
    fileId: "sheet", labelId: "lbl-move-1", values: { tier: "internal" }, updatedAt: now, updatedBy: "u-ada",
  });
  const office = sqliteOffice(database);
  await office.setStarterHidden("default", { id: "cashflow", kind: "sheet", scope: "organization" }, true);
  await office.createTemplateType({
    workspace: "default", id: "tpl-type-move-1", kind: "doc", name: "Operations",
    scope: "organization", position: 1, archived: false, version: 1,
  });
  await office.createOrgTemplate({
    workspace: "default", id: "tpl-move-1", kind: "doc", title: "Company Memo", description: "Standard memo",
    category: "Operations", typeId: "tpl-type-move-1", sourceFileId: "sheet", snapshot: { id: "tpl-move-1", title: "Company Memo" },
    preview: "Company Memo", status: "published", version: 1, createdAt: now, createdBy: "u-ada", updatedAt: now, updatedBy: "u-ada",
  });
  const todos = sqliteTodos(database);
  await sqliteMail(database).putExternalSync({
    workspace: "default", user: "u-ada", address: "ada@gmail.test", provider: "gmail", status: "synced",
    lastSyncedAt: now + 100, inboxTotal: 4, inboxUnread: 1, folderCount: 5, cursor: "g-4", updatedAt: now + 100,
  });
  await todos.putList({ id: "primary:u-ada", workspace: "default", owner: "u-ada", title: "My tasks", primary: true, version: 1, createdAt: now, updatedAt: now });
  await todos.putTodo({
    id: "todo-starred", workspace: "default", list: "primary:u-ada", owner: "u-ada", title: "Prepare launch deck", state: "open",
    busy: true, starred: true, position: 0, related: [], membersCanEdit: false, createdBy: { kind: "person", id: "u-ada", name: "Ada" },
    version: 1, createdAt: now, updatedAt: now,
  });
  await todos.putTodo({
    id: "todo-plain", workspace: "default", list: "primary:u-ada", owner: "u-ada", title: "Archive old notes", state: "open",
    busy: true, starred: false, position: 1, related: [], membersCanEdit: false, createdBy: { kind: "person", id: "u-ada", name: "Ada" },
    version: 1, createdAt: now + 1, updatedAt: now + 1,
  });
  const mail = sqliteMail(database);
  assert.ok(await mail.putHold({
    workspace: "default", send: "held-mail", owner: "u-ada", mailbox: "ada@gmail.test", draft: "draft-to-resume",
    task: "mail-worker-task", undoUntil: now + 15_000, fingerprint: "held-message", state: "waiting", sealed: "sealed-fixture",
  }, null));
  await mail.putImportJob({
    workspace: "default", id: "import-job-move", scope: "organization", sourceKind: "imap", provider: "imap",
    name: "Legacy team move", ownerId: "u-ada", createdBy: "u-ada", sourceHost: "imap.legacy.example", sourcePort: 993,
    sourceSecurity: "tls", folderMap: { OldInbox: "INBOX" }, state: "completed", totalItems: 1, completedItems: 1,
    failedItems: 0, messagesCopied: 4, messagesSkipped: 1, messagesFailed: 0, createdAt: now, updatedAt: now + 5, completedAt: now + 5,
  });
  await mail.putImportItem({
    workspace: "default", jobId: "import-job-move", id: "import-item-move", sourceAddress: "ada@legacy.example",
    sourceUser: "ada@legacy.example", targetAddress: "ada@openworkspace.test", targetUser: "u-ada",
    state: "completed", folders: [{ sourceFolder: "INBOX", targetFolder: "INBOX", total: 5, copied: 4, skipped: 1, failed: 0 }],
    importedKeys: ["k-1", "k-2"], messagesCopied: 4, messagesSkipped: 1, messagesFailed: 0, errors: [], attempts: 1,
    createdAt: now, updatedAt: now + 5,
  });
  // BP56 Forms bound to smart table (migrations 630–634).
  await files.put("default", "u-ada", { id: "form-move", name: "Feedback", kind: "form", parentId: null, createdAt: now + 6, modifiedAt: now + 6 });
  await files.put("default", "u-ada", { id: "base-move", name: "Feedback (Responses)", kind: "base", parentId: null, createdAt: now + 7, modifiedAt: now + 7 });
  const formsRepo = sqliteForms(database);
  await formsRepo.createForm({
    id: "form-move", workspaceId: "default", fileId: "form-move", baseFileId: "base-move", tableId: "tbl-move",
    tableName: "Responses", linkedSheetFileId: "sheet", uploadFolderId: "folder", publicToken: "pub-move-tok",
    status: "published", title: "Feedback", description: "Share feedback", theme: defaultTheme(),
    sections: [{ id: "s1", title: "Main", order: 0, nextAction: { kind: "submit" } }],
    questions: [{ id: "q1", sectionId: "s1", order: 0, type: "short_answer", title: "Comment", required: true, baseFieldId: "f1" }],
    quizConfig: defaultQuizConfig(), publishing: defaultPublishing(), postSubmit: defaultPostSubmit(),
    templateId: null, version: 1, createdBy: "u-ada", createdAt: now + 6, updatedAt: now + 6, publishedAt: now + 6, closedAt: null,
  });
  await formsRepo.putDedupKey({ workspaceId: "default", formId: "form-move", sealedKey: "sealed-key-move", createdAt: now + 6 });
  await formsRepo.createResponse({
    id: "resp-move", workspaceId: "default", formId: "form-move", baseRecordId: "rec-move", respondentUserId: "u-ada",
    dedupHash: "dedup-move", respondentInputEmail: null, scoreEarned: null, scorePossible: null, gradeStatus: "none",
    gradeReleasedAt: null, manualGrades: {}, answers: { q1: "Great!" }, recordLocked: false, version: 1,
    createdAt: now + 7, updatedAt: now + 7,
  });
  await formsRepo.incrementRateLimit("default", "form-move", "ip:move", 1000, now + 7);
  await formsRepo.createChallenge({
    workspaceId: "default", nonce: "nonce-move", formId: "form-move", clientHash: "ip:move",
    expectedAnswer: "9", expiresAt: now + 60_000, usedAt: null,
  });
  await formsRepo.createUpload({
    id: "fup-move", workspaceId: "default", formId: "form-move", responseId: "resp-move", questionId: "q1",
    driveFileId: "upload", fileName: "notes.txt", mediaType: "text/plain", sizeBytes: 12,
    scanStatus: "clean", uploadedBy: "u-ada", createdAt: now + 7,
  });
  await formsRepo.putSheetSyncState({
    workspaceId: "default", formId: "form-move", sheetFileId: "sheet",
    lastSyncedAt: now + 8, syncedCount: 1, rowMap: { "resp-move": 2 },
  });
  // ADR 0117 Project initiation policy and Projects tables (migrations 853–855).
  await sqliteProjectInitiationPolicy(database).put({
    workspaceId: "default",
    mode: "scoped",
    groupIdsJson: JSON.stringify([]),
    departmentIdsJson: JSON.stringify([]),
    userIdsJson: JSON.stringify(["u-ada"]),
    updatedBy: "u-ada",
    updatedAt: now + 8,
    version: 0,
  }, 0);
  const goalRepo = sqliteProjects(database);
  await goalRepo.insertGoal(
    {
      id: "goal-move-1",
      workspaceId: "default",
      title: "Approve Q4 Quote",
      summary: "Seeded Project for SQLite-to-PostgreSQL move verification.",
      state: "active",
      ownerId: "u-ada",
      deadlineAt: now + 86_400_000,
      primaryDecisionId: null,
      archiveSnapshotJson: null,
      archivedBy: null,
      archivedAt: null,
      createdBy: "u-ada",
      createdAt: now + 8,
      updatedAt: now + 8,
      version: 1,
    },
    [{ workspaceId: "default", projectId: "goal-move-1", userId: "u-ada", role: "owner", addedBy: "u-ada", addedAt: now + 8 }],
    [{
      id: "bind-move-1",
      workspaceId: "default",
      projectId: "goal-move-1",
      resourceType: "drive.file",
      resourceId: "sheet",
      bindingRole: "primary_artifact",
      title: "Budget",
      pinnedRevision: "v1",
      pinnedNativeRevision: 1,
      addedBy: "u-ada",
      addedAt: now + 8,
    }],
  );
  await sqliteProjectMaterials(database).insert({
    workspace: "default", projectId: "goal-move-1", bindingId: "bind-move-1", fileId: "sheet",
    revision: "v1", sourceOwner: "u-ada", sourceDrive: "shared", digest: "digest", payload: "payload",
  });
  await goalRepo.insertFinding({
    id: "find-move-1",
    workspaceId: "default",
    projectId: "goal-move-1",
    kind: "consistency_mismatch",
    severity: "high",
    title: "Discount mismatch",
    summary: "Discussion cited 15% vs sheet 12%.",
    anchorsJson: "[]",
    status: "open",
    sourcePath: "rule",
    resolvedBy: null,
    resolvedAt: null,
    createdAt: now + 8,
    updatedAt: now + 8,
  });
  await goalRepo.insertWatch({
    id: "watch-move-1",
    workspaceId: "default",
    projectId: "goal-move-1",
    decisionId: null,
    kind: "file_change",
    targetJson: JSON.stringify({ fileId: "sheet" }),
    conditionSummary: "Re-review if modified after sign-off.",
    status: "watching",
    triggeredAt: null,
    triggerDetailJson: null,
    linkedReviewId: null,
    createdBy: "u-ada",
    createdAt: now + 8,
    updatedAt: now + 8,
  });
  await goalRepo.insertReport({
    id: "rep-move-1",
    workspaceId: "default",
    projectId: "goal-move-1",
    format: "smartdoc",
    resourceType: "drive.file",
    resourceId: "sheet",
    title: "Q4 Quote Memo",
    audience: "Executive Committee",
    prompt: null,
    companionReportIdsJson: "[]",
    evidenceRefsJson: "[]",
    generatedByKind: "template",
    href: "#/file/sheet",
    createdBy: "u-ada",
    createdAt: now + 8,
  });
  database.close();
  return { directory, now };
}

function expectedTables() {
  return [
    { table: "workspaces", rows: 1 }, { table: "files", rows: 8 }, { table: "file_contents", rows: 3 }, { table: "users", rows: 2 },
    { table: "user_identities", rows: 1 }, { table: "sessions", rows: 1 }, { table: "sign_in_attempts", rows: 1 },
    { table: "administrators", rows: 1 },
    { table: "account_logins", rows: 0 }, { table: "account_passwords", rows: 0 }, { table: "account_passkeys", rows: 0 }, { table: "account_second_steps", rows: 0 },
    { table: "account_recovery_codes", rows: 0 }, { table: "account_links", rows: 0 }, { table: "account_password_history", rows: 0 }, { table: "browser_keys", rows: 0 }, { table: "browser_authenticators", rows: 0 }, { table: "member_sign_outs", rows: 0 }, { table: "sso_providers", rows: 1 }, { table: "saml_assertions", rows: 1 }, { table: "identity_scim_tokens", rows: 1 }, { table: "identity_scim_mappings", rows: 1 }, { table: "identity_user_avatars", rows: 0 }, { table: "identity_personal_onboarding", rows: 0 }, { table: "identity_activation_codes", rows: 0 }, { table: "memberships", rows: 1 }, { table: "invitations", rows: 0 }, { table: "workspace_domains", rows: 0 }, { table: "workspace_trusted_domains", rows: 1 },
    { table: "workspace_groups", rows: 3 }, { table: "workspace_group_members", rows: 3 },
    { table: "workspace_dynamic_group_rules", rows: 1 }, { table: "workspace_member_custom_attributes", rows: 1 },
    { table: "workspace_group_settings", rows: 1 }, { table: "workspace_group_preferences", rows: 0 }, { table: "workspace_group_topics", rows: 1 }, { table: "workspace_group_posts", rows: 1 },
    { table: "workspace_group_join_requests", rows: 1 }, { table: "workspace_target_audiences", rows: 1 },
    { table: "workspace_departments", rows: 2 }, { table: "workspace_department_members", rows: 2 }, { table: "workspace_department_heads", rows: 1 }, { table: "workspace_admin_scopes", rows: 1 }, { table: "workspace_directory_attributes", rows: 0 },
    { table: "workspace_admin_roles", rows: 1 }, { table: "workspace_admin_role_assignments", rows: 1 }, { table: "workspace_org_roles", rows: 2 }, { table: "workspace_org_role_holders", rows: 2 }, { table: "workspace_org_role_conflicts", rows: 1 }, { table: "organization_starter_packs", rows: 0 },
    { table: "config_values", rows: 1 }, { table: "config_history", rows: 1 }, { table: "config_exception_orders", rows: 1 }, { table: "secrets", rows: 5 },
    { table: "tasks", rows: 0 }, { table: "outbox", rows: 0 }, { table: "audit_log", rows: 0 }, { table: "idempotency_keys", rows: 0 }, { table: "requests", rows: 0 },
    { table: "automation_flows", rows: 0 }, { table: "automation_runs", rows: 0 },
    { table: "automation_documents", rows: 0 }, { table: "automation_revisions", rows: 0 }, { table: "automation_document_runs", rows: 0 }, { table: "automation_steps", rows: 0 },
    { table: "automation_connections", rows: 0 }, { table: "automation_approvals", rows: 0 }, { table: "automation_callbacks", rows: 0 }, { table: "automation_waits", rows: 0 }, { table: "automation_table_watches", rows: 0 }, { table: "automation_agent_watches", rows: 0 }, { table: "automation_connectors", rows: 1 }, { table: "automation_connector_links", rows: 0 }, { table: "automation_connection_usage", rows: 1 },
    { table: "grants", rows: 1 }, { table: "resource_settings", rows: 1 }, { table: "file_marks", rows: 1 }, { table: "protected_places", rows: 0 }, { table: "resource_parts", rows: 1 }, { table: "browser_approvals", rows: 0 }, { table: "browser_once", rows: 0 },
    { table: "authorization_decision_rights_rules", rows: 1 }, { table: "authorization_agent_decision_caps", rows: 1 }, { table: "authorization_agent_decision_usage", rows: 1 }, { table: "authorization_agent_decision_delegations", rows: 1 },
    { table: "authorization_goal_initiation_policy", rows: 1 },
    // A mention's task, and the decision on its consent, move with their organization (AP6).
    { table: "automation_mention_tasks", rows: 1 }, { table: "oauth_clients", rows: 3 }, { table: "oauth_client_policies", rows: 1 }, { table: "oauth_grants", rows: 3 }, { table: "oauth_grant_items", rows: 2 }, { table: "oauth_codes", rows: 1 },
    { table: "oauth_tokens", rows: 2 }, { table: "oauth_task_decisions", rows: 1 }, { table: "agent_delegations", rows: 1 }, { table: "agent_delegation_bindings", rows: 1 }, { table: "service_accounts", rows: 1 }, { table: "service_account_credentials", rows: 1 },
    { table: "sso_apps", rows: 0 }, { table: "signing_keys", rows: 0 },
    { table: "models_connections", rows: 1 }, { table: "models_models", rows: 1 }, { table: "models_defaults", rows: 1 }, { table: "models_role_bindings", rows: 1 }, { table: "models_role_moves", rows: 0 }, { table: "models_uses", rows: 2 },
    { table: "models_usage", rows: 2 }, { table: "models_budget_reservations", rows: 1 }, { table: "models_features", rows: 1 }, { table: "models_feature_arrivals", rows: 1 }, { table: "models_feature_moves", rows: 0 },
    { table: "models_learning_policies", rows: 1 }, { table: "models_learning_opt_outs", rows: 1 }, { table: "models_learning_captures", rows: 1 },
    { table: "models_learning_datasets", rows: 1 }, { table: "models_learning_releases", rows: 1 }, { table: "models_learning_release_samples", rows: 1 },
    { table: "models_learning_release_contributors", rows: 1 }, { table: "models_learning_exports", rows: 1 }, { table: "models_learning_erasures", rows: 1 },
    { table: "models_learning_evaluations", rows: 1 }, { table: "models_learning_rollouts", rows: 1 },
    { table: "models_ai_releases", rows: 1 }, { table: "models_release_replays", rows: 1 }, { table: "models_release_rollouts", rows: 1 },
    { table: "models_call_traces", rows: 1 }, { table: "models_tasks", rows: 1 }, { table: "models_process_catalog", rows: 1 },
    { table: "models_process_instances", rows: 1 }, { table: "models_learning_proposals", rows: 1 },
    { table: "models_learning_consent_acks", rows: 1 }, { table: "models_trained_assets", rows: 1 },
    { table: "models_ai_disclosure_policies", rows: 1 }, { table: "models_ai_disclosure_user_prefs", rows: 1 },
    { table: "models_ai_disclosure_records", rows: 1 }, { table: "models_ai_text_marks", rows: 1 },
    { table: "subscriptions", rows: 0 }, { table: "subscription_deliveries", rows: 0 }, { table: "team_drives", rows: 1 }, { table: "team_drive_members", rows: 2 },
    { table: "drive_first_day_files", rows: 1 }, { table: "drive_first_day_withdrawals", rows: 1 }, { table: "drive_minutes_documents", rows: 1 }, { table: "drive_ai_organize_plans", rows: 0 }, { table: "drive_publish_submissions", rows: 1 },
    { table: "site_projects", rows: 1 }, { table: "site_versions", rows: 1 }, { table: "site_blobs", rows: 1 }, { table: "site_releases", rows: 1 },
    { table: "site_proposals", rows: 0 }, { table: "site_page_views", rows: 0 }, { table: "retained_file_blobs", rows: 1 }, { table: "file_uploads", rows: 0 }, { table: "file_drafts", rows: 0 }, { table: "file_parts", rows: 1 }, { table: "file_part_declarations", rows: 0 }, { table: "file_part_uses", rows: 0 }, { table: "file_parts_freed", rows: 1 }, { table: "file_upload_folders", rows: 1 }, { table: "file_sent_places", rows: 1 }, { table: "embed_sessions", rows: 0 },
    { table: "copilot_sessions", rows: 1 }, { table: "copilot_runs", rows: 1 }, { table: "agent_accounts", rows: 0 }, { table: "copilot_agents", rows: 0 }, { table: "copilot_agent_notes", rows: 0 }, { table: "copilot_place_memories", rows: 1 },
    { table: "copilot_agent_work", rows: 0 }, { table: "copilot_agent_inbox", rows: 0 }, { table: "copilot_activity", rows: 0 }, { table: "copilot_failures", rows: 0 }, { table: "copilot_thread_notices", rows: 0 },
    { table: "copilot_skills", rows: 0 }, { table: "copilot_skill_states", rows: 0 },
    { table: "copilot_gems", rows: 1 }, { table: "copilot_research_reports", rows: 1 }, { table: "copilot_daily_briefings", rows: 1 },
    { table: "ai_feedback", rows: 1 }, { table: "ai_feedback_requests", rows: 1 }, { table: "ai_feedback_request_prompts", rows: 1 },
    { table: "ai_feedback_user_prefs", rows: 1 }, { table: "ai_output_registry", rows: 1 }, { table: "chat_platform_output_links", rows: 1 },
    { table: "notifications", rows: 1 }, { table: "notification_preferences", rows: 1 }, { table: "notification_devices", rows: 1 }, { table: "notification_deliveries", rows: 1 },
    { table: "notification_notices", rows: 0 }, { table: "notification_mail_state", rows: 0 },
    { table: "notification_pending_mentions", rows: 1 },
    { table: "notification_resource_subscriptions", rows: 1 },
    { table: "notifications_attention_items", rows: 1 }, { table: "notifications_attention_history", rows: 1 },
    { table: "notifications_attention_preferences", rows: 1 }, { table: "notifications_attention_metrics_events", rows: 1 },
    { table: "notifications_p0_cap_alerts", rows: 1 },
    { table: "organization_glossaries", rows: 1 },
    { table: "knowledge_epochs", rows: 1 }, { table: "knowledge_scopes", rows: 1 }, { table: "knowledge_resources", rows: 1 },
    { table: "knowledge_places", rows: 1 }, { table: "knowledge_passages", rows: 1 }, { table: "knowledge_passage_people", rows: 1 },
    { table: "knowledge_entities", rows: 2 }, { table: "knowledge_relations", rows: 1 }, { table: "knowledge_provenance", rows: 1 },
    { table: "knowledge_expertise_exclusions", rows: 1 }, { table: "knowledge_search_checkpoints", rows: 0 }, { table: "knowledge_search_targets", rows: 1 },
    { table: "knowledge_facts", rows: 2 }, { table: "knowledge_passage_versions", rows: 1 }, { table: "knowledge_document_versions", rows: 1 }, { table: "knowledge_conflicts", rows: 1 },
    { table: "knowledge_ontology_versions", rows: 2 }, { table: "knowledge_ocr_operations", rows: 1 },
    { table: "knowledge_notebooks", rows: 1 }, { table: "knowledge_notebook_sources", rows: 1 }, { table: "knowledge_notebook_notes", rows: 1 },
    { table: "rtc_calls", rows: 1 }, { table: "rtc_invitations", rows: 0 }, { table: "rtc_participants", rows: 1 }, { table: "rtc_endpoints", rows: 1 },
    { table: "rtc_room_bindings", rows: 0 }, { table: "rtc_media_objects", rows: 0 },
    { table: "rtc_attendance", rows: 1 }, { table: "rtc_attendance_intervals", rows: 1 },
    { table: "rtc_call_agents", rows: 0 }, { table: "rtc_voice_sessions", rows: 0 },
    { table: "rtc_caption_readers", rows: 0 }, { table: "rtc_caption_preferences", rows: 0 }, { table: "rtc_caption_translations", rows: 0 }, { table: "rtc_listening", rows: 0 }, { table: "rtc_captions", rows: 0 }, { table: "rtc_voice_utterances", rows: 0 },
    { table: "meet_meetings", rows: 1 }, { table: "meet_messages", rows: 1 }, { table: "meet_agent_appointments", rows: 0 }, { table: "meet_agendas", rows: 1 }, { table: "meet_call_answers", rows: 1 }, { table: "meet_open_questions", rows: 1 },
    { table: "meet_polls", rows: 0 }, { table: "meet_poll_voters", rows: 0 }, { table: "meet_poll_votes", rows: 0 },
    { table: "meet_questions", rows: 0 }, { table: "meet_question_votes", rows: 0 }, { table: "meet_breakouts", rows: 0 }, { table: "meet_call_interactions", rows: 0 },
    { table: "meet_agent_acts", rows: 0 }, { table: "meet_minutes_posts", rows: 1 }, { table: "meet_action_followups", rows: 1 },
    { table: "meet_attendee_agents", rows: 1 }, { table: "meet_attendee_notes", rows: 1 },
    { table: "meet_external_invites", rows: 1 }, { table: "meet_user_preferences", rows: 1 },
    { table: "chat_emojis", rows: 1 }, { table: "chat_mention_holds", rows: 0 }, { table: "chat_forward_rules", rows: 1 }, { table: "chat_forward_operations", rows: 1 }, { table: "chat_forward_deliveries", rows: 2 },
    { table: "chat_conversations", rows: 1 }, { table: "chat_space_groups", rows: 1 }, { table: "chat_members", rows: 1 }, { table: "chat_counters", rows: 1 }, { table: "chat_messages", rows: 1 },
    { table: "chat_mentions", rows: 1 }, { table: "chat_files", rows: 1 }, { table: "chat_reactions", rows: 0 }, { table: "chat_reads", rows: 0 },
    { table: "chat_receipt_preferences", rows: 1 },
    { table: "chat_follows", rows: 0 }, { table: "chat_notifications", rows: 0 }, { table: "chat_pauses", rows: 0 }, { table: "chat_streams", rows: 1 },
    { table: "chat_upload_folders", rows: 0 }, { table: "chat_space_agents", rows: 0 }, { table: "chat_agent_unprompted", rows: 0 }, { table: "chat_thread_resolutions", rows: 0 }, { table: "chat_agent_faq", rows: 0 }, { table: "chat_agent_feedback", rows: 0 },
    { table: "chat_digest_subscribers", rows: 0 }, { table: "chat_agent_digests", rows: 0 }, { table: "chat_agent_decisions", rows: 0 },
    { table: "chat_agent_todo_reminders", rows: 0 }, { table: "chat_space_todo_prefs", rows: 0 }, { table: "chat_agent_todo_weekly", rows: 0 }, { table: "chat_agent_meetings", rows: 1 },
    { table: "chat_pins", rows: 0 }, { table: "chat_welcome_pending", rows: 0 }, { table: "chat_agent_flags", rows: 0 }, { table: "chat_agent_inactive", rows: 0 },
    { table: "chat_polls", rows: 1 }, { table: "chat_poll_votes", rows: 1 }, { table: "chat_poll_receipts", rows: 1 }, { table: "chat_poll_anon_votes", rows: 1 },
    { table: "chat_surveys", rows: 1 }, { table: "chat_survey_receipts", rows: 1 }, { table: "chat_survey_responses", rows: 1 },
    { table: "chat_standups", rows: 1 }, { table: "chat_standup_rounds", rows: 1 }, { table: "chat_standup_prompts", rows: 1 },
    { table: "chat_invitations", rows: 1 },
    { table: "chat_provider_counters", rows: 1 },
    { table: "chat_provider_events", rows: 1 },
    { table: "chat_provider_media", rows: 1 },
    { table: "chat_link_previews", rows: 0 },
    { table: "chat_starred_messages", rows: 0 },
    { table: "chat_sections", rows: 1 },
    { table: "chat_section_items", rows: 1 },
    { table: "calendar_business_calendars", rows: 0 }, { table: "calendar_business_calendar_versions", rows: 0 },
    { table: "calendar_calendars", rows: 0 }, { table: "calendar_events", rows: 0 }, { table: "calendar_event_attendees", rows: 0 },
    { table: "calendar_appointment_schedules", rows: 0 }, { table: "calendar_guest_bookings", rows: 0 }, { table: "calendar_event_reminders", rows: 0 },
    { table: "calendar_buildings", rows: 0 }, { table: "calendar_resources", rows: 0 }, { table: "calendar_event_resources", rows: 0 },
    { table: "calendar_work_locations", rows: 0 }, { table: "calendar_subscriptions", rows: 0 }, { table: "calendar_mail_imports", rows: 0 },
    { table: "calendar_provider_connections", rows: 2 }, { table: "calendar_external_accounts", rows: 2 }, { table: "calendar_external_busy_cache", rows: 1 },
    { table: "calendar_google_event_links", rows: 1 },
    { table: "region_regions", rows: 0 }, { table: "region_assignments", rows: 0 }, { table: "region_migrations", rows: 0 }, { table: "region_department_assignments", rows: 0 },
    { table: "office_document_locales", rows: 0 }, { table: "office_exports", rows: 0 },
    { table: "office_document_reviews", rows: 0 }, { table: "office_worktrees", rows: 0 }, { table: "office_spoken_documents", rows: 0 }, { table: "office_ai_provenance", rows: 0 },
    { table: "todo_lists", rows: 1 }, { table: "todos", rows: 2 }, { table: "todo_people", rows: 0 },
    { table: "personal_contacts", rows: 0 },
    { table: "contact_labels", rows: 0 }, { table: "contact_label_members", rows: 0 }, { table: "other_contacts", rows: 0 }, { table: "shared_external_contacts", rows: 0 }, { table: "contact_sync_state", rows: 0 },
    { table: "contact_trash", rows: 1 }, { table: "dismissed_contact_pairs", rows: 1 },
    { table: "translation_messages", rows: 0 }, { table: "operations_restores", rows: 0 },
    { table: "language_packs", rows: 1 },
    { table: "mail_group_routes", rows: 0 }, { table: "mail_reply_routes", rows: 0 },
    { table: "mail_send_holds", rows: 1 }, { table: "mail_star_operations", rows: 0 }, { table: "mail_imports", rows: 0 }, { table: "mail_bindings", rows: 0 }, { table: "mail_shared", rows: 0 }, { table: "mail_shared_members", rows: 0 }, { table: "mail_sends", rows: 0 }, { table: "mail_sign_ins", rows: 0 }, { table: "mail_delivery", rows: 0 }, { table: "mail_aliases", rows: 0 }, { table: "mail_org_rules", rows: 0 }, { table: "mail_blocked_senders", rows: 0 }, { table: "mail_import_jobs", rows: 1 }, { table: "mail_import_items", rows: 1 }, { table: "mail_external_sync", rows: 1 },
    { table: "mail_blobs", rows: 0 }, { table: "mail_domains", rows: 0 }, { table: "mail_mailboxes", rows: 0 }, { table: "mail_folders", rows: 0 }, { table: "mail_threads", rows: 0 }, { table: "mail_messages", rows: 0 }, { table: "mail_message_folders", rows: 0 }, { table: "mail_drafts", rows: 0 }, { table: "mail_attachments", rows: 0 }, { table: "mail_outbox_queue", rows: 0 }, { table: "mail_delivery_events", rows: 0 }, { table: "mail_app_passwords", rows: 0 },
    { table: "cluster", rows: 0 }, { table: "cluster_nodes", rows: 0 }, { table: "cluster_tokens", rows: 0 },
    { table: "recording_recordings", rows: 1 }, { table: "transcription_transcripts", rows: 1 }, { table: "transcription_corrections", rows: 1 }, { table: "minutes_summaries", rows: 1 },
    { table: "chat_platform_installations", rows: 3 }, { table: "chat_platform_message_pairs", rows: 1 }, { table: "chat_platform_deliveries", rows: 2 },
    { table: "chat_platform_links", rows: 1 }, { table: "chat_platform_link_addresses", rows: 1 }, { table: "chat_platform_connections", rows: 1 },
    { table: "chat_platform_signatures", rows: 1 }, { table: "chat_platform_link_grants", rows: 1 },
    { table: "chat_platform_schedules", rows: 1 }, { table: "chat_targets", rows: 3 },
    { table: "setup_steps", rows: 0 },
    { table: "data_exports", rows: 1 },
    { table: "archive_import_jobs", rows: 1 },
    { table: "archive_import_items", rows: 1 },
    { table: "admin_security_alerts", rows: 1 },
    { table: "workspace_retention_rules", rows: 1 },
    { table: "workspace_legal_holds", rows: 1 },
    { table: "workspace_storage_quotas", rows: 1 },
    { table: "workspace_storage_user_limits", rows: 1 },
    { table: "workspace_storage_drive_limits", rows: 1 },
    { table: "workspace_storage_usage_snapshots", rows: 1 },
    { table: "office_hidden_starters", rows: 1 },
    { table: "drive_label_definitions", rows: 1 },
    { table: "drive_file_labels", rows: 1 },
    { table: "office_template_types", rows: 1 },
    { table: "office_org_templates", rows: 1 },
    { table: "drive_file_versions", rows: 1 },
    { table: "drive_file_locks", rows: 1 },
    { table: "drive_file_approvals", rows: 1 },
    { table: "drive_file_approval_steps", rows: 1 },
    { table: "drive_file_approval_history", rows: 1 },
    { table: "automation_data_connections", rows: 1 },
    { table: "automation_data_nodes", rows: 1 },
    { table: "automation_data_node_versions", rows: 1 },
    { table: "automation_data_node_grants", rows: 2 },
    { table: "automation_data_sync_schemas", rows: 1 },
    { table: "automation_file_sync_freshness", rows: 1 },
    { table: "automation_incoming_webhooks", rows: 1 },
    { table: "automation_incoming_webhook_replays", rows: 1 },
    { table: "pending_changes", rows: 1 },
    { table: "prompt_injection_flags", rows: 1 },
    { table: "office_direct_secretary_edits", rows: 1 },
    { table: "forms_definitions", rows: 1 },
    { table: "forms_dedup_keys", rows: 1 },
    { table: "forms_responses", rows: 1 },
    { table: "forms_public_rate_limits", rows: 1 },
    { table: "forms_public_challenges", rows: 1 },
    { table: "forms_response_uploads", rows: 1 },
    { table: "forms_sheet_sync_state", rows: 1 },
    { table: "approvals_templates", rows: 1 },
    { table: "approvals_template_versions", rows: 1 },
    { table: "approvals_requests", rows: 1 },
    { table: "approvals_steps", rows: 1 },
    { table: "approvals_comments", rows: 1 },
    { table: "approvals_chat_cards", rows: 1 },
    { table: "approvals_away_delegates", rows: 1 },
    { table: "approvals_agent_delegations", rows: 1 },
    { table: "decisions", rows: 1 },
    { table: "decision_options", rows: 1 },
    { table: "decision_option_versions", rows: 2 },
    { table: "decision_materials", rows: 1 },
    { table: "decision_actions", rows: 1 },
    { table: "decision_source_links", rows: 1 },
    { table: "decision_proposals", rows: 1 },
    { table: "decision_evidence", rows: 1 },
    { table: "decision_recommendation_labels", rows: 1 },
    { table: "decision_stance_proposals", rows: 1 },
    { table: "decision_stances", rows: 1 },
    { table: "decision_stance_consulted_reminders", rows: 1 },
    { table: "decision_briefs", rows: 1 },
    { table: "decision_rationale_versions", rows: 1 },
    { table: "decision_conditions", rows: 1 },
    { table: "decision_types", rows: 1 },
    { table: "decision_reviews", rows: 1 },
    { table: "decision_retention_holds", rows: 1 },
    { table: "decision_time_metadata", rows: 1 },
    { table: "workspace_policies", rows: 1 },
    { table: "decision_policy_pins", rows: 1 },
    { table: "policy_user_views", rows: 1 },
    { table: "decision_goals", rows: 1 },
    { table: "decision_goal_participants", rows: 1 },
    { table: "decision_goal_bindings", rows: 1 },
    { table: "decision_goal_advisor_findings", rows: 1 },
    { table: "decision_goal_watches", rows: 1 },
    { table: "decision_goal_reports", rows: 1 },
    { table: "project_material_versions", rows: 1 },
    { table: "evidence_extraction_places", rows: 1 },
    { table: "evidence_extraction_runs", rows: 1 },
    { table: "evidence_extraction_batches", rows: 1 },
    { table: "workspace_feature_suites", rows: 2 },
    { table: "product_feedback_issues", rows: 1 },
    { table: "process_stage_timings", rows: 1 },
    { table: "outside_graded_outcomes", rows: 1 },
    { table: "decision_outcome_steps", rows: 1 },
    { table: "cross_system_trace_spans", rows: 1 },
    { table: "external_record_references", rows: 1 },
    { table: "declared_process_drivers", rows: 1 },
    { table: "outside_connection_health", rows: 1 },
    { table: "outside_breaker_held_runs", rows: 1 },
    { table: "outside_agent_telemetry", rows: 2 },
    { table: "process_standards_imports", rows: 1 },
    { table: "process_imported_cases", rows: 1 },
    { table: "admin_incidents", rows: 1 },
    { table: "admin_incident_runbook_stats", rows: 1 },
    { table: "admin_patrol_runs", rows: 1 },
    { table: "admin_emergency_stops", rows: 1 },
  ];
}

test("sqlite: the source of a move contains the expected rows in each table", async context => {
  const { directory, now } = await seeded();
  const source = openDatabase(directory, workspaceMigrations);
  context.after(() => source.close());
  const counts = workspaceTables.map(table => {
    const { rows } = source.prepare(`SELECT COUNT(*) AS rows FROM "${table}"`).get() as { rows: number };
    return { table, rows };
  });
  assert.deepEqual(counts, expectedTables());
  assert.deepEqual(await sqlitePlatformSchedules(source).get("default", "active", "weekly"), weeklySchedule);
  const platforms = sqliteChatPlatforms(source);
  const disabled = await platforms.installation("default", "disabled");
  assert.equal(disabled?.appName, "Example app");
  assert.equal(disabled.reason, "revoked");
  assert.equal(disabled.revokedAt, now);
  assert.equal((await platforms.installation("default", "active"))?.verifiedAt, now);
});

test("a moved installation reads the same in PostgreSQL, and every table has its rows", async (context) => {
  const { directory, now } = await seeded();
  const url = await targetDatabase();
  const report = await moveToPostgres({ directory, url });
  assert.deepEqual(report.tables, expectedTables());

  const source = openDatabase(directory, workspaceMigrations);
  const target = await openPostgres(url, workspaceMigrations);
  context.after(async () => { source.close(); await target.close(); });
  const officeBefore = sqliteOffice(source);
  const officeMoved = postgresOffice(target);
  assert.deepEqual(await officeMoved.hiddenStarters("default"), await officeBefore.hiddenStarters("default"));
  assert.deepEqual(await officeMoved.templateTypes("default"), await officeBefore.templateTypes("default"));
  assert.deepEqual(await officeMoved.orgTemplate("default", "tpl-move-1"), await officeBefore.orgTemplate("default", "tpl-move-1"));
  const schedules = postgresPlatformSchedules(target);
  const contacts = postgresContacts(target);
  const originalContacts = sqliteContacts(source);
  assert.deepEqual(await contacts.archived("default", "u-ada", now - 1), await originalContacts.archived("default", "u-ada", now - 1));
  assert.deepEqual(await contacts.dismissedPairs("default", "u-ada"), await originalContacts.dismissedPairs("default", "u-ada"));
  assert.deepEqual(await schedules.get("default", "active", "weekly"), weeklySchedule);
  assert.deepEqual(await schedules.list("default", "active"), await sqlitePlatformSchedules(source).list("default", "active"));
  assert.ok(await schedules.advance("default", "active", "weekly", "2026-11-01T00:00:00Z", "2026-11-08T00:00:00Z"));
  const platforms = postgresChatPlatforms(target);
  assert.deepEqual(await platforms.links("default"), await sqliteChatPlatforms(source).links("default"));
  // The targets read the same, with their references into the secrets, which moved beside them.
  const movedTargets = await postgresChatTargets(target).list("default");
  assert.deepEqual(movedTargets, await sqliteChatTargets(source).list("default"));
  assert.deepEqual(await postgresForms(target).getForm("default", "form-move"), await sqliteForms(source).getForm("default", "form-move"));
  assert.deepEqual(await postgresForms(target).listResponses("default", "form-move"), await sqliteForms(source).listResponses("default", "form-move"));
  assert.deepEqual(await postgresProjectInitiationPolicy(target).get("default"), await sqliteProjectInitiationPolicy(source).get("default"));
  assert.deepEqual(await postgresProjectMaterials(target).find("default", "goal-move-1", "bind-move-1"),
    await sqliteProjectMaterials(source).find("default", "goal-move-1", "bind-move-1"));
  assert.deepEqual(await postgresProjects(target).getGoal("default", "goal-move-1"), await sqliteProjects(source).getGoal("default", "goal-move-1"));
  assert.deepEqual(movedTargets.find(row => row.id === "target-hook")?.secrets, { address: { ref: "secret:00000000-0000-4000-8000-000000000004" }, signingSecret: { ref: "secret:00000000-0000-4000-8000-000000000005" } });
  assert.equal(movedTargets.find(row => row.id === "target-hook")?.addressKey, "a".repeat(64));
  assert.equal(movedTargets.find(row => row.id === "target-channel")?.write, undefined);
  assert.equal(movedTargets.find(row => row.platform === "teams")?.write?.search?.cursor, "fixture-next-page");
  const hash = "a".repeat(64);
  const address = await sqliteChatPlatforms(source).linkAddress("default", hash, now);
  assert.ok(address);
  assert.deepEqual(await platforms.linkAddress("default", hash, now), address);
  const platformGrants = postgresPlatformGrants(target);
  assert.equal(await platformGrants.addressInstallation("default", "a".repeat(64)), "active");
  assert.equal((await platformGrants.deliveryItem("active", "event"))?.id, "reply-item");
  assert.deepEqual(await platformGrants.linkedGrant("default", { platform: "slack", workspace: "team", user: "speaker" }, "active"), { account: "u-ada", grant: "platform-grant", item: "reply-item" });
  assert.ok(await platforms.takeLinkAddress("default", address.speaker, hash, now));
  assert.equal(await platforms.takeLinkAddress("default", address.speaker, hash, now), false);
  assert.deepEqual(await platforms.installations("default"), await sqliteChatPlatforms(source).installations("default"));
  assert.deepEqual(await platforms.connection("active"), await sqliteChatPlatforms(source).connection("active"));
  assert.equal(await platforms.pairByNative("active", "paired-channel", "rule", "native-root"), "100.000001");
  assert.equal(await platforms.pairByOutside("active", "paired-channel", "other-rule", "100.000001"), undefined);
  assert.deepEqual(await platforms.privateReplies("active", JSON.stringify(["rule", "paired-channel", "100.000001"]), ""), ["early-reply"]);
  const delivery = await sqliteChatPlatforms(source).delivery("active", "event");
  assert.ok(delivery);
  assert.deepEqual(await platforms.delivery("active", "event"), delivery);
  assert.equal(await platforms.claim(delivery), false);
  const knowledge = postgresKnowledge(target);
  const place = { workspace: "default", type: "drive.file", id: "folder" };
  assert.deepEqual(await knowledge.passage("default", "sheet-cell"), await sqliteKnowledge(source).passage("default", "sheet-cell"));
  assert.equal(await knowledge.checkpoint({ ...place, id: "sheet" }), "main:12");
  assert.deepEqual((await knowledge.searchPassages("default", ["sheet-cell"], { place, person: "u-ada" })).map(row => row.passage.id), ["sheet-cell"]);
  assert.deepEqual((await knowledge.search({ workspace: "default", words: ["budget"], place, limit: 5 })).map(hit => hit.passage.id), ["sheet-cell"]);
  assert.deepEqual((await knowledge.search({ workspace: "default", words: [], vector: { model: "small", connection: "c1", values: [1, 0] }, limit: 5 })).map(hit => hit.passage.id), ["sheet-cell"]);
  assert.deepEqual(await knowledge.hiddenContributions("default", ["wrote"]), ["wrote"]);
  assert.equal((await knowledge.claimOcr("default", "invoice", "upload-v1", "resumed-worker", Date.now())).operation, "/analyzeResults/one");
  const checkpoint = await knowledge.searchCheckpoint("default", "cluster");
  assert.deepEqual(checkpoint, await sqliteKnowledge(source).searchCheckpoint("default", "cluster"));
  assert.ok(checkpoint.version > 0);
  assert.deepEqual(await knowledge.searchChanges("default", checkpoint, 1), []);
  assert.equal(await knowledge.enabled("default", "mail", []), false);
  assert.deepEqual(await knowledge.mappingState("default"), await sqliteKnowledge(source).mappingState("default"));
  assert.deepEqual(await knowledge.publishedMappings("default", 1), await sqliteKnowledge(source).publishedMappings("default", 1));
  assert.deepEqual(await knowledge.listNotebooks("default", "u-ada"), await sqliteKnowledge(source).listNotebooks("default", "u-ada"));
  assert.deepEqual(await knowledge.getNotebook("default", "u-ada", "nb-move"), await sqliteKnowledge(source).getNotebook("default", "u-ada", "nb-move"));
  assert.deepEqual(await knowledge.relationsOf("default", ["budget"], { limit: 5 }), await sqliteKnowledge(source).relationsOf("default", ["budget"], { limit: 5 }));
  assert.deepEqual((await knowledge.relationsOf("default", ["ada"], { limit: 5 })).map(relation => [relation.type, relation.to, relation.sources[0].resource.id]), [["authorOf", "budget", "sheet"]]);
  assert.deepEqual(await knowledge.getFact?.("default", "fact-move-1"), await sqliteKnowledge(source).getFact?.("default", "fact-move-1"));
  assert.deepEqual(await knowledge.getConflict?.("default", "conf-move-1"), await sqliteKnowledge(source).getConflict?.("default", "conf-move-1"));
  assert.deepEqual(await knowledge.searchPassageVersions?.({ workspace: "default", words: ["draft"], validAt: now - 5_000, knownAt: now, limit: 5 }),
    await sqliteKnowledge(source).searchPassageVersions?.({ workspace: "default", words: ["draft"], validAt: now - 5_000, knownAt: now, limit: 5 }));
  assert.deepEqual(await postgresGlossaries(target).get("default", "terms"), await sqliteGlossaries(source).get("default", "terms"));
  assert.deepEqual(await postgresLanguagePacks(target).get("default", "en-US", 1), await sqliteLanguagePacks(source).get("default", "en-US", 1));
  assert.deepEqual(await postgresDataExports(target).get("default", "export-1"), await sqliteDataExports(source).get("default", "export-1"));
  assert.deepEqual(await postgresExportImports(target).getJob("default", "import-move-1", true), await sqliteExportImports(source).getJob("default", "import-move-1", true));
  assert.deepEqual(await postgresSecurityAlerts(target).get("default", "alert-move-1"), await sqliteSecurityAlerts(source).get("default", "alert-move-1"));
  const [aiopsBefore, aiopsMoved] = [sqliteAiops(source), postgresAiops(target)];
  assert.deepEqual(await aiopsMoved.getIncident("default", "inc-move-1"), await aiopsBefore.getIncident("default", "inc-move-1"));
  assert.deepEqual(await aiopsMoved.getRunbookStat("default", "ops-mail-delivery"), await aiopsBefore.getRunbookStat("default", "ops-mail-delivery"));
  assert.deepEqual(await aiopsMoved.listPatrolRuns("default", 10), await aiopsBefore.listPatrolRuns("default", 10));
  assert.deepEqual(await aiopsMoved.getEmergencyStop("default"), await aiopsBefore.getEmergencyStop("default"));
  assert.deepEqual(await postgresRetention(target).getRule("default", "rule-move-1"), await sqliteRetention(source).getRule("default", "rule-move-1"));
  assert.deepEqual(await postgresRetention(target).getHold("default", "hold-move-1"), await sqliteRetention(source).getHold("default", "hold-move-1"));
  assert.deepEqual(await postgresMail(target).externalSync("default", "u-ada", "ada@gmail.test"), await sqliteMail(source).externalSync("default", "u-ada", "ada@gmail.test"));
  const [todosBefore, todosMoved] = [sqliteTodos(source), postgresTodos(target)];
  assert.deepEqual(await todosMoved.todo("default", "todo-starred"), await todosBefore.todo("default", "todo-starred"));
  assert.equal((await todosMoved.todo("default", "todo-starred"))?.starred, true);
  assert.deepEqual(await todosMoved.todo("default", "todo-plain"), await todosBefore.todo("default", "todo-plain"));
  assert.equal((await todosMoved.todo("default", "todo-plain"))?.starred, false);
  const [before, moved] = [sqliteFiles(source), postgresFiles(target)];
  assert.equal(await moved.minutesDocument("default", "u-ada", "meeting-notes", 4), "deleted-minutes-doc");
  // A file's parts move with it (OD1): the same rows, and their bytes still named for the cleanup.
  assert.equal((await moved.parts("default", "sheet")).length, 1);
  assert.deepEqual(await moved.parts("default", "sheet"), await before.parts("default", "sheet"));
  assert.deepEqual(await moved.partTotals("default", "sheet"), { count: 1, bytes: 5_000_000_000 });
  assert.deepEqual(await moved.referencedBlobs(["sheet.part-1"]), ["sheet.part-1"]);
  // Upload folders and where a file was sent move too (OD3).
  assert.equal(await moved.uploadFolder("default", "u-ada", "chat", "conversation-1"), "folder");
  assert.equal((await moved.sentPlaces("default", "sheet")).length, 1);
  assert.deepEqual(await moved.sentPlaces("default", "sheet"), await before.sentPlaces("default", "sheet"));
  const movedSso = postgresSso(target);
  assert.deepEqual(await movedSso.list("default"), await sqliteSso(source).list("default"));
  assert.equal(await movedSso.claimAssertion("idp-move", "_moved-assertion", now + 60_000, now), false);
  const movedScim = postgresScim(target);
  assert.deepEqual(await movedScim.listTokens("default"), await sqliteScim(source).listTokens("default"));
  assert.deepEqual(await movedScim.listMappings("default", "User"), await sqliteScim(source).listMappings("default", "User"));
  assert.equal(await moved.minutesDocument("other", "u-ada", "meeting-notes", 4), undefined);
  assert.deepEqual(await moved.taken(["deleted-minutes-doc"]), ["deleted-minutes-doc"]);
  assert.deepEqual(await moved.firstDayPair("default", "u-ada"), { guide: "deleted-guide", checklist: "sheet" });
  assert.equal(await moved.firstDayWithdrawn("default", "skipped-samples"), true);
  assert.equal(await moved.claimFirstDayPair("default", "skipped-samples", { guide: "new-guide", checklist: "new-sheet" }), false);
  for (const owner of ["u-ada", "u-grace"]) assert.deepEqual(await moved.list("default", owner), await before.list("default", owner));
  assert.deepEqual(await moved.content("default", "sheet"), await before.content("default", "sheet"));
  assert.deepEqual(await moved.content("default", "upload"), await before.content("default", "upload"));
  assert.deepEqual(await moved.fileVersions("default", "sheet"), await before.fileVersions("default", "sheet"));
  assert.deepEqual(await moved.fileLock("default", "sheet"), await before.fileLock("default", "sheet"));
  assert.deepEqual(await moved.fileApprovals("default", { fileId: "sheet" }), await before.fileApprovals("default", { fileId: "sheet" }));
  assert.deepEqual(await moved.fileApprovalSteps("default", "appr-move-1"), await before.fileApprovalSteps("default", "appr-move-1"));
  assert.deepEqual(await moved.fileApprovalHistory("default", { fileId: "sheet" }), await before.fileApprovalHistory("default", { fileId: "sheet" }));
  for (const user of ["u-ada", "u-grace"]) assert.deepEqual(await moved.teamDrives("default", user), await before.teamDrives("default", user));
  assert.deepEqual(await moved.publishSubmissions("default"), await before.publishSubmissions("default"));
  assert.deepEqual(await moved.publishSubmissionByRequest("default", "req-pub-move-1"), await before.publishSubmissionByRequest("default", "req-pub-move-1"));
  assert.deepEqual(await moved.findFileWorkspace("sheet"), await before.findFileWorkspace("sheet"));
  assert.deepEqual(await moved.marks("default", "u-grace"), { folder: { starred: true } });
  const [chatBefore, chatMoved] = [sqliteChat(source), postgresChat(target)];
  assert.equal((await chatBefore.receiptPreference("default", "u-ada")).enabled, false);
  assert.deepEqual(await chatMoved.receiptPreference("default", "u-ada"), await chatBefore.receiptPreference("default", "u-ada"));
  assert.deepEqual(await chatMoved.emoji("default", "wave"), await chatBefore.emoji("default", "wave"));
  assert.deepEqual(await chatMoved.conversation("default", "studio"), await chatBefore.conversation("default", "studio"));
  assert.equal((await chatMoved.conversation("default", "studio"))?.historyEnabled, false);
  assert.deepEqual(await chatMoved.invitationsForUser("default", "u-grace", "pending"), await chatBefore.invitationsForUser("default", "u-grace", "pending"));
  assert.deepEqual(await chatMoved.spaceGroups("default", "studio"), await chatBefore.spaceGroups("default", "studio"));
  assert.deepEqual(await chatMoved.member("default", "studio", "u-ada"), await chatBefore.member("default", "studio", "u-ada"));
  assert.deepEqual(await chatMoved.message("default", "report"), await chatBefore.message("default", "report"));
  const movedChatRules = postgresChat(target);
  assert.deepEqual(await movedChatRules.forwardingRules("default", "studio", "", 5), await sqliteChat(source).forwardingRules("default", "studio", "", 5));
  for (const rules of [sqliteChat(source), movedChatRules]) {
    assert.deepEqual(await rules.forwardingSources("default", ["missing", "studio", "studio"]), ["studio"]);
    assert.deepEqual(await rules.forwardingSources("elsewhere", ["studio"]), []);
    assert.deepEqual(await rules.forwardingSources("default", []), []);
  }
  assert.equal(await movedChatRules.forwardingRule("elsewhere", "sales-rule"), undefined);
  assert.equal(await chatMoved.bindForward("default", "u-ada", "forward-report", "changed-preview"), "approved-preview");
  assert.deepEqual(await chatMoved.forwardDeliveries("default", "u-ada", "forward-report"), await chatBefore.forwardDeliveries("default", "u-ada", "forward-report"));
  assert.deepEqual(await chatMoved.forwardOrigins("default", ["report"]), await chatBefore.forwardOrigins("default", ["report"]));
  assert.equal(await chatMoved.stream("default"), "checkpoint");
  assert.equal(await chatMoved.nextPosition("default"), 2);
  assert.equal(await chatMoved.latestProviderSeq("default"), 1);
  assert.deepEqual(await chatMoved.providerEvent("default", "$ow_move_1"), await chatBefore.providerEvent("default", "$ow_move_1"));
  assert.deepEqual(await chatMoved.providerMedia("default", "voice-move-1"), await chatBefore.providerMedia("default", "voice-move-1"));
  assert.deepEqual(await postgresCopilot(target).runs("default", "s1", "u-ada"), await sqliteCopilot(source).runs("default", "s1", "u-ada"));
  assert.deepEqual(await postgresCopilot(target).sessions("default", "u-ada", 10), await sqliteCopilot(source).sessions("default", "u-ada", 10));
  assert.deepEqual(await postgresCopilot(target).placeMemories("default", "meeting_series", "moved-meeting"), await sqliteCopilot(source).placeMemories("default", "meeting_series", "moved-meeting"));
  assert.deepEqual(await postgresAutomation(target).connector("default", "conn-move"), await sqliteAutomation(source).connector("default", "conn-move"));
  assert.deepEqual(await postgresAutomation(target).connectionUsage("default", { month: "2026-12" }), await sqliteAutomation(source).connectionUsage("default", { month: "2026-12" }));
  assert.deepEqual(await postgresCopilot(target).gem("default", "gem-move"), await sqliteCopilot(source).gem("default", "gem-move"));
  assert.deepEqual(await postgresCopilot(target).researchReport("default", "rep-move"), await sqliteCopilot(source).researchReport("default", "rep-move"));
  assert.deepEqual(await postgresCopilot(target).dailyBriefing("default", "u-ada", "2026-12-05"), await sqliteCopilot(source).dailyBriefing("default", "u-ada", "2026-12-05"));
  const [learningBefore, learningMoved] = [sqliteLearning(source), postgresLearning(target)];
  assert.deepEqual(await learningMoved.listPolicies("default"), await learningBefore.listPolicies("default"));
  assert.deepEqual(await learningMoved.listOptOuts("default"), await learningBefore.listOptOuts("default"));
  assert.deepEqual(await learningMoved.listCaptures("default"), await learningBefore.listCaptures("default"));
  assert.deepEqual(await learningMoved.listDatasets("default"), await learningBefore.listDatasets("default"));
  assert.deepEqual(await learningMoved.listReleases("default"), await learningBefore.listReleases("default"));
  assert.deepEqual(await learningMoved.listSamples("default", "rel-move-1"), await learningBefore.listSamples("default", "rel-move-1"));
  assert.deepEqual(await learningMoved.listContributors("default", "rel-move-1"), await learningBefore.listContributors("default", "rel-move-1"));
  assert.deepEqual(await learningMoved.listExports("default"), await learningBefore.listExports("default"));
  assert.deepEqual(await learningMoved.listErasures("default"), await learningBefore.listErasures("default"));
  assert.deepEqual(await learningMoved.listEvaluations("default"), await learningBefore.listEvaluations("default"));
  assert.deepEqual(await learningMoved.listRollouts("default"), await learningBefore.listRollouts("default"));
  const [poBefore, poMoved] = [sqliteProcessOps(source), postgresProcessOps(target)];
  assert.deepEqual(await poMoved.listAiReleases("default"), await poBefore.listAiReleases("default"));
  assert.deepEqual(await poMoved.listReplays("default"), await poBefore.listReplays("default"));
  assert.deepEqual(await poMoved.listReleaseRollouts("default"), await poBefore.listReleaseRollouts("default"));
  assert.deepEqual(await poMoved.listCallTraces("default"), await poBefore.listCallTraces("default"));
  assert.deepEqual(await poMoved.listTasks("default"), await poBefore.listTasks("default"));
  assert.deepEqual(await poMoved.listProcesses("default"), await poBefore.listProcesses("default"));
  assert.deepEqual(await poMoved.listProcessInstances("default"), await poBefore.listProcessInstances("default"));
  assert.deepEqual(await poMoved.listProposals("default"), await poBefore.listProposals("default"));
  assert.deepEqual(await poMoved.listConsentAcks("default"), await poBefore.listConsentAcks("default"));
  assert.deepEqual(await poMoved.listTrainedAssets("default"), await poBefore.listTrainedAssets("default"));
  const [discBefore, discMoved] = [sqliteAiDisclosure(source), postgresAiDisclosure(target)];
  assert.deepEqual(await discMoved.getPolicy("default"), await discBefore.getPolicy("default"));
  assert.deepEqual(await discMoved.getUserPreferences("default", "u-ada"), await discBefore.getUserPreferences("default", "u-ada"));
  assert.deepEqual(await discMoved.listRecords("default"), await discBefore.listRecords("default"));
  assert.deepEqual(await discMoved.listTextMarks("default", "sheet"), await discBefore.listTextMarks("default", "sheet"));
  const [fbBefore, fbMoved] = [sqliteAiFeedback(source), postgresAiFeedback(target)];
  assert.deepEqual(await fbMoved.getOutput("default", "out-move-1"), await fbBefore.getOutput("default", "out-move-1"));
  assert.deepEqual(
    await fbMoved.getChatPlatformLink("default", "inst-move-1", "C-MOVE-1", "1800000001.000100"),
    await fbBefore.getChatPlatformLink("default", "inst-move-1", "C-MOVE-1", "1800000001.000100"),
  );
  assert.deepEqual(await fbMoved.getUserPreferences("default", "u-ada"), await fbBefore.getUserPreferences("default", "u-ada"));
  assert.deepEqual(await fbMoved.listRequests("default"), await fbBefore.listRequests("default"));
  assert.deepEqual(await fbMoved.listPromptsForUser("default", "u-ada"), await fbBefore.listPromptsForUser("default", "u-ada"));
  assert.deepEqual(await fbMoved.listFeedback("default"), await fbBefore.listFeedback("default"));
  const [calCoexBefore, calCoexMoved] = [sqliteCalendarCoexistence(source), postgresCalendarCoexistence(target)];
  assert.deepEqual(await calCoexMoved.providerConnections("default"), await calCoexBefore.providerConnections("default"));
  assert.deepEqual(await calCoexMoved.externalAccounts("default"), await calCoexBefore.externalAccounts("default"));
  assert.deepEqual(
    await calCoexMoved.externalBusySpans("default", "u-ada", 0, 9_999_999_999_999, 0),
    await calCoexBefore.externalBusySpans("default", "u-ada", 0, 9_999_999_999_999, 0),
  );
  assert.deepEqual(await calCoexMoved.googleEventLinks("default", "google-account-move"), await calCoexBefore.googleEventLinks("default", "google-account-move"));
  const [approvalsBefore, approvalsMoved] = [sqliteApprovals(source), postgresApprovals(target)];
  assert.deepEqual(await approvalsMoved.listTemplates("default"), await approvalsBefore.listTemplates("default"));
  assert.deepEqual(await approvalsMoved.listTemplateVersions("default", "tmpl-move-1"), await approvalsBefore.listTemplateVersions("default", "tmpl-move-1"));
  assert.deepEqual(await approvalsMoved.listRequests("default"), await approvalsBefore.listRequests("default"));
  assert.deepEqual(await approvalsMoved.listSteps("default", "areq-move-1"), await approvalsBefore.listSteps("default", "areq-move-1"));
  assert.deepEqual(await approvalsMoved.listComments("default", "areq-move-1"), await approvalsBefore.listComments("default", "areq-move-1"));
  assert.deepEqual(await approvalsMoved.listChatCardsForRequest("default", "areq-move-1"), await approvalsBefore.listChatCardsForRequest("default", "areq-move-1"));
  assert.deepEqual(await approvalsMoved.listAwayDelegates("default"), await approvalsBefore.listAwayDelegates("default"));
  assert.deepEqual(await approvalsMoved.listAgentDelegations("default"), await approvalsBefore.listAgentDelegations("default"));
  const [decisionsBefore, decisionsMoved] = [sqliteProjectRecords(source), postgresProjectRecords(target)];
  assert.deepEqual(await decisionsMoved.listDecisions("default"), await decisionsBefore.listDecisions("default"));
  assert.deepEqual(await decisionsMoved.listOptions("default", "dec-move-1"), await decisionsBefore.listOptions("default", "dec-move-1"));
  assert.deepEqual(await decisionsMoved.listOptionVersions("default", "dec-move-1"), await decisionsBefore.listOptionVersions("default", "dec-move-1"));
  assert.deepEqual(await decisionsMoved.listMaterials("default", "dec-move-1"), await decisionsBefore.listMaterials("default", "dec-move-1"));
  assert.deepEqual(await decisionsMoved.listActions("default", "dec-move-1"), await decisionsBefore.listActions("default", "dec-move-1"));
  assert.deepEqual(await decisionsMoved.listSourceLinksForDecision("default", "dec-move-1"), await decisionsBefore.listSourceLinksForDecision("default", "dec-move-1"));
  assert.deepEqual(await decisionsMoved.listProposals("default"), await decisionsBefore.listProposals("default"));
  const [evidenceBefore, evidenceMoved] = [sqliteDecisionEvidence(source), postgresDecisionEvidence(target)];
  assert.deepEqual(await evidenceMoved.listEvidence("default", "dec-move-1"), await evidenceBefore.listEvidence("default", "dec-move-1"));
  assert.deepEqual(await evidenceMoved.listRecommendationLabels("default", "dec-move-1"), await evidenceBefore.listRecommendationLabels("default", "dec-move-1"));
  const [outcomesBefore, outcomesMoved] = [sqliteCrossSystemOutcomes(source), postgresCrossSystemOutcomes(target)];
  assert.deepEqual(await outcomesMoved.listStageTimings("default"), await outcomesBefore.listStageTimings("default"));
  assert.deepEqual(await outcomesMoved.listGradedOutcomes("default", { includeSuperseded: true }), await outcomesBefore.listGradedOutcomes("default", { includeSuperseded: true }));
  assert.deepEqual(await outcomesMoved.listOutcomeSteps("default", "dec-move-1", { includeSuperseded: true }), await outcomesBefore.listOutcomeSteps("default", "dec-move-1", { includeSuperseded: true }));
  const [tracesBefore, tracesMoved] = [sqliteCrossSystemTraces(source), postgresCrossSystemTraces(target)];
  assert.deepEqual(await tracesMoved.listSpans("default"), await tracesBefore.listSpans("default"));
  assert.deepEqual(await tracesMoved.listExternalReferences("default"), await tracesBefore.listExternalReferences("default"));
  assert.deepEqual(await tracesMoved.listDrivers("default"), await tracesBefore.listDrivers("default"));
  const [ohtBefore, ohtMoved] = [sqliteOutsideHealthTelemetry(source), postgresOutsideHealthTelemetry(target)];
  assert.deepEqual(await ohtMoved.listHealth("default"), await ohtBefore.listHealth("default"));
  assert.deepEqual(await ohtMoved.listHeldRuns("default"), await ohtBefore.listHeldRuns("default"));
  assert.deepEqual(await ohtMoved.listAgentTelemetry("default"), await ohtBefore.listAgentTelemetry("default"));
  const [psBefore, psMoved] = [sqliteProcessStandards(source), postgresProcessStandards(target)];
  assert.deepEqual(await psMoved.listImports("default"), await psBefore.listImports("default"));
  assert.deepEqual(await psMoved.listImportedCases("default"), await psBefore.listImportedCases("default"));
  const [stancesBefore, stancesMoved] = [sqliteDecisionStances(source), postgresDecisionStances(target)];
  assert.deepEqual(await stancesMoved.listProposalsForDecision("default", "dec-move-1"), await stancesBefore.listProposalsForDecision("default", "dec-move-1"));
  assert.deepEqual(await stancesMoved.listStancesForDecision("default", "dec-move-1", { includeHistory: true }), await stancesBefore.listStancesForDecision("default", "dec-move-1", { includeHistory: true }));
  assert.deepEqual(await stancesMoved.listConsultedReminders("default", "dec-move-1"), await stancesBefore.listConsultedReminders("default", "dec-move-1"));
  const [briefsBefore, briefsMoved] = [sqliteDecisionBriefs(source), postgresDecisionBriefs(target)];
  assert.deepEqual(await briefsMoved.listBriefsForUser("default", "dec-move-1", "u-ada"), await briefsBefore.listBriefsForUser("default", "dec-move-1", "u-ada"));
  assert.deepEqual(await briefsMoved.listRationaleVersions("default", "dec-move-1", { includeSuperseded: true }), await briefsBefore.listRationaleVersions("default", "dec-move-1", { includeSuperseded: true }));
  assert.deepEqual(await briefsMoved.listConditions("default", "dec-move-1", { includeSuperseded: true }), await briefsBefore.listConditions("default", "dec-move-1", { includeSuperseded: true }));
  const [govBefore, govMoved] = [sqliteProjectGovernance(source), postgresProjectGovernance(target)];
  assert.deepEqual(await govMoved.listTypes("default"), await govBefore.listTypes("default"));
  assert.deepEqual(await govMoved.listReviews("default"), await govBefore.listReviews("default"));
  assert.deepEqual(await govMoved.listRetentionHolds("default"), await govBefore.listRetentionHolds("default"));
  const [timeBefore, timeMoved] = [sqliteDecisionTime(source), postgresDecisionTime(target)];
  assert.deepEqual(await timeMoved.get("default", "dec-move-1"), await timeBefore.get("default", "dec-move-1"));
  const [policiesBefore, policiesMoved] = [sqliteProjectPolicies(source), postgresProjectPolicies(target)];
  assert.deepEqual(await policiesMoved.listPolicies("default"), await policiesBefore.listPolicies("default"));
  assert.deepEqual(await policiesMoved.listDecisionPins("default", "dec-move-1"), await policiesBefore.listDecisionPins("default", "dec-move-1"));
  assert.deepEqual(await policiesMoved.listUserViews("default", "u-ada"), await policiesBefore.listUserViews("default", "u-ada"));
  const [extractionBefore, extractionMoved] = [sqliteEvidenceExtraction(source), postgresEvidenceExtraction(target)];
  assert.deepEqual(await extractionMoved.listPlaces("default"), await extractionBefore.listPlaces("default"));
  assert.deepEqual(await extractionMoved.listRuns("default"), await extractionBefore.listRuns("default"));
  assert.deepEqual(await extractionMoved.listBatchesForDecision("default", "dec-move-1"), await extractionBefore.listBatchesForDecision("default", "dec-move-1"));
  const [suitesBefore, suitesMoved] = [sqliteFeatureSuites(source), postgresFeatureSuites(target)];
  assert.deepEqual(await suitesMoved.list("default"), await suitesBefore.list("default"));
  const [feedbackBefore, feedbackMoved] = [sqliteProductFeedback(source), postgresProductFeedback(target)];
  assert.deepEqual(await feedbackMoved.list("default"), await feedbackBefore.list("default"));
  const [accessBefore, accessMoved] = [sqliteAccess(source), postgresAccess(target)];
  assert.deepEqual(await accessMoved.partsUnder("default", "office.part", ["sheet"]), await accessBefore.partsUnder("default", "office.part", ["sheet"]));
  assert.deepEqual(await accessMoved.grants("default", "drive.file", ["folder"]), await accessBefore.grants("default", "drive.file", ["folder"]));
  assert.deepEqual(await accessMoved.settings("default", "drive.file", ["folder"]), await accessBefore.settings("default", "drive.file", ["folder"]));
  const [drBefore, drMoved] = [sqliteDecisionRights(source), postgresDecisionRights(target)];
  assert.deepEqual(await drMoved.listRules("default"), await drBefore.listRules("default"));
  assert.equal(await drMoved.getDailyCapUsed("default", "expense-exception::u-ada", "2026-12-09"), await drBefore.getDailyCapUsed("default", "expense-exception::u-ada", "2026-12-09"));
  assert.deepEqual(await drMoved.listUsage("default"), await drBefore.listUsage("default"));
  assert.deepEqual(await drMoved.listDelegations("default"), await drBefore.listDelegations("default"));
  assert.deepEqual(await postgresOrganization(target).adminScopes("default"), await sqliteOrganization(source).adminScopes("default"));
  assert.deepEqual(await postgresOrganization(target).adminRoles("default"), await sqliteOrganization(source).adminRoles("default"));
  assert.deepEqual(await postgresOrganization(target).adminRoleAssignments("default"), await sqliteOrganization(source).adminRoleAssignments("default"));
  assert.deepEqual(await postgresOrganization(target).orgRoles("default"), await sqliteOrganization(source).orgRoles("default"));
  assert.deepEqual(await postgresOrganization(target).orgRoleHolders("default"), await sqliteOrganization(source).orgRoleHolders("default"));
  assert.deepEqual(await postgresOrganization(target).orgRoleConflicts("default"), await sqliteOrganization(source).orgRoleConflicts("default"));
  assert.deepEqual(await postgresOrganization(target).departments("default"), await sqliteOrganization(source).departments("default"));
  assert.deepEqual(await postgresOrganization(target).departmentHeads("default"), await sqliteOrganization(source).departmentHeads("default"));
  assert.deepEqual(await postgresOrganization(target).memberDepartments("default", "u-ada"), { primaryDepartmentId: "dept-core", secondaryDepartmentIds: ["dept-eng"] });
  assert.equal((await postgresOrganization(target).member("default", "u-ada"))?.title, "VP Engineering");
  assert.equal(await postgresOrganization(target).groupMemberRole("default", "sales", "u-ada"), "owner");
  assert.deepEqual(await postgresOrganization(target).groupSettings("default", "sales"), await sqliteOrganization(source).groupSettings("default", "sales"));
  assert.deepEqual(await postgresOrganization(target).groupTopics("default", "sales"), await sqliteOrganization(source).groupTopics("default", "sales"));
  assert.deepEqual(await postgresOrganization(target).groupPosts("default", "sales", "topic-move-1"), await sqliteOrganization(source).groupPosts("default", "sales", "topic-move-1"));
  assert.deepEqual(await postgresOrganization(target).groupJoinRequests("default", "sales"), await sqliteOrganization(source).groupJoinRequests("default", "sales"));
  assert.deepEqual(await postgresOrganization(target).targetAudiences("default"), await sqliteOrganization(source).targetAudiences("default"));
  // Deleting a workspace cascades cleanly across nested workspace_departments on both engines.
  const pgClient = await target.pool.connect();
  try {
    await pgClient.query("BEGIN");
    await pgClient.query("INSERT INTO workspaces (id, name, join_policy, created_at, created_by) VALUES ('cascade-test', 'Cascade', 'invitation', $1, 'system')", [now]);
    await pgClient.query("INSERT INTO workspace_departments (id, workspace_id, parent_id, name, sort_order, path, state, created_at, updated_at, version) VALUES ('c-root', 'cascade-test', NULL, 'Root', 0, '/c-root', 'active', $1, $1, 1)", [now]);
    await pgClient.query("INSERT INTO workspace_departments (id, workspace_id, parent_id, name, sort_order, path, state, created_at, updated_at, version) VALUES ('c-child', 'cascade-test', 'c-root', 'Child', 0, '/c-root/c-child', 'active', $1, $1, 1)", [now]);
    await pgClient.query("DELETE FROM workspaces WHERE id = 'cascade-test'");
    assert.equal((await pgClient.query<{ n: number }>("SELECT COUNT(*)::integer AS n FROM workspace_departments WHERE workspace_id = 'cascade-test'")).rows[0].n, 0);
    await pgClient.query("ROLLBACK");
  } finally {
    pgClient.release();
  }
  source.exec("BEGIN");
  try {
    source.prepare("INSERT INTO workspaces (id, name, join_policy, created_at, created_by) VALUES ('cascade-test', 'Cascade', 'invitation', ?, 'system')").run(now);
    source.prepare("INSERT INTO workspace_departments (id, workspace_id, parent_id, name, sort_order, path, state, created_at, updated_at, version) VALUES ('c-root', 'cascade-test', NULL, 'Root', 0, '/c-root', 'active', ?, ?, 1)").run(now, now);
    source.prepare("INSERT INTO workspace_departments (id, workspace_id, parent_id, name, sort_order, path, state, created_at, updated_at, version) VALUES ('c-child', 'cascade-test', 'c-root', 'Child', 0, '/c-root/c-child', 'active', ?, ?, 1)").run(now, now);
    source.prepare("DELETE FROM workspaces WHERE id = 'cascade-test'").run();
    assert.equal((source.prepare("SELECT COUNT(*) AS n FROM workspace_departments WHERE workspace_id = 'cascade-test'").get() as { n: number }).n, 0);
  } finally {
    source.exec("ROLLBACK");
  }
  const accounts = postgresAccounts(target);
  assert.equal((await accounts.userOf("https://issuer", "ada"))?.name, "Ada");
  assert.equal((await accounts.session("session", now))?.user.id, "u-ada");
  assert.equal((await accounts.takeAttempt("state"))?.method, "oidc");
  assert.equal(await accounts.isAdministrator("u-ada"), true);
  const appsMoved = postgresApps(target);
  assert.deepEqual(await appsMoved.token("token"), await sqliteApps(source).token("token"));
  assert.deepEqual(await appsMoved.grantItems("grant"), await sqliteApps(source).grantItems("grant"));
  assert.equal(await appsMoved.touchGrantItem("item", now + 1), true);
  assert.equal(await appsMoved.touchGrantItem("item", now + 2), false);
  assert.equal(await appsMoved.policy("default", "app"), "trusted");
  assert.deepEqual(await appsMoved.policyRules("default", "app"), await sqliteApps(source).policyRules("default", "app"));
  // The service account moves with its credential's hash, and a token still knows the credential it was made with.
  assert.deepEqual(await appsMoved.serviceAccount("sa"), await sqliteApps(source).serviceAccount("sa"));
  assert.deepEqual(await appsMoved.serviceCredentials("sa"), await sqliteApps(source).serviceCredentials("sa"));
  assert.equal((await appsMoved.token("sa-token"))?.service?.state, "active");
  assert.deepEqual(await appsMoved.revokeServiceCredentials("sa", "sa-credential", now + 1), ["sa-credential"]);
  assert.equal((await appsMoved.token("sa-token"))?.revokedAt, now + 1);
  // The history goes on numbering after what was moved.
  const config = postgresConfig(target);
  await config.record({ scope: "organization", scopeId: "default", key: "files.maxUploadMegabytes", value: "8", lock: null, version: 2, changedBy: "u-ada", changedAt: now + 1 });
  assert.deepEqual((await config.history("organization", "default", "files.maxUploadMegabytes")).map((entry) => entry.value), ["8", "16"]);
  assert.deepEqual(await config.secret("s"), { sealed: "sealed", version: 1 });
  assert.deepEqual(await config.exceptionOrder("default", "copilot.dailyBudget"), { workspaceId: "default", key: "copilot.dailyBudget", groupIds: ["sales"], updatedBy: "u-ada", updatedAt: now, version: 1 });
  assert.deepEqual(await config.secret("00000000-0000-4000-8000-000000000004"), { sealed: "sealed-address-fixture", version: 1 }, "a target's address moved with the reference to it");
  assert.deepEqual(await postgresMeet(target).meetingByCode("abc-defg-hij"), await sqliteMeet(source).meeting("default", "moved-meeting"));
  const attendance = postgresRtc(target);
  assert.deepEqual(await attendance.call("default", "call"), await sqliteRtc(source).call("default", "call"));
  assert.deepEqual(await attendance.attendanceSetting("default", "call"), { enabled: true, version: 1 });
  assert.deepEqual(await attendance.attendanceIntervals("default", "call"), [{ user: "grace", name: "Grace", started: now + 1000, ended: now + 5000 }]);
  assert.equal(await attendance.attendanceSetting("another", "call"), undefined);
  assert.deepEqual(await attendance.attendanceIntervals("another", "call"), []);
  assert.deepEqual(await postgresMeet(target).messages("default", "call", 5), await sqliteMeet(source).messages("default", "call", 5));
  assert.deepEqual(await postgresMeet(target).agendaByCall("default", "call"), await sqliteMeet(source).agendaByCall("default", "call"));
  assert.deepEqual(await postgresMeet(target).callAnswers("default", "call", { visibility: "public" }), await sqliteMeet(source).callAnswers("default", "call", { visibility: "public" }));
  assert.deepEqual(await postgresMeet(target).openQuestions("default", "call"), await sqliteMeet(source).openQuestions("default", "call"));
  assert.deepEqual(await postgresMeet(target).attendeeAgents("default", "moved-meeting"), await sqliteMeet(source).attendeeAgents("default", "moved-meeting"));
  assert.deepEqual(await postgresMeet(target).attendeeNotes("default", "call", "grace"), await sqliteMeet(source).attendeeNotes("default", "call", "grace"));
  assert.deepEqual(await postgresMeet(target).externalInvites("default", "moved-meeting"), await sqliteMeet(source).externalInvites("default", "moved-meeting"));
  assert.deepEqual(await postgresMeet(target).userPreferences("default", "u-ada"), await sqliteMeet(source).userPreferences("default", "u-ada"));
  assert.equal((await postgresRecordings(target).get("default", "recording"))?.originTimeZone, "Europe/Paris");
  assert.equal((await postgresRecordings(target).get("default", "recording"))?.quality, "screen_hd");
  assert.deepEqual(await postgresTranscripts(target).forSource("default", "u-ada", "recording", 3), await sqliteTranscripts(source).get("default", "transcript"));
  assert.deepEqual(await postgresTranscripts(target).changesAfter("default", "transcript", 2, 3), [{ revision: 3, previous: { segmentId: "mic:0", text: "Launch" } }]);
  assert.deepEqual(await postgresTranscripts(target).changesAfter("other", "transcript", 2, 3), []);
  assert.deepEqual(await postgresMeetingSummaries(target).forSource("default", "u-ada", "transcript", 2), await sqliteMeetingSummaries(source).get("default", "minutes"));
  assert.equal(await postgresMeetingSummaries(target).forSource("other", "u-ada", "transcript", 2), undefined);
  const [modelsBefore, modelsMoved] = [sqliteModels(source), postgresModels(target)];
  assert.deepEqual(await modelsMoved.connections(), await modelsBefore.connections());
  assert.deepEqual(await modelsMoved.models(), await modelsBefore.models());
  assert.deepEqual(await modelsMoved.defaults(), await modelsBefore.defaults());
  assert.deepEqual(await modelsMoved.roles("default"), await modelsBefore.roles("default"));
  assert.deepEqual(await modelsMoved.uses("default"), await modelsBefore.uses("default"));
  assert.deepEqual(await modelsMoved.usageSummaryByUse("default", now), await modelsBefore.usageSummaryByUse("default", now));
  const movedUsage = await modelsMoved.usage("default", { limit: 10 });
  assert.deepEqual(movedUsage, await modelsBefore.usage("default", { limit: 10 }));
  assert.deepEqual(movedUsage.map(row => [row.id, row.audioSeconds]), [["u1", undefined], ["speech", 12.75]]);
  assert.equal(await modelsMoved.audioSeconds("default", now), 12.75);
  const paid = movedUsage.find(row => row.id === "u1")!;
  assert.deepEqual(paid.place, { type: "rtc.call", id: "call-move" });
  await modelsMoved.settleBudget("paid", paid);
  assert.equal(await modelsMoved.spent("default", now, "u-ada", "service"), 15, "replaying a settled receipt after migration does not debit it again");
  assert.equal(await modelsMoved.reserveBudget(budgetHold("after-move", now), { line: 35 }), "line", "the in-progress reservation still consumes the remaining budget");
  assert.equal(await modelsMoved.reserveBudget(budgetHold("after-move-place", now), { place: 35 }), "place", "the in-progress reservation still preserves its place attribution");
  await modelsMoved.settleBudget("in-progress", { ...paid, id: "finished-after-move", costMicros: 2 });
  assert.equal(await modelsMoved.spent("default", now, "u-ada", "service"), 17);
  const [sitesBefore, sitesMoved] = [sqliteSites(source), postgresSites(target)];
  assert.deepEqual(await sitesMoved.project("default", "site"), await sitesBefore.project("default", "site"));
  assert.deepEqual(await sitesMoved.version("default", "site", 1), await sitesBefore.version("default", "site", 1));
  assert.deepEqual(await sitesMoved.release("default", "first"), await sitesBefore.release("default", "first"));
  assert.equal(await sitesMoved.retainedFile("default", "site", "photo", "h2"), "photo.v1");
  assert.deepEqual(await sitesMoved.blobs("default", ["h1"]), await sitesBefore.blobs("default", ["h1"]));

  const [toldBefore, toldMoved] = [sqliteNotifications(source), postgresNotifications(target)];
  assert.deepEqual(await toldMoved.list("default", "u-ada", { limit: 10 }), await toldBefore.list("default", "u-ada", { limit: 10 }));
  assert.deepEqual(await toldMoved.preferences("default", "u-ada"), await toldBefore.preferences("default", "u-ada"));
  assert.deepEqual(await toldMoved.devices("default", "u-ada"), await toldBefore.devices("default", "u-ada"));
  assert.deepEqual(await toldMoved.deliveries("n1"), await toldBefore.deliveries("n1"));
  assert.deepEqual(await toldMoved.pendingMentions("default", "u-ada"), await toldBefore.pendingMentions("default", "u-ada"));
  assert.equal((await toldMoved.pendingMention("default", "pm1"))?.dueAt, now + 5_000);
  assert.deepEqual(
    await toldMoved.resourceSubscription("default", "u-ada", { type: "drive.file", id: "f1" }),
    await toldBefore.resourceSubscription("default", "u-ada", { type: "drive.file", id: "f1" }),
  );
  assert.deepEqual(await toldMoved.getAttentionItem("default", "n1"), await toldBefore.getAttentionItem("default", "n1"));
  assert.deepEqual(await toldMoved.listAttentionHistory("default", "n1"), await toldBefore.listAttentionHistory("default", "n1"));
  assert.deepEqual(await toldMoved.getAttentionPreferences("default", "u-ada"), await toldBefore.getAttentionPreferences("default", "u-ada"));
  assert.deepEqual(await toldMoved.listAttentionMetricEvents("default", { from: 0, to: now + 1000 }), await toldBefore.listAttentionMetricEvents("default", { from: 0, to: now + 1000 }));
  assert.deepEqual(await toldMoved.listP0CapAlerts("default"), await toldBefore.listP0CapAlerts("default"));
  const [quotaBefore, quotaMoved] = [sqliteStorageQuota(source), postgresStorageQuota(target)];
  assert.deepEqual(await quotaMoved.getConfig("default"), await quotaBefore.getConfig("default"));
  assert.deepEqual(await quotaMoved.listUserLimits("default"), await quotaBefore.listUserLimits("default"));
  assert.deepEqual(await quotaMoved.listDriveLimits("default"), await quotaBefore.listDriveLimits("default"));
  assert.deepEqual(await quotaMoved.listUsageSnapshots("default"), await quotaBefore.listUsageSnapshots("default"));

  const [mailBefore, mailMoved] = [sqliteMail(source), postgresMail(target)];
  assert.deepEqual(await mailMoved.holdByTask("default", "mail-worker-task"), await mailBefore.hold("default", "held-mail"));
  assert.deepEqual(await mailMoved.importJob("default", "import-job-move"), await mailBefore.importJob("default", "import-job-move"));
  assert.deepEqual(await mailMoved.importItems("default", "import-job-move"), await mailBefore.importItems("default", "import-job-move"));

  const [autoBefore, autoMoved] = [sqliteAutomation(source), postgresAutomation(target)];
  assert.deepEqual(await autoMoved.dataConnections("default"), await autoBefore.dataConnections("default"));
  assert.deepEqual(await autoMoved.dataNodes("default"), await autoBefore.dataNodes("default"));
  assert.deepEqual(await autoMoved.dataNodeVersions("default", "dn-move-1"), await autoBefore.dataNodeVersions("default", "dn-move-1"));
  assert.deepEqual(await autoMoved.dataNodeGrants("default", { nodeId: "dn-move-1" }), await autoBefore.dataNodeGrants("default", { nodeId: "dn-move-1" }));
  assert.deepEqual(await autoMoved.dataSyncSchema("default", "flow-move-1", "syncStep"), await autoBefore.dataSyncSchema("default", "flow-move-1", "syncStep"));
  assert.deepEqual(await autoMoved.fileSyncFreshness("default", "sheet"), await autoBefore.fileSyncFreshness("default", "sheet"));
  assert.deepEqual(await autoMoved.incomingWebhooks("default"), await autoBefore.incomingWebhooks("default"));
  assert.equal(await autoMoved.claimIncomingWebhookReplay("default", "wh-move-1", "msg_move_1", now + 1, now + 900_001), false, "moved replay row still rejects replayed webhook-id");
  const [pcBefore, pcMoved] = [sqlitePendingChanges(source), postgresPendingChanges(target)];
  assert.deepEqual(await pcMoved.getPendingChange("default", "pc-move-1"), await pcBefore.getPendingChange("default", "pc-move-1"));
  assert.deepEqual(await pcMoved.getInjectionFlag("default", "inj-move-1"), await pcBefore.getInjectionFlag("default", "inj-move-1"));
  assert.deepEqual(await pcMoved.getDirectSecretaryEdit("default", "dse-move-1"), await pcBefore.getDirectSecretaryEdit("default", "dse-move-1"));
  assert.deepEqual((await postgresFiles(target).labelDefinition("default", "lbl-move-1"))?.rules, { noExternalSharing: true, noDownload: true });
});

test("a history spanning several parameter batches keeps its original IDs and final partial batch", async t => {
  const { directory } = await seeded();
  const source = openDatabase(directory, workspaceMigrations);
  try {
    source.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<7201)
      INSERT INTO config_history (scope, scope_id, key, value, version, changed_by, changed_at)
      SELECT 'installation', '', 'test.batch', i, i, 'operator', i FROM n`);
  } finally { source.close(); }
  const url = await targetDatabase();
  const report = await moveToPostgres({ directory, url });
  assert.equal(report.tables.find(row => row.table === "config_history")?.rows, 7202);
  const target = await openPostgres(url, workspaceMigrations);
  t.after(() => target.close());
  const tail = await target.pool.query("SELECT value FROM config_history WHERE key = 'test.batch' ORDER BY id DESC LIMIT 1");
  assert.equal(tail.rows[0].value, "7201");
});

test("a move goes only into an empty database, and leaves it as it was when it is refused", async () => {
  const { directory } = await seeded();
  const url = await targetDatabase();
  await moveToPostgres({ directory, url });
  await assert.rejects(moveToPostgres({ directory, url }), /already holds workspace data/);
});

test("a move preserves unrecognized source data and a customized destination organization", async t => {
  const { directory } = await seeded();
  const source = openDatabase(directory, workspaceMigrations);
  try {
    source.exec("CREATE TABLE operator_extension (annotation TEXT); INSERT INTO operator_extension VALUES ('keep me')");
    await assert.rejects(moveToPostgres({ directory, url: "postgres://127.0.0.1:1/unopened" }), /unsupported table \(operator_extension\)/);
    const row = source.prepare("SELECT annotation FROM operator_extension").get() as { annotation: string };
    assert.equal(row.annotation, "keep me");
    source.exec("DELETE FROM operator_extension");
  } finally { source.close(); }
  const url = await targetDatabase();
  const target = await openPostgres(url, workspaceMigrations);
  t.after(() => target.close());
  await target.pool.query("UPDATE workspaces SET name = 'Existing workspace' WHERE id = 'default'");
  assert.equal(await databaseHolds(url, undefined), "other");
  await assert.rejects(moveToPostgres({ directory, url }), /already holds workspace data \(in workspaces\)/);
  assert.equal((await target.pool.query("SELECT name FROM workspaces WHERE id = 'default'")).rows[0].name, "Existing workspace");
});

test("a populated older destination SDK remains at its original version after refusal", async t => {
  const { directory } = await seeded();
  const source = await sqliteCollaboration(directory);
  await nativeRecords.files(source);
  await source.close();
  const url = await targetDatabase();
  const target = await openPostgres(url, workspaceMigrations);
  t.after(() => target.close());
  const existing = await postgresCollaboration(target);
  await nativeRecords.files(existing);
  await existing.close();
  await target.pool.query("ALTER TABLE collaboration.units DROP COLUMN metadata; ALTER TABLE collaboration.changesets DROP COLUMN metadata; UPDATE collaboration.schema_versions SET version=1 WHERE component='core'");
  await assert.rejects(moveToPostgres({ directory, url }), nativeTransfer ? /already holds native collaboration data/ : /cannot be moved/);
  assert.equal((await target.pool.query("SELECT version FROM collaboration.schema_versions WHERE component='core'")).rows[0].version, 1);
  assert.equal((await target.pool.query("SELECT name FROM collaboration.files WHERE file_id='attachment'")).rows[0].name, "brief");
});

const nativeTransfer = typeof Reflect.get(postgresSDK, "transferSQLiteCollaboration") === "function";

test("an unversioned populated collaboration database stops the move before any rows are written", async (context) => {
  const { directory } = await seeded();
  const sdk = new Database(join(directory, "collaboration.sqlite"));
  sdk.exec("CREATE TABLE collaboration_units (unit_id TEXT PRIMARY KEY); INSERT INTO collaboration_units VALUES ('doc')");
  sdk.close();
  const url = await targetDatabase();
  await assert.rejects(moveToPostgres({ directory, url }), nativeTransfer ? /could not be inspected/ : /keeps 1 collaborative document here, which this command cannot move yet/);
  const target = await openPostgres(url, workspaceMigrations);
  context.after(() => target.close());
  assert.deepEqual(await postgresFiles(target).list("default", "u-ada"), []);
});

type NativeStore = Awaited<ReturnType<typeof sqliteCollaboration>>;
const nativeContext = { userID: "owner", memberID: "member", customData: {}, request: { unitID: "unit", fileID: "attachment", threadIDs: ["thread"] } };
const nativeRecords = {
  async files(store: NativeStore) {
    await store.files.create({ fileID: "attachment", name: "brief", contentType: "text/plain", size: 3, source: 1,
      assign: "owner", blobKey: "attachment", createdAt: 1 }, nativeContext);
    return (stored: NativeStore) => stored.files.get("attachment", nativeContext);
  },
  async comments(store: NativeStore) {
    await store.comments.createRoot({ unitID: "unit", threadID: "thread", authorUserID: "owner", content: "Keep me", mentions: [] }, nativeContext);
    return async (stored: NativeStore) => (await stored.comments.listThreads(nativeContext.request, nativeContext))[0];
  },
  async history(store: NativeStore) {
    await store.history.appendRecord(nativeContext, { unitID: "unit", startRevision: 1, userID: "owner", createdAt: 1, origin: 0 },
      { expectedLatestStartRevision: null });
    return (stored: NativeStore) => stored.history.getLatestRecord(nativeContext, "unit");
  },
  async worktrees(store: NativeStore) {
    await store.worktrees.createWorktree(nativeContext, { record: { worktreeID: "draft", sid: "owner", status: "draft" }, units: [] });
    return (stored: NativeStore) => stored.worktrees.getWorktree(nativeContext, "draft");
  },
};

for (const [part, save] of Object.entries(nativeRecords)) {
  test(`the move preserves SDK-only ${part} when no native unit exists`, async () => {
    const { directory } = await seeded();
    const store = await sqliteCollaboration(directory);
    const read = await save(store);
    const before = await read(store);
    assert.ok(before);
    assert.equal(await store.database.getUnit(nativeContext, "unit"), null);
    await store.close();
    if (nativeTransfer) {
      const url = await targetDatabase();
      if (part === "files") {
        await assert.rejects(moveToPostgres({ directory, url }), /attachment is missing/);
        mkdirSync(join(directory, "files"), { recursive: true });
        writeFileSync(join(directory, "files", "attachment"), "abc");
      }
      await moveToPostgres({ directory, url });
      const target = await openPostgres(url, workspaceMigrations);
      try {
        const moved = await postgresCollaboration(target);
        try { assert.deepEqual(await read(moved), before); } finally { await moved.close(); }
      } finally { await target.close(); }
    } else {
      await assert.rejects(moveToPostgres({ directory, url: "postgres://127.0.0.1:1/unopened" }), /contains SDK data that cannot be moved/);
    }
    const original = await sqliteCollaboration(directory);
    try { assert.deepEqual(await read(original), before); } finally { await original.close(); }
  });
}

test("the native SDK's empty initialized stores allow the SQLite installation to move", async () => {
  const { directory } = await seeded();
  await (await sqliteCollaboration(directory)).close();
  const report = await moveToPostgres({ directory, url: await targetDatabase() });
  assert.ok(report.tables.some(table => table.table === "files" && table.rows > 0));
});

test("a data directory without a workspace says so", async (context) => {
  const directory = mkdtempSync(join(tmpdir(), "workspace-move-"));
  context.after(() => removeTestDirectory(directory));
  await assert.rejects(moveToPostgres({ directory, url: await targetDatabase() }), /There is no workspace.sqlite/);
});
