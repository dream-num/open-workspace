import assert from "node:assert/strict";
import { test } from "node:test";
import { flowEvents } from "@open-workspace/automation-contracts";
import { durableEvents } from "@open-workspace/automation-contracts/durable";
import { approvalStarterTemplates, type ApprovalChainSpec } from "@open-workspace/core/approvals";
import type { ExecutionContext } from "@open-workspace/core/context";
import { createTimeService, epochMilliseconds, fixedClock } from "@open-workspace/intl/time";
import { createRegistry } from "@open-workspace/server-core/capabilities";
import { createEvents } from "@open-workspace/server-core/events";
import { memoryOutbox } from "@open-workspace/server-core/events/repository";
import { createTasks } from "@open-workspace/server-core/tasks";
import { memoryTasks } from "@open-workspace/server-core/tasks/memory";
import { APPROVAL_FLOW_STEP, compileApprovalCondition, compileApprovalTemplateFlow, createApprovalFlowEngine } from "./approval-flows.ts";
import { evaluate, parse } from "@open-workspace/automation-contracts/expression";
import { memoryAutomation } from "./memory.ts";
import { startRunner, type EngineStep } from "./runner.ts";
import { workflowSchemaError } from "./schema.ts";

const ada = { id: "ada", name: "Ada" };
const linus = { id: "linus", name: "Linus" };
const carol = { id: "carol", name: "Carol" };

const person = (who: { id: string; name: string }): ExecutionContext => ({
  workspace: "default",
  role: "member",
  actor: { ...who, kind: "person" },
  scopes: ["read", "write"],
  channel: "http",
  requestId: "approval-flow-test",
});

function createHarness() {
  const clock = fixedClock("2026-06-01T10:00:00.000Z");
  const now = () => epochMilliseconds(clock.now());
  const time = createTimeService({ clock });
  const repository = memoryAutomation();
  const taskStore = memoryTasks();
  const outbox = memoryOutbox();
  const tasks = createTasks({ repository: taskStore, now });
  tasks.defineQueue({
    name: "automation",
    concurrency: 4,
    timeoutMs: 60_000,
    maxWaiting: 1000,
    maxWaitingPerOrganization: 1000,
    organizationShare: 4,
  });
  const events = createEvents({ outbox, tasks, now });
  events.declare("automation", [...Object.values(flowEvents), ...Object.values(durableEvents)]);
  const registry = createRegistry();
  const steps: Record<string, EngineStep> = {};
  const runner = startRunner({
    repository,
    tasks,
    events,
    registry,
    now,
    time,
    steps,
    blocked: async () => [],
    waitDays: async () => 30,
    limits: async () => ({
      runsPerDay: 6000,
      steps: 200,
      loop: 50,
      aiSteps: 0,
      pauseAfterFailedRuns: 0,
      pauseAfterFailingDays: 0,
    }),
  });
  const engine = createApprovalFlowEngine({
    repository,
    runner,
    flows: {
      create: async () => {
        throw new Error("no drive");
      },
      update: async () => {
        throw new Error("no drive");
      },
    },
    durableCapabilities: [],
    waitDays: async () => 30,
    now,
  });
  steps[APPROVAL_FLOW_STEP] = engine.engineStep;
  registry.register([engine.stepCapability]);

  const work = async () => {
    for (let pass = 0; pass < 12; pass++) {
      await events.dispatch();
      await tasks.tick();
      await tasks.idle();
    }
  };

  return { repository, engine, work, now };
}

test("all 5 approval starter templates compile into valid Open Workflow DSL 1.0 flow documents", () => {
  for (const starter of approvalStarterTemplates) {
    const doc = compileApprovalTemplateFlow("default", {
      templateId: `tpl-${starter.slug}`,
      slug: starter.slug,
      name: starter.name,
      version: 1,
      stepLabels: [],
      chainSpec: starter.chainSpec,
      formSchema: starter.formSchema,
      ...(starter.specialCases?.timeouts ? { timeoutConfig: starter.specialCases.timeouts } : {}),
    });
    assert.equal(workflowSchemaError(doc), undefined, `Starter ${starter.slug} must compile to a schema-valid FlowDocument`);
    assert.equal((doc.schedule as { on?: { one?: { with?: { type?: string } } } })?.on?.one?.with?.type, "form.submitted");
    assert.equal((doc.document.metadata as { kind?: string } | undefined)?.kind, "approval_template");
  }
});

test("real Flows engine runs multi-step approval chain with conditional branching from start -> waiting -> done", async () => {
  const { repository, engine, work } = createHarness();
  const chainSpec: ApprovalChainSpec = {
    nodes: [
      { id: "mgr", kind: "step", label: "Manager", mode: "any_one", target: { kind: "users", userIds: [linus.id] } },
      {
        id: "amount-branch",
        kind: "branch",
        label: "Amount tier",
        branches: [
          {
            id: "high",
            label: "Over 5000",
            when: { kind: "leaf", field: "amount", op: "gt", value: 5000 },
            steps: [{ id: "cfo", kind: "step", label: "CFO Sign-Off", mode: "any_one", target: { kind: "users", userIds: [carol.id] } }],
          },
        ],
        defaultSteps: [
          { id: "ops", kind: "step", label: "Finance Ops", mode: "any_one", target: { kind: "users", userIds: [linus.id] } },
        ],
      },
    ],
  };

  const synced = await engine.port.syncTemplateFlow(person(ada), {
    templateId: "tpl-exp",
    slug: "expense-branch",
    name: "Expense Branch",
    version: 1,
    stepLabels: ["Manager", "CFO Sign-Off"],
    chainSpec,
  });

  const started = await engine.port.startApprovalRun!(person(ada), {
    flowId: synced.flowId,
    templateId: "tpl-exp",
    templateSlug: "expense-branch",
    templateName: "Expense Branch",
    templateVersion: 1,
    requestId: "req-1",
    title: "Big Expense",
    requesterId: ada.id,
    requesterName: ada.name,
    formValues: { amount: 8500, category: "Software" },
    contextData: { amount: 8500, currency: "USD" },
    steps: [
      { stepId: "step-mgr-1", stepSpecId: "mgr", stepOrder: 0, label: "Manager", mode: "any_one", status: "active", assignedUserIds: [linus.id] },
      { stepId: "step-cfo-1", stepSpecId: "cfo", stepOrder: 1, label: "CFO Sign-Off", mode: "any_one", status: "waiting", assignedUserIds: [carol.id] },
    ],
    chainSpec,
  });

  await work();
  const afterStart = await engine.port.getApprovalRun!(person(ada), started.flowRunId);
  assert.equal(afterStart?.state, "waiting", "Flow run MUST pause in waiting state at Step 1 (Manager)");

  // Approve Step 1 -> flow evaluates conditional switch (amount > 5000) and pauses at CFO Sign-Off!
  await engine.port.advanceApprovalRun!(person(linus), {
    flowRunId: started.flowRunId,
    requestId: "req-1",
    stepId: "step-mgr-1",
    outcome: "approved",
    decidedBy: linus,
  });
  await work();

  const afterStep1 = await engine.port.getApprovalRun!(person(ada), started.flowRunId);
  const rawRun1 = await repository.documentRun("default", started.flowRunId);
  assert.equal(afterStep1?.state, "waiting", `Flow run MUST advance through conditional branch and wait at CFO step (error=${JSON.stringify(rawRun1?.error)})`);
  assert.ok(
    afterStep1?.steps.some((s) => s.state === "done" && (s.output as { stepId?: string } | undefined)?.stepId === "step-mgr-1"),
    "Manager step MUST be recorded as done on the Flow run",
  );
  assert.ok(
    afterStep1?.steps.some((s) => s.state === "waiting" && s.name.startsWith("wait_cfo")),
    "CFO branch step MUST be waiting on the Flow run",
  );

  // Approve Step 2 -> flow completes cleanly to done!
  await engine.port.advanceApprovalRun!(person(carol), {
    flowRunId: started.flowRunId,
    requestId: "req-1",
    stepId: "step-cfo-1",
    outcome: "approved",
    decidedBy: carol,
  });
  await work();

  const finalRun = await engine.port.getApprovalRun!(person(ada), started.flowRunId);
  assert.equal(finalRun?.state, "done", "Flow run MUST reach done once all approval steps complete");
  assert.ok(
    finalRun?.steps.some((s) => s.state === "done" && (s.output as { stepId?: string } | undefined)?.stepId === "step-cfo-1"),
    "CFO step MUST be recorded as done",
  );
});

test("real Flows engine short-circuits immediately on declined step and handles pre-settled decisions race-free", async () => {
  const { repository, engine, work } = createHarness();
  const chainSpec: ApprovalChainSpec = {
    nodes: [
      { id: "s1", kind: "step", label: "First", mode: "any_one", target: { kind: "users", userIds: [linus.id] } },
      { id: "s2", kind: "step", label: "Second", mode: "any_one", target: { kind: "users", userIds: [carol.id] } },
    ],
  };

  // Race-free pre-settlement: advanceApprovalRun called BEFORE initial task ticks!
  const started = await engine.port.startApprovalRun!(person(ada), {
    templateId: "tpl-decline",
    templateSlug: "decline-short-circuit",
    templateName: "Decline Short Circuit",
    templateVersion: 1,
    requestId: "req-decline",
    title: "Declined Request",
    requesterId: ada.id,
    requesterName: ada.name,
    formValues: {},
    contextData: {},
    steps: [
      { stepId: "step-1", stepSpecId: "s1", stepOrder: 0, label: "First", mode: "any_one", status: "active", assignedUserIds: [linus.id] },
      { stepId: "step-2", stepSpecId: "s2", stepOrder: 1, label: "Second", mode: "any_one", status: "waiting", assignedUserIds: [carol.id] },
    ],
    chainSpec,
  });

  // Settle Step 1 as declined immediately (before work() runs the queued task!)
  await engine.port.advanceApprovalRun!(person(linus), {
    flowRunId: started.flowRunId,
    requestId: "req-decline",
    stepId: "step-1",
    outcome: "declined",
    decidedBy: linus,
    comment: "Not budgeted",
  });
  await work();

  const finalRun = await engine.port.getApprovalRun!(person(ada), started.flowRunId);
  assert.equal(finalRun?.state, "done", "Declined step MUST short-circuit the flow run to done");
  assert.ok(
    !finalRun?.steps.some((s) => s.name.startsWith("wait_s2")),
    "Second step MUST NOT execute after Step 1 declined",
  );
});

test("compileApprovalCondition handles all operators, booleans, arrays, objects, and $requester fields cleanly", () => {
  const scope = {
    input: null,
    variables: {
      workflow: {
        input: {
          formValues: {
            amount: 5000,
            expenseObj: { amount: 2500 },
            flag: false,
            category: "Travel",
            tags: ["urgent", "Q4", 42],
            notes: "Board Approved",
          },
          contextData: {
            "$requester.departmentId": "dept-eng",
            amount: 5000,
          },
        },
      },
    },
  };
  const evalCond = (expr: Parameters<typeof compileApprovalCondition>[0]) =>
    Boolean(evaluate(parse(compileApprovalCondition(expr)), scope));

  assert.equal(evalCond({ kind: "leaf", field: "amount", op: "gte", value: 5000 }), true);
  assert.equal(evalCond({ kind: "leaf", field: "amount", op: "gt", value: 5000 }), false);
  assert.equal(evalCond({ kind: "leaf", field: "expenseObj", op: "lt", value: 3000 }), true);
  assert.equal(evalCond({ kind: "leaf", field: "expenseObj", op: "lte", value: 2500 }), true);
  assert.equal(evalCond({ kind: "leaf", field: "flag", op: "eq", value: false }), true);
  assert.equal(evalCond({ kind: "leaf", field: "category", op: "eq", value: "travel" }), true);
  assert.equal(evalCond({ kind: "leaf", field: "category", op: "neq", value: "hardware" }), true);
  assert.equal(evalCond({ kind: "leaf", field: "category", op: "in", value: ["Software", "travel"] }), true);
  assert.equal(evalCond({ kind: "leaf", field: "tags", op: "contains", value: "q4" }), true);
  assert.equal(evalCond({ kind: "leaf", field: "notes", op: "contains", value: "approved" }), true);
  assert.equal(evalCond({ kind: "leaf", field: "$requester.departmentId", op: "eq", value: "dept-eng" }), true);
  assert.equal(
    evalCond({
      kind: "and",
      conditions: [
        { kind: "leaf", field: "amount", op: "gte", value: 1000 },
        { kind: "not", condition: { kind: "leaf", field: "category", op: "eq", value: "office" } },
      ],
    }),
    true,
  );
  assert.equal(
    evalCond({
      kind: "or",
      conditions: [
        { kind: "leaf", field: "amount", op: "gt", value: 99999 },
        { kind: "leaf", field: "category", op: "eq", value: "Travel" },
      ],
    }),
    true,
  );
});

test("real Flows engine executes expanded multi-level DoA steps via baseStepSpecId (waiting L1 -> waiting L2 -> done)", async () => {
  const { engine, work } = createHarness();
  const chainSpec: ApprovalChainSpec = {
    nodes: [
      {
        id: "doa-chain",
        kind: "step",
        label: "Manager DoA Chain",
        mode: "any_one",
        target: {
          kind: "manager_chain",
          stopRule: { kind: "until_approval_limit", source: "manager_chain", maxLevels: 5, currency: "USD" },
        },
      },
    ],
  };

  const started = await engine.port.startApprovalRun!(person(ada), {
    templateId: "tpl-doa",
    templateSlug: "purchase-doa",
    templateName: "Purchase DoA",
    templateVersion: 1,
    requestId: "req-doa-1",
    title: "Server Rack Purchase",
    requesterId: ada.id,
    requesterName: ada.name,
    formValues: { totalAmount: 25000 },
    contextData: { amount: 25000, currency: "USD" },
    steps: [
      {
        stepId: "step-doa-lvl1",
        stepSpecId: "doa-chain:doa:1",
        baseStepSpecId: "doa-chain",
        stepOrder: 0,
        label: "Manager DoA Chain (Manager level 1)",
        mode: "any_one",
        status: "active",
        assignedUserIds: [linus.id],
      },
      {
        stepId: "step-doa-lvl2",
        stepSpecId: "doa-chain:doa:2",
        baseStepSpecId: "doa-chain",
        stepOrder: 1,
        label: "Manager DoA Chain (DoA authority met)",
        mode: "any_one",
        status: "waiting",
        assignedUserIds: [carol.id],
      },
    ],
    chainSpec,
  });

  await work();
  const atLevel1 = await engine.port.getApprovalRun!(person(ada), started.flowRunId);
  assert.equal(atLevel1?.state, "waiting", "Expanded DoA chain MUST pause at Level 1 instead of skipping suffixed stepSpecId");

  await engine.port.advanceApprovalRun!(person(linus), {
    flowRunId: started.flowRunId,
    requestId: "req-doa-1",
    stepId: "step-doa-lvl1",
    outcome: "approved",
    decidedBy: linus,
  });
  await work();

  const atLevel2 = await engine.port.getApprovalRun!(person(ada), started.flowRunId);
  assert.equal(atLevel2?.state, "waiting", "Expanded DoA chain MUST advance to Level 2 and pause in waiting");
  assert.ok(
    atLevel2?.steps.some((s) => s.state === "done" && (s.output as { stepId?: string } | undefined)?.stepId === "step-doa-lvl1"),
    "Level 1 DoA step MUST be recorded as done",
  );

  await engine.port.advanceApprovalRun!(person(carol), {
    flowRunId: started.flowRunId,
    requestId: "req-doa-1",
    stepId: "step-doa-lvl2",
    outcome: "approved",
    decidedBy: carol,
  });
  await work();

  const done = await engine.port.getApprovalRun!(person(ada), started.flowRunId);
  assert.equal(done?.state, "done", "Expanded DoA chain MUST complete after Level 2 approval");
  assert.ok(
    done?.steps.some((s) => s.state === "done" && (s.output as { stepId?: string } | undefined)?.stepId === "step-doa-lvl2"),
    "Level 2 DoA step MUST be recorded as done",
  );
});

test("real Flows engine waits for dynamically inserted step from insertApprovalStep (addApprover after_current)", async () => {
  const { engine, work } = createHarness();
  const chainSpec: ApprovalChainSpec = {
    nodes: [
      { id: "mgr", kind: "step", label: "Manager", mode: "any_one", target: { kind: "users", userIds: [linus.id] } },
    ],
  };

  const started = await engine.port.startApprovalRun!(person(ada), {
    templateId: "tpl-insert",
    templateSlug: "dynamic-insert",
    templateName: "Dynamic Insert",
    templateVersion: 1,
    requestId: "req-insert-1",
    title: "Dynamic Review Request",
    requesterId: ada.id,
    requesterName: ada.name,
    formValues: {},
    contextData: {},
    steps: [
      { stepId: "step-mgr-1", stepSpecId: "mgr", baseStepSpecId: "mgr", stepOrder: 0, label: "Manager", mode: "any_one", status: "active", assignedUserIds: [linus.id] },
    ],
    chainSpec,
  });
  await work();
  assert.equal((await engine.port.getApprovalRun!(person(ada), started.flowRunId))?.state, "waiting");

  const ins = await engine.port.insertApprovalStep!(person(linus), {
    flowRunId: started.flowRunId,
    afterStepId: "step-mgr-1",
    step: { stepId: "step-extra-2", label: "Security Sign-Off", assignedUserIds: [carol.id] },
  });
  assert.equal(ins.inserted, true);

  await engine.port.advanceApprovalRun!(person(linus), {
    flowRunId: started.flowRunId,
    requestId: "req-insert-1",
    stepId: "step-mgr-1",
    outcome: "approved",
    decidedBy: linus,
  });
  await work();

  const waitingOnExtra = await engine.port.getApprovalRun!(person(ada), started.flowRunId);
  assert.equal(waitingOnExtra?.state, "waiting", "Flow run MUST pause for dynamically inserted after_current step instead of finishing early");

  await engine.port.advanceApprovalRun!(person(carol), {
    flowRunId: started.flowRunId,
    requestId: "req-insert-1",
    stepId: "step-extra-2",
    outcome: "approved",
    decidedBy: carol,
  });
  await work();

  const done = await engine.port.getApprovalRun!(person(ada), started.flowRunId);
  assert.equal(done?.state, "done");
  assert.ok(
    done?.steps.some((s) => s.state === "done" && (s.output as { stepId?: string } | undefined)?.stepId === "step-extra-2"),
    "Inserted after_current step MUST be completed in Flow run history",
  );
});
