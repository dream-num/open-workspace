import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { after, before, test, type TestContext } from "node:test";
import {
  accountProfileSettings,
  accountRoutes,
  type AvatarView,
  type ProfileView,
} from "@open-workspace/core/accounts";
import type { FileLabelSummary, LabelDefinition } from "@open-workspace/core/document-management";
import type { WorkspaceRole } from "@open-workspace/core/organization";
import type { DirectoryCard } from "@open-workspace/core/people";
import type { WorkspaceRequest } from "@open-workspace/core/request";
import { setupRoutes } from "@open-workspace/core/setup";
import {
  drivePublishOperations,
  teamDriveGovernanceEvents,
  teamDriveGovernanceOperations,
  teamDriveOperations,
  type DrivePublishSubmission,
  type TeamDrive,
  type TeamDriveGovernance,
} from "@open-workspace/core/team-drives";
import { trustedDomainCapabilities, trustedDomainSettingKeys } from "@open-workspace/core/trusted-domains";
import { startTestPostgres, type TestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer, PAGE, suiteDirectories, type Headers } from "./testing.ts";

/*
 * Full-stack server integration suite for Shared Drive Governance, N-Approver Quorums, Cross-Organization Access,
 * Generic Controlled Publishing, and Personal Bio / DirectoryCard, exercising the real wired apps/api server over
 * both HTTP (/workspace-api/...) and MCP (JSON-RPC tools/call) on SQLite and PostgreSQL:
 *
 * 1. Dynamic Organization ("members") & Department ("departments") Audience + Strict Inheritance / Zero Upward Leakage.
 * 2. Whole Shared Drive Access Request with N = 2 Approver Quorum (designated & department_heads) + Fail-Closed Decline.
 * 3. Personal Document & Folder Approval (N = 1, owner-only routing, no upward parent-folder leakage).
 * 4. Cross-Organization Access Request (Org B -> Org A) enforcing allowGuests, allowCrossOrganizationRequests,
 *    noExternalSharing sensitivity label, trustedDomains, N-approver quorum, and scoped guest admission.
 * 5. Generic Controlled Publishing to Organization Shared Drive (drive.publish.{request,list,get}, N=2 quorum,
 *    self-approval prevention, org-owned copy, classification label, automatic read-only lock, unlock permissions, events).
 * 6. Personal Bio (bio) editable even when identity.memberCanEditName = false + DirectoryCard (organizationName, bio, picture).
 */

const PASSWORD = "copper lantern orchard river";
const CORE = "admin,organization,authorization,region,localization";
const MODULES = `${CORE},files,drive,office,exchange,covers,features,approvals`;
const ENGINES = ["sqlite", "postgres"] as const;
type Engine = (typeof ENGINES)[number];
const page: Headers = { origin: PAGE };
const directory = suiteDirectories("workspace-drive-governance-");
const hash = (value: string) => createHash("sha256").update(value).digest("hex");

/** Minimal valid 1x1 transparent PNG (67 bytes, exact PNG magic header). */
const VALID_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  "base64",
);

let sharedPostgres: TestPostgres | undefined;

before(async () => {
  sharedPostgres = await startTestPostgres();
});

after(async () => {
  await sharedPostgres?.stop();
});

async function place(engine: Engine): Promise<Record<string, string>> {
  return {
    WORKSPACE_DATA: directory(engine),
    WORKSPACE_AUTH: "accounts",
    WORKSPACE_OIDC_ISSUER: "",
    WORKSPACE_OIDC_CLIENT_ID: "",
    ...(engine === "postgres" && sharedPostgres
      ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await sharedPostgres.database() }
      : {}),
  };
}

async function workspace(context: TestContext, engine: Engine) {
  const server = await accountsServer(context, {
    ...(await place(engine)),
    WORKSPACE_WORKER: "embedded",
    WORKSPACE_WORKER_INTERVAL: "50",
    WORKSPACE_MODULES: MODULES,
  });

  const ok = async <T = Record<string, unknown>>(id: string, input: object, who: Headers): Promise<T> => {
    const answer = await server.capability(id, input, who);
    assert.equal(answer.status, 200, `${id}: ${JSON.stringify(answer.body)}`);
    return answer.body as T;
  };

  const tool = async <T = Record<string, unknown>>(name: string, args: object, who: Headers) => {
    const answer = await server.mcp("tools/call", { name, arguments: args }, who);
    assert.equal(answer.status, 200, `${name}: ${JSON.stringify(answer.body)}`);
    const result = answer.body.result as { content?: { text: string }[]; isError?: boolean; structuredContent?: unknown } | undefined;
    if (!result) {
      return { error: true, body: (answer.body.error?.message ?? JSON.stringify(answer.body)) as unknown as T };
    }
    const text = result.content?.[0]?.text ?? "";
    if (result.isError) return { error: true, body: text as unknown as T };
    let parsed: unknown = result.structuredContent;
    if (parsed === undefined) {
      try { parsed = JSON.parse(text); } catch { parsed = text; }
    }
    return { error: false, body: parsed as T };
  };

  const sessionOf = (response: { headers: Record<string, unknown> }): Headers => {
    const cookie = [response.headers["set-cookie"]]
      .flat()
      .map((value) => String(value).split(";")[0])
      .find((value) => value.startsWith("ow_session=") && value.length > 11);
    assert.ok(cookie, "expected ow_session cookie");
    return { cookie, origin: PAGE };
  };

  const bootstrapAdmin = async (input: object = {}) => {
    const line = (await server.server.notes()).find((entry) => entry.startsWith("Set up the workspace: "));
    const token = line && /#\/setup\/([\w-]+)$/.exec(line)?.[1];
    assert.ok(token, "setup link was printed");
    const begun = await server.call("POST", setupRoutes.begin, { token }, page);
    assert.equal(begun.status, 200, JSON.stringify(begun.body));
    const setupSession = sessionOf(begun);
    await ok("identity.setup.administrator", {
      name: "Ada Lovelace",
      email: "ada@example.com",
      organization: "Analytical Engines",
      uiLocale: "en-US",
      formatLocale: "en-US",
      timeZone: "UTC",
      ...input,
    }, setupSession);
    const chosen = await server.call("PUT", accountRoutes.setPassword, { password: PASSWORD }, setupSession);
    assert.equal(chosen.status, 200, JSON.stringify(chosen.body));
    const signedIn = await server.call("POST", accountRoutes.password, { email: "ada@example.com", password: PASSWORD }, page);
    assert.equal(signedIn.status, 200, JSON.stringify(signedIn.body));
    return sessionOf(signedIn);
  };

  const openAdministration = async (who: Headers) => {
    const list = await ok<{ key: string; own?: { version: number } }[]>("admin.setting.list", { scope: "organization" }, who);
    const own = list.find((entry) => entry.key === "workspace.mcpAdministration");
    await ok("admin.setting.change", { key: "workspace.mcpAdministration", value: true, expectedVersion: own?.own?.version ?? 0 }, who);
  };

  const setOrgSetting = async (key: string, value: unknown, who: Headers) => {
    const list = await ok<{ key: string; own?: { version: number } }[]>("admin.setting.list", { scope: "organization" }, who);
    const own = list.find((entry) => entry.key === key);
    await ok("admin.setting.change", { key, value, expectedVersion: own?.own?.version ?? 0 }, who);
  };

  const memberWithEmail = async (
    id: string,
    name: string,
    email: string,
    role: WorkspaceRole,
    wsId = "default",
  ): Promise<Headers> => {
    const now = Date.now();
    await server.database.accounts.putUser({ id, name, email }, now, true);
    await server.database.organization.putMember(wsId, id, role, "active", "test", now);
    const token = randomBytes(16).toString("hex");
    await server.database.accounts.putSession(hash(token), id, now, now + 600_000);
    return { cookie: `ow_session=${token}`, origin: PAGE };
  };

  return { ...server, ok, tool, sessionOf, bootstrapAdmin, openAdministration, setOrgSetting, memberWithEmail };
}

for (const engine of ENGINES) {
  test(`${engine}: 1. dynamic organization & department audiences, strict inheritance, and zero upward leakage over HTTP and MCP`, { timeout: 120_000 }, async (context) => {
    if (engine === "postgres" && !sharedPostgres) { context.skip("postgres unavailable"); return; }
    const ws = await workspace(context, engine);
    const admin = await ws.bootstrapAdmin();
    await ws.openAdministration(admin);

    const driveMgr = await ws.person("drive-mgr", "member");
    const finMember = await ws.person("fin-member", "member");
    const finSubMember = await ws.person("fin-sub", "member");
    const engMember = await ws.person("eng-member", "member");
    const approver1 = await ws.person("approver1", "member");
    const guestUser = await ws.person("guest-user", "guest");

    // Create Finance, Finance/Accounting (sub-department), and Engineering departments.
    const financeDept = await ws.ok<{ id: string }>("organization.department.create", { name: "Finance" }, admin);
    const financeSubDept = await ws.ok<{ id: string }>("organization.department.create", { name: "Accounting", parentId: financeDept.id }, admin);
    const engDept = await ws.ok<{ id: string }>("organization.department.create", { name: "Engineering" }, admin);

    await ws.ok("organization.member.departments.set", { userId: "fin-member", primaryDepartmentId: financeDept.id }, admin);
    await ws.ok("organization.member.departments.set", { userId: "fin-sub", primaryDepartmentId: financeSubDept.id }, admin);
    await ws.ok("organization.member.departments.set", { userId: "eng-member", primaryDepartmentId: engDept.id }, admin);

    // Create an Organization Shared Drive with a nested subfolder and two sibling documents.
    const sharedDrive = await ws.ok<TeamDrive>(teamDriveOperations.create.id, { name: "Finance Knowledge" }, driveMgr);
    const q4Folder = await ws.ok<{ id: string }>("drive.folder.create", { name: "Q4 Reports", folder: sharedDrive.id }, driveMgr);
    const targetDoc = await ws.ok<{ id: string }>("office.document.create", {
      kind: "doc",
      name: "Q4 Summary",
      folder: q4Folder.id,
      text: "Consolidated Q4 Revenue Summary",
    }, driveMgr);
    const siblingDoc = await ws.ok<{ id: string }>("office.document.create", {
      kind: "doc",
      name: "Executive Payroll",
      folder: q4Folder.id,
      text: "Confidential Executive Payroll",
    }, driveMgr);

    // Initially defaultAudience is "none": regular members see nothing.
    assert.deepEqual(await ws.ok<TeamDrive[]>(teamDriveOperations.list.id, {}, finMember), []);
    assert.equal((await ws.capability("drive.file.read", { id: targetDoc.id }, finMember)).status, 404);

    // 1a. Switch defaultAudience to "members" (viewer) via HTTP and verify via MCP.
    const membersGov = await ws.ok<TeamDrive>(teamDriveGovernanceOperations.update.id, {
      id: sharedDrive.id,
      governance: { defaultAudience: "members", defaultAudienceRole: "viewer" },
      expectedVersion: sharedDrive.settingsVersion,
    }, driveMgr);
    assert.equal(membersGov.governance?.defaultAudience, "members");
    assert.equal(membersGov.governance?.defaultAudienceRole, "viewer");

    const mcpGovRead = await ws.tool<{ id: string; governance: TeamDriveGovernance; settingsVersion: number }>(
      "drive_drive_governance_get",
      { id: sharedDrive.id },
      driveMgr,
    );
    assert.equal(mcpGovRead.error, false, String(mcpGovRead.body));
    assert.equal(mcpGovRead.body.governance.defaultAudience, "members");

    // Newly admitted org member AUTOMATICALLY sees the Drive and reads every doc inside it (HTTP + MCP).
    const newcomer = await ws.person("newcomer", "member");
    const newcomerDrivesHttp = await ws.ok<TeamDrive[]>(teamDriveOperations.list.id, {}, newcomer);
    assert.deepEqual(newcomerDrivesHttp.map((d) => [d.id, d.role]), [[sharedDrive.id, "viewer"]]);
    const newcomerDrivesMcp = await ws.tool<TeamDrive[]>("drive_drive_list", {}, newcomer);
    assert.equal(newcomerDrivesMcp.error, false, String(newcomerDrivesMcp.body));
    assert.deepEqual(newcomerDrivesMcp.body.map((d) => [d.id, d.role]), [[sharedDrive.id, "viewer"]]);

    const newcomerFileRoute = await ws.call("GET", `/workspace-api/files/${targetDoc.id}`, undefined, newcomer);
    assert.equal(newcomerFileRoute.status, 200, JSON.stringify(newcomerFileRoute.body));
    const newcomerReadMcp = await ws.tool<unknown>("drive_file_read", { id: targetDoc.id }, newcomer);
    assert.equal(newcomerReadMcp.error, false, String(newcomerReadMcp.body));
    const newcomerReadText = typeof newcomerReadMcp.body === "string"
      ? newcomerReadMcp.body
      : JSON.stringify(newcomerReadMcp.body);
    assert.match(newcomerReadText, /Consolidated Q4 Revenue Summary/);
    assert.equal((await ws.capability("drive.file.update", { id: targetDoc.id, name: "Tampered" }, newcomer)).status, 403);

    // Guests NEVER receive defaultAudience: "members".
    assert.deepEqual(await ws.ok<TeamDrive[]>(teamDriveOperations.list.id, {}, guestUser), []);
    assert.equal((await ws.capability("drive.file.read", { id: targetDoc.id }, guestUser)).status, 404);

    // 1b. Switch defaultAudience to "departments" (Finance) via MCP!
    const deptGov = await ws.tool<TeamDrive>("drive_drive_governance_update", {
      id: sharedDrive.id,
      governance: {
        ownerDepartmentId: financeDept.id,
        defaultAudience: "departments",
        defaultDepartmentIds: [financeDept.id],
        defaultAudienceRole: "viewer",
        accessApproval: {
          approverSource: "designated",
          requiredApprovals: 1,
          approverUserIds: ["approver1"],
          allowCrossDepartmentRequests: true,
        },
      },
      expectedVersion: membersGov.settingsVersion,
    }, driveMgr);
    assert.equal(deptGov.error, false, String(deptGov.body));

    // Finance member AND Finance sub-department member automatically see Drive & docs.
    for (const [label, headers] of [["Finance", finMember], ["Finance/Accounting", finSubMember]] as const) {
      const drives = await ws.ok<TeamDrive[]>(teamDriveOperations.list.id, {}, headers);
      assert.deepEqual(drives.map((d) => [d.id, d.role]), [[sharedDrive.id, "viewer"]], `${label} sees Finance drive`);
      const text = await ws.ok<string>("drive.file.read", { id: targetDoc.id }, headers);
      assert.match(text, /Consolidated Q4 Revenue Summary/, `${label} reads nested doc`);
      assert.equal((await ws.call("GET", `/workspace-api/files/${siblingDoc.id}`, undefined, headers)).status, 200);
    }

    // Engineering member does NOT see Finance Drive or docs.
    assert.deepEqual(await ws.ok<TeamDrive[]>(teamDriveOperations.list.id, {}, engMember), []);
    assert.equal((await ws.capability(teamDriveOperations.get.id, { id: sharedDrive.id }, engMember)).status, 404);
    assert.equal((await ws.capability("drive.file.read", { id: targetDoc.id }, engMember)).status, 404);
    assert.equal((await ws.call("GET", `/workspace-api/files/${targetDoc.id}`, undefined, engMember)).status, 404);

    // 1c. ZERO UPWARD LEAKAGE: Engineering member gets approved for SINGLE doc targetDoc (allowNonMembers: true).
    const singleAsk = await ws.tool<WorkspaceRequest>("drive_access_request", {
      id: targetDoc.id,
      role: "viewer",
      message: "Need only Q4 Summary",
    }, engMember);
    assert.equal(singleAsk.error, false, String(singleAsk.body));
    assert.equal(singleAsk.body.state, "waiting");

    await ws.ok("workspace.request.get", { id: singleAsk.body.id }, approver1);
    const approvedSingle = await ws.ok<WorkspaceRequest>("workspace.request.decide", {
      id: singleAsk.body.id,
      decision: "approve",
    }, approver1);
    assert.equal(approvedSingle.state, "approved");

    // Engineering member CAN read targetDoc (both HTTP & MCP)...
    assert.equal((await ws.call("GET", `/workspace-api/files/${targetDoc.id}`, undefined, engMember)).status, 200);
    const engDocRead = await ws.tool<unknown>("drive_file_read", { id: targetDoc.id }, engMember);
    assert.equal(engDocRead.error, false, String(engDocRead.body));
    const engDocReadText = typeof engDocRead.body === "string"
      ? engDocRead.body
      : JSON.stringify(engDocRead.body);
    assert.match(engDocReadText, /Consolidated Q4 Revenue Summary/);

    // ...and CANNOT open/list parent folder, sibling doc, or Finance Shared Drive!
    assert.equal((await ws.capability("drive.file.read", { id: q4Folder.id }, engMember)).status, 404);
    assert.equal((await ws.call("GET", `/workspace-api/files/${q4Folder.id}`, undefined, engMember)).status, 404);
    assert.deepEqual(await ws.ok("drive.file.list", { folder: q4Folder.id }, engMember), []);
    assert.equal((await ws.capability("drive.file.read", { id: siblingDoc.id }, engMember)).status, 404);
    assert.equal((await ws.call("GET", `/workspace-api/files/${siblingDoc.id}`, undefined, engMember)).status, 404);
    assert.deepEqual(await ws.ok("drive.file.list", { folder: sharedDrive.id }, engMember), []);
    assert.equal((await ws.capability("drive.file.read", { id: sharedDrive.id }, engMember)).status, 404);
    const driveGetRefused = await ws.capability(teamDriveOperations.get.id, { id: sharedDrive.id }, engMember);
    assert.deepEqual([driveGetRefused.status, driveGetRefused.body.code], [404, "not_found"]);
    assert.deepEqual(await ws.ok<TeamDrive[]>(teamDriveOperations.list.id, {}, engMember), []);
  });

  test(`${engine}: 2. whole Shared Drive access request with N=2 quorum (designated & department_heads) and fail-closed decline over HTTP and MCP`, { timeout: 120_000 }, async (context) => {
    if (engine === "postgres" && !sharedPostgres) { context.skip("postgres unavailable"); return; }
    const ws = await workspace(context, engine);
    const admin = await ws.bootstrapAdmin();

    const driveMgr = await ws.person("drive-mgr", "member");
    const approver1 = await ws.person("approver1", "member");
    const approver2 = await ws.person("approver2", "member");
    const eng1 = await ws.person("eng1", "member");
    const eng2 = await ws.person("eng2", "member");
    const deptHead1 = await ws.person("dept-head1", "member");
    const deptHead2 = await ws.person("dept-head2", "member");
    const bystander = await ws.person("bystander", "member");

    // 2a. Designated N=2 quorum on Finance Shared Drive.
    const financeDrive = await ws.ok<TeamDrive>(teamDriveOperations.create.id, { name: "Finance Vault" }, driveMgr);
    const folder = await ws.ok<{ id: string }>("drive.folder.create", { name: "Models", folder: financeDrive.id }, driveMgr);
    const doc1 = await ws.ok<{ id: string }>("office.document.create", {
      kind: "doc", name: "Annual Plan", folder: folder.id, text: "FY27 Annual Plan",
    }, driveMgr);
    const doc2 = await ws.ok<{ id: string }>("office.document.create", {
      kind: "doc", name: "Board Deck Notes", folder: financeDrive.id, text: "Board Notes Content",
    }, driveMgr);

    await ws.ok<TeamDrive>(teamDriveGovernanceOperations.update.id, {
      id: financeDrive.id,
      governance: {
        accessApproval: {
          approverSource: "designated",
          requiredApprovals: 2,
          approverUserIds: ["approver1", "approver2"],
          allowCrossDepartmentRequests: true,
        },
      },
      expectedVersion: financeDrive.settingsVersion,
    }, driveMgr);

    // Engineering member requests whole Shared Drive access over MCP (and idempotent HTTP repeat returns same request).
    const askedMcp = await ws.tool<WorkspaceRequest>("drive_access_request", {
      id: financeDrive.id,
      role: "viewer",
      message: "Quarterly audit review",
    }, eng1);
    assert.equal(askedMcp.error, false, String(askedMcp.body));
    const req = askedMcp.body;
    assert.equal(req.state, "waiting");
    assert.equal(req.requiredApprovals, 2);
    assert.equal(req.stages, 1, "N>1 must not attach admin escalation bypass");

    const repeatedHttp = await ws.ok<WorkspaceRequest>("drive.access.request", {
      id: financeDrive.id,
      role: "viewer",
    }, eng1);
    assert.equal(repeatedHttp.id, req.id);

    // Org admin cannot bypass the N=2 designated quorum.
    assert.equal((await ws.capability("workspace.request.decide", { id: req.id, decision: "approve" }, admin)).status, 404);

    // Approver 1 approves -> stays waiting, approvals.length === 1, mayDecide === false, re-approve fails with conflict!
    await ws.ok("workspace.request.get", { id: req.id }, approver1);
    const after1 = await ws.ok<WorkspaceRequest>("workspace.request.decide", { id: req.id, decision: "approve" }, approver1);
    assert.equal(after1.state, "waiting");
    assert.equal(after1.approvals?.length, 1);
    assert.equal(after1.approvals?.[0].id, "approver1");
    assert.equal(after1.mayDecide, false);

    const reapprove = await ws.capability("workspace.request.decide", { id: req.id, decision: "approve" }, approver1);
    assert.deepEqual([reapprove.status, reapprove.body.code], [409, "conflict"]);

    // Engineering member STILL has ZERO access after 1/2 approval.
    assert.equal((await ws.capability(teamDriveOperations.get.id, { id: financeDrive.id }, eng1)).status, 404);
    assert.equal((await ws.capability("drive.file.read", { id: doc1.id }, eng1)).status, 404);

    // Approver 2 inspects via MCP & approves via HTTP -> reaches 2/2, state becomes "approved"!
    const view2Mcp = await ws.tool<WorkspaceRequest>("workspace_request_get", { id: req.id }, approver2);
    assert.equal(view2Mcp.error, false, String(view2Mcp.body));
    assert.equal(view2Mcp.body.mayDecide, true);
    assert.equal(view2Mcp.body.approvals?.length, 1);

    const after2 = await ws.ok<WorkspaceRequest>("workspace.request.decide", { id: req.id, decision: "approve" }, approver2);
    assert.equal(after2.state, "approved");
    assert.equal(after2.approvals?.length, 2);

    // eng1 is now a member of the Drive AND automatically inherits read access to ALL docs inside!
    const eng1Drive = await ws.ok<TeamDrive>(teamDriveOperations.get.id, { id: financeDrive.id }, eng1);
    assert.equal(eng1Drive.role, "viewer");
    assert.match(await ws.ok<string>("drive.file.read", { id: doc1.id }, eng1), /FY27 Annual Plan/);
    assert.match(await ws.ok<string>("drive.file.read", { id: doc2.id }, eng1), /Board Notes Content/);

    // 2b. Fail-closed: on a second request, after Approver 1 approves, Approver 2 declines -> declined, zero access!
    const secondReq = await ws.ok<WorkspaceRequest>("drive.access.request", { id: financeDrive.id, role: "viewer" }, eng2);
    await ws.ok("workspace.request.get", { id: secondReq.id }, approver1);
    const vote1 = await ws.ok<WorkspaceRequest>("workspace.request.decide", { id: secondReq.id, decision: "approve" }, approver1);
    assert.equal(vote1.state, "waiting");
    assert.equal(vote1.approvals?.length, 1);

    await ws.ok("workspace.request.get", { id: secondReq.id }, approver2);
    const declined = await ws.ok<WorkspaceRequest>("workspace.request.decide", {
      id: secondReq.id,
      decision: "decline",
      reason: "Out of scope for Q4",
    }, approver2);
    assert.equal(declined.state, "declined");
    assert.equal(declined.reason, "Out of scope for Q4");
    assert.equal((await ws.capability(teamDriveOperations.get.id, { id: financeDrive.id }, eng2)).status, 404);
    assert.equal((await ws.capability("drive.file.read", { id: doc1.id }, eng2)).status, 404);

    // 2c. Also test approverSource: "department_heads" with N=2 quorum!
    const legalDept = await ws.ok<{ id: string }>("organization.department.create", {
      name: "Legal",
      headIds: ["dept-head1", "dept-head2"],
    }, admin);
    const legalDrive = await ws.ok<TeamDrive>(teamDriveOperations.create.id, { name: "Legal Contracts" }, driveMgr);
    const contractDoc = await ws.ok<{ id: string }>("office.document.create", {
      kind: "doc", name: "MSA Template", folder: legalDrive.id, text: "Master Services Agreement",
    }, driveMgr);
    await ws.ok<TeamDrive>(teamDriveGovernanceOperations.update.id, {
      id: legalDrive.id,
      governance: {
        ownerDepartmentId: legalDept.id,
        accessApproval: {
          approverSource: "department_heads",
          requiredApprovals: 2,
          allowCrossDepartmentRequests: true,
        },
      },
      expectedVersion: legalDrive.settingsVersion,
    }, driveMgr);

    // A scoped service-account maintainer has no authority over Drive access requests.
    await ws.ok("organization.adminscope.assign", {
      principalKind: "user", principalId: "bystander",
      scopes: [{ departmentId: legalDept.id, includeDescendants: true }],
      privileges: ["identity.sharedagents.manage"],
    }, admin);
    const deptReq = await ws.ok<WorkspaceRequest>("drive.access.request", { id: legalDrive.id, role: "editor" }, eng2);
    assert.equal(deptReq.requiredApprovals, 2);

    // Both department heads see it in their decider queue; bystander does not.
    const head1Queue = await ws.ok<WorkspaceRequest[]>("workspace.request.list", { role: "decider" }, deptHead1);
    const head2Queue = await ws.ok<WorkspaceRequest[]>("workspace.request.list", { role: "decider" }, deptHead2);
    const bystanderQueue = await ws.ok<WorkspaceRequest[]>("workspace.request.list", { role: "decider" }, bystander);
    assert.ok(head1Queue.some((r) => r.id === deptReq.id));
    assert.ok(head2Queue.some((r) => r.id === deptReq.id));
    assert.equal(bystanderQueue.some((r) => r.id === deptReq.id), false);
    assert.equal((await ws.capability("workspace.request.decide", { id: deptReq.id, decision: "approve" }, bystander)).status, 404);

    const dh1 = await ws.ok<WorkspaceRequest>("workspace.request.decide", { id: deptReq.id, decision: "approve" }, deptHead1);
    assert.equal(dh1.state, "waiting");
    assert.equal((await ws.capability(teamDriveOperations.get.id, { id: legalDrive.id }, eng2)).status, 404);

    const dh2 = await ws.ok<WorkspaceRequest>("workspace.request.decide", { id: deptReq.id, decision: "approve" }, deptHead2);
    assert.equal(dh2.state, "approved");

    const legalView = await ws.ok<TeamDrive>(teamDriveOperations.get.id, { id: legalDrive.id }, eng2);
    assert.equal(legalView.role, "contributor");
    assert.match(await ws.ok<string>("drive.file.read", { id: contractDoc.id }, eng2), /Master Services Agreement/);
    await ws.ok("drive.file.update", { id: contractDoc.id, name: "MSA Template v2" }, eng2);
  });

  test(`${engine}: 3. personal document & folder access approval (N=1, owner-only, zero upward leakage) over HTTP and MCP`, { timeout: 120_000 }, async (context) => {
    if (engine === "postgres" && !sharedPostgres) { context.skip("postgres unavailable"); return; }
    const ws = await workspace(context, engine);
    await ws.bootstrapAdmin();

    const alice = await ws.person("alice", "member");
    const bob = await ws.person("bob", "member");
    const carol = await ws.person("carol", "member");

    const privateFolder = await ws.ok<{ id: string }>("drive.folder.create", { name: "Alice Private Folder" }, alice);
    const personalDoc = await ws.ok<{ id: string }>("office.document.create", {
      kind: "doc",
      name: "Personal Research Note",
      folder: privateFolder.id,
      text: "Private research findings",
    }, alice);
    const siblingNote = await ws.ok<{ id: string }>("office.document.create", {
      kind: "doc",
      name: "Unshared Diary",
      folder: privateFolder.id,
      text: "Do not share",
    }, alice);

    // Bob requests access to Alice's personal document -> routes strictly to Alice (N=1).
    const asked = await ws.ok<WorkspaceRequest>("drive.access.request", {
      id: personalDoc.id,
      role: "viewer",
      message: "Could I read your research note?",
    }, bob);
    assert.equal(asked.state, "waiting");
    assert.ok(asked.requiredApprovals === undefined || asked.requiredApprovals === 1);
    assert.deepEqual(asked.deciders, [{ kind: "person", id: "alice" }]);

    // Carol (another member) cannot view or decide Alice's request.
    assert.equal((await ws.capability("workspace.request.decide", { id: asked.id, decision: "approve" }, carol)).status, 404);

    // Alice inspects via MCP and approves via HTTP.
    const aliceMcp = await ws.tool<WorkspaceRequest>("workspace_request_get", { id: asked.id }, alice);
    assert.equal(aliceMcp.error, false, String(aliceMcp.body));
    assert.equal(aliceMcp.body.mayDecide, true);

    const approved = await ws.ok<WorkspaceRequest>("workspace.request.decide", { id: asked.id, decision: "approve" }, alice);
    assert.equal(approved.state, "approved");

    // Bob reads personalDoc ONLY; CANNOT open/list Alice's parent folder or sibling note!
    assert.match(await ws.ok<string>("drive.file.read", { id: personalDoc.id }, bob), /Private research findings/);
    assert.equal((await ws.capability("drive.file.read", { id: privateFolder.id }, bob)).status, 404);
    assert.equal((await ws.call("GET", `/workspace-api/files/${privateFolder.id}`, undefined, bob)).status, 404);
    assert.deepEqual(await ws.ok("drive.file.list", { folder: privateFolder.id }, bob), []);
    assert.equal((await ws.capability("drive.file.read", { id: siblingNote.id }, bob)).status, 404);

    // Personal folder approval (N=1) routes strictly to Alice and opens folder + contents once approved.
    const sharedFolder = await ws.ok<{ id: string }>("drive.folder.create", { name: "Shared Project Folder" }, alice);
    const folderDoc = await ws.ok<{ id: string }>("office.document.create", {
      kind: "doc", name: "Folder Doc", folder: sharedFolder.id, text: "Inside personal folder",
    }, alice);
    const folderReq = await ws.tool<WorkspaceRequest>("drive_access_request", { id: sharedFolder.id, role: "viewer" }, bob);
    assert.equal(folderReq.error, false, String(folderReq.body));
    assert.deepEqual(folderReq.body.deciders, [{ kind: "person", id: "alice" }]);
    await ws.ok("workspace.request.decide", { id: folderReq.body.id, decision: "approve" }, alice);
    assert.match(await ws.ok<string>("drive.file.read", { id: folderDoc.id }, bob), /Inside personal folder/);
  });

  test(`${engine}: 4. cross-organization access request (Org B -> Org A) enforces guests, cross-org policy, labels, trusted domains, N-quorum, and scoped guest admission`, { timeout: 120_000 }, async (context) => {
    if (engine === "postgres" && !sharedPostgres) { context.skip("postgres unavailable"); return; }
    const ws = await workspace(context, engine);
    const orgAAdmin = await ws.bootstrapAdmin();
    await ws.organization("org-b", "Partner Organization");

    const orgADriveMgr = await ws.memberWithEmail("orga-mgr", "OrgA Manager", "mgr@orga.example", "member", "default");
    const orgAApprover1 = await ws.memberWithEmail("orga-app1", "OrgA Approver 1", "app1@orga.example", "member", "default");
    const orgAApprover2 = await ws.memberWithEmail("orga-app2", "OrgA Approver 2", "app2@orga.example", "member", "default");
    const partnerUser = await ws.memberWithEmail("orgb-partner", "Partner Alice", "alice@partner.example", "member", "org-b");
    const untrustedUser = await ws.memberWithEmail("orgb-untrusted", "Untrusted Bob", "bob@untrusted.example", "member", "org-b");

    // Configure Org A trusted partner domains allowlist: allow partner.example, reject untrusted.example.
    await ws.setOrgSetting(trustedDomainSettingKeys.only, true, orgAAdmin);
    await ws.ok(trustedDomainCapabilities.add.id, { domain: "partner.example", note: "Approved partner" }, orgAAdmin);

    // Create Org A Shared Drive + an org-wide defaultAudience Shared Drive to verify guests never see org-wide drives.
    const orgADrive = await ws.ok<TeamDrive>(teamDriveOperations.create.id, { name: "OrgA Partner Exchange" }, orgADriveMgr);
    const orgAInternal = await ws.ok<TeamDrive>(teamDriveOperations.create.id, { name: "OrgA All Hands" }, orgADriveMgr);
    await ws.ok(teamDriveGovernanceOperations.update.id, {
      id: orgAInternal.id,
      governance: { defaultAudience: "members", defaultAudienceRole: "viewer" },
      expectedVersion: orgAInternal.settingsVersion,
    }, orgADriveMgr);

    const partnerDoc = await ws.ok<{ id: string }>("office.document.create", {
      kind: "doc", name: "Partner Spec", folder: orgADrive.id, text: "Joint API Specification v1",
    }, orgADriveMgr);
    const hiddenSibling = await ws.ok<{ id: string }>("office.document.create", {
      kind: "doc", name: "Internal Margin", folder: orgADrive.id, text: "OrgA Internal Margin",
    }, orgADriveMgr);
    const restrictedDoc = await ws.ok<{ id: string }>("office.document.create", {
      kind: "doc", name: "Top Secret", folder: orgADrive.id, text: "Never leave OrgA",
    }, orgADriveMgr);

    // Attach noExternalSharing sensitivity label to restrictedDoc.
    const noExtLabel = await ws.ok<LabelDefinition>("drive.label.definition.create", {
      name: "Internal Only",
      description: "Prohibits external sharing",
      rules: { noExternalSharing: true },
    }, orgAAdmin);
    await ws.ok("drive.file.label.set", { id: restrictedDoc.id, labelId: noExtLabel.id }, orgADriveMgr);

    // 4a. Refused when allowGuests: false and allowCrossOrganizationRequests: false.
    assert.equal(
      (await ws.capability("drive.access.request", { id: partnerDoc.id, role: "viewer", targetWorkspace: "default" }, partnerUser)).status,
      404,
    );

    // 4b. Still refused when allowGuests: true but allowCrossOrganizationRequests: false.
    const withGuests = await ws.ok<TeamDrive>(teamDriveOperations.update.id, {
      id: orgADrive.id,
      settings: { allowGuests: true },
      expectedVersion: orgADrive.settingsVersion,
    }, orgADriveMgr);
    assert.equal(
      (await ws.capability("drive.access.request", { id: partnerDoc.id, role: "viewer", targetWorkspace: "default" }, partnerUser)).status,
      404,
    );

    // 4c. Enable allowCrossOrganizationRequests: true with N=2 designated approvers in Org A, then test allowGuests: false refusal.
    const withCrossOrg = await ws.ok<TeamDrive>(teamDriveGovernanceOperations.update.id, {
      id: orgADrive.id,
      governance: {
        accessApproval: {
          approverSource: "designated",
          requiredApprovals: 2,
          approverUserIds: ["orga-app1", "orga-app2"],
          allowCrossOrganizationRequests: true,
        },
      },
      expectedVersion: withGuests.settingsVersion,
    }, orgADriveMgr);
    const guestsOffAgain = await ws.ok<TeamDrive>(teamDriveOperations.update.id, {
      id: orgADrive.id,
      settings: { allowGuests: false },
      expectedVersion: withCrossOrg.settingsVersion,
    }, orgADriveMgr);
    assert.equal(
      (await ws.capability("drive.access.request", { id: partnerDoc.id, role: "viewer", targetWorkspace: "default" }, partnerUser)).status,
      404,
    );

    // Re-enable allowGuests: true.
    await ws.ok<TeamDrive>(teamDriveOperations.update.id, {
      id: orgADrive.id,
      settings: { allowGuests: true },
      expectedVersion: guestsOffAgain.settingsVersion,
    }, orgADriveMgr);

    // 4d. Sensitivity label noExternalSharing refuses cross-org request even for trusted partner!
    const labelRefused = await ws.capability("drive.access.request", {
      id: restrictedDoc.id,
      role: "viewer",
      targetWorkspace: "default",
    }, partnerUser);
    assert.deepEqual([labelRefused.status, labelRefused.body.code], [403, "forbidden"]);

    // 4e. Untrusted domain user is refused!
    const domainRefused = await ws.capability("drive.access.request", {
      id: partnerDoc.id,
      role: "viewer",
      targetWorkspace: "default",
    }, untrustedUser);
    assert.deepEqual([domainRefused.status, domainRefused.body.code], [403, "forbidden"]);

    // 4f. Trusted partner in Org B requests single doc in Org A over MCP -> requires N=2 approvers in Org A!
    const crossAsked = await ws.tool<WorkspaceRequest>("drive_access_request", {
      id: partnerDoc.id,
      role: "viewer",
      targetWorkspace: "default",
      message: "Reviewing joint spec from Org B",
    }, partnerUser);
    assert.equal(crossAsked.error, false, String(crossAsked.body));
    assert.equal(crossAsked.body.workspace, "default");
    assert.equal(crossAsked.body.state, "waiting");
    assert.equal(crossAsked.body.requiredApprovals, 2);

    // After 1st approval, partnerUser is NOT yet admitted to Org A.
    await ws.ok("workspace.request.get", { id: crossAsked.body.id }, orgAApprover1);
    const firstVote = await ws.ok<WorkspaceRequest>("workspace.request.decide", { id: crossAsked.body.id, decision: "approve" }, orgAApprover1);
    assert.equal(firstVote.state, "waiting");
    assert.equal(await ws.database.organization.member("default", "orgb-partner"), undefined);

    // After 2nd approval, partnerUser is admitted as scoped "guest" in Org A and granted ONLY partnerDoc!
    await ws.ok("workspace.request.get", { id: crossAsked.body.id }, orgAApprover2);
    const secondVote = await ws.ok<WorkspaceRequest>("workspace.request.decide", { id: crossAsked.body.id, decision: "approve" }, orgAApprover2);
    assert.equal(secondVote.state, "approved");

    const membership = await ws.database.organization.member("default", "orgb-partner");
    assert.equal(membership?.role, "guest");
    assert.equal(membership?.state, "active");

    // Switch partnerUser session to Org A ("default"): CAN read partnerDoc, CANNOT see sibling or ANY Org A Shared Drive!
    const switched = await ws.call("PUT", "/workspace-api/session/workspace", { workspace: "default" }, partnerUser);
    assert.equal(switched.status, 200, JSON.stringify(switched.body));
    assert.match(await ws.ok<string>("drive.file.read", { id: partnerDoc.id }, partnerUser), /Joint API Specification v1/);
    assert.equal((await ws.capability("drive.file.read", { id: hiddenSibling.id }, partnerUser)).status, 404);
    assert.equal((await ws.capability(teamDriveOperations.get.id, { id: orgADrive.id }, partnerUser)).status, 404);
    assert.deepEqual(await ws.ok<TeamDrive[]>(teamDriveOperations.list.id, {}, partnerUser), []);
  });

  test(`${engine}: 5. generic controlled publishing (drive.publish.*, N=2 quorum, label, auto-lock, unlock permissions, event) over HTTP and MCP`, { timeout: 120_000 }, async (context) => {
    if (engine === "postgres" && !sharedPostgres) { context.skip("postgres unavailable"); return; }
    const ws = await workspace(context, engine);
    const admin = await ws.bootstrapAdmin();
    await ws.openAdministration(admin);

    const driveMgr = await ws.person("drive-mgr", "member");
    const drafter = await ws.person("drafter", "member");
    const reader = await ws.person("reader", "member");
    const pubRev1 = await ws.person("pub-rev1", "member");
    const pubRev2 = await ws.person("pub-rev2", "member");

    // Create classification label & governed Organization Shared Drive.
    const officialLabel = await ws.ok<LabelDefinition>("drive.label.definition.create", {
      name: "Official Template",
      description: "Approved company template",
      color: "blue",
    }, admin);
    const templatesDrive = await ws.ok<TeamDrive>(teamDriveOperations.create.id, { name: "Official Templates" }, driveMgr);

    await ws.ok<TeamDrive>(teamDriveGovernanceOperations.update.id, {
      id: templatesDrive.id,
      governance: {
        defaultAudience: "members",
        defaultAudienceRole: "viewer",
        publishApproval: {
          enabled: true,
          approverSource: "designated",
          requiredApprovals: 2,
          approverUserIds: ["pub-rev1", "pub-rev2"],
          defaultLabelId: officialLabel.id,
          lockOnPublish: true,
        },
      },
      expectedVersion: templatesDrive.settingsVersion,
    }, driveMgr);

    // Self-approval guard: eligible reviewer submitting their own draft cannot approve it.
    const revOwnDraft = await ws.ok<{ id: string }>("office.document.create", {
      kind: "doc", name: "Self Draft Policy", text: "Cannot self approve",
    }, pubRev1);
    const selfSub = await ws.ok<DrivePublishSubmission>(drivePublishOperations.request.id, {
      sourceFileId: revOwnDraft.id,
      targetDriveId: templatesDrive.id,
    }, pubRev1);
    const selfApproveRefused = await ws.capability("workspace.request.decide", {
      id: selfSub.requestId,
      decision: "approve",
    }, pubRev1);
    assert.deepEqual([selfApproveRefused.status, selfApproveRefused.body.code], [403, "forbidden"]);
    await ws.ok("workspace.request.cancel", { id: selfSub.requestId }, pubRev1);

    // Regular member drafts "FY27 Budget Template" in My Drive and submits via MCP drive_publish_request!
    const draft = await ws.ok<{ id: string }>("office.document.create", {
      kind: "doc",
      name: "FY27 Budget Template",
      text: "FY27 Department Budget Guidelines",
    }, drafter);

    const submittedMcp = await ws.tool<DrivePublishSubmission>("drive_publish_request", {
      sourceFileId: draft.id,
      targetDriveId: templatesDrive.id,
      note: "Ready for company-wide release",
    }, drafter);
    assert.equal(submittedMcp.error, false, String(submittedMcp.body));
    const sub = submittedMcp.body;
    assert.equal(sub.status, "waiting");
    assert.equal(sub.requiredApprovals, 2);
    assert.equal(sub.approvedCount, 0);
    assert.equal(sub.labelId, officialLabel.id);
    assert.equal(sub.publishedFileId, null);

    // Verify drive.publish.list & drive.publish.get over HTTP and MCP.
    const listHttp = await ws.ok<{ submissions: DrivePublishSubmission[] }>(drivePublishOperations.list.id, {
      targetDriveId: templatesDrive.id,
      status: "waiting",
    }, drafter);
    assert.equal(listHttp.submissions.length, 1);
    assert.equal(listHttp.submissions[0].id, sub.id);

    const listMcp = await ws.tool<{ submissions: DrivePublishSubmission[] }>("drive_publish_list", {
      targetDriveId: templatesDrive.id,
      status: "waiting",
    }, pubRev1);
    assert.equal(listMcp.error, false, String(listMcp.body));
    assert.equal(listMcp.body.submissions[0].id, sub.id);

    // Reviewer 1 approves -> still waiting (1/2), nothing published yet.
    await ws.ok("workspace.request.get", { id: sub.requestId }, pubRev1);
    const vote1 = await ws.ok<WorkspaceRequest>("workspace.request.decide", { id: sub.requestId, decision: "approve" }, pubRev1);
    assert.equal(vote1.state, "waiting");
    assert.equal(vote1.approvals?.length, 1);

    const midSub = await ws.tool<DrivePublishSubmission>("drive_publish_get", { id: sub.id }, drafter);
    assert.equal(midSub.error, false, String(midSub.body));
    assert.equal(midSub.body.status, "waiting");
    assert.equal(midSub.body.approvedCount, 1);
    assert.equal(midSub.body.publishedFileId, null);
    assert.deepEqual(await ws.ok("drive.file.list", { folder: templatesDrive.id }, driveMgr), []);

    // Reviewer 2 approves -> reaches 2/2 -> atomically publishes org-owned copy, attaches label, locks read-only, emits event!
    await ws.ok("workspace.request.get", { id: sub.requestId }, pubRev2);
    const vote2 = await ws.ok<WorkspaceRequest>("workspace.request.decide", { id: sub.requestId, decision: "approve" }, pubRev2);
    assert.equal(vote2.state, "approved");

    const doneSub = await ws.ok<DrivePublishSubmission>(drivePublishOperations.get.id, { id: sub.id }, drafter);
    assert.equal(doneSub.status, "approved");
    assert.equal(doneSub.approvedCount, 2);
    assert.ok(doneSub.publishedFileId, "published file id recorded");
    const pubId = doneSub.publishedFileId!;

    // Verify drive.publish.completed event was emitted!
    const events = await ws.ok<{ type: string; data: { id: string; publishedFileId: string; targetDriveId: string } }[]>(
      "admin.event.list",
      { type: teamDriveGovernanceEvents.publishCompleted.type, limit: 20 },
      admin,
    );
    assert.ok(
      events.some((evt) => evt.data.id === sub.id && evt.data.publishedFileId === pubId && evt.data.targetDriveId === templatesDrive.id),
      "drive.publish.completed event emitted",
    );

    // Verify published file sits inside templatesDrive, carries classification label, and is locked read-only!
    const driveFiles = await ws.ok<{
      id: string;
      name: string;
      mine: boolean;
      role: string;
      labels?: FileLabelSummary[];
      lock?: { locked: boolean; lockReason?: string; note?: string };
    }[]>("drive.file.list", { folder: templatesDrive.id }, reader);
    const publishedEntry = driveFiles.find((file) => file.id === pubId);
    assert.ok(publishedEntry, "published file listed in shared drive");
    assert.equal(publishedEntry.name, "FY27 Budget Template");
    assert.equal(publishedEntry.mine, false);
    assert.equal(publishedEntry.lock?.locked, true);
    assert.equal(publishedEntry.lock?.lockReason, "approved");

    const attachedLabels = await ws.ok<FileLabelSummary[]>("drive.file.label.list", { id: pubId }, reader);
    assert.deepEqual(attachedLabels.map((l) => l.labelId), [officialLabel.id]);

    // Regular members (including original drafter!) read cleanly and CANNOT edit or unlock!
    for (const [label, who] of [["drafter", drafter], ["reader", reader]] as const) {
      const content = await ws.ok<string>("drive.file.read", { id: pubId }, who);
      assert.match(content, /FY27 Department Budget Guidelines/, `${label} reads published copy`);
      assert.equal((await ws.capability("drive.file.update", { id: pubId, name: "Tampered" }, who)).status, 403, `${label} cannot edit`);
      assert.equal((await ws.capability("drive.file.unlock", { id: pubId, reason: "Unauthorized" }, who)).status, 403, `${label} cannot unlock`);
    }

    // Drive manager cannot edit while locked (409 conflict), CAN unlock (over MCP!), and CAN edit afterwards!
    assert.equal((await ws.capability("drive.file.update", { id: pubId, name: "Locked Rename" }, driveMgr)).status, 409);
    const unlockedMcp = await ws.tool<{ locked: boolean }>("drive_file_unlock", {
      id: pubId,
      reason: "Preparing FY28 revision",
    }, driveMgr);
    assert.equal(unlockedMcp.error, false, String(unlockedMcp.body));
    assert.equal(unlockedMcp.body.locked, false);

    const renamed = await ws.ok<{ name: string }>("drive.file.update", { id: pubId, name: "FY27 Budget Template (Rev 2)" }, driveMgr);
    assert.equal(renamed.name, "FY27 Budget Template (Rev 2)");
  });

  test(`${engine}: 6. personal bio stays editable when memberCanEditName is locked, and DirectoryCard returns bio, organizationName, and picture over HTTP and MCP`, { timeout: 120_000 }, async (context) => {
    if (engine === "postgres" && !sharedPostgres) { context.skip("postgres unavailable"); return; }
    const ws = await workspace(context, engine);
    const admin = await ws.bootstrapAdmin();
    const bob = await ws.memberWithEmail("bob", "Bob Lin", "bob@example.com", "member");
    const carol = await ws.memberWithEmail("carol", "Carol Wu", "carol@example.com", "member");

    // Upload raster avatar for Bob.
    const avatar = await ws.ok<AvatarView>("identity.account.avatar.set", {
      mediaType: "image/png",
      dataBase64: VALID_PNG.toString("base64"),
    }, bob);
    assert.ok(avatar.picture?.startsWith("/workspace-api/identity/avatar/bob"));

    // Admin locks identity.memberCanEditName = false.
    await ws.setOrgSetting(accountProfileSettings.memberCanEditName, false, admin);

    // Changing name is refused over HTTP and MCP.
    const refusedNameHttp = await ws.capability("identity.account.profile.update", { name: "Blocked Name" }, bob);
    assert.deepEqual([refusedNameHttp.status, refusedNameHttp.body.code], [403, "forbidden"]);
    const refusedNameMcp = await ws.tool("identity_account_profile_update", { name: "Blocked Name" }, bob);
    assert.equal(refusedNameMcp.error, true);

    // Updating bio STILL succeeds over HTTP and MCP!
    const bioHttp = await ws.ok<ProfileView>("identity.account.profile.update", {
      bio: "Staff FP&A Analyst · UTC+8",
    }, bob);
    assert.equal(bioHttp.name, "Bob Lin");
    assert.equal(bioHttp.bio, "Staff FP&A Analyst · UTC+8");

    const bioMcp = await ws.tool<ProfileView>("identity_account_profile_update", {
      bio: "Principal Finance Systems Lead · Mon–Fri",
    }, bob);
    assert.equal(bioMcp.error, false, String(bioMcp.body));
    assert.equal(bioMcp.body.name, "Bob Lin");
    assert.equal(bioMcp.body.bio, "Principal Finance Systems Lead · Mon–Fri");

    // Self-profile route reflects locked name edit + saved bio + picture.
    const selfProfile = await ws.call("GET", "/workspace-api/identity/profile", undefined, bob);
    assert.equal(selfProfile.status, 200);
    assert.equal(selfProfile.body.canEditName, false);
    assert.equal(selfProfile.body.bio, "Principal Finance Systems Lead · Mon–Fri");
    assert.equal(selfProfile.body.picture, avatar.picture);

    // organization.people.get returns bio, organizationName, and picture over HTTP and MCP (for colleagues too).
    const cardHttp = await ws.ok<{ people: DirectoryCard[] }>("organization.people.get", { ids: ["bob"] }, carol);
    assert.equal(cardHttp.people.length, 1);
    assert.equal(cardHttp.people[0].name, "Bob Lin");
    assert.equal(cardHttp.people[0].bio, "Principal Finance Systems Lead · Mon–Fri");
    assert.equal(cardHttp.people[0].organizationName, "Analytical Engines");
    assert.equal(cardHttp.people[0].picture, avatar.picture);

    const cardMcp = await ws.tool<{ people: DirectoryCard[] }>("organization_people_get", { ids: ["bob"] }, carol);
    assert.equal(cardMcp.error, false, String(cardMcp.body));
    assert.deepEqual(cardMcp.body, cardHttp);
  });
}
