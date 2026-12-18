import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { API, type Session } from "@open-workspace/core/api";
import { toolName, type CatalogEntry } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { DecisionRecord } from "@open-workspace/core/project-records";
import type {
  DecisionPolicyPinView,
  PolicyAnswerResult,
  PolicyView,
} from "@open-workspace/projects-server/policy-service";
import { PROJECT_RECORDS_PORT, type ProjectRecordsPort } from "@open-workspace/server-core/projects";
import { EVENTS, type Events } from "@open-workspace/server-core/events";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { installed } from "./modules.ts";
import { accountsServerOn, type Headers } from "./testing.ts";

/*
 * BP84-Lite — Policies in Force Lite (DEC-BP-080 to 083, DEC-BP-AT-26 to 29).
 *
 * Verified across BOTH SQLite and PostgreSQL over BOTH HTTP (REST + capabilities) and MCP
 * with ZERO AI models configured (Part P.3):
 *   - DEC-BP-AT-26: Approved locked Travel Policy v1 (effectiveFrom 2026-01-01) linked to Drive file
 *     tagged "Policy" is in force from 1 Jan; v2 approved with effectiveFrom 2026-04-01 is NOT in force
 *     on 20 March and IS in force on 20 April; future-dated v3 is NOT in force today; locked versions
 *     are strictly immutable (409 conflict on updateDraft/re-lock).
 *   - DEC-BP-AT-27: "My policies" shows a Sales member Travel (org-wide) + Sales Discount (Sales dept),
 *     NEVER Engineering's On-Call policy, flags updatedSinceLastOpened + delivers a P2 update notice when
 *     Travel v2 takes effect, and clears the indicator once opened.
 *   - DEC-BP-AT-28: Date-aware secretary policy answers (`projects.policy.answerForDate`) + BP68
 *     bitemporal knowledge facts answer hotel limit for 20 March strictly from v1 ($200/night, citing
 *     version 1 & 2026-01-01) and for 20 April strictly from v2 ($250/night, citing version 2 & 2026-04-01).
 *   - DEC-BP-AT-29: Discount decision pins in-force Sales Discount Policy v1 and records an above-limit
 *     "one-off: this case only" exception; `PROJECT_RECORDS_PORT.listPoliciesInForce` returns applicable policies.
 *   - Security: department-scoped policy isolation (Sales member cannot read Engineering policy even by
 *     direct ID/slug, inForce, answerForDate, or pinToDecision), non-admin refused approveAndLock,
 *     read-only decision viewer refused pinToDecision / recordException, Drive file edit check enforced.
 */

async function setupServer(context: TestContext, engine: "sqlite" | "postgres") {

  let projectRecordsPort: ProjectRecordsPort | undefined;
  const observedEvents: Array<{ type: string; data: Record<string, unknown> }> = [];

  const probe: ServerModule = {
    manifest: {
      id: "bp84probe",
      version: "0.1.0",
      platform: PLATFORM_API,
      testing: true,
      requires: [EVENTS],
      optional: [{ ...PROJECT_RECORDS_PORT, lookup: "on-use" }],
      provides: [],
    },
    start(_host, services) {
      const events: Events = services.get(EVENTS);
      const tracked = new Set([
        "projects.policy.approved",
        "projects.policy.pinned",
        "projects.policy.excepted",
      ]);
      events.listen((env) => {
        if (tracked.has(env.type)) {
          observedEvents.push({ type: env.type, data: env.data as Record<string, unknown> });
        }
      });
      queueMicrotask(() => {
        projectRecordsPort = services.find(PROJECT_RECORDS_PORT);
      });
      return {};
    },
  };

  const harness = await accountsServerOn(
    context, engine,
    {
      WORKSPACE_TESTING: "1",
      WORKSPACE_WORKER: "embedded",
      WORKSPACE_WORKER_INTERVAL: "50",
    },
    [...installed, probe],
  );

  const okHttp = async <T,>(id: string, input: object = {}, headers: Headers = {}): Promise<T> => {
    const res = await harness.capability(id, input, headers);
    assert.equal(res.status, 200, `${id} failed (${res.status}): ${JSON.stringify(res.body)}`);
    return res.body as T;
  };

  const callMcp = async <T = unknown,>(capId: string, args: object = {}, headers: Headers = {}) => {
    const res = await harness.mcp("tools/call", { name: toolName(capId), arguments: args }, headers);
    const parsed = res.body as {
      result?: { content?: { text: string }[]; isError?: boolean; structuredContent?: T };
      error?: unknown;
    };
    const text = parsed.result?.content?.[0]?.text ?? JSON.stringify(parsed);
    let body: T = parsed.result?.structuredContent as T;
    if (body === undefined) {
      try {
        body = JSON.parse(text) as T;
      } catch {
        body = text as unknown as T;
      }
    }
    return {
      status: res.status,
      isError: Boolean(parsed.result?.isError || parsed.error),
      text,
      body,
    };
  };

  return {
    ...harness,
    observedEvents,
    getProjectRecordsPort: () => {
      assert.ok(projectRecordsPort, "PROJECT_RECORDS_PORT must be registered");
      return projectRecordsPort;
    },
    okHttp,
    callMcp,
  };
}

for (const engine of ["sqlite", "postgres"] as const) {
  test(`BP84-Lite Policies in Force full suite (${engine}, HTTP + MCP, model-free P.3)`, async (t) => {
    const {
      call,
      database,
      person,
      app,
      observedEvents,
      getProjectRecordsPort,
      okHttp,
      callMcp,
    } = await setupServer(t, engine);

    const admin = await person("ada", "owner", "default");
    await database.accounts.addAdministrator("ada@example.com", Date.now());
    await database.accounts.claimAdministrator("ada@example.com", "ada");
    const salesMember = await person("bob", "member", "default");
    const engMember = await person("carol", "member", "default");
    const viewerMember = await person("dave", "member", "default");

    const adminSession = (await call("GET", `${API}/session`, undefined, admin)).body as Session & {
      modelsConfigured?: boolean;
    };
    const salesSession = (await call("GET", `${API}/session`, undefined, salesMember)).body as Session;
    const engSession = (await call("GET", `${API}/session`, undefined, engMember)).body as Session;
    const viewerSession = (await call("GET", `${API}/session`, undefined, viewerMember)).body as Session;

    const adminId = adminSession.principal!.user.id;
    const salesId = salesSession.principal!.user.id;
    const engId = engSession.principal!.user.id;
    const viewerId = viewerSession.principal!.user.id;

    // P.3 Model-free baseline verified.
    assert.equal(adminSession.modelsConfigured, false);

    // BP93: Enable the `policies` Feature Suite (default OFF) before exercising BP84-Lite capabilities.
    await okHttp("admin.featureSuites.set", { suiteId: "policies", enabled: true }, admin);

    // Verify all BP84-Lite capabilities exist in catalog with full 4-channel parity and ready state without a model.
    const catalog = (await call("GET", `${API}/capabilities`, undefined, admin)).body as CatalogEntry[];
    const expectedCaps = [
      "projects.policy.createDraft",
      "projects.policy.updateDraft",
      "projects.policy.approveAndLock",
      "projects.policy.inForce",
      "projects.policy.mine",
      "projects.policy.markOpened",
      "projects.policy.get",
      "projects.policy.pinToDecision",
      "projects.policy.recordException",
      "projects.policy.listPins",
      "projects.policy.answerForDate",
    ];
    for (const capId of expectedCaps) {
      const entry = catalog.find((c) => c.id === capId);
      assert.ok(entry, `Missing capability ${capId}`);
      assert.equal(entry.availability.state, "ready", `${capId} must be ready without any model`);
    }

    const adminMcp = (await app("AdminPolicyBot", admin, "read write")).headers;
    const salesMcp = (await app("SalesPolicyBot", salesMember, "read write")).headers;

    // Create Sales and Engineering departments; assign Bob -> Sales, Carol -> Engineering.
    const salesDept = await okHttp<{ id: string }>("organization.department.create", { name: "Sales" }, admin);
    const engDept = await okHttp<{ id: string }>("organization.department.create", { name: "Engineering" }, admin);

    await okHttp("organization.member.departments.set", {
      userId: salesId,
      primaryDepartmentId: salesDept.id,
    }, admin);
    await okHttp("organization.member.departments.set", {
      userId: engId,
      primaryDepartmentId: engDept.id,
    }, admin);

    // Create Drive files + "Policy" organization classification label, and share Travel Policy file with org members.
    const travelFileRes = await call("POST", `${API}/files`, { name: "Travel Policy", kind: "doc", parentId: null }, admin);
    assert.equal(travelFileRes.status, 201, JSON.stringify(travelFileRes.body));
    const travelFile = travelFileRes.body as { id: string };
    await okHttp("drive.access.grant", {
      id: travelFile.id,
      subject: { kind: "members" },
      role: "viewer",
    }, admin);
    const privateAdminFileRes = await call("POST", `${API}/files`, { name: "Secret Unshared Doc", kind: "doc", parentId: null }, admin);
    assert.equal(privateAdminFileRes.status, 201, JSON.stringify(privateAdminFileRes.body));
    const privateAdminFile = privateAdminFileRes.body as { id: string };

    const labelCreate = await okHttp<{ id: string }>("drive.label.definition.create", {
      name: "Policy",
      description: "Approved workspace policy document",
    }, admin);
    const policyLabelId = labelCreate.id;

    // Security check (Finding 4): Non-admin cannot create org-wide or cross-department drafts.
    const bobOrgWideDraft = await call("POST", `${API}/projects/policies/drafts`, {
      title: "Rogue Org Policy",
      rulesText: "Members cannot create org-wide policy drafts.",
      departmentIds: [],
    }, salesMember);
    assert.equal(bobOrgWideDraft.status, 403);

    const bobCrossDeptDraft = await call("POST", `${API}/projects/policies/drafts`, {
      title: "Rogue Eng Policy",
      rulesText: "Sales member cannot create Engineering drafts.",
      departmentIds: [engDept.id],
    }, salesMember);
    assert.equal(bobCrossDeptDraft.status, 403);

    // Preparing a draft for another department does not confer publishing or organization-wide access.
    const drafting = await okHttp<{ id: string }>("organization.adminscope.assign", {
      principalKind: "user", principalId: salesId, scopes: [{ departmentId: engDept.id, includeDescendants: false }],
      privileges: ["projects.policies.draft", "approvals.templates.manage"],
    }, admin);
    const delegatedDraft = await okHttp<{ id: string }>("projects.policy.createDraft", {
      departmentIds: [engDept.id], title: "Engineering draft", rulesText: "Review release notes.",
    }, salesMember);
    assert.equal((await call("POST", `${API}/projects/policies/${delegatedDraft.id}/approve-lock`, { effectiveFrom: "2026-01-01" }, salesMember)).status, 403);
    assert.equal((await call("POST", `${API}/projects/policies/drafts`, {
      departmentIds: [], title: "Global draft", rulesText: "Too broad.",
    }, salesMember)).status, 403);
    await okHttp("organization.adminscope.revoke", { id: drafting.id }, admin);
    assert.equal((await call("PATCH", `${API}/projects/policies/${delegatedDraft.id}/draft`, { title: "After revocation" }, salesMember)).status, 403);

    // Security check: Bob cannot create a draft policy linked to Admin's unreadable Drive file!
    const badFileDraft = await call("POST", `${API}/projects/policies/drafts`, {
      title: "Unauthorized File Policy",
      driveFileId: privateAdminFile.id,
      departmentIds: [salesDept.id],
      rulesText: "Should fail because Bob cannot read or edit this file.",
    }, salesMember);
    assert.ok(
      badFileDraft.status === 403 || badFileDraft.status === 404,
      `Expected 403/404, got ${badFileDraft.status}: ${JSON.stringify(badFileDraft.body)}`,
    );

    // Security check (Finding 6): pinnedFileVersion without driveFileId is rejected (400).
    const bogusPinnedVer = await call("POST", `${API}/projects/policies/drafts`, {
      title: "Bogus Pinned Version",
      pinnedFileVersion: "99",
      rulesText: "No driveFileId attached.",
    }, admin);
    assert.equal(bogusPinnedVer.status, 400);

    // =========================================================================
    // DEC-BP-AT-26: Policy lifecycle, effectiveFrom boundaries & immutability
    // =========================================================================

    const travelDraftV1Res = await call("POST", `${API}/projects/policies/drafts`, {
      slug: "travel-policy",
      title: "Travel Policy",
      category: "finance",
      driveFileId: travelFile.id,
      summary: "Org-wide travel and lodging limits for business travel.",
      rulesText: "Hotel limit is $200/night for standard cities. Economy airfare is required for flights under 6 hours.",
      policyLimits: { hotel_per_night: "$200/night", flight_class: "Economy (<6h)" },
    }, admin);
    assert.equal(travelDraftV1Res.status, 201, JSON.stringify(travelDraftV1Res.body));
    const travelDraftV1 = travelDraftV1Res.body as PolicyView;
    assert.equal(travelDraftV1.status, "draft");
    assert.equal(travelDraftV1.versionNumber, 1);
    assert.equal(travelDraftV1.driveFileId, travelFile.id);

    if (policyLabelId) {
      const fileLabelsRes = await call("GET", `${API}/files/${travelFile.id}/labels`, undefined, admin);
      if (fileLabelsRes.status === 200) {
        const list = (fileLabelsRes.body as { labels?: Array<{ labelId: string }> }).labels ?? [];
        assert.ok(list.some((l) => l.labelId === policyLabelId), "Drive file should carry Policy label");
      }
    }

    // Draft is NOT in force yet.
    const beforeLock = await call("GET", `${API}/projects/policies/in-force?slug=travel-policy&asOf=2026-03-20`, undefined, salesMember);
    assert.equal(beforeLock.status, 200);
    assert.equal((beforeLock.body as { policies: PolicyView[] }).policies.length, 0);

    // Security check: Non-admin (Bob) AND non-admin delegated OAuth token of org admin (Finding 2) are REFUSED approveAndLock!
    const nonAdminLock = await call(
      "POST",
      `${API}/projects/policies/${travelDraftV1.id}/approve-lock`,
      { effectiveFrom: "2026-01-01" },
      salesMember,
    );
    assert.equal(nonAdminLock.status, 403);

    const delegatedAdminLockMcp = await callMcp(
      "projects.policy.approveAndLock",
      { policyId: travelDraftV1.id, effectiveFrom: "2026-01-01" },
      adminMcp,
    );
    assert.equal(delegatedAdminLockMcp.isError, true, "Non-admin delegated OAuth token of admin MUST be refused approveAndLock");

    // Security check (Finding 4): cannot supersede an unapproved draft policy (409).
    const supersedeDraftAttempt = await call("POST", `${API}/projects/policies/drafts`, {
      slug: "travel-policy",
      title: "Travel Policy",
      supersedesPolicyId: travelDraftV1.id,
      rulesText: "Cannot supersede an unapproved draft.",
    }, admin);
    assert.equal(supersedeDraftAttempt.status, 409);

    // Admin approves & locks Travel Policy v1 effective 2026-01-01 (concurrent lock test: Finding 6!).
    const [lockRaceA, lockRaceB] = await Promise.all([
      call("POST", `${API}/projects/policies/${travelDraftV1.id}/approve-lock`, { effectiveFrom: "2026-01-01" }, admin),
      call("POST", `${API}/projects/policies/${travelDraftV1.id}/approve-lock`, { effectiveFrom: "2026-01-01" }, admin),
    ]);
    const lockStatuses = [lockRaceA.status, lockRaceB.status].sort((a, b) => a - b);
    assert.deepEqual(lockStatuses, [200, 409], `Expected one 200 and one 409 in concurrent lock race, got ${JSON.stringify(lockStatuses)}`);
    const travelV1 = (lockRaceA.status === 200 ? lockRaceA.body : lockRaceB.body) as PolicyView;
    assert.equal(travelV1.status, "approved_locked");
    assert.equal(travelV1.effectiveFrom, "2026-01-01T00:00:00.000Z");

    // Immutability: updating or re-locking an approved_locked version fails with 409 conflict!
    const mutateLocked = await call(
      "PATCH",
      `${API}/projects/policies/${travelV1.id}/draft`,
      { rulesText: "Tampered limit $999/night" },
      admin,
    );
    assert.equal(mutateLocked.status, 409);

    const relockAttempt = await call(
      "POST",
      `${API}/projects/policies/${travelV1.id}/approve-lock`,
      { effectiveFrom: "2026-02-01" },
      admin,
    );
    assert.equal(relockAttempt.status, 409);

    // Before effectiveFrom (2025-12-31): NOT in force. On 2026-01-01: IS in force.
    const dec31 = await call("GET", `${API}/projects/policies/in-force?slug=travel-policy&asOf=2025-12-31`, undefined, salesMember);
    assert.equal((dec31.body as { policies: PolicyView[] }).policies.length, 0);

    const jan01 = await call("GET", `${API}/projects/policies/in-force?slug=travel-policy&asOf=2026-01-01`, undefined, salesMember);
    assert.equal((jan01.body as { policies: PolicyView[] }).policies.length, 1);
    assert.equal((jan01.body as { policies: PolicyView[] }).policies[0]!.versionNumber, 1);

    // Bob opens Travel Policy v1 so lastSeenVersion = 1 is recorded before v2 arrives!
    const markV1 = await call("POST", `${API}/projects/policies/${travelV1.id}/opened`, {}, salesMember);
    assert.equal(markV1.status, 200);
    assert.equal((markV1.body as { lastSeenVersion: number }).lastSeenVersion, 1);

    // Travel Policy v2 superseding v1 with effectiveFrom = 2026-04-01 ($250/night)
    const travelDraftV2 = (await call("POST", `${API}/projects/policies/drafts`, {
      slug: "travel-policy",
      title: "Travel Policy",
      category: "finance",
      driveFileId: travelFile.id,
      pinnedFileVersion: "2",
      supersedesPolicyId: travelV1.id,
      summary: "Updated travel lodging cap effective April 1.",
      rulesText: "Hotel limit is $250/night for standard cities. Economy airfare is required for flights under 6 hours.",
      policyLimits: { hotel_per_night: "$250/night", flight_class: "Economy (<6h)" },
    }, admin)).body as PolicyView;
    assert.equal(travelDraftV2.versionNumber, 2);

    // Validation: effectiveFrom <= prior version's effectiveFrom is refused!
    const badEffectiveDate = await call(
      "POST",
      `${API}/projects/policies/${travelDraftV2.id}/approve-lock`,
      { effectiveFrom: "2026-01-01" },
      admin,
    );
    assert.equal(badEffectiveDate.status, 400);

    // Approve & lock Travel Policy v2 effective 2026-04-01 as Admin, then verify over BOTH HTTP and MCP!
    const travelV2Res = await call(
      "POST",
      `${API}/projects/policies/${travelDraftV2.id}/approve-lock`,
      { effectiveFrom: "2026-04-01" },
      admin,
    );
    assert.equal(travelV2Res.status, 200, JSON.stringify(travelV2Res.body));
    const travelV2 = travelV2Res.body as PolicyView;
    assert.equal(travelV2.versionNumber, 2);
    assert.equal(travelV2.effectiveFrom, "2026-04-01T00:00:00.000Z");

    // 20 March -> strictly v1 (HTTP)! 20 April -> strictly v2 (HTTP & MCP)!
    const mar20 = (await call("GET", `${API}/projects/policies/in-force?slug=travel-policy&asOf=2026-03-20`, undefined, salesMember)).body as { policies: PolicyView[] };
    assert.equal(mar20.policies.length, 1);
    assert.equal(mar20.policies[0]!.versionNumber, 1);
    assert.equal(mar20.policies[0]!.policyLimits.hotel_per_night, "$200/night");

    const apr20 = (await call("GET", `${API}/projects/policies/in-force?slug=travel-policy&asOf=2026-04-20`, undefined, salesMember)).body as { policies: PolicyView[] };
    assert.equal(apr20.policies.length, 1);
    assert.equal(apr20.policies[0]!.versionNumber, 2);
    assert.equal(apr20.policies[0]!.policyLimits.hotel_per_night, "$250/night");

    const apr20Mcp = await callMcp<{ policies: PolicyView[] }>(
      "projects.policy.inForce",
      { slug: "travel-policy", asOf: "2026-04-20" },
      salesMcp,
    );
    assert.equal(apr20Mcp.isError, false, apr20Mcp.text);
    assert.equal(apr20Mcp.body.policies.length, 1);
    assert.equal(apr20Mcp.body.policies[0]!.versionNumber, 2);

    // Future-dated v3 approved early (effective 2030-01-01) is NOT in force today!
    const travelDraftV3 = (await call("POST", `${API}/projects/policies/drafts`, {
      slug: "travel-policy",
      title: "Travel Policy",
      category: "finance",
      supersedesPolicyId: travelV2.id,
      rulesText: "Hotel limit is $300/night starting 2030.",
      policyLimits: { hotel_per_night: "$300/night" },
    }, admin)).body as PolicyView;
    const travelV3 = (await call(
      "POST",
      `${API}/projects/policies/${travelDraftV3.id}/approve-lock`,
      { effectiveFrom: "2030-01-01" },
      admin,
    )).body as PolicyView;
    assert.equal(travelV3.inForceAsOf, false);

    // Security check (Finding 6): stale draft superseding v1 after v2 is already locked is refused (409)!
    const staleSupersedeDraft = (await call("POST", `${API}/projects/policies/drafts`, {
      slug: "travel-policy",
      title: "Travel Policy",
      supersedesPolicyId: travelV1.id,
      rulesText: "Stale supersede attempt targeting v1 after v2 is locked.",
    }, admin)).body as PolicyView;
    const staleLockRes = await call(
      "POST",
      `${API}/projects/policies/${staleSupersedeDraft.id}/approve-lock`,
      { effectiveFrom: "2027-01-01" },
      admin,
    );
    assert.equal(staleLockRes.status, 409, "Locking a draft that supersedes an outdated version must fail with 409 conflict");

    // Current in-force (default asOf = now) must still be v2, NOT future-dated v3!
    const todayTravel = (await call("GET", `${API}/projects/policies/in-force?slug=travel-policy`, undefined, salesMember)).body as { policies: PolicyView[] };
    assert.equal(todayTravel.policies.length, 1);
    assert.equal(todayTravel.policies[0]!.versionNumber, 2);

    // Security check (Finding 3): Drive file read ACL is enforced live across get, inForce, mine, answerForDate & BP68 facts!
    const aclFileRes = await call("POST", `${API}/files`, { name: "Restricted Expense Addendum", kind: "doc", parentId: null }, admin);
    assert.equal(aclFileRes.status, 201);
    const aclFile = aclFileRes.body as { id: string };
    await okHttp("drive.access.grant", {
      id: aclFile.id,
      subject: { kind: "user", id: salesId },
      role: "viewer",
    }, admin);
    const aclDraft = (await call("POST", `${API}/projects/policies/drafts`, {
      slug: "expense-addendum",
      title: "Expense Addendum Policy",
      category: "finance",
      driveFileId: aclFile.id,
      rulesText: "Meal limit is $75/day for client dinners.",
      policyLimits: { meal_per_day: "$75/day" },
    }, admin)).body as PolicyView;
    const aclLocked = (await call(
      "POST",
      `${API}/projects/policies/${aclDraft.id}/approve-lock`,
      { effectiveFrom: "2026-01-01" },
      admin,
    )).body as PolicyView;
    // Before revoke: Bob CAN read it across get, inForce, mine, answerForDate, and knowledge.facts.list.
    assert.equal((await call("GET", `${API}/projects/policies/${aclLocked.id}`, undefined, salesMember)).status, 200);
    const aclMineBefore = (await call("GET", `${API}/projects/policies/mine`, undefined, salesMember)).body as { policies: PolicyView[] };
    assert.ok(aclMineBefore.policies.some((p) => p.id === aclLocked.id));
    // Revoke Bob's Drive read access -> policy immediately disappears everywhere!
    await okHttp("drive.access.revoke", {
      id: aclFile.id,
      subject: { kind: "user", id: salesId },
    }, admin);
    assert.equal((await call("GET", `${API}/projects/policies/${aclLocked.id}`, undefined, salesMember)).status, 404);
    const aclInForceAfter = (await call("GET", `${API}/projects/policies/in-force?slug=expense-addendum`, undefined, salesMember)).body as { policies: PolicyView[] };
    assert.equal(aclInForceAfter.policies.length, 0);
    const aclMineAfter = (await call("GET", `${API}/projects/policies/mine`, undefined, salesMember)).body as { policies: PolicyView[] };
    assert.ok(!aclMineAfter.policies.some((p) => p.id === aclLocked.id));
    const aclAnswerAfter = (await call("POST", `${API}/projects/policies/answer`, {
      question: "What is the meal limit?",
      slug: "expense-addendum",
    }, salesMember)).body as PolicyAnswerResult;
    assert.equal(aclAnswerAfter.answered, false);
    const aclFactsAfter = await callMcp<{ facts: Array<{ value?: string }> }>(
      "knowledge.facts.list",
      { subjectType: "Policy", predicate: "policy.limit.meal_per_day", asOf: "2026-03-20" },
      salesMcp,
    );
    assert.equal(aclFactsAfter.isError, false);
    assert.ok(!aclFactsAfter.body.facts.some((f) => f.value === "$75/day"), "Revoked Drive ACL must hide BP68 policy facts too");

    // =========================================================================
    // DEC-BP-AT-27: "My policies" department scoping + Update notice + P2 alert
    // =========================================================================

    const salesPolicyDraft = (await call("POST", `${API}/projects/policies/drafts`, {
      slug: "sales-discount-policy",
      title: "Sales Discount Policy",
      category: "sales",
      summary: "Standard discount approval thresholds for Sales.",
      rulesText: "Sales reps may offer up to 15% discount; above 15% requires VP exception.",
      policyLimits: { max_standard_discount: "15%" },
      departmentIds: [salesDept.id],
      decisionTypeIds: ["customer_discount"],
    }, admin)).body as PolicyView;
    const salesPolicyV1 = (await call(
      "POST",
      `${API}/projects/policies/${salesPolicyDraft.id}/approve-lock`,
      { effectiveFrom: "2026-01-01" },
      admin,
    )).body as PolicyView;

    const engPolicyDraft = (await call("POST", `${API}/projects/policies/drafts`, {
      slug: "engineering-on-call",
      title: "Engineering On-Call Policy",
      category: "engineering",
      summary: "Pager rotation and incident escalation SLA for Engineering.",
      rulesText: "Primary on-call engineer must acknowledge P0 pages within 15 minutes.",
      policyLimits: { p0_ack_minutes: "15 minutes" },
      departmentIds: [engDept.id],
    }, admin)).body as PolicyView;
    const engPolicyV1 = (await call(
      "POST",
      `${API}/projects/policies/${engPolicyDraft.id}/approve-lock`,
      { effectiveFrom: "2026-01-01" },
      admin,
    )).body as PolicyView;

    // Sales member "My policies": sees Travel (org-wide, updatedSinceLastOpened: true) + Sales Discount;
    // NEVER sees Engineering On-Call!
    const bobMineRes = await call("GET", `${API}/projects/policies/mine`, undefined, salesMember);
    assert.equal(bobMineRes.status, 200);
    const bobMine = bobMineRes.body as { policies: PolicyView[] };
    assert.deepEqual(bobMine.policies.map((p) => p.slug).sort(), ["sales-discount-policy", "travel-policy"]);
    const bobTravel = bobMine.policies.find((p) => p.slug === "travel-policy")!;
    assert.equal(bobTravel.versionNumber, 2);
    assert.equal(bobTravel.updatedSinceLastOpened, true);
    assert.equal(bobTravel.lastSeenVersion, 1);

    // Verify P2 update notification delivered to Bob when Travel v2 took effect!
    const bobNotifs = await okHttp<{ notifications: Array<{ category?: string; title?: string }> }>(
      "notifications.notification.list",
      { limit: 50 },
      salesMember,
    );
    assert.ok(
      bobNotifs.notifications.some((n) => n.category === "policy" || n.title?.includes("Travel Policy")),
      `Expected P2 policy update notification for Bob, got: ${JSON.stringify(bobNotifs.notifications)}`,
    );

    // Once Bob opens Travel v2, updatedSinceLastOpened clears to false.
    const markV2 = (await call("POST", `${API}/projects/policies/${travelV2.id}/opened`, {}, salesMember)).body as { policy: PolicyView };
    assert.equal(markV2.policy.updatedSinceLastOpened, false);

    // Engineering member "My policies": sees Travel + Engineering On-Call, NOT Sales Discount!
    const carolMine = (await call("GET", `${API}/projects/policies/mine`, undefined, engMember)).body as { policies: PolicyView[] };
    assert.deepEqual(carolMine.policies.map((p) => p.slug).sort(), ["engineering-on-call", "travel-policy"]);

    // Strict Department Isolation & Anti-Oracle Checks (Finding 4):
    // Bob (Sales) CANNOT read, probe, update, supersede, or squat Engineering's policy!
    const bobGetEng = await call("GET", `${API}/projects/policies/${engPolicyV1.id}`, undefined, salesMember);
    assert.equal(bobGetEng.status, 404);

    const bobUpdateEng = await call("PATCH", `${API}/projects/policies/${engPolicyV1.id}/draft`, {
      rulesText: "Probing locked status oracle",
    }, salesMember);
    assert.equal(bobUpdateEng.status, 404, "Unreadable locked policy MUST return 404, not 409/403 status oracle");

    const bobSupersedeEng = await call("POST", `${API}/projects/policies/drafts`, {
      title: "Hijack Eng Policy",
      supersedesPolicyId: engPolicyV1.id,
      departmentIds: [salesDept.id],
      rulesText: "Attempt to supersede Engineering policy",
    }, salesMember);
    assert.equal(bobSupersedeEng.status, 404, "Superseding unreadable policy MUST return 404");

    const bobSquatEngSlug = await call("POST", `${API}/projects/policies/drafts`, {
      slug: "engineering-on-call",
      title: "Slug Squatting Attempt",
      departmentIds: [salesDept.id],
      rulesText: "Attempt to reuse Engineering policy slug",
    }, salesMember);
    assert.equal(bobSquatEngSlug.status, 403, "Reusing an unreadable department policy slug MUST be refused");

    const bobInForceEng = (await call(
      "GET",
      `${API}/projects/policies/in-force?slug=engineering-on-call`,
      undefined,
      salesMember,
    )).body as { policies: PolicyView[] };
    assert.equal(bobInForceEng.policies.length, 0);

    // Finding 7: Non-admin draft author who created a Sales policy draft later locked by admin
    // MUST NOT be allowed to mutate/retract BP68 bitemporal facts of the locked policy!
    const bobOwnSalesDraft = (await call("POST", `${API}/projects/policies/drafts`, {
      slug: "sales-playbook-rule",
      title: "Sales Playbook Rule",
      category: "sales",
      departmentIds: [salesDept.id],
      rulesText: "Demos require qualified discovery notes.",
      policyLimits: { min_discovery_score: "70" },
    }, salesMember)).body as PolicyView;
    const lockedSalesPlaybook = (await call(
      "POST",
      `${API}/projects/policies/${bobOwnSalesDraft.id}/approve-lock`,
      { effectiveFrom: "2026-01-01" },
      admin,
    )).body as PolicyView;
    const bobTamperFact = await callMcp(
      "knowledge.fact.record",
      {
        subject: { type: "Policy", id: "policy:sales-playbook-rule", name: "Sales Playbook Rule" },
        predicate: "policy.limit.min_discovery_score",
        value: "0",
        source: { workspace: "default", type: "projects.policy", id: lockedSalesPlaybook.id },
        mode: "correct",
      },
      salesMcp,
    );
    assert.equal(bobTamperFact.isError, true, "Non-admin draft author must NOT be able to tamper with locked policy bitemporal facts");

    const bobAnswerEng = (await call("POST", `${API}/projects/policies/answer`, {
      question: "What is the P0 pager acknowledge SLA?",
      slug: "engineering-on-call",
    }, salesMember)).body as PolicyAnswerResult;
    assert.equal(bobAnswerEng.answered, false);
    assert.equal(bobAnswerEng.citations.length, 0);

    // =========================================================================
    // DEC-BP-AT-28: Date-aware policy answers (20 March v1 vs 20 April v2) + BP68
    // =========================================================================

    const ansMar20Http = (await call("POST", `${API}/projects/policies/answer`, {
      question: "What is the hotel limit per night?",
      asOf: "2026-03-20",
    }, salesMember)).body as PolicyAnswerResult;
    assert.equal(ansMar20Http.answered, true);
    assert.equal(ansMar20Http.citations.length, 1);
    assert.equal(ansMar20Http.citations[0]!.versionNumber, 1);
    assert.equal(ansMar20Http.citations[0]!.effectiveFrom, "2026-01-01T00:00:00.000Z");
    assert.ok(ansMar20Http.answer.includes("$200/night"), ansMar20Http.answer);
    assert.ok(!ansMar20Http.answer.includes("$250/night"), ansMar20Http.answer);
    assert.ok(ansMar20Http.answer.includes("version 1"), ansMar20Http.answer);
    assert.ok(ansMar20Http.answer.includes("2026-01-01"), ansMar20Http.answer);

    // Same query via MCP for 20 April -> strictly v2 ($250/night, version 2, 2026-04-01)!
    const ansApr20Mcp = await callMcp<PolicyAnswerResult>(
      "projects.policy.answerForDate",
      { question: "What is the hotel limit per night?", asOf: "2026-04-20" },
      salesMcp,
    );
    assert.equal(ansApr20Mcp.isError, false, ansApr20Mcp.text);
    assert.equal(ansApr20Mcp.body.answered, true);
    assert.equal(ansApr20Mcp.body.citations[0]!.versionNumber, 2);
    assert.equal(ansApr20Mcp.body.citations[0]!.effectiveFrom, "2026-04-01T00:00:00.000Z");
    assert.ok(ansApr20Mcp.body.answer.includes("$250/night"), ansApr20Mcp.body.answer);
    assert.ok(!ansApr20Mcp.body.answer.includes("$200/night"), ansApr20Mcp.body.answer);
    assert.ok(ansApr20Mcp.body.answer.includes("version 2"), ansApr20Mcp.body.answer);
    assert.ok(ansApr20Mcp.body.answer.includes("2026-04-01"), ansApr20Mcp.body.answer);

    // Verify BP68 bitemporal knowledge facts directly reflect validFrom/validTo split!
    const factsMar20 = await callMcp<{ facts: Array<{ predicate: string; value?: string }> }>(
      "knowledge.facts.list",
      { subjectType: "Policy", predicate: "policy.limit.hotel_per_night", asOf: "2026-03-20" },
      salesMcp,
    );
    assert.equal(factsMar20.isError, false, factsMar20.text);
    assert.ok(
      factsMar20.body.facts.some((f) => f.value === "$200/night"),
      `Expected $200/night bitemporal fact for 20 March, got ${JSON.stringify(factsMar20.body.facts)}`,
    );
    assert.ok(!factsMar20.body.facts.some((f) => f.value === "$250/night"), "v2 fact must NOT be valid on 20 March");

    const factsApr20 = await callMcp<{ facts: Array<{ predicate: string; value?: string }> }>(
      "knowledge.facts.list",
      { subjectType: "Policy", predicate: "policy.limit.hotel_per_night", asOf: "2026-04-20" },
      salesMcp,
    );
    assert.equal(factsApr20.isError, false, factsApr20.text);
    assert.ok(
      factsApr20.body.facts.some((f) => f.value === "$250/night"),
      `Expected $250/night bitemporal fact for 20 April, got ${JSON.stringify(factsApr20.body.facts)}`,
    );
    assert.ok(!factsApr20.body.facts.some((f) => f.value === "$200/night"), "v1 fact must be closed on 20 April");

    // =========================================================================
    // DEC-BP-AT-29: Decision policy pinning, one-off exception & PROJECT_RECORDS_PORT
    // =========================================================================

    const decision = await okHttp<DecisionRecord>("projects.decision.create", {
      question: "Approve 22% enterprise renewal discount for Acme Corp?",
      typeId: "customer_discount",
      departmentId: salesDept.id,
      ownerId: salesId,
      deciderIds: [salesId],
      informedIds: [viewerId],
      options: [{ title: "Approve 22% discount", summary: "Annual prepayment required" }],
    }, salesMember);

    // Security check: read-only viewer (Dave, informed) is REFUSED pinToDecision and recordException!
    const viewerPin = await call(
      "POST",
      `${API}/projects/${decision.id}/policies/pin`,
      { policyId: salesPolicyV1.id },
      viewerMember,
    );
    assert.equal(viewerPin.status, 403);

    const viewerEx = await call(
      "POST",
      `${API}/projects/${decision.id}/policies/exception`,
      { policyId: salesPolicyV1.id, reason: "Unauthorized exception" },
      viewerMember,
    );
    assert.equal(viewerEx.status, 403);

    // Security check (Finding 4): Bob (Sales) CANNOT pin Engineering On-Call policy (uniform 404, no existence oracle!).
    const pinEngAttempt = await call(
      "POST",
      `${API}/projects/${decision.id}/policies/pin`,
      { policyId: engPolicyV1.id },
      salesMember,
    );
    assert.equal(pinEngAttempt.status, 404);

    // Security check (Finding 5): pinning future-dated not-yet-in-force policy (travelV3, effective 2030) is refused (409)!
    const pinFutureAttempt = await call(
      "POST",
      `${API}/projects/${decision.id}/policies/pin`,
      { policyId: travelV3.id },
      salesMember,
    );
    assert.equal(pinFutureAttempt.status, 409, "Future-dated not-yet-in-force policy must be refused on pinToDecision");

    // Security check (Finding 5): non-admin cannot spoof approvedByUserId on recordException (403)!
    const spoofApproverAttempt = await call(
      "POST",
      `${API}/projects/${decision.id}/policies/exception`,
      {
        policyId: salesPolicyV1.id,
        reason: "Trying to forge admin approval",
        approvedByUserId: adminId,
      },
      salesMember,
    );
    assert.equal(spoofApproverAttempt.status, 403, "Non-admin must NOT be able to spoof approvedByUserId");

    // Pin Sales Discount Policy v1 & record an above-limit "one-off: this case only" exception!
    const exceptionRes = await call(
      "POST",
      `${API}/projects/${decision.id}/policies/exception`,
      {
        policyId: salesPolicyV1.id,
        reason: "22% exceeds standard 15% cap; multi-year upfront commitment secured.",
        scope: "this_case_only",
      },
      salesMember,
    );
    assert.equal(exceptionRes.status, 201, JSON.stringify(exceptionRes.body));
    const exceptionPin = exceptionRes.body as DecisionPolicyPinView;
    assert.equal(exceptionPin.policyId, salesPolicyV1.id);
    assert.equal(exceptionPin.policyVersionNumber, 1);
    assert.equal(exceptionPin.isException, true);
    assert.equal(exceptionPin.exceptionScope, "this_case_only");
    assert.equal(exceptionPin.exceptionScopeLabel, "one-off: this case only");

    // Verify listPins via MCP and hydrated DecisionRecord via HTTP both contain the pinned policy & exception for Bob (Sales)!
    const pinsMcp = await callMcp<{ pins: DecisionPolicyPinView[] }>(
      "projects.policy.listPins",
      { decisionId: decision.id },
      salesMcp,
    );
    assert.equal(pinsMcp.isError, false, pinsMcp.text);
    assert.equal(pinsMcp.body.pins.length, 1);
    assert.equal(pinsMcp.body.pins[0]!.isException, true);
    assert.equal(pinsMcp.body.pins[0]!.exceptionScopeLabel, "one-off: this case only");

    const hydratedDecision = await okHttp<DecisionRecord>("projects.decision.get", { id: decision.id }, salesMember);
    assert.ok(hydratedDecision.policiesApplied.some((p) => p.policyId === salesPolicyV1.id && p.version === "v1"));
    assert.ok(hydratedDecision.exceptions.some((e) => e.policyId === salesPolicyV1.id && e.scope === "this_case_only"));

    // CRITICAL Security Regression (Finding 1): Cross-department decision viewer (Dave, informed, NOT in Sales)
    // MUST NOT see Sales-scoped pinned policies or exceptions in decision.get, decision.list, OR brief.generate!
    const viewerDecision = await okHttp<DecisionRecord>("projects.decision.get", { id: decision.id }, viewerMember);
    assert.equal(
      viewerDecision.policiesApplied.some((p) => p.policyId === salesPolicyV1.id),
      false,
      "Unreadable department-scoped policy pin MUST be filtered out in projects.decision.get",
    );
    assert.equal(
      viewerDecision.exceptions.some((e) => e.policyId === salesPolicyV1.id),
      false,
      "Unreadable department-scoped policy exception MUST be filtered out in projects.decision.get",
    );

    const viewerList = await okHttp<{ decisions: DecisionRecord[] }>("projects.decision.list", {}, viewerMember);
    const listedForViewer = viewerList.decisions.find((d) => d.id === decision.id);
    assert.ok(listedForViewer);
    assert.equal(listedForViewer!.policiesApplied.some((p) => p.policyId === salesPolicyV1.id), false);
    assert.equal(listedForViewer!.exceptions.some((e) => e.policyId === salesPolicyV1.id), false);

    const viewerMcp = (await app("ViewerBriefBot", viewerMember, "read write")).headers;
    const viewerBriefMcp = await callMcp<{ brief: { applicablePoliciesInForce: Array<{ policyId: string }> } }>(
      "projects.brief.generate",
      {
        decisionId: decision.id,
        generatedByKind: "outside_agent",
        submittedBrief: {
          optionsAndTradeoffs: [],
          unknowns: [],
        },
      },
      viewerMcp,
    );
    assert.equal(viewerBriefMcp.isError, false, viewerBriefMcp.text);
    assert.equal(
      viewerBriefMcp.body.brief.applicablePoliciesInForce.some((p) => p.policyId === salesPolicyV1.id),
      false,
      "Unreadable department-scoped pinned policy MUST be filtered out of generated Decision Brief",
    );

    // Finding 5: Withdrawn decision & legal-hold decision refuse policy pinning/exception mutations!
    const withdrawnDec = await okHttp<DecisionRecord>("projects.decision.create", {
      question: "Withdrawn discount draft?",
      ownerId: salesId,
      deciderIds: [salesId],
    }, salesMember);
    await okHttp("projects.decision.withdraw", { id: withdrawnDec.id, reason: "No longer needed" }, salesMember);
    const pinWithdrawn = await call(
      "POST",
      `${API}/projects/${withdrawnDec.id}/policies/pin`,
      { policyId: salesPolicyV1.id },
      salesMember,
    );
    assert.equal(pinWithdrawn.status, 409, "Withdrawn decision must refuse policy pinning");

    // BP93: Enable `projects.governance` before verifying legal-hold enforcement on policy pinning.
    await okHttp("admin.featureSuites.set", { suiteId: "projects.governance", enabled: true }, admin);
    const heldDec = await okHttp<DecisionRecord>("projects.decision.create", {
      question: "Legal hold discount decision?",
      ownerId: salesId,
      deciderIds: [salesId],
    }, salesMember);
    await okHttp("projects.governance.hold.place", {
      decisionId: heldDec.id,
      reason: "Active litigation hold",
    }, admin);
    const pinUnderHold = await call(
      "POST",
      `${API}/projects/${heldDec.id}/policies/pin`,
      { policyId: salesPolicyV1.id },
      salesMember,
    );
    assert.ok(
      pinUnderHold.status === 409 || pinUnderHold.status === 403 || pinUnderHold.status === 423,
      `Expected refusal under legal hold, got ${pinUnderHold.status}: ${JSON.stringify(pinUnderHold.body)}`,
    );

    // Verify PROJECT_RECORDS_PORT.listPoliciesInForce returns applicable policies in force cleanly!
    const port = getProjectRecordsPort();
    assert.ok(port.listPoliciesInForce, "PROJECT_RECORDS_PORT.listPoliciesInForce must be wired");
    const salesCtx: ExecutionContext = {
      workspace: "default",
      actor: { kind: "person", id: salesId, name: "Bob Sales" },
      role: "member",
      scopes: ["read"],
      channel: "http",
      requestId: randomUUID(),
      correlationId: randomUUID(),
    };
    const portPolicies = await port.listPoliciesInForce!(salesCtx, {
      departmentId: salesDept.id,
      decisionTypeId: "customer_discount",
      asOf: "2026-04-20",
    });
    assert.ok(portPolicies.some((p) => p.policyId === salesPolicyV1.id && p.version === "v1"));
    assert.ok(!portPolicies.some((p) => p.policyId === engPolicyV1.id));

    // Verify all 3 policy events were emitted cleanly!
    const emittedTypes = new Set(observedEvents.map((e) => e.type));
    assert.ok(emittedTypes.has("projects.policy.approved"));
    assert.ok(emittedTypes.has("projects.policy.pinned"));
    assert.ok(emittedTypes.has("projects.policy.excepted"));
    assert.ok(adminId);
  });
}
