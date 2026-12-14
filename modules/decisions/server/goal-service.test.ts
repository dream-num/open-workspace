import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { Events } from "@open-workspace/server-core/events";
import type { GoalInitiationPolicyPort } from "@open-workspace/server-core/decisions";
import { memoryDecisionEvidenceRepository } from "./evidence-repository.ts";
import { createDecisionEvidenceService } from "./evidence-service.ts";
import { createGoalAdvisorService } from "./goal-advisor-service.ts";
import { createGoalPassageSource } from "./goal-knowledge.ts";
import { memoryDecisionGoalsRepository } from "./goal-repository.ts";
import { createDecisionGoalsService } from "./goal-service.ts";
import { createGoalWatchService } from "./goal-watch-service.ts";
import { memoryDecisionsGovernanceRepository } from "./governance-repository.ts";
import { memoryDecisionsPoliciesRepository } from "./policy-repository.ts";
import { createPoliciesService } from "./policy-service.ts";
import { createPrecedentService } from "./precedent-service.ts";
import { memoryDecisionsRepository } from "./repository.ts";
import { createDecisionReviewGovernanceService } from "./review-service.ts";
import { createDecisionsService } from "./service.ts";
import { memoryDecisionStancesRepository } from "./stance-repository.ts";
import { createDecisionStanceService } from "./stance-service.ts";
import { createDecisionTypesService } from "./types-service.ts";
import { memoryDecisionBriefsRepository } from "./brief-repository.ts";
import { memoryDecisionTimeRepository } from "./time-service.ts";

function ctx(userId: string, role: "owner" | "admin" | "member" | "guest" = "member"): ExecutionContext {
  return {
    workspace: "ws-1",
    role,
    actor: { kind: "person", id: userId, name: userId },
    scopes: ["read", "write"],
    channel: "http",
    requestId: `req-${userId}`,
  };
}

function buildHarness(
  allowedInitiators: Set<string>,
  orgProfiles?: Map<string, { userId: string; name: string; email?: string; title?: string; managerId?: string | null }>,
  extra?: {
    isManagerVisibilityEnabled?: (workspace: string) => Promise<boolean>;
    onProfiles?: () => void;
    capabilities?: { execute(cap: string, input: Record<string, unknown>, context?: ExecutionContext): Promise<unknown> };
    models?: { generate(req: unknown, context: ExecutionContext): Promise<{ text: string }> };
  },
) {
  const published: Array<{ type: string; data: unknown }> = [];
  const events = {
    publish: async (_ctx: unknown, type: string, data: unknown) => { published.push({ type, data }); },
    declare: () => {},
    listen: () => () => {},
  } as unknown as Events;

  let clock = 1_700_000_000_000;
  const now = () => clock;

  const decisionsRepository = memoryDecisionsRepository();
  const evidenceRepository = memoryDecisionEvidenceRepository();
  const governanceRepository = memoryDecisionsGovernanceRepository();
  const policiesRepository = memoryDecisionsPoliciesRepository();
  const stancesRepository = memoryDecisionStancesRepository();
  const goalsRepository = memoryDecisionGoalsRepository();
  const briefsRepository = memoryDecisionBriefsRepository();
  const timeRepository = memoryDecisionTimeRepository();

  const typesService = createDecisionTypesService({
    repository: governanceRepository,
    events,
    now,
  });

  const reviewService = createDecisionReviewGovernanceService({
    decisionsRepository,
    governanceRepository,
    evidenceRepository,
    typesService,
    events,
    now,
  });

  const evidenceService = createDecisionEvidenceService({
    evidenceRepository,
    decisionsRepository,
    events,
    now,
  });

  const mockMemberships = orgProfiles
    ? ({
        async people(_ws: string, ids: string[]) {
          return ids.map((id) => ({
            id,
            name: orgProfiles.get(id)?.name ?? id,
            email: orgProfiles.get(id)?.email,
          }));
        },
        async memberProfiles() {
          extra?.onProfiles?.();
          return orgProfiles;
        },
      } as unknown as Parameters<typeof createDecisionGoalsService>[0]["memberships"])
    : undefined;

  const decisionsService = createDecisionsService({
    repository: decisionsRepository,
    events,
    memberships: mockMemberships,
    isManagerVisibilityEnabled: extra?.isManagerVisibilityEnabled,
    now,
  });

  const policyService = createPoliciesService({
    policiesRepository,
    decisionsRepository,
    events,
    requireReadableDecision: decisionsService.requireReadableDecision,
    requireEditableDecision: decisionsService.requireEditableDecision,
    now,
  });

  const precedentService = createPrecedentService({
    decisionsRepository,
    briefsRepository,
    timeRepository,
    evidenceService,
    events,
    canReadDecision: decisionsService.canReadDecisionAsync,
    canReadStoredMaterial: decisionsService.canReadStoredMaterial,
    requireReadableDecision: decisionsService.requireReadableDecision,
    requireEditableDecision: decisionsService.requireEditableDecision,
    now,
  });

  const stanceService = createDecisionStanceService({
    decisionsRepository,
    stancesRepository,
    events,
    evidencePort: () => evidenceService.evidencePort,
    now,
  });

  const goalPolicy: GoalInitiationPolicyPort = {
    async getPolicy() {
      return {
        workspaceId: "ws-1",
        mode: "scoped",
        groupIds: [],
        departmentIds: [],
        userIds: [...allowedInitiators],
        updatedBy: "admin",
        updatedAt: new Date(clock).toISOString(),
        version: 1,
      };
    },
    async setPolicy() {
      throw new Error("not used");
    },
    async canInitiateGoal(c) {
      return {
        allowed: allowedInitiators.has(c.actor.id),
        mode: "scoped",
        ...(allowedInitiators.has(c.actor.id) ? {} : { reason: "Only authorized initiators can create Decision Goals." }),
      };
    },
  };

  const goalsService = createDecisionGoalsService({
    goalsRepository,
    decisionsRepository,
    decisionsService,
    evidenceService,
    events,
    memberships: mockMemberships,
    isManagerVisibilityEnabled: extra?.isManagerVisibilityEnabled,
    capabilities: extra?.capabilities
      ? () => extra.capabilities as unknown as ReturnType<NonNullable<Parameters<typeof createDecisionGoalsService>[0]["capabilities"]>>
      : undefined,
    goalPolicy: () => goalPolicy,
    now,
  });

  const advisorService = createGoalAdvisorService({
    goalsRepository,
    goalsService,
    decisionsRepository,
    decisionsService,
    evidenceService,
    stanceService,
    policyService,
    precedentService,
    models: extra?.models
      ? () => extra.models as unknown as ReturnType<NonNullable<Parameters<typeof createGoalAdvisorService>[0]["models"]>>
      : undefined,
    capabilities: extra?.capabilities
      ? () => extra.capabilities as unknown as ReturnType<NonNullable<Parameters<typeof createGoalAdvisorService>[0]["capabilities"]>>
      : undefined,
    events,
    now,
  });

  const watchService = createGoalWatchService({
    goalsRepository,
    goalsService,
    advisorService,
    decisionsRepository,
    reviewService,
    events,
    now,
  });

  goalsService.attachAdvisorHook(advisorService.recordAdvisorFinding);
  goalsService.attachWatchHook(watchService.onResourceChanged);

  return {
    published,
    advanceClock(ms: number) { clock += ms; },
    goalsRepository,
    decisionsService,
    evidenceService,
    reviewService,
    goalsService,
    advisorService,
    watchService,
  };
}

describe("DecisionGoalsService + Advisor + Post-Decision Watch (ADR 0117)", () => {
  it("lists the caller's own decisions without enumerating reports and still resolves indirect visibility", async () => {
    let reads = 0;
    const h = buildHarness(new Set(["ada"]), new Map([["ada", { userId: "ada", name: "Ada", managerId: "bob" }]]),
      { onProfiles: () => { reads++; } });
    const goal = await h.goalsService.createGoal(ctx("ada"), { title: "Review the operating plan" });
    reads = 0;
    const own = await h.decisionsService.listDecisions(ctx("ada"), { role: "owner" });
    assert.ok(own.decisions.some(row => row.id === goal.primaryDecisionId));
    assert.equal(reads, 0);
    const reports = await h.decisionsService.listDecisions(ctx("bob"), { role: "all" });
    assert.ok(reports.decisions.some(row => row.id === goal.primaryDecisionId));
    assert.equal(reads, 1);
  });

  it("enforces initiation policy, computes shared DecisionIdentity, detects consistency mismatches, triggers watches, and archives", async () => {
    const h = buildHarness(new Set(["ada"]));

    // Non-initiator bob is blocked from creating a goal and has zero decision identity.
    const bobBefore = await h.goalsService.identityFor(ctx("bob"));
    assert.equal(bobBefore.canInitiateGoal, false);
    assert.equal(bobBefore.hasActiveCollectorIdentity, false);
    assert.equal(bobBefore.activeGoals.length, 0);

    await assert.rejects(
      () => h.goalsService.createGoal(ctx("bob"), { title: "Unauthorized goal" }),
      (err: unknown) => err instanceof WorkspaceError && err.code === "forbidden",
    );

    // Initiator ada creates a Decision Goal with bob as decider and carol as contributor.
    const goal = await h.goalsService.createGoal(ctx("ada"), {
      title: "Approve Q4 Acme Enterprise Quote",
      summary: "Finalize pricing and payment terms for Acme.",
      participants: [
        { userId: "bob", role: "decider" },
        { userId: "carol", role: "contributor" },
        { userId: "dan", role: "observer" },
      ],
      bindings: [
        {
          resource: { workspace: "ws-1", type: "drive.file", id: "quote-sheet-1" },
          bindingRole: "primary_artifact",
          title: "Acme Q4 Quote.xlsx",
          pinnedRevision: "collab:4",
          pinnedNativeRevision: 4,
        },
      ],
    });
    assert.ok(goal.primaryDecisionId);
    assert.equal(goal.participants.length, 4);

    // Check live DecisionIdentity for each role + outsider eve.
    const bobId = await h.goalsService.identityFor(ctx("bob"));
    assert.equal(bobId.hasActiveCollectorIdentity, true);
    assert.equal(bobId.hasActiveDeciderIdentity, true);
    assert.equal(bobId.activeGoals[0]?.myRole, "decider");

    const danId = await h.goalsService.identityFor(ctx("dan"));
    assert.equal(danId.hasActiveCollectorIdentity, false);
    assert.equal(danId.hasActiveDeciderIdentity, false);
    assert.equal(danId.activeGoals[0]?.myRole, "observer");

    const eveId = await h.goalsService.identityFor(ctx("eve"));
    assert.equal(eveId.activeGoals.length, 0);
    assert.equal(eveId.hasActiveCollectorIdentity, false);

    // Add option (10% discount) to primary decision, while attending-agent recap records a 15% discount & Net 60 condition from the meeting.
    const { option: opt } = await h.decisionsService.addOption(ctx("ada"), {
      decisionId: goal.primaryDecisionId!,
      title: "Standard Enterprise Option",
      summary: "Annual quote with 10% volume discount and standard Net 30 billing.",
    });

    await h.advisorService.recordAdvisorFinding(ctx("ada"), {
      goalId: goal.id,
      kind: "attending_agent_recap",
      severity: "info",
      title: "Meeting recap from Acme Pricing Call",
      summary: "Sales promised 15% discount and Net 60 payment terms during the customer call.",
      sourcePath: "attending_agent",
    });

    // Run advisor -> should detect consistency mismatch (15% vs 10%, Net 60 missing from option).
    const advisorRes = await h.advisorService.runAdvisor(ctx("ada"), goal.id);
    const mismatch = advisorRes.findings.find((f) => f.kind === "consistency_mismatch");
    assert.ok(mismatch, "expected consistency_mismatch finding");
    assert.equal(mismatch.severity, "high");

    // Decider bob finalizes the decision.
    await h.decisionsService.decide(ctx("bob"), {
      decisionId: goal.primaryDecisionId!,
      optionId: opt.id,
      rationale: "Approved v2 after aligning quote.",
    });

    // Later, the approved quote sheet is unlocked and modified to v3 -> triggers post-decision watch & brings forward BP76 review!
    h.advanceClock(60_000);
    await h.goalsService.identityPort.onResourceChanged(
      "ws-1",
      { workspace: "ws-1", type: "drive.file", id: "quote-sheet-1" },
      {
        versionNumber: 3,
        nativeRevision: 7,
        actorId: "carol",
        eventType: "drive.file.approval.unlocked",
        summary: "Approved quote sheet was unlocked and edited to v3.",
      },
    );

    const watches = await h.watchService.listWatches(ctx("ada"), goal.id, "triggered");
    assert.equal(watches.length, 1);
    assert.ok(watches[0]?.linkedReviewId, "expected watch trigger to schedule/bring forward a BP76 review");

    const findingsAfterWatch = await h.advisorService.listFindings(ctx("ada"), goal.id);
    assert.ok(findingsAfterWatch.some((f) => f.kind === "watch_triggered"));

    // Archive goal -> freezes snapshot and clears active identity.
    const archived = await h.goalsService.archiveGoal(ctx("bob"), goal.id, "Closing Q4 quote goal.");
    assert.equal(archived.state, "archived");
    assert.ok(archived.archiveSnapshot);

    const bobAfterArchive = await h.goalsService.identityFor(ctx("bob"));
    assert.equal(bobAfterArchive.activeGoals.length, 0);
    assert.equal(bobAfterArchive.hasActiveCollectorIdentity, false);
  });

  it("supports org-chart manager read-only team visibility, per-person filtering, and explicit goal sharing", async () => {
    const orgProfiles = new Map([
      ["vp", { userId: "vp", name: "VP Ops", email: "vp@acme.test", title: "VP Operations", managerId: null }],
      ["ada", { userId: "ada", name: "Ada Lovelace", email: "ada@acme.test", title: "Deal Lead", managerId: "vp" }],
      ["junior", { userId: "junior", name: "Junior Analyst", email: "junior@acme.test", title: "Analyst", managerId: "ada" }],
      ["katherine", { userId: "katherine", name: "Katherine Johnson", email: "katherine@acme.test", managerId: null }],
      ["eve", { userId: "eve", name: "Eve Outsider", email: "eve@acme.test", managerId: null }],
    ]);
    const h = buildHarness(new Set(["ada", "junior"]), orgProfiles);

    const adaGoal = await h.goalsService.createGoal(ctx("ada"), { title: "Ada Q4 Enterprise Pricing" });
    const juniorGoal = await h.goalsService.createGoal(ctx("junior"), { title: "Junior Vendor Renewal" });

    // VP sees both direct report (ada) and skip-level report (junior) under scope="team" & can filter by memberId.
    const vpTeam = await h.goalsService.listGoalsWithMeta(ctx("vp"), { scope: "team" });
    assert.equal(vpTeam.teamMembers.length, 2);
    assert.equal(vpTeam.goals.length, 2);

    const vpOnlyAda = await h.goalsService.listGoalsWithMeta(ctx("vp"), { scope: "team", memberId: "ada" });
    assert.equal(vpOnlyAda.goals.length, 1);
    assert.equal(vpOnlyAda.goals[0]?.id, adaGoal.id);

    // Manager can read subordinate goal read-only, but CANNOT mutate or archive it.
    const vpRead = await h.goalsService.getGoal(ctx("vp"), juniorGoal.id);
    assert.equal(vpRead.title, "Junior Vendor Renewal");
    await assert.rejects(
      () => h.goalsService.archiveGoal(ctx("vp"), juniorGoal.id),
      (err: unknown) => err instanceof WorkspaceError && err.code === "forbidden",
    );

    // Unrelated peer Eve sees zero goals even if passing memberId="ada", and cannot open getGoal.
    const eveList = await h.goalsService.listGoalsWithMeta(ctx("eve"), { scope: "all", memberId: "ada" });
    assert.equal(eveList.goals.length, 0);
    assert.equal(eveList.teamMembers.length, 0);
    await assert.rejects(
      () => h.goalsService.getGoal(ctx("eve"), adaGoal.id),
      (err: unknown) => err instanceof WorkspaceError && err.code === "forbidden",
    );

    // Sharing adaGoal with Katherine as observer makes it appear in Katherine's "shared" scope & lets her read the linked decision.
    await h.goalsService.setParticipants(ctx("ada"), adaGoal.id, [
      { userId: "katherine", role: "observer" },
    ]);
    const kathShared = await h.goalsService.listGoalsWithMeta(ctx("katherine"), { scope: "shared" });
    assert.equal(kathShared.goals.length, 1);
    assert.equal(kathShared.goals[0]?.id, adaGoal.id);
    const kathMine = await h.goalsService.listGoalsWithMeta(ctx("katherine"), { scope: "mine" });
    assert.equal(kathMine.goals.length, 0);
    const linkedDec = await h.decisionsService.getDecision(ctx("katherine"), adaGoal.primaryDecisionId!);
    assert.equal(linkedDec.id, adaGoal.primaryDecisionId);

    // Knowledge / Ontology PassageSource enforces live read permissions fail-closed.
    const passageSource = createGoalPassageSource({
      goalsRepository: h.goalsRepository,
      goalsService: h.goalsService,
    });
    const goalRef = { workspace: "ws-1", type: "decisions.goal", id: adaGoal.id };
    const [vpRev, eveRev, kathRev] = await Promise.all([
      passageSource.readableRevisions(ctx("vp"), [goalRef]),
      passageSource.readableRevisions(ctx("eve"), [goalRef]),
      passageSource.readableRevisions(ctx("katherine"), [goalRef]),
    ]);
    assert.ok(vpRev[0], "manager should read goal in Knowledge/Ontology");
    assert.equal(eveRev[0], undefined, "outsider must not read goal in Knowledge/Ontology");
    assert.ok(kathRev[0], "shared observer should read goal in Knowledge/Ontology");
    const snapshot = await passageSource.read(goalRef);
    assert.ok(snapshot && snapshot.passages[0]?.text.includes("Ada Q4 Enterprise Pricing"));
  });

  it("respects managerVisibility toggle, supports OA approval initiation + ontology events, and syncs manager access on linked Decisions", async () => {
    const orgProfiles = new Map([
      ["vp", { userId: "vp", name: "VP Ops", managerId: null }],
      ["ada", { userId: "ada", name: "Ada Lovelace", managerId: "vp" }],
      ["eve", { userId: "eve", name: "Eve", managerId: null }],
    ]);
    let managerVisibility = true;
    const executed: Array<{ cap: string; input: Record<string, unknown> }> = [];
    const h = buildHarness(new Set(["ada"]), orgProfiles, {
      isManagerVisibilityEnabled: async () => managerVisibility,
      capabilities: {
        async execute(cap: string, input: Record<string, unknown>) {
          executed.push({ cap, input });
          if (cap === "approvals.request.create") {
            return { id: "apr-100", title: String(input.title ?? "Quote OA Approval"), status: "pending" };
          }
          return {};
        },
      },
    });

    const goal = await h.goalsService.createGoal(ctx("ada"), {
      title: "Q4 Deal Desk",
      bindings: [{ resource: { workspace: "ws-1", type: "drive.file", id: "quote-1" }, bindingRole: "primary_artifact", title: "Quote.xlsx" }],
    });

    // When managerVisibility=true, VP can read BOTH Ada's Goal AND its linked Decision!
    const vpDecision = await h.decisionsService.getDecision(ctx("vp"), goal.primaryDecisionId!);
    assert.equal(vpDecision.id, goal.primaryDecisionId);

    // Start OA approval directly from the Decision Goal -> binds approvals.request & emits ontology resource.bound event!
    const started = await h.goalsService.startGoalApproval(ctx("ada"), {
      goalId: goal.id,
      templateId: "tpl-discount",
      formValues: { discountPct: 12, amount: 88000 },
    });
    assert.equal(started.binding.resource.type, "approvals.request");
    assert.equal(started.binding.resource.id, "apr-100");
    assert.equal(started.binding.bindingRole, "approval");
    assert.ok(executed.some((c) => c.cap === "approvals.request.create" && Array.isArray(c.input.attachments)));
    assert.ok(h.published.some((e) => e.type === "decisions.goal.resource.bound" && (e.data as Record<string, unknown>).resourceType === "approvals.request"));
    assert.ok(h.published.some((e) => e.type === "decisions.goal.approval.linked" && (e.data as Record<string, unknown>).approvalRequestId === "apr-100"));

    // Turning OFF managerVisibility immediately blocks VP from both Goal & linked Decision!
    managerVisibility = false;
    await assert.rejects(
      () => h.goalsService.getGoal(ctx("vp"), goal.id),
      (err: unknown) => err instanceof WorkspaceError && err.code === "forbidden",
    );
    await assert.rejects(
      () => h.decisionsService.getDecision(ctx("vp"), goal.primaryDecisionId!),
      (err: unknown) => err instanceof WorkspaceError && err.code === "not_found",
    );
  });

  it("auto-resolves stale rule findings once fixed and produces LLM-backed AI Advisor findings when models are configured", async () => {
    let modelCalls = 0;
    const h = buildHarness(new Set(["ada"]), undefined, {
      models: {
        async generate() {
          modelCalls += 1;
          return {
            text: JSON.stringify({
              findings: [
                {
                  kind: "counter_argument",
                  severity: "warning",
                  title: "Annual prepay clause lacks late-payment remedy",
                  summary: "Confirm whether the 12% enterprise discount reverts to list price if annual prepay is delayed beyond 30 days.",
                },
              ],
            }),
          };
        },
      },
    });

    const goal = await h.goalsService.createGoal(ctx("ada"), {
      title: "Approve Acme Q4 Pricing",
      participants: [{ userId: "grace", role: "decider" }],
      bindings: [{ resource: { workspace: "ws-1", type: "drive.file", id: "quote-1" }, bindingRole: "primary_artifact", title: "Quote.xlsx" }],
    });

    // First advisor run flags missing pinned version (rule) AND generates LLM-backed finding (model)!
    const first = await h.advisorService.runAdvisor(ctx("ada"), goal.id);
    assert.equal(first.usedModel, true);
    assert.equal(modelCalls, 1);
    assert.ok(first.findings.some((f) => f.title === "Primary artifact has no pinned version" && f.status === "open"));
    assert.ok(first.findings.some((f) => f.sourcePath === "model" && f.title.includes("late-payment remedy")));

    // Pin version v1 on primary artifact and re-run advisor -> stale rule finding auto-resolves!
    await h.goalsService.bindResource(ctx("ada"), goal.id, {
      resource: { workspace: "ws-1", type: "drive.file", id: "quote-1" },
      bindingRole: "primary_artifact",
      title: "Quote.xlsx",
      pinnedRevision: "v1",
      pinnedNativeRevision: 1,
    });
    const second = await h.advisorService.runAdvisor(ctx("ada"), goal.id);
    const pinFinding = second.findings.find((f) => f.title === "Primary artifact has no pinned version");
    assert.equal(pinFinding?.status, "resolved");
    // Does not spam duplicate LLM findings while an open model finding already exists.
    assert.equal(modelCalls, 1);
  });
});
