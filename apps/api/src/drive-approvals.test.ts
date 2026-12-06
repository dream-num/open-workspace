import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test, type TestContext } from "node:test";
import { accountRoutes, type PasskeyCreation } from "@open-workspace/core/accounts";
import { routes } from "@open-workspace/core/api";
import type {
  DriveApprovalPolicy, FileApprovalHistoryEntry, FileApprovalView, FileLockState, FileVersionsAndApprovals,
} from "@open-workspace/core/drive-approvals";
import type { ServerModule } from "@open-workspace/server-core/module";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { softwareAuthenticator } from "@open-workspace/identity-server/authenticator";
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
  const observer: ServerModule = {
    manifest: { id: "testapprovalshub", version: "1.0.0", platform: 1, optional: [DRIVE_APPROVALS_PORT] },
    async start(_host, services) {
      approvalsPort = services.find(DRIVE_APPROVALS_PORT)!;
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
    server, database, call, capability, mcp, app, confirm, ok, createFile, setSetting, share, outboxTypes, approvalsPort,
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
    const { ok, createFile, capability, setSetting, share, mcp, app, confirm, approvalsPort, ada, grace, linus, gus } = env;

    // Set up Finance department (head = Linus), Ada in Finance, Ada's manager = Grace, and Reviewers group (Grace + Linus).
    const finance = await ok<{ id: string }>("organization.department.create", { name: "Finance", code: "FIN", headIds: [linus.id] }, ada.headers);
    await ok("organization.member.departments.set", { userId: ada.id, primaryDepartmentId: finance.id }, ada.headers);
    await ok("organization.member.profile.update", { userId: ada.id, managerId: grace.id }, ada.headers);
    const reviewers = await ok<{ id: string }>("organization.group.create", { name: "Reviewers" }, ada.headers);
    await ok("organization.group.member.add", { id: reviewers.id, kind: "user", member: grace.id }, ada.headers);
    await ok("organization.group.member.add", { id: reviewers.id, kind: "user", member: linus.id }, ada.headers);
    const approverExceptions = await ok<{ id: string }>("organization.group.create", { name: "Approval Exceptions" }, ada.headers);
    await ok("organization.group.member.add", { id: approverExceptions.id, kind: "user", member: ada.id }, ada.headers);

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

    const mcpDecided = await mcpCall("drive_approval_decide", {
      id: mcpRequested.id, decision: "approved", comment: "Approved via MCP",
    }, graceApp.headers, grace.headers) as FileApprovalView;
    assert.equal(mcpDecided.status, "approved");

    const mcpVersions = await mcpCall("drive_file_versions", { id: doc.id }, adaApp.headers) as FileVersionsAndApprovals;
    assert.equal(mcpVersions.lock.locked, true);

    const mcpUnlocked = await mcpCall("drive_file_unlock", {
      id: doc.id, reason: "Unlocked via MCP",
    }, adaApp.headers, ada.headers) as FileLockState;
    assert.equal(mcpUnlocked.locked, false);

    // Verify DRIVE_APPROVALS_PORT is exposed cleanly for Wave 2 modules/approvals.
    assert.ok(approvalsPort, "DRIVE_APPROVALS_PORT provided");
  });
}
