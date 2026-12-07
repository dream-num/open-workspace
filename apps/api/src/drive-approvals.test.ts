import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { accountRoutes, type PasskeyCreation } from "@open-workspace/core/accounts";
import { routes } from "@open-workspace/core/api";
import type { ExecutionContext } from "@open-workspace/core/context";
import type {
  DriveApprovalPolicy, FileApprovalHistoryEntry, FileApprovalView, FileLockState, FileVersionsAndApprovals,
} from "@open-workspace/core/drive-approvals";
import type { ServerModule } from "@open-workspace/server-core/module";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { softwareAuthenticator } from "@open-workspace/identity-server/authenticator";
import { COLLABORATION, type Collaboration } from "@open-workspace/office-server/collaboration";
import { DRIVE_APPROVALS_PORT, type DriveApprovalsPort } from "@open-workspace/server-core/drive-approvals";
import { nameFirstAdministrator } from "./first-administrator.ts";
import { installed } from "./modules.ts";
import { accountsServer, PAGE, type Headers } from "./testing.ts";

/*
 * BP55 Step 1 — Drive File Approvals (Part B.1, C.5, Part F) end-to-end tests across BOTH SQLite and PostgreSQL,
 * covering HTTP, MCP, AP3 request/decision integration, DRIVE_APPROVALS_PORT, and transactional outbox events.
 */

type Engine = "sqlite" | "postgres";
type FileApprovalDetailView = FileApprovalView & { history: FileApprovalHistoryEntry[]; lock: FileLockState };
const page: Headers = { origin: PAGE };
const madePassword = () => `${randomBytes(24).toString("base64url")}A1!`;

async function setup(context: TestContext, engine: Engine) {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  if (pg) context.after(() => pg.stop());

  let approvalsPort!: DriveApprovalsPort;
  let collaboration!: Collaboration;
  const observer: ServerModule = {
    manifest: { id: "testapprovalshub", version: "1.0.0", platform: 1, optional: [DRIVE_APPROVALS_PORT, COLLABORATION] },
    async start(_host, services) {
      approvalsPort = services.find(DRIVE_APPROVALS_PORT)!;
      collaboration = services.find(COLLABORATION)!;
      return {};
    },
  };
  const modules: ServerModule[] = [...installed, observer];

  const server = await accountsServer(context, {
    WORKSPACE_AUTH: "accounts",
    WORKSPACE_OIDC_ISSUER: "",
    WORKSPACE_OIDC_CLIENT_ID: "",
    WORKSPACE_WORKER: "embedded",
    ...(pg ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() } : {}),
  }, modules);
  const { call, capability, database, mcp, app, confirm } = server;

  const sessionOf = (response: { headers: Record<string, unknown> }): Headers => {
    const cookies = [response.headers["set-cookie"]].flat().filter((v): v is string => typeof v === "string");
    const session = cookies.map((v) => v.split(";")[0]).find((v) => v.startsWith("ow_session=") && v.length > "ow_session=".length);
    assert.ok(session, "session cookie present");
    return { cookie: session, origin: PAGE };
  };
  const tokenIn = (text: string) => /#\/join\/([\w-]+)/.exec(text)![1];

  // Admin Ada in Org A
  const printed = await nameFirstAdministrator(server.config, "ada@example.com");
  const device = softwareAuthenticator("ES256", true);
  const options = await call("POST", accountRoutes.passkeyCreation, { token: tokenIn(printed), name: "Ada Lovelace" }, page);
  const made = await call("POST", accountRoutes.create, {
    token: tokenIn(printed), name: "Ada Lovelace", credential: device.create(options.body as PasskeyCreation, PAGE), passkeyName: "Ada Key",
  }, page);
  assert.equal(made.status, 200, JSON.stringify(made.body));
  const ada = sessionOf(made);
  const adaInfo = (await call("GET", "/workspace-api/session", undefined, ada)).body as { principal: { user: { id: string }; workspace: { id: string } } };
  const adaId = adaInfo.principal.user.id;
  const orgA = adaInfo.principal.workspace.id;

  const join = async (email: string, name: string, role: "member" | "guest" = "member") => {
    const invited = await capability("organization.invitation.create", { email, role, link: true }, ada);
    assert.equal(invited.status, 200, JSON.stringify(invited.body));
    const created = await call("POST", accountRoutes.create, {
      token: tokenIn(invited.body.link as string), name, password: madePassword(),
    }, page);
    assert.equal(created.status, 200, JSON.stringify(created.body));
    const headers = sessionOf(created);
    const info = (await call("GET", "/workspace-api/session", undefined, headers)).body as { principal: { user: { id: string } } };
    return { headers, id: info.principal.user.id };
  };

  const grace = await join("grace@example.com", "Grace Hopper");
  const linus = await join("linus@example.com", "Linus Torvalds");
  const bob = await join("bob@example.com", "Bob Viewer");
  const gus = await join("gus@partner.example", "Gus Guest", "guest");

  const ok = async <T = unknown>(id: string, input: object, who: Headers): Promise<T> => {
    const res = await capability(id, input, who);
    assert.equal(res.status, 200, `${id}: expected 200, got ${res.status}: ${JSON.stringify(res.body)}`);
    return res.body as T;
  };

  const setSetting = async (key: string, value: unknown, scope: "organization" | "department" | "group" = "organization", targetId?: string) => {
    const query = scope === "organization" ? { scope } : scope === "department" ? { scope, departmentId: targetId } : { scope, groupId: targetId };
    const listed = await ok<{ key: string; own?: { version: number } }[]>("admin.setting.list", query, ada);
    const version = listed.find((entry) => entry.key === key)?.own?.version ?? 0;
    await ok("admin.setting.change", {
      key,
      ...(value === undefined ? {} : { value }),
      expectedVersion: version,
      ...(scope === "department" ? { departmentId: targetId } : {}),
      ...(scope === "group" ? { groupId: targetId } : {}),
    }, ada);
  };

  const createFile = async (input: { name: string; kind: string; parentId?: string | null; mediaType?: string; size?: number }, who: Headers = ada): Promise<{ id: string }> => {
    const res = await call("POST", routes.files, { parentId: null, ...input }, who);
    assert.equal(res.status, 201, `createFile ${input.name}: expected 201, got ${res.status}: ${JSON.stringify(res.body)}`);
    return res.body as { id: string };
  };

  const share = async (fileId: string, userId: string, role: "viewer" | "editor") => {
    await ok("drive.access.grant", { id: fileId, subject: { kind: "user", id: userId }, role }, ada);
  };

  const outboxTypes = async (type: string) =>
    (await database.work.outbox.list({ workspace: orgA, type, limit: 100 })).map((event) => event.data as Record<string, unknown>);

  return {
    server, database, call, capability, mcp, app, confirm, ok, createFile, setSetting, share, outboxTypes, approvalsPort, collaboration,
    orgA, ada: { headers: ada, id: adaId }, grace, linus, bob, gus,
  };
}

for (const engine of ["sqlite", "postgres"] as const) {
  test(`BP55 Step 1 (${engine}): sequential Sheet approval, reset on edit, auto-lock, audited unlock, and version history stamp`, async (context) => {
    const env = await setup(context, engine);
    const { ok, createFile, capability, call, share, outboxTypes, database, orgA, ada, grace, linus, bob } = env;

    // 1. Create a Sheet, write initial content, share with Approver 1 (Grace), Approver 2 (Linus), and Viewer (Bob).
    const sheet = await createFile({ name: "Q4 Budget", kind: "sheet" }, ada.headers);
    await ok("office.sheet.write", { id: sheet.id, cell: "A1", rows: [["Category", "Amount"], ["Infra", 1000]] }, ada.headers);
    await share(sheet.id, grace.id, "editor");
    await share(sheet.id, linus.id, "editor");
    await share(sheet.id, bob.id, "viewer");

    // 2. Request approval in sequential order from Grace then Linus.
    const dueAt = Date.now() + 7 * 86_400_000;
    const requested = await ok<FileApprovalView>("drive.approval.request", {
      fileId: sheet.id,
      mode: "sequential",
      approvers: [{ kind: "user", userId: grace.id }, { kind: "user", userId: linus.id }],
      message: "Please review Q4 budget numbers",
      dueAt,
    }, ada.headers);
    assert.equal(requested.status, "pending");
    assert.equal(requested.mode, "sequential");
    assert.equal(requested.versionNumber, 1);
    assert.equal(requested.steps.length, 2);
    assert.equal(requested.steps[0].decision, "pending");
    assert.equal(requested.steps[1].decision, "pending");

    const requestedEvents = await outboxTypes("drive.approval.requested");
    assert.equal(requestedEvents.filter((e) => e.approvalId === requested.id).length, 1);

    // 3. Approver 2 (Linus) is blocked before Approver 1 (Grace) approves.
    const outOfOrder = await capability("drive.approval.decide", { id: requested.id, decision: "approved" }, linus.headers);
    assert.equal(outOfOrder.status, 409, `expected 409 for step 2 before step 1: ${JSON.stringify(outOfOrder.body)}`);

    // Unassigned viewer cannot decide.
    const viewerDecide = await capability("drive.approval.decide", { id: requested.id, decision: "approved" }, bob.headers);
    assert.equal(viewerDecide.status, 403);

    // 4. Approver 1 (Grace) approves step 1.
    const afterStep1 = await ok<FileApprovalView>("drive.approval.decide", {
      id: requested.id, decision: "approved", comment: "Infra costs verified",
    }, grace.headers);
    assert.equal(afterStep1.status, "pending");
    assert.equal(afterStep1.steps[0].decision, "approved");
    assert.equal(afterStep1.steps[0].comment, "Infra costs verified");
    assert.equal(afterStep1.steps[1].decision, "pending");
    assert.equal((await outboxTypes("drive.approval.decided")).filter((e) => e.approvalId === requested.id).length, 1);

    // 5. Edit happens between approvals -> resets Approver 1's approval and bumps to version 2!
    await ok("office.sheet.write", { id: sheet.id, cell: "B2", rows: [[1250]] }, ada.headers);
    const afterReset = await ok<FileApprovalDetailView>("drive.approval.get", { id: requested.id }, ada.headers);
    assert.equal(afterReset.status, "pending");
    assert.equal(afterReset.versionNumber, 2, "edit during review bumps bound version to 2");
    assert.equal(afterReset.resetCount, 1);
    assert.equal(afterReset.steps[0].decision, "pending", "step 1 approval was reset back to pending");
    assert.equal(afterReset.steps[1].decision, "pending");
    assert.ok(afterReset.history.some((h) => h.eventKind === "reset_on_edit" && h.versionNumber === 2));

    const resetEvents = await outboxTypes("drive.approval.reset");
    const resetEvent = resetEvents.find((e) => e.approvalId === requested.id);
    assert.ok(resetEvent, "drive.approval.reset event emitted");
    assert.equal(resetEvent.previousVersionNumber, 1);
    assert.equal(resetEvent.versionNumber, 2);
    assert.deepEqual(resetEvent.previouslyApprovedBy, [grace.id]);

    // Step 2 (Linus) is blocked again until Grace re-approves version 2!
    const linusStillBlocked = await capability("drive.approval.decide", { id: requested.id, decision: "approved" }, linus.headers);
    assert.equal(linusStillBlocked.status, 409);

    // 6. Both approvers approve version 2 -> completes and automatically locks the file!
    await ok("drive.approval.decide", { id: requested.id, decision: "approved", comment: "Updated number approved" }, grace.headers);
    const completed = await ok<FileApprovalView>("drive.approval.decide", {
      id: requested.id, decision: "approved", comment: "Final sign-off",
    }, linus.headers);
    assert.equal(completed.status, "approved");
    assert.equal(completed.versionNumber, 2);
    assert.ok(completed.approvalSummary?.includes("Grace Hopper"), `summary should name Grace: ${completed.approvalSummary}`);
    assert.ok(completed.approvalSummary?.includes("Linus Torvalds"), `summary should name Linus: ${completed.approvalSummary}`);
    assert.ok(completed.approvalSummary?.includes("version 2"), `summary should name version 2: ${completed.approvalSummary}`);

    const completedEvents = await outboxTypes("drive.approval.completed");
    const completedEvent = completedEvents.find((e) => e.approvalId === requested.id);
    assert.ok(completedEvent, "drive.approval.completed emitted");
    assert.equal(completedEvent.status, "approved");
    assert.equal(completedEvent.locked, true);
    assert.equal(completedEvent.versionNumber, 2);

    const lockedEvents = await outboxTypes("drive.file.locked");
    assert.ok(lockedEvents.some((e) => e.fileId === sheet.id && e.reason === "approved" && e.approvalId === requested.id));

    // File details and file list show locked state.
    const fileDetails = await call("GET", routes.file(sheet.id), undefined, ada.headers);
    assert.equal(fileDetails.status, 200);
    assert.equal(fileDetails.body.lock?.locked, true);
    assert.equal(fileDetails.body.lock?.lockReason, "approved");
    assert.ok(Array.isArray(fileDetails.body.approvals) && fileDetails.body.approvals.length === 1);

    // 7. While locked, edits, content writes, renames, moves, and trash are all rejected with 409!
    const lockedEdit = await capability("office.sheet.write", { id: sheet.id, cell: "B2", rows: [[9999]] }, ada.headers);
    assert.equal(lockedEdit.status, 409, `expected 409 editing locked sheet: ${JSON.stringify(lockedEdit.body)}`);

    const lockedRename = await capability("drive.file.update", { id: sheet.id, name: "Tampered Name" }, ada.headers);
    assert.equal(lockedRename.status, 409, `expected 409 renaming locked sheet: ${JSON.stringify(lockedRename.body)}`);

    const lockedTrash = await capability("drive.file.trash", { id: sheet.id }, ada.headers);
    assert.equal(lockedTrash.status, 409, `expected 409 trashing locked sheet: ${JSON.stringify(lockedTrash.body)}`);

    const lockedContent = await call("PUT", routes.fileContent(sheet.id), { content: { id: sheet.id }, preview: "" }, ada.headers);
    assert.equal(lockedContent.status, 409, `expected 409 on PUT content: ${JSON.stringify(lockedContent.body)}`);

    // 8. Unlocking: non-editor (Viewer Bob) rejected with 403; Editor Ada unlocks with audit trail!
    const viewerUnlock = await capability("drive.file.unlock", { id: sheet.id, reason: "Trying as viewer" }, bob.headers);
    assert.equal(viewerUnlock.status, 403);

    const unlocked = await ok<FileLockState>("drive.file.unlock", { id: sheet.id, reason: "Applying Q4 tax update" }, ada.headers);
    assert.equal(unlocked.locked, false);
    assert.equal(unlocked.unlockReason, "Applying Q4 tax update");

    const unlockedEvents = await outboxTypes("drive.file.unlocked");
    assert.ok(unlockedEvents.some((e) => e.fileId === sheet.id && e.reason === "Applying Q4 tax update" && e.previousApprovalId === requested.id));

    const auditEntries = await database.work.audit.list({ workspace: orgA, capability: "drive.file.unlock", limit: 20 });
    assert.ok(
      auditEntries.some((entry) => entry.actor.id === ada.id && entry.operation?.resource?.id === sheet.id && entry.operation?.ending === "Applying Q4 tax update"),
      `unlock is explicitly recorded in audit log: ${JSON.stringify(auditEntries)}`,
    );

    // 9. Subsequent edit after unlock creates version 3 while version 2 permanently retains its approval stamp!
    await ok("office.sheet.write", { id: sheet.id, cell: "B2", rows: [[1300]] }, ada.headers);
    const versions = await ok<FileVersionsAndApprovals>("drive.file.versions", { id: sheet.id }, ada.headers);
    assert.equal(versions.lock.locked, false);
    assert.equal(versions.versions.length, 3);
    const v2 = versions.versions.find((v) => v.versionNumber === 2);
    const v3 = versions.versions.find((v) => v.versionNumber === 3);
    assert.ok(v2 && v3);
    assert.equal(v2.approvals.length, 1, "version 2 permanently retains completed approval");
    assert.ok(v2.approvals[0].summary.includes("version 2"));
    assert.ok(v2.approvals[0].summary.includes("Grace Hopper"));
    assert.ok(v2.approvals[0].summary.includes("Linus Torvalds"));
    assert.equal(v3.approvals.length, 0, "new version 3 is unapproved");
  });

  test(`BP55 Step 1 (${engine}): works on Doc, Smart Table (base), and PDF upload; parallel mode, lockOnRequest, decline & cancel`, async (context) => {
    const env = await setup(context, engine);
    const { ok, createFile, capability, call, share, ada, grace, linus } = env;

    // A. Doc file approval + reset on office.doc.write + auto-lock
    const doc = await createFile({ name: "Release Policy", kind: "doc" }, ada.headers);
    await ok("office.doc.write", { id: doc.id, text: "Version 1 text" }, ada.headers);
    await share(doc.id, grace.id, "editor");
    await share(doc.id, linus.id, "editor");

    const docApproval = await ok<FileApprovalView>("drive.approval.request", {
      fileId: doc.id, mode: "parallel",
      approvers: [{ kind: "user", userId: grace.id }, { kind: "user", userId: linus.id }],
    }, ada.headers);
    // Parallel: approver 2 can approve first!
    await ok("drive.approval.decide", { id: docApproval.id, decision: "approved" }, linus.headers);
    // Edit resets Linus's approval
    await ok("office.doc.write", { id: doc.id, text: "Version 2 text", mode: "replace" }, ada.headers);
    const docAfterEdit = await ok<FileApprovalDetailView>("drive.approval.get", { id: docApproval.id }, ada.headers);
    assert.equal(docAfterEdit.resetCount, 1);
    assert.equal(docAfterEdit.versionNumber, 2);
    assert.equal(docAfterEdit.steps[1].decision, "pending");
    // Both approve -> auto-lock -> subsequent office.doc.write refused with 409
    await ok("drive.approval.decide", { id: docApproval.id, decision: "approved" }, grace.headers);
    const docDone = await ok<FileApprovalView>("drive.approval.decide", { id: docApproval.id, decision: "approved" }, linus.headers);
    assert.equal(docDone.status, "approved");
    assert.equal((await capability("office.doc.write", { id: doc.id, text: "Blocked edit" }, ada.headers)).status, 409);

    // B. Smart Table (base) approval + lockOnRequest + decline releases lock
    const base = await createFile({ name: "Vendor Tracker", kind: "base" }, ada.headers);
    await ok("office.base.write", { id: base.id, records: [{ values: { Name: "Acme Corp" } }] }, ada.headers);
    await share(base.id, grace.id, "editor");
    const baseApproval = await ok<FileApprovalView>("drive.approval.request", {
      fileId: base.id, approvers: [{ kind: "user", userId: grace.id }], lockOnRequest: true,
    }, ada.headers);
    assert.equal(baseApproval.lockOnRequest, true);
    assert.equal((await capability("office.base.write", { id: base.id, records: [{ values: { Name: "Blocked" } }] }, ada.headers)).status, 409);
    // Decline unlocks the pending lock so edits can proceed!
    const declined = await ok<FileApprovalView>("drive.approval.decide", {
      id: baseApproval.id, decision: "declined", comment: "Missing vendor tax ID",
    }, grace.headers);
    assert.equal(declined.status, "declined");
    await ok("office.base.write", { id: base.id, records: [{ values: { Name: "Acme Updated" } }] }, ada.headers);

    // C. Uploaded PDF file approval + reset on replacement upload + lock + cancel releases lock
    const pdfV1 = "%PDF-1.4 v1";
    const pdfV2 = "%PDF-1.4 v2 revised";
    const pdfV3 = "%PDF-1.4 v3 blocked";
    const pdf = await createFile({ name: "Contract.pdf", kind: "upload", mediaType: "application/pdf", size: pdfV1.length }, ada.headers);
    const put1 = await call("PUT", routes.fileBytes(pdf.id), pdfV1, {
      ...ada.headers, "content-type": "application/octet-stream", "content-length": String(pdfV1.length),
    });
    assert.equal(put1.status, 200, JSON.stringify(put1.body));
    await share(pdf.id, grace.id, "editor");
    const pdfApproval = await ok<FileApprovalView>("drive.approval.request", {
      fileId: pdf.id, approvers: [{ kind: "user", userId: grace.id }],
    }, ada.headers);
    // Replace PDF bytes while approval is active -> bumps to version 2 & resets!
    const put2 = await call("PUT", routes.fileBytes(pdf.id), pdfV2, {
      ...ada.headers, "content-type": "application/octet-stream", "content-length": String(pdfV2.length),
    });
    assert.equal(put2.status, 200, JSON.stringify(put2.body));
    const pdfAfterUpload = await ok<FileApprovalDetailView>("drive.approval.get", { id: pdfApproval.id }, ada.headers);
    assert.equal(pdfAfterUpload.versionNumber, 2);
    assert.equal(pdfAfterUpload.resetCount, 1);
    // Approve PDF -> auto-locks -> subsequent PUT bytes rejected with 409!
    await ok("drive.approval.decide", { id: pdfApproval.id, decision: "approved" }, grace.headers);
    const putBlocked = await call("PUT", routes.fileBytes(pdf.id), pdfV3, {
      ...ada.headers, "content-type": "application/octet-stream", "content-length": String(pdfV3.length),
    });
    assert.equal(putBlocked.status, 409);

    // Self-approval rejection: requester naming themselves is rejected upfront.
    const selfFile = await createFile({ name: "Self Check", kind: "doc" }, ada.headers);
    const selfRequest = await capability("drive.approval.request", {
      fileId: selfFile.id, approvers: [{ kind: "user", userId: ada.id }], lockOnRequest: true,
    }, ada.headers);
    assert.equal(selfRequest.status, 400);
    // Cancel releases the lockOnRequest lock.
    await share(selfFile.id, grace.id, "editor");
    const cancelTarget = await ok<FileApprovalView>("drive.approval.request", {
      fileId: selfFile.id, approvers: [{ kind: "user", userId: grace.id }], lockOnRequest: true,
    }, ada.headers);
    assert.equal((await ok<FileVersionsAndApprovals>("drive.file.versions", { id: selfFile.id }, ada.headers)).lock.locked, true);
    const cancelled = await ok<FileApprovalView>("drive.approval.cancel", { id: cancelTarget.id }, ada.headers);
    assert.equal(cancelled.status, "cancelled");
    assert.equal((await ok<FileVersionsAndApprovals>("drive.file.versions", { id: selfFile.id }, ada.headers)).lock.locked, false);
  });

  test(`BP55 Step 1 (${engine}): directory targets (group, manager, department_head, role hook), per-dept/group policies, AP3 & MCP`, async (context) => {
    const env = await setup(context, engine);
    const { ok, createFile, capability, setSetting, share, mcp, app, confirm, approvalsPort, ada, bob, grace, linus, gus } = env;

    // Set up Finance department (head = Linus), Ada in Finance, Ada's manager = Grace, and Reviewers group (Grace + Linus).
    const finance = await ok<{ id: string }>("organization.department.create", { name: "Finance", code: "FIN", headIds: [linus.id] }, ada.headers);
    await ok("organization.member.departments.set", { userId: ada.id, primaryDepartmentId: finance.id }, ada.headers);
    await ok("organization.member.profile.update", { userId: ada.id, managerId: grace.id }, ada.headers);
    const reviewers = await ok<{ id: string }>("organization.group.create", { name: "Reviewers" }, ada.headers);
    await ok("organization.group.member.add", { id: reviewers.id, kind: "user", member: grace.id }, ada.headers);
    await ok("organization.group.member.add", { id: reviewers.id, kind: "user", member: linus.id }, ada.headers);
    const approverExceptions = await ok<{ id: string }>("organization.group.create", { name: "Approval Exceptions" }, ada.headers);
    await ok("organization.group.member.add", { id: approverExceptions.id, kind: "user", member: ada.id }, ada.headers);

    // 0. Real BP57B ORGANIZATION_ROLES -> BP55a Drive approval integration (department inheritance + direct override + 404).
    const financeAp = await ok<{ id: string }>("organization.department.create", { name: "Accounts Payable", code: "AP", parentId: finance.id }, ada.headers);
    await ok("organization.member.departments.set", { userId: bob.id, primaryDepartmentId: financeAp.id }, ada.headers);
    const finPartner = await ok<{ id: string; name: string }>("organization.role.create", {
      name: "Finance Partner",
      description: "Approves Finance & sub-department documents",
    }, ada.headers);
    await ok("organization.role.holder.assign", {
      roleId: finPartner.id,
      userId: linus.id,
      departmentId: finance.id,
      scope: "department_and_below",
    }, ada.headers);
    const apDoc = await createFile({ name: "AP Invoice Pack", kind: "doc" }, bob.headers);
    const inheritedRoleAp = await ok<FileApprovalView>("drive.approval.request", {
      fileId: apDoc.id,
      approvers: [{ kind: "role", roleId: finPartner.id }],
    }, bob.headers);
    assert.deepEqual(inheritedRoleAp.steps[0].resolvedUserIds, [linus.id], "omitted departmentId inherits parent Finance department_and_below role holder");
    assert.equal(inheritedRoleAp.steps[0].targetLabel, "Finance Partner");
    await ok("drive.approval.cancel", { id: inheritedRoleAp.id }, bob.headers);
    // Assign direct holder on sub-department Finance / AP -> overrides inherited parent holder, while explicit parent departmentId still resolves parent holder.
    await ok("organization.role.holder.assign", {
      roleId: finPartner.id,
      userId: grace.id,
      departmentId: financeAp.id,
      scope: "department_only",
    }, ada.headers);
    const directRoleAp = await ok<FileApprovalView>("drive.approval.request", {
      fileId: apDoc.id,
      approvers: [
        { kind: "role", roleId: finPartner.id },
        { kind: "role", roleId: finPartner.id, departmentId: finance.id },
      ],
    }, bob.headers);
    assert.deepEqual(directRoleAp.steps[0].resolvedUserIds, [grace.id], "direct sub-department holder takes precedence over inherited parent holder");
    assert.deepEqual(directRoleAp.steps[1].resolvedUserIds, [linus.id], "explicit departmentId resolves parent Finance holder directly");
    await ok("drive.approval.cancel", { id: directRoleAp.id }, bob.headers);
    assert.equal((await capability("drive.approval.request", {
      fileId: apDoc.id,
      approvers: [{ kind: "role", roleId: "nonexistent-role-id" }],
    }, bob.headers)).status, 404, "unknown organization role returns 404");

    // Register extensible role resolver (Wave 2 BP55b/BP57B plug-in point).
    approvalsPort.registerRoleResolver({
      async resolveRoleHolders(_workspace, roleId) {
        if (roleId === "cfo") return { userIds: [linus.id], label: "Chief Financial Officer" };
        return { userIds: [] };
      },
    });

    const doc = await createFile({ name: "Board Pack", kind: "doc" }, ada.headers);
    await share(doc.id, grace.id, "editor");
    await share(doc.id, linus.id, "editor");

    // 1. Default policy forbids external approvers (both external email & guest user).
    const defaultPolicy = await ok<DriveApprovalPolicy>("drive.policy.approvals.get", {}, ada.headers);
    assert.equal(defaultPolicy.requestAllowed, true);
    assert.equal(defaultPolicy.allowExternalApprovers, false);

    const extBlocked = await capability("drive.approval.request", {
      fileId: doc.id, approvers: [{ kind: "external", email: "counsel@lawfirm.example", name: "Outside Counsel" }],
    }, ada.headers);
    assert.equal(extBlocked.status, 403);

    const guestBlocked = await capability("drive.approval.request", {
      fileId: doc.id, approvers: [{ kind: "user", userId: gus.id }],
    }, ada.headers);
    assert.equal(guestBlocked.status, 403);

    // 2. Per-department policy disables approval requests for Finance -> Ada is blocked!
    await setSetting("drive.approvals.requestAllowed", false, "department", finance.id);
    const blockedPolicy = await ok<DriveApprovalPolicy>("drive.policy.approvals.get", {}, ada.headers);
    assert.equal(blockedPolicy.requestAllowed, false);
    assert.equal((await capability("drive.approval.request", {
      fileId: doc.id, approvers: [{ kind: "manager" }],
    }, ada.headers)).status, 403);

    // 3. Per-group exception re-enables requests AND allows external approvers for Approval Exceptions group!
    await setSetting("drive.approvals.requestAllowed", true, "group", approverExceptions.id);
    await setSetting("drive.approvals.allowExternalApprovers", true, "group", approverExceptions.id);
    const groupPolicy = await ok<DriveApprovalPolicy>("drive.policy.approvals.get", {}, ada.headers);
    assert.equal(groupPolicy.requestAllowed, true);
    assert.equal(groupPolicy.allowExternalApprovers, true);

    // 4. Target resolution: manager (-> Grace), department_head (-> Linus), group requireAll (-> Grace + Linus), role (-> CFO/Linus), external!
    const multiTarget = await ok<FileApprovalView>("drive.approval.request", {
      fileId: doc.id,
      mode: "parallel",
      approvers: [
        { kind: "manager" },
        { kind: "department_head" },
        { kind: "group", groupId: reviewers.id, requireAll: true },
        { kind: "role", roleId: "cfo" },
        { kind: "external", email: "counsel@lawfirm.example", name: "Outside Counsel" },
      ],
    }, ada.headers);
    assert.deepEqual(multiTarget.steps[0].resolvedUserIds, [grace.id]);
    assert.deepEqual(multiTarget.steps[1].resolvedUserIds, [linus.id]);
    assert.deepEqual([...multiTarget.steps[2].resolvedUserIds].sort(), [grace.id, linus.id].sort());
    assert.equal(multiTarget.steps[2].requireAll, true);
    assert.deepEqual(multiTarget.steps[3].resolvedUserIds, [linus.id]);
    assert.equal(multiTarget.steps[3].targetLabel, "Chief Financial Officer");
    assert.deepEqual(multiTarget.steps[4].resolvedUserIds, ["external:counsel@lawfirm.example"]);

    // Group requireAll: Grace approving step 2 alone leaves step 2 pending until Linus also approves!
    const afterGraceGroup = await ok<FileApprovalView>("drive.approval.decide", {
      id: multiTarget.id, stepId: multiTarget.steps[2].id, decision: "approved",
    }, grace.headers);
    assert.equal(afterGraceGroup.steps[2].decision, "pending");
    assert.equal(afterGraceGroup.steps[2].memberDecisions?.length, 1);
    const afterLinusGroup = await ok<FileApprovalView>("drive.approval.decide", {
      id: multiTarget.id, stepId: multiTarget.steps[2].id, decision: "approved",
    }, linus.headers);
    assert.equal(afterLinusGroup.steps[2].decision, "approved");
    assert.equal(afterLinusGroup.steps[2].memberDecisions?.length, 2);

    // Cancel multiTarget so we can test AP3 + MCP cleanly.
    await ok("drive.approval.cancel", { id: multiTarget.id }, ada.headers);

    // 5. AP3 request/confirmation integration: Grace approves via workspace.request.decide (phone/link workflow)!
    const ap3Approval = await ok<FileApprovalView>("drive.approval.request", {
      fileId: doc.id, approvers: [{ kind: "manager" }], message: "Approve via mobile link",
    }, ada.headers);
    const stepRequestId = ap3Approval.steps[0].requestId;
    assert.ok(stepRequestId, "step should carry an AP3 requestId");
    const ap3Res = await capability("workspace.request.decide", { id: stepRequestId, decision: "approve" }, grace.headers);
    assert.equal(ap3Res.status, 200, JSON.stringify(ap3Res.body));
    const afterAp3 = await ok<FileApprovalDetailView>("drive.approval.get", { id: ap3Approval.id }, ada.headers);
    assert.equal(afterAp3.status, "approved", "AP3 approval completes the Drive file approval");
    assert.equal(afterAp3.lock.locked, true, "AP3 approval triggers automatic lock");
    await ok("drive.file.unlock", { id: doc.id, reason: "Unlock for MCP test" }, ada.headers);

    // 6. MCP tool parity + DRIVE_APPROVALS_PORT verification.
    const adaApp = await app("Approvals CLI", ada.headers, "read write");
    const graceApp = await app("Reviewer CLI", grace.headers, "read write");
    const mcpCall = async (name: string, args: object, headers: Headers, whoForConfirm?: Headers) => {
      let res = await mcp("tools/call", { name, arguments: args }, headers);
      assert.equal(res.status, 200, `MCP ${name}: ${JSON.stringify(res.body)}`);
      if (res.body.result?.isError && whoForConfirm) {
        const parsed = JSON.parse(res.body.result.content[0].text as string);
        if (await confirm(parsed, whoForConfirm)) {
          res = await mcp("tools/call", { name, arguments: args }, headers);
        }
      }
      assert.ok(!res.body.result?.isError, `MCP ${name} failed: ${JSON.stringify(res.body)}`);
      return JSON.parse(res.body.result.content[0].text as string);
    };

    const mcpRequested = await mcpCall("drive_approval_request", {
      fileId: doc.id, approvers: [{ kind: "user", userId: grace.id }], message: "Via MCP",
    }, adaApp.headers, ada.headers) as FileApprovalView;
    assert.equal(mcpRequested.status, "pending");

    const mcpListed = await mcpCall("drive_approval_list", { fileId: doc.id }, adaApp.headers) as FileApprovalView[];
    assert.ok(mcpListed.some((entry) => entry.id === mcpRequested.id));

    // AX1 never-list guard: delegated OAuth/MCP app (`context.delegation`) MUST be refused on drive.approval.decide!
    const delegatedMcpDecide = await mcp("tools/call", {
      name: "drive_approval_decide",
      arguments: { id: mcpRequested.id, decision: "approved", comment: "Delegated agent bypass attempt" },
    }, graceApp.headers);
    assert.equal(delegatedMcpDecide.status, 200, JSON.stringify(delegatedMcpDecide.body));
    assert.equal(delegatedMcpDecide.body.result?.isError, true, "delegated OAuth/MCP app MUST be refused on drive_approval_decide");
    assert.match(String(delegatedMcpDecide.body.result?.content?.[0]?.text ?? ""), /forbidden|directly by the assigned approver|never-list/i);
    // Direct HTTP call with delegated app Bearer token MUST also be refused with 403!
    const delegatedHttpDecide = await capability("drive.approval.decide", {
      id: mcpRequested.id, decision: "approved", comment: "Delegated HTTP bypass attempt",
    }, graceApp.headers);
    assert.equal(delegatedHttpDecide.status, 403, `delegated OAuth app MUST get 403 on drive.approval.decide, got ${delegatedHttpDecide.status}: ${JSON.stringify(delegatedHttpDecide.body)}`);

    // The signed-in human approver (Grace) decides cleanly!
    const humanDecided = await ok<FileApprovalView>("drive.approval.decide", {
      id: mcpRequested.id, decision: "approved", comment: "Approved directly by human approver",
    }, grace.headers);
    assert.equal(humanDecided.status, "approved");

    const mcpVersions = await mcpCall("drive_file_versions", { id: doc.id }, adaApp.headers) as FileVersionsAndApprovals;
    assert.equal(mcpVersions.lock.locked, true);

    const mcpUnlocked = await mcpCall("drive_file_unlock", {
      id: doc.id, reason: "Unlocked via MCP",
    }, adaApp.headers, ada.headers) as FileLockState;
    assert.equal(mcpUnlocked.locked, false);

    // Verify DRIVE_APPROVALS_PORT is exposed cleanly for Wave 2 modules/approvals.
    assert.ok(approvalsPort, "DRIVE_APPROVALS_PORT provided");
  });

  test(`BP55 Step 1 (${engine}): security hardening regressions (Findings 1-10 & 13)`, async (context) => {
    const env = await setup(context, engine);
    const { ok, createFile, capability, call, setSetting, share, app, database, collaboration, orgA, ada, grace, linus, bob, gus } = env;

    // --- Finding 1: PUT /import/:id/snapshot enforces lock and resets pending approvals ---
    const snapDoc = await createFile({ name: "Imported Snap", kind: "doc" }, ada.headers);
    await share(snapDoc.id, grace.id, "editor");
    const snapAp = await ok<FileApprovalView>("drive.approval.request", {
      fileId: snapDoc.id, approvers: [{ kind: "user", userId: grace.id }],
    }, ada.headers);
    const snapPut1 = await call("PUT", routes.importedSnapshot(snapDoc.id), { id: snapDoc.id, title: "v2" }, ada.headers);
    assert.equal(snapPut1.status, 204, JSON.stringify(snapPut1.body));
    const snapAfterEdit = await ok<FileApprovalDetailView>("drive.approval.get", { id: snapAp.id }, ada.headers);
    assert.equal(snapAfterEdit.resetCount, 1, "PUT /import/:id/snapshot resets active approval");
    assert.equal(snapAfterEdit.versionNumber, 2);
    await ok("drive.approval.decide", { id: snapAp.id, decision: "approved", expectedVersion: 2 }, grace.headers);
    const snapPutLocked = await call("PUT", routes.importedSnapshot(snapDoc.id), { id: snapDoc.id, title: "tampered" }, ada.headers);
    assert.equal(snapPutLocked.status, 409, "PUT /import/:id/snapshot refused on locked file");

    // --- Finding 2: Approved lock never overwritten by lockOnRequest; concurrent pending locks transfer on decline/cancel ---
    const hijackAp = await ok<FileApprovalView>("drive.approval.request", {
      fileId: snapDoc.id, approvers: [{ kind: "user", userId: grace.id }], lockOnRequest: true,
    }, ada.headers);
    const lockDuringHijack = (await ok<FileVersionsAndApprovals>("drive.file.versions", { id: snapDoc.id }, ada.headers)).lock;
    assert.equal(lockDuringHijack.lockReason, "approved", "existing approved lock is never overwritten");
    assert.equal(lockDuringHijack.lockedForApprovalId, snapAp.id);
    await ok("drive.approval.decide", { id: hijackAp.id, decision: "declined" }, grace.headers);
    const lockAfterHijackDecline = (await ok<FileVersionsAndApprovals>("drive.file.versions", { id: snapDoc.id }, ada.headers)).lock;
    assert.equal(lockAfterHijackDecline.locked, true, "declining second approval cannot unlock approved file");
    assert.equal(lockAfterHijackDecline.lockReason, "approved");

    // Two concurrent pending lockOnRequest approvals transfer lock ownership until both end.
    const xferDoc = await createFile({ name: "Transfer Lock Doc", kind: "doc" }, ada.headers);
    await share(xferDoc.id, grace.id, "editor");
    await share(xferDoc.id, linus.id, "editor");
    const apA = await ok<FileApprovalView>("drive.approval.request", {
      fileId: xferDoc.id, approvers: [{ kind: "user", userId: grace.id }], lockOnRequest: true,
    }, ada.headers);
    const apB = await ok<FileApprovalView>("drive.approval.request", {
      fileId: xferDoc.id, approvers: [{ kind: "user", userId: linus.id }], lockOnRequest: true,
    }, ada.headers);
    assert.equal((await ok<FileVersionsAndApprovals>("drive.file.versions", { id: xferDoc.id }, ada.headers)).lock.lockedForApprovalId, apA.id);
    await ok("drive.approval.cancel", { id: apA.id }, ada.headers);
    const transferred = (await ok<FileVersionsAndApprovals>("drive.file.versions", { id: xferDoc.id }, ada.headers)).lock;
    assert.equal(transferred.locked, true, "cancelling apA transfers pending lock to apB instead of unlocking");
    assert.equal(transferred.lockedForApprovalId, apB.id);
    await ok("drive.approval.decide", { id: apB.id, decision: "declined" }, linus.headers);
    assert.equal((await ok<FileVersionsAndApprovals>("drive.file.versions", { id: xferDoc.id }, ada.headers)).lock.locked, false);

    // --- Finding 3: POST /files/:id/unit initial rejected on locked file; lazy blank open does not reset pending approval; office.worktree.merge resets & respects lock ---
    const unitLocked = await call("POST", routes.fileUnit(snapDoc.id), { initial: { id: snapDoc.id, title: "injected" } }, ada.headers);
    assert.equal(unitLocked.status, 409, `POST /files/:id/unit with initial refused on locked file: ${JSON.stringify(unitLocked.body)}`);

    const unopenedDoc = await createFile({ name: "Unopened Pending Doc", kind: "doc" }, ada.headers);
    await share(unopenedDoc.id, grace.id, "editor");
    const unopenedAp = await ok<FileApprovalView>("drive.approval.request", {
      fileId: unopenedDoc.id, approvers: [{ kind: "user", userId: grace.id }],
    }, ada.headers);
    const lazyOpen = await call("POST", routes.fileUnit(unopenedDoc.id), {}, ada.headers);
    assert.equal(lazyOpen.status, 200, JSON.stringify(lazyOpen.body));
    const unopenedApAfter = await ok<FileApprovalDetailView>("drive.approval.get", { id: unopenedAp.id }, ada.headers);
    assert.equal(unopenedApAfter.resetCount, 0, "lazy blank open on POST /files/:id/unit must not reset pending approval");

    const wtDoc = await createFile({ name: "Worktree Review Doc", kind: "doc" }, ada.headers);
    await ok("office.doc.write", { id: wtDoc.id, text: "Base draft" }, ada.headers);
    await share(wtDoc.id, grace.id, "editor");
    await share(wtDoc.id, linus.id, "editor");
    await setSetting("features.worktree.enabled", true, "organization");
    await ok("office.review.update", { id: wtDoc.id, expectedVersion: 0, enabled: true }, ada.headers);
    const agentApp = await app("Review Writer App", ada.headers, "read write");
    const wtWriteRes = await capability("office.doc.write", { id: wtDoc.id, text: "Proposed worktree edit" }, agentApp.headers);
    assert.equal(wtWriteRes.status, 200, JSON.stringify(wtWriteRes.body));
    const worktrees = await ok<{ id: string; state: string }[]>("office.worktree.list", { id: wtDoc.id }, ada.headers);
    assert.ok(worktrees.length >= 1, "worktree created for app edit");
    const wt1 = worktrees[0];
    if (wt1.state === "written") {
      await ok("office.worktree.submit", { id: wtDoc.id, worktree: wt1.id }, agentApp.headers);
    }
    const wtAp = await ok<FileApprovalView>("drive.approval.request", {
      fileId: wtDoc.id, mode: "sequential",
      approvers: [{ kind: "user", userId: grace.id }, { kind: "user", userId: linus.id }],
    }, ada.headers);
    await ok("drive.approval.decide", { id: wtAp.id, decision: "approved", expectedVersion: wtAp.versionNumber }, grace.headers);
    // Merging worktree synchronously resets Grace's approval once (no duplicate onExternalEdit race)!
    await ok("office.worktree.merge", { id: wtDoc.id, worktree: wt1.id }, ada.headers);
    const wtApAfterMerge = await ok<FileApprovalDetailView>("drive.approval.get", { id: wtAp.id }, ada.headers);
    assert.equal(wtApAfterMerge.resetCount, 1, "office.worktree.merge resets active approval synchronously");
    assert.equal(wtApAfterMerge.steps[0].decision, "pending");
    // Create and submit a second worktree BEFORE locking the document so merge refusal on lock is unconditionally tested!
    const wtWriteBeforeLock = await capability("office.doc.write", { id: wtDoc.id, text: "Queued worktree before lock" }, agentApp.headers);
    assert.equal(wtWriteBeforeLock.status, 200, JSON.stringify(wtWriteBeforeLock.body));
    const wtListBeforeLock = await ok<{ id: string; state: string }[]>("office.worktree.list", { id: wtDoc.id }, ada.headers);
    const wt2 = wtListBeforeLock.find((w) => w.id !== wt1.id);
    assert.ok(wt2, "second worktree created before lock");
    if (wt2.state === "written") {
      await ok("office.worktree.submit", { id: wtDoc.id, worktree: wt2.id }, agentApp.headers);
    }
    // Complete approval -> locks file -> both direct writes AND merging pre-existing worktree wt2 are unconditionally refused with 409!
    await ok("drive.approval.decide", { id: wtAp.id, decision: "approved", expectedVersion: wtApAfterMerge.versionNumber }, grace.headers);
    await ok("drive.approval.decide", { id: wtAp.id, decision: "approved", expectedVersion: wtApAfterMerge.versionNumber }, linus.headers);
    const wtWrite2 = await capability("office.doc.write", { id: wtDoc.id, text: "Second worktree after lock" }, agentApp.headers);
    assert.equal(wtWrite2.status, 409, "office.doc.write refused with 409 on approval-locked file");
    const mergeLocked = await capability("office.worktree.merge", { id: wtDoc.id, worktree: wt2.id }, ada.headers);
    assert.equal(mergeLocked.status, 409, "office.worktree.merge unconditionally refused with 409 on approval-locked file");

    // --- Round 2 Item 2: Comment within 1.2s mirror window never bumps version, resets approval, hijacks author, or breaks locked mirror ---
    const graceCtx: ExecutionContext = {
      workspace: orgA, role: "member",
      actor: { id: grace.id, name: "Grace Hopper", kind: "person" },
      scopes: ["read", "write"], channel: "page", requestId: "comment-regression",
    };
    const graceCaller = { workspace: orgA, user: grace.id, context: graceCtx };
    const commentSheet = await ok<{ id: string }>("office.document.create", { kind: "sheet", name: "Comment Window Sheet", rows: [["Item", "Amount"]] }, ada.headers);
    await share(commentSheet.id, grace.id, "editor");
    const sheetMeta = await ok<{ sheets: { id: string }[] }>("office.range.list", { id: commentSheet.id }, ada.headers);
    const subUnitId = sheetMeta.sheets[0].id;
    // Write content (starts 1.2s mirror debounce with lastContentRevision + contentBy=Ada), immediately request approval, then immediately commit a comment-only changeset!
    await ok("office.sheet.write", { id: commentSheet.id, cell: "A2", rows: [["Rent", 1200]] }, ada.headers);
    const commentAp = await ok<FileApprovalView>("drive.approval.request", {
      fileId: commentSheet.id, approvers: [{ kind: "user", userId: grace.id }],
    }, ada.headers);
    const versionsBeforeComment = (await ok<FileVersionsAndApprovals>("drive.file.versions", { id: commentSheet.id }, ada.headers)).versions;
    const openedForComment = await collaboration.open(graceCaller, commentSheet.id);
    await collaboration.submit(graceCaller, commentSheet.id, [{
      id: "thread-comment.mutation.add-comment",
      params: {
        unitId: commentSheet.id,
        subUnitId,
        sync: true,
        comment: {
          id: "c-1", threadId: "t-1", ref: "A2", personId: grace.id,
          dT: "2026-12-06T00:00:00Z", unitId: commentSheet.id, subUnitId,
          text: { dataStream: "Looks accurate" },
        },
      },
    }], openedForComment.revision);
    // Wait for the 1.2s mirror debounce to flush!
    await wait(1500);
    const commentApAfter = await ok<FileApprovalDetailView>("drive.approval.get", { id: commentAp.id }, ada.headers);
    assert.equal(commentApAfter.resetCount, 0, "comment-only changeset within 1.2s mirror window must not reset approval");
    assert.equal(commentApAfter.versionNumber, commentAp.versionNumber, "comment-only changeset must not advance approval version");
    const versionsAfterComment = (await ok<FileVersionsAndApprovals>("drive.file.versions", { id: commentSheet.id }, ada.headers)).versions;
    assert.equal(versionsAfterComment.length, versionsBeforeComment.length, "comment-only changeset must not bump Drive version count");
    assert.equal(versionsAfterComment[versionsAfterComment.length - 1].createdBy, ada.id, "content author attribution stays Ada, not commenter Grace");

    // Lock-during-1.2s-window + comment-during-1.2s-window still mirrors cleanly when locked!
    const commentLockSheet = await ok<{ id: string }>("office.document.create", { kind: "sheet", name: "Comment Locked Mirror", rows: [["Header", "Val"]] }, ada.headers);
    await share(commentLockSheet.id, grace.id, "editor");
    const lockSheetSubId = (await ok<{ sheets: { id: string }[] }>("office.range.list", { id: commentLockSheet.id }, ada.headers)).sheets[0].id;
    await ok("office.sheet.write", { id: commentLockSheet.id, cell: "A2", rows: [["LockedMirrorMarker", 42]] }, ada.headers);
    const lockCommentAp = await ok<FileApprovalView>("drive.approval.request", {
      fileId: commentLockSheet.id, approvers: [{ kind: "user", userId: grace.id }],
    }, ada.headers);
    await ok("drive.approval.decide", { id: lockCommentAp.id, decision: "approved", expectedVersion: lockCommentAp.versionNumber }, grace.headers);
    const versionsWhenLocked = (await ok<FileVersionsAndApprovals>("drive.file.versions", { id: commentLockSheet.id }, ada.headers)).versions.length;
    const openedLocked = await collaboration.open(graceCaller, commentLockSheet.id);
    await collaboration.submit(graceCaller, commentLockSheet.id, [{
      id: "thread-comment.mutation.add-comment",
      params: {
        unitId: commentLockSheet.id,
        subUnitId: lockSheetSubId,
        sync: true,
        comment: {
          id: "c-locked-1", threadId: "t-locked-1", ref: "A2", personId: grace.id,
          dT: "2026-12-06T00:00:00Z", unitId: commentLockSheet.id, subUnitId: lockSheetSubId,
          text: { dataStream: "Post-lock note" },
        },
      },
    }], openedLocked.revision);
    await wait(1500);
    const lockedContent = await call("GET", routes.fileContent(commentLockSheet.id), undefined, ada.headers);
    assert.equal(lockedContent.status, 200);
    assert.match(JSON.stringify(lockedContent.body), /LockedMirrorMarker/, "debounced mirror still succeeds on locked file after comment-only changeset");
    const lockedSummaryAfter = await ok<FileVersionsAndApprovals>("drive.file.versions", { id: commentLockSheet.id }, ada.headers);
    assert.equal(lockedSummaryAfter.lock.locked, true, "file remains locked after comment-only mirror");
    assert.equal(lockedSummaryAfter.versions.length, versionsWhenLocked, "comment on locked file does not bump version count");

    // --- Finding 4: Parent folder trash & move blocked when descendant file is locked ---
    const parentFolder = await createFile({ name: "Protected Parent", kind: "folder" }, ada.headers);
    const nestedFolder = await createFile({ name: "Nested Child", kind: "folder", parentId: parentFolder.id }, ada.headers);
    const destFolder = await createFile({ name: "Move Target", kind: "folder" }, ada.headers);
    const nestedLockedFile = await createFile({ name: "Locked Inside.doc", kind: "doc", parentId: nestedFolder.id }, ada.headers);
    await ok("drive.file.lock", { id: nestedLockedFile.id, reason: "Locked inside subtree" }, ada.headers);
    assert.equal((await capability("drive.file.trash", { id: parentFolder.id }, ada.headers)).status, 409, "trashing ancestor of locked file refused");
    assert.equal((await capability("drive.file.update", { id: parentFolder.id, folder: destFolder.id }, ada.headers)).status, 409, "moving ancestor of locked file via capability refused");
    assert.equal((await call("PATCH", routes.file(parentFolder.id), { parentId: destFolder.id }, ada.headers)).status, 409, "moving ancestor of locked file via PATCH refused");
    await ok("drive.file.unlock", { id: nestedLockedFile.id, reason: "Allow move/trash" }, ada.headers);
    await ok("drive.file.update", { id: parentFolder.id, folder: destFolder.id }, ada.headers);
    await ok("drive.file.trash", { id: parentFolder.id }, ada.headers);

    // --- Finding 5: Stale expectedVersion rejected with 409 (TOCTOU) ---
    const raceDoc = await createFile({ name: "TOCTOU Doc", kind: "doc" }, ada.headers);
    await ok("office.doc.write", { id: raceDoc.id, text: "v1" }, ada.headers);
    await share(raceDoc.id, grace.id, "editor");
    const raceAp = await ok<FileApprovalView>("drive.approval.request", {
      fileId: raceDoc.id, approvers: [{ kind: "user", userId: grace.id }],
    }, ada.headers);
    await ok("office.doc.write", { id: raceDoc.id, text: "v2 edited", mode: "replace" }, ada.headers);
    const staleDecide = await capability("drive.approval.decide", {
      id: raceAp.id, decision: "approved", expectedVersion: raceAp.versionNumber,
    }, grace.headers);
    assert.equal(staleDecide.status, 409, `stale expectedVersion rejected: ${JSON.stringify(staleDecide.body)}`);
    assert.equal(staleDecide.body.detail?.reason, "version_changed");
    await ok("drive.approval.decide", { id: raceAp.id, decision: "approved", expectedVersion: raceAp.versionNumber + 1 }, grace.headers);

    // --- Finding 6, 8 & 13: AP3 requireAll multi-user re-issue, no split-brain, no service-account admin escalation, dueAt & cancel sync ---
    const reqAllGroup = await ok<{ id: string }>("organization.group.create", { name: "All Signers" }, ada.headers);
    await ok("organization.group.member.add", { id: reqAllGroup.id, kind: "user", member: grace.id }, ada.headers);
    await ok("organization.group.member.add", { id: reqAllGroup.id, kind: "user", member: linus.id }, ada.headers);
    const allDoc = await createFile({ name: "All Sign Doc", kind: "doc" }, ada.headers);
    await share(allDoc.id, grace.id, "editor");
    await share(allDoc.id, linus.id, "editor");
    const shortDueAt = Date.now() + 60_000;
    const allAp = await ok<FileApprovalView>("drive.approval.request", {
      fileId: allDoc.id,
      approvers: [{ kind: "group", groupId: reqAllGroup.id, requireAll: true }],
      dueAt: shortDueAt,
    }, ada.headers);
    const req1Id = allAp.steps[0].requestId;
    assert.ok(req1Id, "first AP3 request issued for requireAll group");
    // Finding 13: soft dueAt must NOT set a premature hard AP3 expiresAt!
    const storedReq1 = await database.work.requests.get(req1Id);
    assert.ok(storedReq1 && storedReq1.expiresAt > shortDueAt, "AP3 expiresAt uses org lifetime, not premature soft dueAt");

    // Grace approves via AP3 -> step stays pending AND a fresh AP3 request is issued for remaining member Linus!
    const gAp3 = await capability("workspace.request.decide", { id: req1Id, decision: "approve" }, grace.headers);
    assert.equal(gAp3.status, 200, JSON.stringify(gAp3.body));
    const afterG = await ok<FileApprovalDetailView>("drive.approval.get", { id: allAp.id }, ada.headers);
    assert.equal(afterG.status, "pending");
    assert.equal(afterG.steps[0].memberDecisions?.length, 1);
    const req2Id = afterG.steps[0].requestId;
    assert.ok(req2Id && req2Id !== req1Id, "fresh AP3 request issued for remaining undecided member Linus");
    // Round 2 Item 1: re-issued AP3 request keeps original requester Ada as asker (never decider Grace)!
    const storedReq2 = await database.work.requests.get(req2Id);
    assert.equal(storedReq2?.asker.id, ada.id, "requireAll re-issued AP3 request attributes asker to original requester Ada");
    assert.equal((await capability("workspace.request.cancel", { id: req2Id }, grace.headers)).status, 404, "decider Grace cannot view or cancel Ada's re-issued AP3 request for Linus");

    // Finding 8: duplicate vote by Grace is idempotent (no duplicate history/events); opposing vote is 409!
    const historyCountBefore = afterG.history.length;
    await ok("drive.approval.decide", { id: allAp.id, decision: "approved" }, grace.headers);
    const afterDup = await ok<FileApprovalDetailView>("drive.approval.get", { id: allAp.id }, ada.headers);
    assert.equal(afterDup.history.length, historyCountBefore, "idempotent duplicate vote adds no duplicate history");
    assert.equal((await capability("drive.approval.decide", { id: allAp.id, decision: "declined" }, grace.headers)).status, 409, "opposing vote after approving rejected with 409");

    // Linus approves via fresh AP3 request req2 -> completes & locks!
    const lAp3 = await capability("workspace.request.decide", { id: req2Id, decision: "approve" }, linus.headers);
    assert.equal(lAp3.status, 200, JSON.stringify(lAp3.body));
    const afterL = await ok<FileApprovalDetailView>("drive.approval.get", { id: allAp.id }, ada.headers);
    assert.equal(afterL.status, "approved");
    assert.equal(afterL.lock.locked, true);

    // Finding 13: workspace.request.cancel synchronizes Drive approval cancellation and releases pending lock!
    const cancelSyncDoc = await createFile({ name: "Cancel Sync Doc", kind: "doc" }, ada.headers);
    await share(cancelSyncDoc.id, grace.id, "editor");
    const cancelSyncAp = await ok<FileApprovalView>("drive.approval.request", {
      fileId: cancelSyncDoc.id, approvers: [{ kind: "user", userId: grace.id }], lockOnRequest: true,
    }, ada.headers);
    assert.ok(cancelSyncAp.steps[0].requestId);
    const ap3CancelRes = await capability("workspace.request.cancel", { id: cancelSyncAp.steps[0].requestId }, ada.headers);
    assert.equal(ap3CancelRes.status, 200, JSON.stringify(ap3CancelRes.body));
    const afterAp3Cancel = await ok<FileApprovalDetailView>("drive.approval.get", { id: cancelSyncAp.id }, ada.headers);
    assert.equal(afterAp3Cancel.status, "cancelled", "workspace.request.cancel cancels Drive approval");
    assert.equal(afterAp3Cancel.lock.locked, false, "workspace.request.cancel releases pending_approval lock");

    // Round 2 Item 1: Sequential Step 2+ AP3 asker stays Ada (Ada can cancel, Step 1 decider Grace cannot)
    // AND edit reset by approver Grace preserves asker Ada and notifies Grace to re-approve!
    const seqAskerDoc = await createFile({ name: "Seq Asker Doc", kind: "doc" }, ada.headers);
    await share(seqAskerDoc.id, grace.id, "editor");
    await share(seqAskerDoc.id, linus.id, "editor");
    const seqAskerAp = await ok<FileApprovalView>("drive.approval.request", {
      fileId: seqAskerDoc.id, mode: "sequential",
      approvers: [{ kind: "user", userId: grace.id }, { kind: "user", userId: linus.id }],
    }, ada.headers);
    await ok("drive.approval.decide", { id: seqAskerAp.id, decision: "approved", expectedVersion: seqAskerAp.versionNumber }, grace.headers);
    const seqAskerAfter1 = await ok<FileApprovalDetailView>("drive.approval.get", { id: seqAskerAp.id }, ada.headers);
    const seqReq2Id = seqAskerAfter1.steps[1].requestId;
    assert.ok(seqReq2Id, "Step 2 AP3 request issued after Step 1 approval");
    assert.equal((await database.work.requests.get(seqReq2Id))?.asker.id, ada.id, "Step 2 AP3 request keeps original requester Ada as asker");
    assert.equal((await capability("workspace.request.cancel", { id: seqReq2Id }, grace.headers)).status, 404, "Step 1 decider Grace cannot view or cancel Step 2 AP3 request for Linus");
    assert.equal((await capability("workspace.request.cancel", { id: seqReq2Id }, ada.headers)).status, 200, "Original requester Ada can cancel Step 2 AP3 request");

    const editResetNotifyDoc = await createFile({ name: "Reset Notify Doc", kind: "doc" }, ada.headers);
    await ok("office.doc.write", { id: editResetNotifyDoc.id, text: "Initial draft" }, ada.headers);
    await share(editResetNotifyDoc.id, grace.id, "editor");
    const editResetAp = await ok<FileApprovalView>("drive.approval.request", {
      fileId: editResetNotifyDoc.id, approvers: [{ kind: "user", userId: grace.id }],
    }, ada.headers);
    const initialResetReqId = editResetAp.steps[0].requestId!;
    assert.ok(initialResetReqId);
    // Approver Grace edits the document during review -> approval resets and re-issues AP3 request!
    await ok("office.doc.write", { id: editResetNotifyDoc.id, text: "Grace's edit during review", mode: "replace" }, grace.headers);
    const editResetAfter = await ok<FileApprovalDetailView>("drive.approval.get", { id: editResetAp.id }, ada.headers);
    assert.equal(editResetAfter.resetCount, 1);
    const reissuedReqId = editResetAfter.steps[0].requestId;
    assert.ok(reissuedReqId && reissuedReqId !== initialResetReqId, "fresh AP3 request issued after Grace edited the file");
    assert.equal((await database.work.requests.get(reissuedReqId))?.asker.id, ada.id, "edit-reset AP3 request keeps original requester Ada as asker, not editor Grace");
    assert.equal((await capability("workspace.request.cancel", { id: reissuedReqId }, grace.headers)).status, 403, "editor Grace cannot cancel Ada's re-issued AP3 request");
    const graceNotifs = await ok<{ notifications: { link?: string }[] }>("notifications.notification.list", { app: "requests", limit: 100 }, grace.headers);
    assert.ok(
      graceNotifs.notifications.some((n) => n.link === `/#/requests/${reissuedReqId}`),
      `Grace must receive AP3 notification to re-approve after editing (got ${JSON.stringify(graceNotifs.notifications.map((n) => n.link))})`,
    );
    assert.equal((await capability("workspace.request.cancel", { id: reissuedReqId }, ada.headers)).status, 200, "Original requester Ada can cancel re-issued AP3 request");

    // Finding 6: AP3 split-brain prevention — when Drive refuses inside handler.decide (e.g. file trashed),
    // the AP3 request stays "waiting" so it can succeed once the file is restored!
    const sbDoc = await createFile({ name: "Split Brain Doc", kind: "doc" }, ada.headers);
    await share(sbDoc.id, grace.id, "editor");
    const sbAp = await ok<FileApprovalView>("drive.approval.request", {
      fileId: sbDoc.id, approvers: [{ kind: "user", userId: grace.id }],
    }, ada.headers);
    const sbReqId = sbAp.steps[0].requestId!;
    await ok("drive.file.trash", { id: sbDoc.id }, ada.headers);
    const sbFail = await capability("workspace.request.decide", { id: sbReqId, decision: "approve" }, grace.headers);
    assert.equal(sbFail.status, 409, "AP3 decide refuses when Drive rejects trashed file");
    assert.equal((await database.work.requests.get(sbReqId))?.state, "waiting", "AP3 request stays waiting on Drive refusal (no split-brain)");
    await ok("drive.file.restore", { id: sbDoc.id }, ada.headers);
    const sbOk = await capability("workspace.request.decide", { id: sbReqId, decision: "approve" }, grace.headers);
    assert.equal(sbOk.status, 200, "same AP3 request succeeds cleanly after restore");
    assert.equal((await ok<FileApprovalDetailView>("drive.approval.get", { id: sbAp.id }, ada.headers)).status, "approved");

    // Finding 6: Service account requesting approval must NOT append [administrators] escalation stage to AP3 route!
    const saIssued = await ok<{ account: { id: string }; credential: { secret: string } }>("identity.serviceaccount.create", {
      name: "Approval Bot", purpose: "Submits quarterly reports for sign-off", responsible: ada.id,
    }, ada.headers);
    const saTokenRes = await call("POST", "/workspace-api/oauth/token", new URLSearchParams({
      grant_type: "client_credentials", client_id: saIssued.account.id, client_secret: saIssued.credential.secret,
    }).toString(), { "content-type": "application/x-www-form-urlencoded" });
    assert.equal(saTokenRes.status, 200, JSON.stringify(saTokenRes.body));
    const saHeaders: Headers = { authorization: `Bearer ${saTokenRes.body.access_token}` };
    const sharedDrive = await ok<{ id: string }>("drive.drive.create", { name: "Bot Approvals Drive" }, ada.headers);
    await ok("drive.drive.member.add", { id: sharedDrive.id, userId: saIssued.account.id, role: "contentManager" }, ada.headers);
    await ok("drive.drive.member.add", { id: sharedDrive.id, userId: grace.id, role: "contentManager" }, ada.headers);
    const botDoc = await createFile({ name: "Bot Report", kind: "doc", parentId: sharedDrive.id }, ada.headers);
    const botAp = await ok<FileApprovalView>("drive.approval.request", {
      fileId: botDoc.id, approvers: [{ kind: "user", userId: grace.id }],
    }, saHeaders);
    assert.ok(botAp.steps[0].requestId, "service account approval creates AP3 request");
    const botReq = await database.work.requests.get(botAp.steps[0].requestId!);
    assert.ok(botReq);
    assert.equal(botReq.route.length, 1, "service account approval has no administrator escalation stage");
    assert.ok(!botReq.route.flat().some((key) => key.includes("administrators")), `route must not escalate to administrators: ${JSON.stringify(botReq.route)}`);

    // --- Finding 7: Private group membership enumeration blocked for non-member requester ---
    await ok("organization.organization.update", { groupMembers: "members" }, ada.headers);
    const secretGroup = await ok<{ id: string }>("organization.group.create", { name: "Executive Board" }, ada.headers);
    await ok("organization.group.member.add", { id: secretGroup.id, kind: "user", member: linus.id }, ada.headers);
    const graceDoc = await createFile({ name: "Grace Private Test", kind: "doc" }, grace.headers);
    const enumAttempt = await capability("drive.approval.request", {
      fileId: graceDoc.id, approvers: [{ kind: "group", groupId: secretGroup.id }],
    }, grace.headers);
    assert.equal(enumAttempt.status, 403, `non-member cannot enumerate private group members: ${JSON.stringify(enumAttempt.body)}`);
    await ok("organization.organization.update", { groupMembers: "organization" }, ada.headers);

    // --- Finding 8: Parallel approval where caller is on 2 steps auto-selects undecided step ---
    const parDoc = await createFile({ name: "Dual Step Doc", kind: "doc" }, ada.headers);
    await share(parDoc.id, grace.id, "editor");
    await share(parDoc.id, linus.id, "editor");
    const parAp = await ok<FileApprovalView>("drive.approval.request", {
      fileId: parDoc.id, mode: "parallel",
      approvers: [{ kind: "user", userId: grace.id }, { kind: "group", groupId: reqAllGroup.id, requireAll: true }],
    }, ada.headers);
    const p1 = await ok<FileApprovalView>("drive.approval.decide", { id: parAp.id, decision: "approved" }, grace.headers);
    assert.equal(p1.steps[0].decision, "approved");
    assert.equal(p1.steps[1].memberDecisions?.length ?? 0, 0);
    const p2 = await ok<FileApprovalView>("drive.approval.decide", { id: parAp.id, decision: "approved" }, grace.headers);
    assert.equal(p2.steps[1].memberDecisions?.length, 1, "second call without stepId auto-selects Grace's second undecided step");

    // --- Finding 9: Label lock enforcement, external email rejection, non-reader sequential Step 2 hiding & lock redaction, guest refusal ---
    const labelDef = await ok<{ id: string }>("drive.label.definition.create", { name: `LockLbl-${Date.now()}`, color: "blue", fields: [] }, ada.headers);
    await ok("drive.file.label.set", { id: cancelSyncDoc.id, labelId: labelDef.id, values: {} }, ada.headers);
    await ok("drive.file.lock", { id: cancelSyncDoc.id, reason: "Sensitive lock note" }, ada.headers);
    assert.equal((await capability("drive.file.label.set", { id: cancelSyncDoc.id, labelId: labelDef.id, values: {} }, ada.headers)).status, 409, "label.set refused on locked file");
    assert.equal((await capability("drive.file.label.remove", { id: cancelSyncDoc.id, labelId: labelDef.id }, ada.headers)).status, 409, "label.remove refused on locked file");

    // External email rejecting self email and active internal member email.
    await setSetting("drive.approvals.allowExternalApprovers", true, "organization");
    assert.equal((await capability("drive.approval.request", {
      fileId: parDoc.id, approvers: [{ kind: "external", email: "ada@example.com" }],
    }, ada.headers)).status, 400, "external target with requester's own email rejected");
    assert.equal((await capability("drive.approval.request", {
      fileId: parDoc.id, approvers: [{ kind: "external", email: "grace@example.com" }],
    }, ada.headers)).status, 400, "external target with active internal member email rejected");
    await setSetting("drive.approvals.allowExternalApprovers", false, "organization");

    // Non-reader sequential Step 2 hidden before Step 1 completes, and lock redacted once active!
    const hiddenDoc = await createFile({ name: "Confidential Seq Doc", kind: "doc" }, ada.headers);
    await ok("drive.file.lock", { id: hiddenDoc.id, reason: "Secret internal lock note" }, ada.headers);
    await share(hiddenDoc.id, grace.id, "viewer");
    // Bob is NOT shared on hiddenDoc at all!
    const seqHiddenAp = await ok<FileApprovalView>("drive.approval.request", {
      fileId: hiddenDoc.id, mode: "sequential",
      approvers: [{ kind: "user", userId: grace.id }, { kind: "user", userId: bob.id }],
    }, ada.headers);
    assert.equal((await capability("drive.approval.get", { id: seqHiddenAp.id }, bob.headers)).status, 404, "non-reader Step 2 cannot get approval before Step 1 approves");
    const bobListBefore = await ok<FileApprovalView[]>("drive.approval.list", {}, bob.headers);
    assert.ok(!bobListBefore.some((a) => a.id === seqHiddenAp.id), "non-reader Step 2 does not see approval in list before Step 1 approves");
    // Once Grace approves Step 1, Bob becomes active Step 2: can inspect approval, but lock note is redacted!
    await ok("drive.approval.decide", { id: seqHiddenAp.id, decision: "approved" }, grace.headers);
    const bobViewActive = await ok<FileApprovalDetailView>("drive.approval.get", { id: seqHiddenAp.id }, bob.headers);
    assert.equal(bobViewActive.lock.locked, true);
    assert.equal(bobViewActive.lock.note, undefined, "lock note redacted for non-reader approver");
    assert.equal(bobViewActive.lock.lockedByName, undefined, "lockedByName redacted for non-reader approver");

    // Direct guest rejection on cancel/lock/unlock.
    await share(hiddenDoc.id, gus.id, "editor");
    assert.equal((await capability("drive.approval.cancel", { id: seqHiddenAp.id }, gus.headers)).status, 403);
    assert.equal((await capability("drive.file.unlock", { id: hiddenDoc.id }, gus.headers)).status, 403);
    assert.equal((await capability("drive.file.lock", { id: parDoc.id }, gus.headers)).status, 403);

    // --- Finding 10: Deterministic restrictive-wins resolution on unordered conflicting groups ---
    const grpAllow = await ok<{ id: string }>("organization.group.create", { name: "Approvals Allow Group" }, ada.headers);
    const grpDeny = await ok<{ id: string }>("organization.group.create", { name: "Approvals Deny Group" }, ada.headers);
    await ok("organization.group.member.add", { id: grpAllow.id, kind: "user", member: bob.id }, ada.headers);
    await ok("organization.group.member.add", { id: grpDeny.id, kind: "user", member: bob.id }, ada.headers);
    await setSetting("drive.approvals.requestAllowed", true, "group", grpAllow.id);
    await setSetting("drive.approvals.requestAllowed", false, "group", grpDeny.id);
    await setSetting("drive.approvals.allowExternalApprovers", true, "group", grpAllow.id);
    await setSetting("drive.approvals.allowExternalApprovers", false, "group", grpDeny.id);
    const bobUnordered = await ok<DriveApprovalPolicy>("drive.policy.approvals.get", {}, bob.headers);
    assert.equal(bobUnordered.requestAllowed, false, "restrictive false deterministically wins across unordered groups for requestAllowed");
    assert.equal(bobUnordered.allowExternalApprovers, false, "restrictive false deterministically wins across unordered groups for allowExternalApprovers");
    // Explicit exception order overrides restrictive tie-break!
    await ok("admin.setting.exception.order.set", { key: "drive.approvals.requestAllowed", groupIds: [grpAllow.id, grpDeny.id] }, ada.headers);
    await ok("admin.setting.exception.order.set", { key: "drive.approvals.allowExternalApprovers", groupIds: [grpAllow.id, grpDeny.id] }, ada.headers);
    const bobOrdered = await ok<DriveApprovalPolicy>("drive.policy.approvals.get", {}, bob.headers);
    assert.equal(bobOrdered.requestAllowed, true, "explicit config.exception.order overrides unordered tie-break");
    assert.equal(bobOrdered.allowExternalApprovers, true, "explicit config.exception.order overrides unordered tie-break");
  });
}
