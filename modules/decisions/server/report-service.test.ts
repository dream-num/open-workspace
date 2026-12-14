import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { Events } from "@open-workspace/server-core/events";
import type { ModelService } from "@open-workspace/server-core/models";
import { createGoalAdvisorService } from "./goal-advisor-service.ts";
import { memoryDecisionGoalsRepository } from "./goal-repository.ts";
import { createDecisionGoalsService } from "./goal-service.ts";
import { createGoalWatchService } from "./goal-watch-service.ts";
import { createGoalReportService } from "./report-service.ts";
import { memoryDecisionsRepository } from "./repository.ts";
import { createDecisionsService } from "./service.ts";

const asUser = (id: string, name: string): ExecutionContext => ({
  workspace: "ws-1",
  role: "member",
  actor: { id, name, kind: "person" },
  scopes: ["read", "write"],
  channel: "http",
  requestId: "req-rep-1",
});

test("GoalReportService generates SmartDoc, Slides, and Briefing Site with companion links, verified [E#] anchors, and fail-closed resource lookup", async () => {
  const publishedEvents: Array<{ type: string; data: Record<string, unknown> }> = [];
  const events = {
    async publish(_ctx: ExecutionContext, type: string, data: Record<string, unknown>) {
      publishedEvents.push({ type, data });
    },
  } as unknown as Events;

  const decisionsRepository = memoryDecisionsRepository();
  const goalsRepository = memoryDecisionGoalsRepository();
  const decisionsService = createDecisionsService({ repository: decisionsRepository, events });
  const goalsService = createDecisionGoalsService({
    goalsRepository,
    decisionsRepository,
    decisionsService,
    events,
    goalPolicy: () => ({
      async getPolicy() {
        return {
          workspaceId: "ws-1",
          mode: "everyone",
          groupIds: [],
          departmentIds: [],
          userIds: [],
          updatedBy: "ada",
          updatedAt: new Date().toISOString(),
          version: 1,
        };
      },
      async setPolicy() {
        return {
          workspaceId: "ws-1",
          mode: "everyone" as const,
          groupIds: [],
          departmentIds: [],
          userIds: [],
          updatedBy: "ada",
          updatedAt: new Date().toISOString(),
          version: 1,
        };
      },
      async canInitiateGoal() {
        return { allowed: true, mode: "everyone" as const };
      },
    }),
  });
  const advisorService = createGoalAdvisorService({
    goalsRepository,
    goalsService,
    decisionsRepository,
    decisionsService,
    evidenceService: undefined as unknown as Parameters<typeof createGoalAdvisorService>[0]["evidenceService"],
    stanceService: undefined as unknown as Parameters<typeof createGoalAdvisorService>[0]["stanceService"],
    policyService: undefined as unknown as Parameters<typeof createGoalAdvisorService>[0]["policyService"],
    precedentService: undefined as unknown as Parameters<typeof createGoalAdvisorService>[0]["precedentService"],
    events,
  });
  const watchService = createGoalWatchService({
    goalsRepository,
    goalsService,
    advisorService,
    decisionsRepository,
    reviewService: undefined as unknown as Parameters<typeof createGoalWatchService>[0]["reviewService"],
    events,
  });

  const executedCalls: Array<{ cap: string; input: Record<string, unknown>; idempotencyKey?: string }> = [];
  let seq = 0;
  const registry = {
    async execute(cap: string, input: Record<string, unknown>, ctx?: ExecutionContext) {
      executedCalls.push({ cap, input, idempotencyKey: ctx?.idempotencyKey });
      seq += 1;
      if (cap === "sites.project.create") return { id: `site-${seq}` };
      if (cap === "office.document.create") return { id: `file-${seq}` };
      throw new Error(`Unexpected capability: ${cap}`);
    },
  } as unknown as CapabilityRegistry;

  let modelCalled = false;
  const models = {
    async configured() {
      return true;
    },
    async generate() {
      modelCalled = true;
      return {
        text: JSON.stringify({
          executiveSummary: "Acme Q4 Quote v2 was approved by Bob under standard enterprise terms [E1].",
          keyHighlights: ["Quote sheet v2 pinned and approved [E1]"],
          risksAndConditions: ["Monitor post-approval unlock events on Acme Quote [E1]"],
          nextSteps: ["Share Briefing Site with Finance leadership"],
        }),
      };
    },
  } as unknown as ModelService;

  const reportService = createGoalReportService({
    goalsRepository,
    goalsService,
    decisionsService,
    advisorService,
    watchService,
    capabilities: () => registry,
    models: () => models,
    events,
  });

  const ada = asUser("ada", "Ada");
  const outsider = asUser("eve", "Eve");

  const goal = await goalsService.createGoal(ada, {
    title: "Approve Q4 Acme Quote",
    summary: "Finalize enterprise discount tier for Acme Corp.",
    bindings: [
      {
        resource: { workspace: "ws-1", type: "drive.file", id: "sheet-acme" },
        bindingRole: "primary_artifact",
        title: "Acme Q4 Quote.xlsx",
        pinnedRevision: "v2",
        pinnedNativeRevision: 14,
      },
    ],
  });

  // 1. Smart Doc report (model-synthesized, with outer idempotencyKey derived for nested artifact call)
  const docReport = await reportService.generateReport(
    { ...ada, idempotencyKey: "copilot.run:r1:call1" },
    {
      goalId: goal.id,
      format: "smartdoc",
      audience: "VP Sales",
      prompt: "Highlight approved pricing and audit trail",
    },
  );
  assert.equal(modelCalled, true);
  assert.equal(docReport.format, "smartdoc");
  assert.equal(docReport.resource.type, "drive.file");
  assert.equal(docReport.href, `#/file/${docReport.resource.id}`);
  assert.equal(docReport.evidenceRefs.length, 1);
  assert.equal(docReport.evidenceRefs[0]?.tag, "E1");
  assert.match(docReport.evidenceRefs[0]!.href, /viewSnapshot=1.*nativeRevision=14/);

  const docCall = executedCalls.find((c) => c.cap === "office.document.create" && c.input.kind === "smartdoc");
  assert.ok(docCall);
  assert.equal(docCall.idempotencyKey, "copilot.run:r1:call1:report-artifact");
  assert.match(String(docCall.input.text), /Acme Q4 Quote v2 was approved/);
  assert.match(String(docCall.input.text), /\[E1\]/);

  // 2. Slide deck report
  const slideReport = await reportService.generateReport(ada, {
    goalId: goal.id,
    format: "slide",
    title: "Acme Quote Board Deck",
  });
  assert.equal(slideReport.format, "slide");
  const slideCall = executedCalls.find((c) => c.cap === "office.document.create" && c.input.kind === "slide");
  assert.ok(slideCall);
  assert.ok(Array.isArray(slideCall.input.slides) && (slideCall.input.slides as unknown[]).length >= 4);

  // 3. Briefing Site auto-linking companion SmartDoc & Slides
  const siteReport = await reportService.generateReport(ada, {
    goalId: goal.id,
    format: "site",
    audience: "Executive Committee",
  });
  assert.equal(siteReport.format, "site");
  assert.equal(siteReport.resource.type, "sites.site");
  assert.equal(siteReport.href, `#/sites/${siteReport.resource.id}`);
  assert.deepEqual(new Set(siteReport.companionReportIds), new Set([docReport.id, slideReport.id]));

  const siteCall = executedCalls.find((c) => c.cap === "sites.project.create");
  assert.ok(siteCall);
  const siteFiles = siteCall.input.files as Array<{ path: string; content: string }>;
  const html = siteFiles.find((f) => f.path === "index.html")?.content ?? "";
  assert.match(html, /Companion Materials/);
  assert.match(html, /Acme Quote Board Deck/);
  assert.match(html, /viewSnapshot=1/);

  // 4. List reports & lookup by resource (fail-closed for outsiders)
  const listed = await reportService.listReports(ada, goal.id);
  assert.equal(listed.length, 3);

  const adaLookup = await reportService.reportForResource(ada, { type: "drive.file", id: docReport.resource.id });
  assert.equal(adaLookup.report?.id, docReport.id);

  const eveLookup = await reportService.reportForResource(outsider, { type: "drive.file", id: docReport.resource.id });
  assert.equal(eveLookup.report, undefined);

  // 5. Smart Doc escapes colon-prefixed tokens (`14:30`, `1:2`) so remark-directive never rejects reports
  await reportService.generateReport(ada, {
    goalId: goal.id,
    format: "smartdoc",
    title: "Q4 Review 14:30 Ratio 1:2",
  });
  const escapedCall = executedCalls.filter((c) => c.cap === "office.document.create" && c.input.kind === "smartdoc").at(-1);
  assert.ok(escapedCall);
  assert.match(String(escapedCall.input.text), /14\\:30/);
  assert.match(String(escapedCall.input.text), /1\\:2/);

  assert.equal(publishedEvents.filter((e) => e.type === "decisions.goal.report.generated").length, 4);
});
