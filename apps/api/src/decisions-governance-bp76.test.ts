import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { after, before, test, type TestContext } from "node:test";
import type { Session } from "@open-workspace/core/api";
import { toolName, type CatalogEntry } from "@open-workspace/core/capability";
import { DECISION_CAPABILITIES, type DecisionRecord } from "@open-workspace/core/decisions";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { installed } from "./modules.ts";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * BP76 — Decision Types & Admin, 11 Starters, BP55 Sync, Post-Decision Reviews, Context Completeness,
 * Zero-Individual-Scoring S.1 Value Measures, BP21 Legal Holds & BP54 Decision-Trace Dataset Export
 * (Z.7–Z.11, E.13; DEC-BP-040 to 045, DEC-BP-113, DEC-BP-AT-06 to 08, DEC-AT-101, DEC-AT-110).
 *
 * Verified on BOTH SQLite and PostgreSQL across HTTP, REST routes, and MCP.
 */

const STUB_KEY = "stub-key-for-tests";
let stub: { port: number; url: string; stop(): void };

const EXPECTED_STARTER_SLUGS = [
  "ai_release_promotion",
  "aiops_plan",
  "contract_signature",
  "customer_discount",
  "expense_exception",
  "hiring",
  "incident_response",
  "policy_exception",
  "project_go_no_go",
  "purchase",
  "supplier_selection",
] as const;

before(async () => {
  const stubPath = fileURLToPath(new URL("../../../tests/support/model-stub.mjs", import.meta.url));
  const child = spawn(process.execPath, [stubPath], { stdio: ["ignore", "pipe", "inherit"] });
  const rl = createInterface({ input: child.stdout });
  const line = await new Promise<string>((resolve) => rl.once("line", resolve));
  rl.close();
  const { port } = JSON.parse(line) as { port: number };
  stub = { port, url: `http://127.0.0.1:${port}/v1`, stop: () => child.kill() };
});

after(() => {
  stub.stop();
});

async function setupServer(context: TestContext, engine: "sqlite" | "postgres") {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  if (pg) context.after(() => pg.stop());

  const harness = await accountsServer(
    context,
    {
      WORKSPACE_TESTING: "1",
      WORKSPACE_WORKER: "embedded",
      WORKSPACE_WORKER_INTERVAL: "50",
      ...(pg ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() } : {}),
    },
    installed,
  );

  const okHttp = async <T,>(id: string, input: object = {}, headers: Headers = {}): Promise<T> => {
    const res = await harness.capability(id, input, headers);
    assert.equal(res.status, 200, `${id} failed (${res.status}): ${JSON.stringify(res.body)}`);
    return res.body as T;
  };

  const callMcp = async (capId: string, args: object = {}, headers: Headers = {}) => {
    const res = await harness.mcp("tools/call", { name: toolName(capId), arguments: args }, headers);
    const parsed = res.body as { result?: { content?: { text: string }[]; isError?: boolean }; error?: unknown };
    const text = parsed.result?.content?.[0]?.text ?? JSON.stringify(parsed);
    let body: unknown = text;
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
    return {
      status: res.status,
      isError: Boolean(parsed.result?.isError || parsed.error),
      text,
      body,
    };
  };

  const signIn = async (id: string, role: "owner" | "admin" | "member" = "member", deploymentAdmin = false) => {
    const headers = await harness.person(id, role, "default");
    if (deploymentAdmin) {
      await harness.database.accounts.addAdministrator(`${id}@example.com`, Date.now());
      await harness.database.accounts.claimAdministrator(`${id}@example.com`, id);
    }
    const s = (await harness.call("GET", "/workspace-api/session", undefined, headers)).body as Session;
    return {
      name: id,
      id: s.principal!.user.id,
      headers,
      workspace: s.principal!.workspace!.id,
    };
  };

  const admin = await signIn("admin_one", "owner", true);

  return { harness, okHttp, callMcp, signIn, admin };
}

for (const engine of ["sqlite", "postgres"] as const) {
  test(`BP76 (${engine}): DEC-BP-040 starters & BP55 sync, DEC-BP-AT-06 reviews, DEC-BP-042 completeness, DEC-BP-AT-07 S.1 measures, DEC-BP-AT-08 holds, DEC-AT-101/110 TRL+Croissant dataset export`, async (t) => {
    const { harness, okHttp, callMcp, signIn, admin } = await setupServer(t, engine);
    const owner = await signIn("owner_alice", "member");
    const member = await signIn("member_bob", "member");
    const outsider = await signIn("outsider_carol", "member");
    const adminAgent = await harness.app("AdminBot", admin.headers, "read write");
    const ownerAgent = await harness.app("DecisionBot", owner.headers, "read write");

    // -------------------------------------------------------------------------
    // 1. P.3 Model-free check: dataset export hidden/not_configured with ZERO model configured,
    //    while all governance/types/reviews/completeness/measures/holds capabilities are ready!
    // -------------------------------------------------------------------------
    const catalogBefore = (await harness.call("GET", "/workspace-api/capabilities", undefined, admin.headers))
      .body as CatalogEntry[];
    const previewEntry = catalogBefore.find(
      (c) => c.id === "models.learning.datasets.decisionTraces.preview",
    );
    const exportEntry = catalogBefore.find(
      (c) => c.id === "models.learning.datasets.decisionTraces.export",
    );
    assert.ok(previewEntry, "decisionTraces.preview must be in catalog");
    assert.ok(exportEntry, "decisionTraces.export must be in catalog");
    assert.equal(previewEntry.availability?.state, "not_configured");
    assert.equal(exportEntry.availability?.state, "not_configured");

    const blockedNoModel = await harness.capability(
      "models.learning.datasets.decisionTraces.export",
      {},
      admin.headers,
    );
    assert.equal(blockedNoModel.status, 503);
    assert.equal((blockedNoModel.body as { code: string }).code, "not_configured");

    // Admin skill `admin-decision-types` visible to admin, hidden from non-admin member.
    const adminSkill = await okHttp<{ name: string; text: string }>(
      "workspace.skills.get",
      { name: "admin-decision-types" },
      admin.headers,
    );
    assert.equal(adminSkill.name, "admin-decision-types");
    assert.match(adminSkill.text, /admin\.me/);
    const memberSkill = await harness.capability(
      "workspace.skills.get",
      { name: "admin-decision-types" },
      member.headers,
    );
    assert.equal(memberSkill.status, 404);

    // -------------------------------------------------------------------------
    // 2. DEC-BP-040: Seed 11 starter decision types, CRUD over HTTP + REST + MCP,
    //    rationaleRequired enforcement, and BP55 approval template publish auto-sync!
    // -------------------------------------------------------------------------
    const seeded = await okHttp<{
      created: number;
      updated: number;
      skipped: number;
      types: Array<{ id: string; slug: string; name: string; rationaleRequired: boolean; reviewPeriodDays?: number }>;
    }>(DECISION_CAPABILITIES.typeSeedStarters, { locale: "en-US" }, admin.headers);
    assert.equal(seeded.created, 11);
    assert.deepEqual(
      seeded.types.map((x) => x.slug).sort(),
      [...EXPECTED_STARTER_SLUGS],
    );

    // Idempotent second call skips all 11.
    const seededAgain = await okHttp<{ created: number; skipped: number }>(
      DECISION_CAPABILITIES.typeSeedStarters,
      { locale: "en-US" },
      admin.headers,
    );
    assert.equal(seededAgain.created, 0);
    assert.equal(seededAgain.skipped, 11);

    // Non-admin member cannot upsert decision types (forbidden).
    const memberUpsert = await harness.capability(
      DECISION_CAPABILITIES.typeUpsert,
      { slug: "unauth_type", name: "Unauthorized" },
      member.headers,
    );
    assert.equal(memberUpsert.status, 403);

    // Custom type CRUD via REST + MCP.
    const customType = await okHttp<{ id: string; slug: string; name: string; rationaleRequired: boolean }>(
      DECISION_CAPABILITIES.typeUpsert,
      {
        slug: "vendor_security_waiver",
        name: "Vendor security waiver",
        description: "Waiver requiring explicit rationale and 30-day review",
        rationaleRequired: true,
        reviewPeriodDays: 30,
        requiredMaterials: ["SOC2 Report"],
        executionTargetKind: "flow",
        outcomeSteps: [
          { key: "waiver_issued", label: "Waiver issued", order: 1 },
          { key: "remediated", label: "Finding remediated", order: 2 },
        ],
      },
      admin.headers,
    );
    assert.equal(customType.slug, "vendor_security_waiver");

    const restTypes = await harness.call("GET", "/workspace-api/decisions/types", undefined, admin.headers);
    assert.equal(restTypes.status, 200);
    assert.ok((restTypes.body as { types: Array<{ slug: string }> }).types.some((x) => x.slug === "vendor_security_waiver"));

    const mcpTypeGet = await callMcp(DECISION_CAPABILITIES.typeGet, { id: "vendor_security_waiver" }, adminAgent.headers);
    assert.equal(mcpTypeGet.isError, false, mcpTypeGet.text);
    assert.equal((mcpTypeGet.body as { slug: string }).slug, "vendor_security_waiver");

    // BP55 approval template publish automatically creates/updates corresponding decision_type!
    const createdApprTpl = await okHttp<{ id: string; slug: string; name: string }>(
      "approvals.template.create",
      {
        slug: "travel_over_limit_bp76",
        name: "Travel Over Limit BP76",
        description: "Approval for travel exceeding standard cap",
        formSchema: {
          fields: [
            { id: "amount", label: "Trip cost", type: "number", required: true },
            { id: "justification", label: "Justification", type: "short_text", required: true },
          ],
        },
        chainSpec: {
          nodes: [
            {
              id: "step-1",
              kind: "step",
              label: "Manager",
              mode: "any_one",
              target: { kind: "users", userIds: [admin.id] },
            },
          ],
        },
      },
      admin.headers,
    );
    await okHttp("approvals.template.publish", { id: createdApprTpl.id }, admin.headers);
    const syncedType = await okHttp<{
      id: string;
      slug: string;
      name: string;
      approvalTemplateId?: string;
      executionTargetKind: string;
      requiredMaterials: string[];
    }>(DECISION_CAPABILITIES.typeGet, { id: "travel_over_limit_bp76" }, admin.headers);
    assert.equal(syncedType.approvalTemplateId, createdApprTpl.id);
    assert.equal(syncedType.executionTargetKind, "approval_template");
    assert.ok(syncedType.requiredMaterials.includes("Trip cost"));

    // Delete custom type works cleanly.
    const deletedRes = await okHttp<{ deleted: boolean; id: string }>(
      DECISION_CAPABILITIES.typeDelete,
      { id: customType.id },
      admin.headers,
    );
    assert.equal(deletedRes.deleted, true);

    // -------------------------------------------------------------------------
    // 3. DEC-BP-AT-06 & DEC-BP-042:
    //    Rationale enforcement, Context Completeness (observed vs known gaps + plain warning),
    //    auto-scheduled 30-day review -> P2 Part K attention item with expected vs actual -> complete!
    // -------------------------------------------------------------------------
    const projectAlphaId = "proj-alpha-bp76";
    const quoteDoc = await okHttp<{ id: string }>(
      "office.document.create",
      { name: "Enterprise Quote Sheet", kind: "sheet" },
      owner.headers,
    );

    const reviewDecision = await okHttp<DecisionRecord>(
      DECISION_CAPABILITIES.decisionCreate,
      {
        question: "Approve 15% annual-prepay discount for Acme Corp?",
        typeId: "customer_discount",
        ownerId: owner.id,
        deciderIds: [owner.id, admin.id],
        consultedIds: [member.id],
        projectId: projectAlphaId,
        expectedOutcome: "Close $120k annual contract paid upfront within 30 days",
        options: [
          { title: "85% price (15% discount)", summary: "Requires 12-month upfront payment" },
        ],
        materials: [
          {
            kind: "sheet",
            title: "Quote sheet",
            sourceResourceType: "drive.file",
            sourceResourceId: quoteDoc.id,
            pinned: {
              resource: { workspace: owner.workspace, type: "drive.file", id: quoteDoc.id },
              anchor: { kind: "cell", sheetId: "sheet-quote", row: 0, column: 0 },
              revision: "rev-quote-v1",
            },
            knownAt: new Date(Date.now() - 2 * 86_400_000).toISOString(),
            sourcePath: "manual",
            stale: true,
            driftSummary: "List price column updated after quote draft",
          },
          {
            kind: "outside_record",
            title: "Salesforce Deal #SF-901",
            externalRecord: {
              label: "Salesforce Deal #SF-901",
              systemName: "Salesforce",
              recordId: "SF-901",
              href: "https://crm.example.test/SF-901",
            },
            sourcePath: "structured",
          },
        ],
        fields: { outsideMeetingWithoutMinutes: true },
      },
      owner.headers,
    );

    // Link an outside action with unknown outcome (creates outside_system_no_receipts gap)
    // AND a business-confirmed action!
    await okHttp(
      DECISION_CAPABILITIES.actionLink,
      {
        decisionId: reviewDecision.id,
        kind: "outside_write",
        title: "Sync ERP invoice",
        driver: "outside_system",
        status: "running",
        gradedOutcome: "unknown",
      },
      owner.headers,
    );
    await okHttp(
      DECISION_CAPABILITIES.actionLink,
      {
        decisionId: reviewDecision.id,
        kind: "task",
        title: "Countersign & collect payment",
        driver: "workspace",
        status: "done",
        gradedOutcome: "completed_in_business_terms",
        completedAt: new Date(Date.now() + 5_000).toISOString(),
      },
      owner.headers,
    );

    // Context completeness (DEC-BP-042):
    // - Outsider gets 404 (participant-only visibility!)
    const outsiderComp = await harness.capability(
      DECISION_CAPABILITIES.contextCompleteness,
      { decisionId: reviewDecision.id },
      outsider.headers,
    );
    assert.equal(outsiderComp.status, 404);

    // - Owner sees partial status, plain warning, external reference, Z.14 paths, and known gaps!
    const completeness = await okHttp<{
      status: string;
      warning?: string;
      observed: {
        workspaceMaterialsCount: number;
        externalReferencesCount: number;
        byAccumulationPath: Record<string, number>;
      };
      knownGaps: Array<{ kind: string; description: string }>;
      partialOutsideWorkspace: boolean;
    }>(DECISION_CAPABILITIES.contextCompleteness, { decisionId: reviewDecision.id }, owner.headers);
    assert.equal(completeness.status, "partial");
    assert.equal(completeness.warning, "Part of the discussion happened outside the workspace");
    assert.equal(completeness.partialOutsideWorkspace, true);
    assert.equal(completeness.observed.externalReferencesCount, 1);
    assert.ok(completeness.observed.byAccumulationPath.manual >= 1);
    assert.ok(completeness.knownGaps.some((g) => g.kind === "outside_meeting_no_minutes"));
    assert.ok(completeness.knownGaps.some((g) => g.kind === "outside_system_no_receipts"));
    assert.ok(completeness.knownGaps.some((g) => g.kind === "stale_material"));

    // Rationale required enforcement on `customer_discount`!
    const noRationaleRes = await harness.capability(
      DECISION_CAPABILITIES.decide,
      { decisionId: reviewDecision.id, optionId: reviewDecision.options[0]!.id },
      owner.headers,
    );
    assert.equal(noRationaleRes.status, 400);

    // Decide WITH rationale -> auto-schedules 30-day review!
    const decidedReviewDec = await okHttp<DecisionRecord>(
      DECISION_CAPABILITIES.decide,
      {
        decisionId: reviewDecision.id,
        optionId: reviewDecision.options[0]!.id,
        rationale: "15% discount approved for this order only with annual prepayment.",
        scope: "this_case_only",
      },
      owner.headers,
    );
    assert.equal(decidedReviewDec.state, "decided");

    const scheduledList = await okHttp<{
      reviews: Array<{ id: string; status: string; dueAt: string }>;
    }>(DECISION_CAPABILITIES.reviewList, { decisionId: reviewDecision.id }, owner.headers);
    assert.equal(scheduledList.reviews.length, 1);
    assert.equal(scheduledList.reviews[0]!.status, "scheduled");
    const dueMs = Date.parse(scheduledList.reviews[0]!.dueAt);
    const decidedMs = Date.parse(decidedReviewDec.choice!.decidedAt);
    assert.ok(Math.abs(dueMs - decidedMs - 30 * 86_400_000) < 5_000, "review should be scheduled 30 days after decidedAt");

    // Trigger due reviews at +30 days + 1s (DEC-BP-AT-06) -> sends ONE P2 Part K attention item with expected vs actual!
    const triggered = await okHttp<{
      triggered: Array<{
        id: string;
        status: string;
        expectedSummary?: string;
        actualSummary?: string;
        attentionItemId?: string;
        outcomeSnapshot?: { actionsSummary: { businessCompleted: number; unknown: number } };
        materialChanges: Array<{ materialId: string }>;
      }>;
    }>(
      DECISION_CAPABILITIES.reviewTriggerDue,
      { asOf: dueMs + 1_000, decisionId: reviewDecision.id },
      owner.headers,
    );
    assert.equal(triggered.triggered.length, 1);
    const dueReview = triggered.triggered[0]!;
    assert.equal(dueReview.status, "due");
    assert.match(dueReview.expectedSummary ?? "", /\$120k/);
    assert.match(dueReview.actualSummary ?? "", /1 action\(s\) completed in business terms/);
    assert.match(dueReview.actualSummary ?? "", /Unknown \(unconfirmed, isolated\)/);
    assert.equal(dueReview.outcomeSnapshot?.actionsSummary.businessCompleted, 1);
    assert.equal(dueReview.outcomeSnapshot?.actionsSummary.unknown, 1);
    assert.equal(dueReview.materialChanges.length, 1);
    assert.ok(dueReview.attentionItemId);

    // Verify P2 attention item delivered to owner's notifications!
    const ownerNotifs = await okHttp<{
      notifications: Array<{ id: string; kind?: string; level?: string; resource?: { type: string; id: string } }>;
    }>("notifications.notification.list", { limit: 50 }, owner.headers);
    const reviewNotifs = ownerNotifs.notifications.filter(
      (n) => n.kind === "decisions.review.due" && n.resource?.id === reviewDecision.id,
    );
    assert.equal(reviewNotifs.length, 1, "must deliver exactly one P2 review attention item");
    assert.equal(reviewNotifs[0]!.level, "P2");

    // Re-triggering is idempotent (0 new triggers, still 1 notification).
    const reTriggered = await okHttp<{ triggered: unknown[] }>(
      DECISION_CAPABILITIES.reviewTriggerDue,
      { asOf: dueMs + 5_000, decisionId: reviewDecision.id },
      owner.headers,
    );
    assert.equal(reTriggered.triggered.length, 0);

    // Owner completes the review via MCP (`kept` + lessons learned).
    const mcpComplete = await callMcp(
      DECISION_CAPABILITIES.reviewComplete,
      {
        reviewId: dueReview.id,
        verdict: "kept",
        lessonsLearned: "Annual prepayment cleared on schedule; keep 15% floor with upfront requirement.",
      },
      ownerAgent.headers,
    );
    assert.equal(mcpComplete.isError, false, mcpComplete.text);
    assert.equal((mcpComplete.body as { status: string; verdict: string }).status, "completed");
    assert.equal((mcpComplete.body as { verdict: string }).verdict, "kept");

    const afterReviewDec = await okHttp<DecisionRecord>(
      DECISION_CAPABILITIES.decisionGet,
      { id: reviewDecision.id },
      owner.headers,
    );
    assert.equal(afterReviewDec.state, "reviewed");

    // -------------------------------------------------------------------------
    // 4. DEC-BP-AT-08: Legal hold on a project retains its decisions, rationale,
    //    evidence, AND pinned material versions past retention expiry until released!
    // -------------------------------------------------------------------------
    await okHttp(
      "admin.retention.rule.save",
      {
        id: "ret-decisions-7d",
        app: "decisions",
        name: "Decisions 7-day expiry",
        retentionDays: 7,
        action: "expire",
        enabled: true,
      },
      admin.headers,
    );

    const placedHold = await okHttp<{
      id: string;
      projectId?: string;
      holdId?: string;
      active: boolean;
      pinnedMaterialVersions: Array<{ decisionId: string; resourceId?: string; revision?: string }>;
    }>(
      DECISION_CAPABILITIES.governanceHoldPlace,
      {
        projectId: projectAlphaId,
        reason: "Pending commercial dispute discovery hold on Project Alpha",
      },
      admin.headers,
    );
    assert.equal(placedHold.active, true);
    assert.equal(placedHold.projectId, projectAlphaId);
    assert.ok(placedHold.holdId, "should create paired BP21 legal hold");
    assert.ok(
      placedHold.pinnedMaterialVersions.some((p) => p.resourceId === quoteDoc.id && p.revision === "rev-quote-v1"),
      "must pin cited material version in legal hold record",
    );

    const oneYearLater = Date.now() + 365 * 86_400_000;
    const heldCheck = await okHttp<{
      allowed: boolean;
      blockedBy: string | null;
      holdIds: string[];
      protectedScopes: string[];
      pinnedMaterialVersions: Array<{ resourceId?: string; revision?: string }>;
      litigationDiscoveryNotice: string;
    }>(
      DECISION_CAPABILITIES.governanceRetentionCheck,
      {
        decisionId: reviewDecision.id,
        materialResourceId: quoteDoc.id,
        materialRevision: "rev-quote-v1",
        asOf: oneYearLater,
      },
      admin.headers,
    );
    assert.equal(heldCheck.allowed, false, "active project legal hold must block deletion past 7-day retention expiry");
    assert.equal(heldCheck.blockedBy, "hold");
    assert.ok(heldCheck.protectedScopes.includes("decision"));
    assert.ok(heldCheck.protectedScopes.includes("rationale"));
    assert.ok(heldCheck.protectedScopes.includes("evidence"));
    assert.ok(heldCheck.protectedScopes.includes("pinned_materials"));
    assert.ok(heldCheck.pinnedMaterialVersions.some((p) => p.resourceId === quoteDoc.id && p.revision === "rev-quote-v1"));
    assert.match(heldCheck.litigationDiscoveryNotice, /litigation discovery/i);

    // BP21 Drive retention check on the cited material ALSO blocks deletion while hold is active!
    const driveRetCheck = await okHttp<{ allowed: boolean; blockedBy: string | null }>(
      "admin.retention.check",
      {
        app: "drive",
        resourceId: quoteDoc.id,
        createdAt: Date.now() - 30 * 86_400_000,
        asOf: oneYearLater,
      },
      admin.headers,
    );
    assert.equal(driveRetCheck.allowed, false);
    assert.equal(driveRetCheck.blockedBy, "hold");

    // Release hold -> deletion past expiry is now allowed!
    const releasedHold = await okHttp<{ active: boolean }>(
      DECISION_CAPABILITIES.governanceHoldRelease,
      { holdRecordId: placedHold.id, releaseReason: "Dispute closed" },
      admin.headers,
    );
    assert.equal(releasedHold.active, false);

    const afterReleaseCheck = await okHttp<{ allowed: boolean; blockedBy: string | null }>(
      DECISION_CAPABILITIES.governanceRetentionCheck,
      { decisionId: reviewDecision.id, asOf: oneYearLater },
      admin.headers,
    );
    assert.equal(afterReleaseCheck.allowed, true);
    assert.equal(afterReleaseCheck.blockedBy, null);

    // -------------------------------------------------------------------------
    // 5. DEC-BP-AT-07: Zero individual scoring + S.1 minimum group size &
    //    complementary suppression (department of 4 shows suppressed/null figures!).
    // -------------------------------------------------------------------------
    // Reject any attempt to pass a per-person parameter to decisions.measures.summary!
    const personFilterRejected = await harness.capability(
      DECISION_CAPABILITIES.measuresSummary,
      { userId: owner.id } as Record<string, unknown>,
      admin.headers,
    );
    assert.equal(personFilterRejected.status, 400, "per-person filter must be rejected by schema");

    // Create a department of 4 people (`smallDept`) and a larger department of 12 people (`largeDept`).
    const smallDept = await okHttp<{ id: string }>(
      "organization.department.create",
      { name: "Boutique Legal (4)" },
      admin.headers,
    );
    const largeDept = await okHttp<{ id: string }>(
      "organization.department.create",
      { name: "Enterprise Sales (12)" },
      admin.headers,
    );

    const smallUsers = [owner, member, outsider, await signIn("small_member_4")];
    for (const u of smallUsers) {
      await okHttp(
        "organization.member.departments.set",
        { userId: u.id, primaryDepartmentId: smallDept.id },
        admin.headers,
      );
    }
    const largeUsers = [admin];
    for (let i = 1; i <= 11; i++) {
      largeUsers.push(await signIn(`sales_rep_${i}`));
    }
    for (const u of largeUsers) {
      await okHttp(
        "organization.member.departments.set",
        { userId: u.id, primaryDepartmentId: largeDept.id },
        admin.headers,
      );
    }

    // Create a decision in `smallDept` and another in `largeDept`.
    await okHttp(
      DECISION_CAPABILITIES.decisionCreate,
      {
        question: "Small dept vendor review",
        typeId: "purchase",
        departmentId: smallDept.id,
        ownerId: owner.id,
        deciderIds: [owner.id],
      },
      owner.headers,
    );
    await okHttp(
      DECISION_CAPABILITIES.decisionCreate,
      {
        question: "Large dept Q4 pricing",
        typeId: "customer_discount",
        departmentId: largeDept.id,
        ownerId: admin.id,
        deciderIds: [admin.id],
      },
      admin.headers,
    );

    // Query filtered specifically to the 4-person department -> overall AND row MUST be suppressed!
    const smallDeptReport = await okHttp<{
      minimumGroupSize: number;
      overall: { suppressed: boolean; headcount: number; metrics: unknown };
      byDepartment: Array<{ departmentId: string; suppressed: boolean; headcount: number; metrics: unknown; message?: string }>;
    }>(DECISION_CAPABILITIES.measuresSummary, { departmentId: smallDept.id }, admin.headers);
    assert.equal(smallDeptReport.overall.suppressed, true);
    assert.equal(smallDeptReport.overall.headcount, 4);
    assert.equal(smallDeptReport.overall.metrics, null);
    const smallRowDirect = smallDeptReport.byDepartment.find((r) => r.departmentId === smallDept.id);
    assert.ok(smallRowDirect);
    assert.equal(smallRowDirect.suppressed, true);
    assert.equal(smallRowDirect.metrics, null);

    // Query workspace-wide -> overall visible (16 >= 10), smallDept (4) suppressed,
    // AND complementary suppression suppresses largeDept (12) so 16 - 12 cannot expose the 4 people!
    const orgReport = await okHttp<{
      overall: { suppressed: boolean; headcount: number; metrics: { decisionCount: number; deciderWaitTimeMs: number | null; outcomes: { unknownCount: number } } | null };
      byDepartment: Array<{ departmentId: string; suppressed: boolean; headcount: number; metrics: unknown }>;
    }>(DECISION_CAPABILITIES.measuresSummary, {}, admin.headers);
    assert.equal(orgReport.overall.suppressed, false);
    assert.ok(orgReport.overall.metrics);
    assert.ok(orgReport.overall.metrics.decisionCount >= 3);
    assert.ok(orgReport.overall.metrics.outcomes.unknownCount >= 1);

    const smallRowOrg = orgReport.byDepartment.find((r) => r.departmentId === smallDept.id);
    const largeRowOrg = orgReport.byDepartment.find((r) => r.departmentId === largeDept.id);
    assert.equal(smallRowOrg?.suppressed, true);
    assert.equal(smallRowOrg?.metrics, null);
    assert.equal(largeRowOrg?.suppressed, true, "complementary suppression must prevent total-minus-large differencing exposing smallDept of 4");
    assert.equal(largeRowOrg?.metrics, null);

    // Ensure ZERO individual names or IDs appear anywhere in the serialized measures report!
    const serializedMeasures = JSON.stringify(orgReport);
    assert.equal(serializedMeasures.includes(owner.id), false);
    assert.equal(serializedMeasures.includes("owner_alice"), false);

    // -------------------------------------------------------------------------
    // 6. DEC-AT-101 & DEC-AT-110: Configure AI model stub & verify BP54
    //    decision-trace dataset export (TRL JSONL + Croissant JSON-LD)!
    // -------------------------------------------------------------------------
    const conn = await okHttp<{ id: string }>(
      "models.connection.create",
      {
        preset: "openai-compatible",
        name: "Local Test Stub",
        address: stub.url,
        key: STUB_KEY,
        private: true,
      },
      admin.headers,
    );
    await okHttp("models.connection.test", { id: conn.id }, admin.headers);
    await okHttp(
      "models.default.set",
      { kind: "chat", model: { connection: conn.id, model: "gpt-4.1" } },
      admin.headers,
    );

    // 6a. DEC-AT-101 discount story:
    //     Agent recommends v1 (80%); sales lead updates to v2 (85%, stated);
    //     manager comments stated agree_with_conditions on v2 (this_case_only);
    //     minutes repeats comment with wasDerivedFrom (sameSourceGroupId);
    //     decision finalized choosing v2 -> labelled `modified_then_adopted` (preference pair, NEVER adopted)!
    const discountDec = await okHttp<DecisionRecord>(
      DECISION_CAPABILITIES.decisionCreate,
      {
        question: "Approve customer renewal discount tier for Globex?",
        typeId: "customer_discount",
        departmentId: largeDept.id,
        ownerId: owner.id,
        deciderIds: [admin.id, owner.id],
        consultedIds: [member.id],
        options: [{ title: "Globex renewal discount", summary: "80% price (20% discount), net 30" }],
      },
      owner.headers,
    );
    const optId = discountDec.options[0]!.id;

    // Agent recommends v1 over MCP (so byKind === "agent")!
    const mcpRec = await callMcp(
      DECISION_CAPABILITIES.recommend,
      {
        decisionId: discountDec.id,
        optionId: optId,
        optionVersion: 1,
        confidence: 0.78,
        whatWouldChangeIt: "If customer commits to annual prepayment at 85% price",
      },
      ownerAgent.headers,
    );
    assert.equal(mcpRec.isError, false, mcpRec.text);

    // Sales lead updates option to v2 (85% price)
    await okHttp(
      DECISION_CAPABILITIES.optionUpdate,
      {
        decisionId: discountDec.id,
        optionId: optId,
        summary: "85% price (15% discount), this order only, full year paid in advance",
      },
      owner.headers,
    );

    // Manager adds stated position `agree_with_conditions` on v2 + minutes restatement with `wasDerivedFrom`
    const managerEvidence = await okHttp<{ id: string }>(
      DECISION_CAPABILITIES.evidenceAdd,
      {
        decisionId: discountDec.id,
        kind: "position",
        stance: "agree_with_conditions",
        optionId: optId,
        optionVersion: 2,
        anchor: {
          resource: { workspace: owner.workspace, type: "decisions.decision", id: discountDec.id },
          anchor: { kind: "decision", decisionId: discountDec.id, optionId: optId, version: 2 },
        },
        assertion: "stated",
        conditions: ["this order only", "full year paid in advance"],
        scope: "this_case_only",
        summary: "85% is fine, this order only, with a full year paid in advance",
      },
      admin.headers,
    );

    const minutesRestatement = await okHttp<{ id: string }>(
      DECISION_CAPABILITIES.evidenceAdd,
      {
        decisionId: discountDec.id,
        kind: "position",
        stance: "agree_with_conditions",
        optionId: optId,
        optionVersion: 2,
        anchor: {
          resource: { workspace: owner.workspace, type: "decisions.decision", id: discountDec.id },
          anchor: { kind: "decision", decisionId: discountDec.id, optionId: optId, version: 2 },
        },
        assertion: "stated",
        derivedFrom: [managerEvidence.id],
        summary: "Minutes repeat: manager agreed to 85% with prepayment",
      },
      owner.headers,
    );

    // Also add an INFERRED evidence item (via MCP -> forced to assertion: "inferred") on this same decision!
    const inferredEv = await callMcp(
      DECISION_CAPABILITIES.evidenceAdd,
      {
        decisionId: discountDec.id,
        kind: "fact",
        optionId: optId,
        optionVersion: 2,
        anchor: {
          resource: { workspace: owner.workspace, type: "decisions.decision", id: discountDec.id },
          anchor: { kind: "decision", decisionId: discountDec.id, optionId: optId, version: 2 },
        },
        assertion: "inferred",
        summary: "Inferred causal note from agent",
      },
      ownerAgent.headers,
    );
    assert.equal(inferredEv.isError, false, inferredEv.text);

    // Also add an `unknown` outcome step evidence item (must be stripped from dataset export!).
    await okHttp(
      DECISION_CAPABILITIES.evidenceAdd,
      {
        decisionId: discountDec.id,
        kind: "outcome_step",
        outcomeStepKey: "paid",
        gradedOutcome: "unknown",
        anchor: {
          resource: { workspace: owner.workspace, type: "decisions.decision", id: discountDec.id },
          anchor: { kind: "decision", decisionId: discountDec.id },
        },
        assertion: "stated",
        summary: "ERP receipt not yet confirmed",
      },
      owner.headers,
    );

    // Finalize decision choosing v2!
    await okHttp(
      DECISION_CAPABILITIES.decide,
      {
        decisionId: discountDec.id,
        optionId: optId,
        optionVersion: 2,
        rationale: "Accepted revised 85% option with full annual prepayment.",
        scope: "this_case_only",
        conditions: ["this order only", "full year paid in advance"],
      },
      admin.headers,
    );

    // 6b. Inferred-only decision (DEC-AT-110): ONLY inferred evidence -> MUST NOT enter training targets!
    const inferredOnlyDec = await okHttp<DecisionRecord>(
      DECISION_CAPABILITIES.decisionCreate,
      {
        question: "Inferred-only draft decision",
        ownerId: owner.id,
        deciderIds: [owner.id],
        options: [{ title: "Option X", summary: "Summary X" }],
      },
      owner.headers,
    );
    await callMcp(
      DECISION_CAPABILITIES.evidenceAdd,
      {
        decisionId: inferredOnlyDec.id,
        kind: "position",
        stance: "agree",
        optionId: inferredOnlyDec.options[0]!.id,
        optionVersion: 1,
        anchor: {
          resource: { workspace: owner.workspace, type: "decisions.decision", id: inferredOnlyDec.id },
          anchor: { kind: "decision", decisionId: inferredOnlyDec.id },
        },
        assertion: "inferred",
        summary: "Unconfirmed model-inferred stance",
      },
      ownerAgent.headers,
    );
    await okHttp(
      DECISION_CAPABILITIES.decide,
      {
        decisionId: inferredOnlyDec.id,
        optionId: inferredOnlyDec.options[0]!.id,
        rationale: "Decided with only inferred evidence attached.",
      },
      owner.headers,
    );

    // 6c. Restricted / confidential decision (DEC-BP-044): MUST be excluded from training export!
    const restrictedDec = await okHttp<DecisionRecord>(
      DECISION_CAPABILITIES.decisionCreate,
      {
        question: "Confidential M&A acquisition target",
        ownerId: admin.id,
        deciderIds: [admin.id],
        sensitivityLabelId: "lbl-confidential",
        options: [{ title: "Acquire BetaCo", summary: "All-cash acquisition" }],
      },
      admin.headers,
    );
    await okHttp(
      DECISION_CAPABILITIES.decide,
      {
        decisionId: restrictedDec.id,
        optionId: restrictedDec.options[0]!.id,
        rationale: "Board approved confidential offer.",
      },
      admin.headers,
    );

    // Export decision-trace dataset!
    const exported = await okHttp<{
      purpose: string;
      trainingEligible: boolean;
      outcomeRewardTraining: boolean;
      counts: { exportedPreferencePairs: number; exportedSftSamples: number; structureOnlySamples: number; contentSamples: number };
      exclusions: {
        restrictedAudienceRetrievalOrEvalOnly: number;
        inferredOnlyEvidenceExcludedAsTarget: number;
        unknownOutcomesExcluded: number;
      };
      retrievalOrEvalOnlyDecisionIds: string[];
      sftSamples: Array<{ metadata: { decisionId: string; adoptionLabel: string; trainingTargets: Array<{ assertion: string }> } }>;
      preferencePairs: Array<{
        prompt: Array<{ role: string; content: string }>;
        chosen: Array<{ role: string; content: string }>;
        rejected: Array<{ role: string; content: string }>;
        metadata: {
          decisionId: string;
          adoptionLabel: string;
          captureMode: string;
          recommendedVersion: number;
          finalVersion: number;
          evidence: Array<{ id: string; assertion: string; eligibleAsTarget: boolean; lineage: { rootOriginId: string; wasDerivedFrom: string[]; sameSourceGroupId: string }; gradedOutcome?: string }>;
          trainingTargets: Array<{ id: string; assertion: string }>;
        };
      }>;
      trlJsonl?: { sftJsonl: string; preferencesJsonl: string; files: Array<{ path: string; sha256: string; content: string }> };
      croissant?: {
        "@context": Record<string, unknown>;
        "@type": string;
        distribution: Array<{ name: string; sha256: string }>;
        recordSet: Array<{ name: string; field: Array<{ name: string }> }>;
        openWorkspaceProvenance: { outcomeRewardTraining: boolean };
      };
    }>("models.learning.datasets.decisionTraces.export", { purpose: "training" }, admin.headers);

    // Assertions for DEC-AT-101, DEC-AT-110, DEC-BP-044:
    assert.equal(exported.outcomeRewardTraining, false, "Phase 1 MUST have zero outcome-reward training");
    assert.equal(exported.counts.contentSamples, 0, "Structure-only by default when department content capture is disabled");
    assert.ok(exported.exclusions.restrictedAudienceRetrievalOrEvalOnly >= 1);
    assert.ok(exported.retrievalOrEvalOnlyDecisionIds.includes(restrictedDec.id));
    assert.ok(exported.exclusions.inferredOnlyEvidenceExcludedAsTarget >= 1);
    assert.ok(exported.exclusions.unknownOutcomesExcluded >= 1);

    // Restricted and inferred-only decisions MUST NOT appear in training samples!
    const allExportedDecisionIds = new Set([
      ...exported.sftSamples.map((s) => s.metadata.decisionId),
      ...exported.preferencePairs.map((p) => p.metadata.decisionId),
    ]);
    assert.equal(allExportedDecisionIds.has(restrictedDec.id), false, "restricted decision must be excluded from training export");
    assert.equal(allExportedDecisionIds.has(inferredOnlyDec.id), false, "inferred-only decision must be excluded as training target");

    // Discount story MUST be exported as a DPO/ORPO preference pair (`modified_then_adopted`, NEVER `adopted`)!
    const discountPair = exported.preferencePairs.find((p) => p.metadata.decisionId === discountDec.id);
    assert.ok(discountPair, "discount story must export as a preference pair");
    assert.equal(discountPair.metadata.adoptionLabel, "modified_then_adopted");
    assert.equal(discountPair.metadata.recommendedVersion, 1);
    assert.equal(discountPair.metadata.finalVersion, 2);
    assert.equal(discountPair.metadata.captureMode, "structure_only");
    assert.equal(
      exported.sftSamples.some((s) => s.metadata.decisionId === discountDec.id && s.metadata.adoptionLabel === "adopted"),
      false,
      "modified_then_adopted recommendation must NEVER be exported as adopted",
    );

    // Verify assertion + PROV-O lineage on evidence and ZERO inferred items in trainingTargets!
    const managerRef = discountPair.metadata.evidence.find((e) => e.id === managerEvidence.id);
    const minutesRef = discountPair.metadata.evidence.find((e) => e.id === minutesRestatement.id);
    assert.ok(managerRef && minutesRef);
    assert.equal(managerRef.assertion, "stated");
    assert.equal(minutesRef.lineage.rootOriginId, managerEvidence.id);
    assert.deepEqual(minutesRef.lineage.wasDerivedFrom, [managerEvidence.id]);
    assert.equal(minutesRef.lineage.sameSourceGroupId, managerRef.lineage.sameSourceGroupId);
    assert.equal(
      discountPair.metadata.evidence.some((e) => e.gradedOutcome === "unknown"),
      false,
      "unknown outcome steps must be excluded from exported samples",
    );
    assert.ok(discountPair.metadata.trainingTargets.length >= 1);
    for (const target of discountPair.metadata.trainingTargets) {
      assert.notEqual(target.assertion, "inferred", "inferred evidence MUST NEVER appear in trainingTargets");
      assert.notEqual(target.assertion, "rejected");
    }

    // Verify valid TRL JSONL lines + Croissant JSON-LD!
    assert.ok(exported.trlJsonl);
    const prefLines = exported.trlJsonl.preferencesJsonl.trim().split("\n").filter(Boolean);
    assert.ok(prefLines.length >= 1);
    for (const line of prefLines) {
      const parsed = JSON.parse(line) as { prompt: unknown; chosen: unknown; rejected: unknown };
      assert.ok(Array.isArray(parsed.prompt) && Array.isArray(parsed.chosen) && Array.isArray(parsed.rejected));
    }
    assert.ok(exported.croissant);
    assert.equal(exported.croissant["@type"], "sc:Dataset");
    assert.ok(exported.croissant["@context"]);
    assert.ok(exported.croissant.distribution.some((f) => f.name === "train_preferences.jsonl"));
    const prefRecordSet = exported.croissant.recordSet.find((r) => r.name === "decision_trace_preference_pairs");
    assert.ok(prefRecordSet);
    const fieldNames = new Set(prefRecordSet.field.map((f) => f.name));
    assert.ok(fieldNames.has("prompt") && fieldNames.has("chosen") && fieldNames.has("rejected"));
    assert.ok(fieldNames.has("assertion") && fieldNames.has("lineage"));
    assert.equal(exported.croissant.openWorkspaceProvenance.outcomeRewardTraining, false);
  });
}
