import { createHash, randomUUID } from "node:crypto";
import { flowDslVersion, type FlowDocument, type FlowTask, type FlowTasks } from "@open-workspace/automation-contracts";
import {
  approvalFormFieldsOf,
  type ApprovalChainNode,
  type ApprovalChainSpec,
  type ApprovalConditionExpr,
  type ApprovalStepSpec,
} from "@open-workspace/core/approvals";
import type { CapabilityDefinition } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type {
  AdvanceApprovalRunInput,
  ApprovalFlowPort,
  ApprovalFlowRunSnapshot,
  FlowDecisionSummary,
  InsertApprovalStepInput,
  StartApprovalRunInput,
  SyncTemplateFlowInput,
} from "@open-workspace/server-core/approvals";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { Documents } from "@open-workspace/server-core/documents";
import { workflowSchemaError } from "./schema.ts";
import type { AutomationRepository, DocumentFlow, DocumentRun, RunWait } from "./repository.ts";
import type { EngineStep, EngineStepResult, startRunner } from "./runner.ts";

/*
 * Real Flows Engine execution for BP55 Approvals (Owner Decision A4, Part B.3):
 * - Compiles every ApprovalTemplate's `chainSpec` (steps, nested conditional branches, default branches,
 *   DoA/manager-chain expansion slots) into a valid Open Workflow DSL 1.0 `FlowDocument` with a
 *   `form.submitted` starter and `automation.approvals.step` wait steps.
 * - Executes approval chains on the real Flows engine (`modules/automation/server/runner.ts`), pausing
 *   durably in `waiting` state via `RunWait` at each human approval step and resuming deterministically
 *   on decision, return, withdrawal, auto-pass, or SLA expiration until reaching terminal completion.
 */

export const APPROVAL_FLOW_STEP = "automation.approvals.step";
const APPROVAL_WAIT_EVENT = "automation.approvals.step.settled";
const DAY_MS = 24 * 60 * 60 * 1000;

export const approvalStepWaitKey = (stepId: string) => `approval:${stepId}`;

function safeTaskName(raw: string, counter: { n: number }): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_]+/g, "_").replace(/^_+/, "");
  const prefix = cleaned && /^[a-zA-Z]/.test(cleaned) ? cleaned.slice(0, 36) : `step_${cleaned.slice(0, 28)}`;
  return `${prefix}_${++counter.n}`;
}

/** Compiles a BP55 `ApprovalConditionExpr` into an Open Workflow DSL jq expression evaluated by `runner.ts`. */
export function compileApprovalCondition(expr: ApprovalConditionExpr): string {
  if (expr.kind === "and") {
    if (!expr.conditions.length) return "true";
    return `(${expr.conditions.map(compileApprovalCondition).join(" and ")})`;
  }
  if (expr.kind === "or") {
    if (!expr.conditions.length) return "false";
    return `(${expr.conditions.map(compileApprovalCondition).join(" or ")})`;
  }
  if (expr.kind === "not") {
    return `((${compileApprovalCondition(expr.condition)}) | not)`;
  }

  const key = JSON.stringify(expr.field);
  const rawExpr = expr.field.startsWith("$")
    ? `$workflow.input.contextData[${key}]`
    : `(if ($workflow.input.formValues | has(${key})) then $workflow.input.formValues[${key}] else $workflow.input.contextData[${key}] end)`;
  const numericExpr = `(${rawExpr} | if type == "object" and has("amount") then .amount elif type == "object" and has("total") then .total elif type == "number" then (.) else null end)`;

  switch (expr.op) {
    case "gt": {
      const bound = Number(expr.value);
      return Number.isFinite(bound) ? `((${numericExpr}) != null and (${numericExpr}) > ${bound})` : "false";
    }
    case "gte": {
      const bound = Number(expr.value);
      return Number.isFinite(bound) ? `((${numericExpr}) != null and (${numericExpr}) >= ${bound})` : "false";
    }
    case "lt": {
      const bound = Number(expr.value);
      return Number.isFinite(bound) ? `((${numericExpr}) != null and (${numericExpr}) < ${bound})` : "false";
    }
    case "lte": {
      const bound = Number(expr.value);
      return Number.isFinite(bound) ? `((${numericExpr}) != null and (${numericExpr}) <= ${bound})` : "false";
    }
    case "eq": {
      const expectedLit = JSON.stringify(expr.value ?? null);
      const expectedLower = JSON.stringify(String(expr.value ?? "").toLowerCase());
      return `(((${rawExpr}) == ${expectedLit}) or ((${rawExpr}) != null and (((${rawExpr}) | tostring | ascii_downcase) == ${expectedLower})))`;
    }
    case "neq": {
      const expectedLit = JSON.stringify(expr.value ?? null);
      const expectedLower = JSON.stringify(String(expr.value ?? "").toLowerCase());
      return `(((${rawExpr}) != ${expectedLit}) and ((${rawExpr}) == null or (((${rawExpr}) | tostring | ascii_downcase) != ${expectedLower})))`;
    }
    case "in": {
      const list = Array.isArray(expr.value) ? expr.value : [];
      if (!list.length) return "false";
      const checks = list.map((item) => {
        const lit = JSON.stringify(item ?? null);
        const low = JSON.stringify(String(item ?? "").toLowerCase());
        return `(((${rawExpr}) == ${lit}) or ((${rawExpr}) != null and (((${rawExpr}) | tostring | ascii_downcase) == ${low})))`;
      });
      return `(${checks.join(" or ")})`;
    }
    case "contains": {
      const lit = JSON.stringify(expr.value ?? "");
      const low = JSON.stringify(String(expr.value ?? "").toLowerCase());
      return `((${rawExpr}) | if . == null then false elif type == "array" then ((map(select((. == ${lit}) or ((tostring | ascii_downcase) == ${low}))) | length) > 0) else (tostring | ascii_downcase | contains(${low})) end)`;
    }
    default:
      return "false";
  }
}

function compileStepTask(
  step: Pick<ApprovalStepSpec, "id" | "label" | "mode" | "target" | "timeoutHours">,
  counter: { n: number },
): Record<string, FlowTask> {
  const loopName = safeTaskName(`approval_${step.id}`, counter);
  const waitName = safeTaskName(`wait_${step.id}`, counter);
  const checkName = safeTaskName(`check_${step.id}`, counter);
  const specIdLit = JSON.stringify(step.id);

  return {
    [loopName]: {
      for: {
        each: "stepId",
        in: `\${ $workflow.input.stepsBySpecId[${specIdLit}] // [] }`,
        at: "stepIndex",
      },
      do: [
        {
          [waitName]: {
            call: `${APPROVAL_FLOW_STEP}:1@default`,
            with: {
              requestId: "${ $workflow.input.requestId }",
              stepId: "${ $stepId }",
              stepSpecId: step.id,
              label: step.label,
              mode: step.mode,
            },
            export: {
              as: "${ $context + { lastOutcome: .outcome, lastStepId: .stepId } }",
            },
          },
        },
        {
          [checkName]: {
            switch: [
              {
                stopOnTerminal: {
                  when: '${ $context.lastOutcome == "declined" or $context.lastOutcome == "returned" or $context.lastOutcome == "withdrawn" or $context.lastOutcome == "expired" }',
                  then: "end",
                },
              },
              {
                continueChain: {
                  then: "continue",
                },
              },
            ],
          },
        },
      ],
      metadata: {
        label: step.label,
        approvalStepSpecId: step.id,
        mode: step.mode,
        targetKind: step.target.kind,
      },
    } as FlowTask,
  };
}

function compileNodes(nodes: readonly ApprovalChainNode[], counter: { n: number }): FlowTasks {
  const out: FlowTasks = [];
  for (const node of nodes) {
    if (node.kind === "step") {
      out.push(compileStepTask(node, counter));
      continue;
    }
    const wrapperName = safeTaskName(`branch_${node.id}`, counter);
    const switchName = safeTaskName(`choose_${node.id}`, counter);
    const defaultBodyName = safeTaskName(`default_${node.id}`, counter);
    const switchCases: Record<string, { when?: string; then: string }>[] = [];
    const branchBodies: FlowTasks = [];

    for (const branch of node.branches) {
      const bodyName = safeTaskName(`path_${branch.id}`, counter);
      const whenExpr = `\${ ${compileApprovalCondition(branch.when)} }`;
      switchCases.push({ [bodyName]: { when: whenExpr, then: bodyName } });
      const innerSteps = compileNodes(branch.steps, counter);
      branchBodies.push({
        [bodyName]: {
          do: innerSteps.length ? innerSteps : [{ [safeTaskName("noop", counter)]: { set: { matchedBranch: branch.id } } }],
          then: "exit",
          metadata: { label: branch.label, branchId: branch.id },
        } as FlowTask,
      });
    }

    switchCases.push({ [defaultBodyName]: { then: defaultBodyName } });
    const defaultCompiled = compileNodes(node.defaultSteps ?? [], counter);
    branchBodies.push({
      [defaultBodyName]: {
        do: defaultCompiled.length ? defaultCompiled : [{ [safeTaskName("defaultNoop", counter)]: { set: { matchedBranch: "default" } } }],
        metadata: { label: "Default" },
      } as FlowTask,
    });

    out.push({
      [wrapperName]: {
        do: [
          { [switchName]: { switch: switchCases } as FlowTask },
          ...branchBodies,
        ],
        metadata: { label: node.label ?? "Conditional branch", branchSpecId: node.id },
      } as FlowTask,
    });
  }
  return out;
}

/**
 * Compiles an approval template (`formSchema` + `chainSpec`) into an executable Open Workflow DSL 1.0 `FlowDocument`
 * with a `form.submitted` starter, real conditional `switch` branches, and `automation.approvals.step` wait tasks.
 */
export function compileApprovalTemplateFlow(workspaceId: string, input: SyncTemplateFlowInput): FlowDocument {
  const safeName = `approval-${input.slug}`.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64) || "approval-flow";
  const counter = { n: 0 };

  let chainTasks: FlowTasks;
  if (input.chainSpec?.nodes?.length) {
    chainTasks = compileNodes(input.chainSpec.nodes, counter);
  } else {
    const fallbackSpecs: ApprovalStepSpec[] = (input.stepLabels.length ? input.stepLabels : ["Approval step"]).map((label, idx) => ({
      kind: "step",
      id: `step-${idx + 1}`,
      label,
      mode: "any_one",
      target: { kind: "template_admins" },
    }));
    chainTasks = compileNodes(fallbackSpecs, counter);
  }

  // Always include a fallback slot for non-submitter fallback steps generated by Special Cases 1/3.
  const fallbackTask = compileStepTask(
    {
      id: "fallback-non-submitter",
      label: "Fallback approval",
      mode: "any_one",
      target: { kind: "template_admins" },
    },
    counter,
  );

  const finalizeTask: Record<string, FlowTask> = {
    [safeTaskName("finalizeApproval", counter)]: {
      set: {
        requestId: "${ $workflow.input.requestId }",
        outcome: '${ $context.lastOutcome // "approved" }',
      },
      export: {
        as: '${ $context + { completed: true, outcome: ($context.lastOutcome // "approved") } }',
      },
    } as FlowTask,
  };

  const fields = input.formSchema ? approvalFormFieldsOf(input.formSchema) : [];
  const chainDigest = input.chainSpec ? chainDigestOf(input.chainSpec) : undefined;

  return {
    document: {
      dsl: flowDslVersion,
      namespace: workspaceId,
      name: safeName,
      version: `${Math.max(1, input.version)}.0.0`,
      title: `Approval: ${input.name}`,
      summary: `Executable approval workflow for template ${input.name} (v${input.version})`,
      metadata: {
        kind: "approval_template",
        starter: "form.submitted",
        templateId: input.templateId,
        templateSlug: input.slug,
        templateVersion: input.version,
        ...(chainDigest ? { chainDigest } : {}),
        fieldIds: fields.map((f) => f.id),
        ...(input.formSchema?.amountFieldId ? { amountFieldId: input.formSchema.amountFieldId } : {}),
        ...(input.timeoutConfig ? { timeoutHours: input.timeoutConfig.escalateAfterHours } : {}),
      },
    },
    schedule: { on: { one: { with: { type: "form.submitted" } } } },
    do: [...chainTasks, fallbackTask, finalizeTask],
  };
}

function chainDigestOf(chainSpec: ApprovalChainSpec): string {
  return createHash("sha256").update(JSON.stringify(chainSpec)).digest("hex").slice(0, 16);
}

interface ApprovalRunWorkflowInput {
  requestId: string;
  templateId: string;
  templateVersion: number;
  title: string;
  formValues: Record<string, unknown>;
  contextData: Record<string, unknown>;
  stepsBySpecId: Record<string, string[]>;
  stepMetaById: Record<string, { label: string; assignedUserIds: string[]; dueAt?: number | null }>;
  initialStepOutcomes: Record<string, "skipped" | "auto_passed">;
}

export interface ApprovalFlowEngineOptions {
  repository: AutomationRepository;
  runner: Pick<ReturnType<typeof startRunner>, "start" | "wake">;
  documents?: Documents;
  flows: {
    create(definition: FlowDocument, name: string | undefined, context: ExecutionContext): Promise<{ id: string; draftRevision: number }>;
    update(id: string, definition: FlowDocument, expectedRevision: number, context: ExecutionContext): Promise<{ id: string; draftRevision: number }>;
  };
  durableCapabilities: Capability[];
  waitDays(workspace: string): Promise<number>;
  now(): number;
}

export function createApprovalFlowEngine(options: ApprovalFlowEngineOptions): {
  stepCapability: Capability;
  engineStep: EngineStep;
  port: ApprovalFlowPort;
} {
  const { repository, runner, durableCapabilities, waitDays, now } = options;

  const stepDefinition: CapabilityDefinition = {
    id: APPROVAL_FLOW_STEP,
    version: 1,
    module: "automation",
    kind: "command",
    effect: "write",
    idempotent: true,
    execution: "inline",
    openWorld: false,
    requires: { scopes: ["write"] },
    channels: ["automation"],
    leftOut: {
      http: "Approval step waits execute inside approval template flows run by the Flows engine. Use approvals.request.create and approvals.request.decide over HTTP.",
      mcp: "Approval step waits execute inside approval template flows run by the Flows engine. Use approvals_request_create and approvals_request_decide over MCP.",
      cli: "Approval step waits execute inside approval template flows run by the Flows engine. Use open-workspace approvals commands from the CLI.",
    },
    acts: [{ act: "edit", resource: "automation.run" }],
    description: "Pauses an approval template flow run at a human approval step until the step is decided, returned, auto-passed, withdrawn, or expired, then resumes the run with the outcome.",
    input: {
      type: "object",
      required: ["requestId", "stepId", "stepSpecId", "label"],
      additionalProperties: false,
      properties: {
        requestId: { type: "string", description: "Approval request identifier." },
        stepId: { type: "string", description: "Concrete approval step identifier." },
        stepSpecId: { type: "string", description: "Template chain step specification identifier." },
        label: { type: "string", description: "Display label of the approval step." },
        mode: { type: "string", enum: ["any_one", "all"], description: "Approval step decision mode." },
      },
    },
    output: {
      type: "object",
      required: ["stepId", "requestId", "outcome"],
      additionalProperties: true,
      properties: {
        stepId: { type: "string" },
        requestId: { type: "string" },
        outcome: { type: "string" },
        comment: { type: "string" },
        at: { type: "integer" },
      },
    },
  };

  const stepCapability: Capability = {
    definition: stepDefinition,
    run: () => {
      throw new WorkspaceError("unsupported", "Approval workflow steps run inside approval template flows on the Flows engine.");
    },
  };

  const engineStep: EngineStep = async ({ run, input }): Promise<EngineStepResult> => {
    const params = (input ?? {}) as { requestId?: string; stepId?: string; stepSpecId?: string; label?: string };
    const stepId = String(params.stepId ?? "");
    const requestId = String(params.requestId ?? "");
    const label = String(params.label ?? "Approval step");
    const wfInput = (run.input ?? {}) as Partial<ApprovalRunWorkflowInput>;

    // Pre-resolved skipped or auto-passed steps complete immediately without blocking the flow run.
    const initialOutcome = wfInput.initialStepOutcomes?.[stepId];
    if (initialOutcome) {
      return { output: { stepId, requestId, outcome: initialOutcome, at: now() } };
    }

    const waitKey = approvalStepWaitKey(stepId);
    let wait = await repository.waitOf(run.id, waitKey);
    if (!wait) {
      const meta = wfInput.stepMetaById?.[stepId];
      const maxWaitMs = (await waitDays(run.workspace)) * DAY_MS;
      const until = typeof meta?.dueAt === "number" && meta.dueAt > now()
        ? Math.min(meta.dueAt, now() + maxWaitMs)
        : now() + maxWaitMs;
      const approvers = (meta?.assignedUserIds ?? []).map((id) => ({ id }));
      const made: RunWait = {
        id: randomUUID(),
        workspace: run.workspace,
        run: run.id,
        flow: run.flow,
        step: waitKey,
        kind: "event",
        state: "pending",
        eventType: APPROVAL_WAIT_EVENT,
        createdAt: now(),
        until,
        approvers,
        message: label,
        actor: run.actor,
      };
      await repository.addWait(made);
      wait = (await repository.waitOf(run.id, waitKey)) ?? made;
    }

    if (wait.state === "pending") {
      const id = wait.id;
      return {
        awaiting: {
          for: "decision",
          decision: id,
          until: wait.until,
          approvers: wait.approvers ?? [],
          reason: `Waiting for approval on "${label}".`,
          came: async () => (await repository.waitOf(run.id, waitKey))?.state !== "pending",
        },
      };
    }

    if (wait.state === "expired" || wait.state === "cancelled") {
      return { output: { stepId, requestId, outcome: "expired", at: wait.settledAt ?? now() } };
    }

    const body = (wait.body ?? {}) as Record<string, unknown>;
    return {
      output: {
        stepId,
        requestId,
        outcome: typeof body.outcome === "string" ? body.outcome : "approved",
        ...(typeof body.comment === "string" ? { comment: body.comment } : {}),
        ...(wait.settledBy ? { by: wait.settledBy } : {}),
        at: wait.settledAt ?? now(),
      },
    };
  };

  async function persistCompiledFlow(
    ctx: ExecutionContext,
    input: SyncTemplateFlowInput,
  ): Promise<{ flowId: string; revision: number }> {
    const definition = compileApprovalTemplateFlow(ctx.workspace, input);
    const schemaProblem = workflowSchemaError(definition);
    if (schemaProblem) {
      throw new WorkspaceError("invalid_input", `Compiled approval flow is invalid at ${schemaProblem.pointer}: ${schemaProblem.message}`);
    }

    // Always store compiled approval template flows as internal repository-backed flows (`approval-flow:<templateId>`),
    // never as user-shareable Drive files, so Drive sharing/trashing cannot leak private approval runs or disrupt in-flight runs.
    const flowId = input.existingFlowId && input.existingFlowId.startsWith("approval-flow:")
      ? input.existingFlowId
      : `approval-flow:${input.templateId}`;
    const existingFlow = await repository.documentFlow(ctx.workspace, flowId);
    const existingRevs = await repository.revisions(ctx.workspace, flowId);
    const nextRevision = (existingRevs[0]?.revision ?? 0) + 1;
    const at = now();
    const docFlow: DocumentFlow = existingFlow
      ? { ...existingFlow, name: `Approval: ${input.name}` }
      : {
          id: flowId,
          workspace: ctx.workspace,
          name: `Approval: ${input.name}`,
          owner: { id: ctx.actor.id, name: ctx.actor.name },
          createdAt: at,
          enabled: false,
        };
    await repository.atomically(async (store) => {
      await store.putDocumentFlow(docFlow);
      await store.putRevision({
        flow: flowId,
        workspace: ctx.workspace,
        revision: nextRevision,
        definition,
        savedAt: at,
        by: { id: ctx.actor.id, name: ctx.actor.name },
        verified: true,
      });
    });
    return { flowId, revision: nextRevision };
  }

  const port: ApprovalFlowPort = {
    async listDecisions(ctx, filter = {}) {
      const listCap = durableCapabilities.find((c) => c.definition.id === "automation.decision.list");
      if (!listCap) return [];
      const states: ("pending" | "approved" | "declined" | "expired" | "cancelled")[] = filter.state
        ? [filter.state]
        : ["pending", "approved", "declined", "expired", "cancelled"];
      const all: FlowDecisionSummary[] = [];
      for (const state of states) {
        const batch = (await listCap.run({ state, limit: filter.limit ?? 50 }, ctx)) as FlowDecisionSummary[];
        all.push(...batch);
      }
      return all;
    },

    async answerDecision(ctx, input) {
      const answerCap = durableCapabilities.find((c) => c.definition.id === "automation.decision.answer");
      if (!answerCap) throw new WorkspaceError("not_configured", "Flow decision answering is unavailable.");
      return (await answerCap.run(input, ctx)) as FlowDecisionSummary;
    },

    async syncTemplateFlow(ctx, input) {
      return persistCompiledFlow(ctx, input);
    },

    async startApprovalRun(ctx, input: StartApprovalRunInput) {
      let flowId = input.flowId && input.flowId.startsWith("approval-flow:")
        ? input.flowId
        : `approval-flow:${input.templateId}`;
      let flow = await repository.documentFlow(ctx.workspace, flowId);
      let revisions = flow ? await repository.revisions(ctx.workspace, flowId) : [];

      // Locate the exact revision compiled for `input.templateVersion` + `input.chainSpec` (handles department overrides!),
      // or compile & persist a new revision if missing.
      const wantedDigest = input.chainSpec ? chainDigestOf(input.chainSpec) : undefined;
      let matchedRevision = revisions.find((rev) => {
        const meta = rev.definition.document?.metadata as { templateVersion?: number; chainDigest?: string } | undefined;
        if (meta?.templateVersion !== input.templateVersion) return false;
        return !wantedDigest || meta.chainDigest === wantedDigest;
      });
      if (!flow || !matchedRevision) {
        const synced = await persistCompiledFlow(ctx, {
          templateId: input.templateId,
          slug: input.templateSlug,
          name: input.templateName,
          version: input.templateVersion,
          existingFlowId: flowId,
          stepLabels: input.steps.map((s) => s.label),
          ...(input.chainSpec ? { chainSpec: input.chainSpec } : {}),
          ...(input.formSchema ? { formSchema: input.formSchema } : {}),
          ...(input.timeoutConfig ? { timeoutConfig: input.timeoutConfig } : {}),
        });
        flowId = synced.flowId;
        revisions = await repository.revisions(ctx.workspace, flowId);
        matchedRevision = revisions.find((rev) => rev.revision === synced.revision) ?? revisions[0];
      }

      const revisionNumber = matchedRevision!.revision;
      const stepsBySpecId: Record<string, string[]> = {};
      const stepMetaById: ApprovalRunWorkflowInput["stepMetaById"] = {};
      const initialStepOutcomes: ApprovalRunWorkflowInput["initialStepOutcomes"] = {};

      for (const step of input.steps) {
        const specKey = step.baseStepSpecId || step.stepSpecId;
        const list = stepsBySpecId[specKey] ?? [];
        list.push(step.stepId);
        stepsBySpecId[specKey] = list;
        stepMetaById[step.stepId] = {
          label: step.label,
          assignedUserIds: step.assignedUserIds,
          ...(step.dueAt !== undefined ? { dueAt: step.dueAt } : {}),
        };
        if (step.status === "skipped" || step.status === "auto_passed") {
          initialStepOutcomes[step.stepId] = step.status;
        }
      }

      const workflowInput: ApprovalRunWorkflowInput = {
        requestId: input.requestId,
        templateId: input.templateId,
        templateVersion: input.templateVersion,
        title: input.title,
        formValues: input.formValues,
        contextData: input.contextData,
        stepsBySpecId,
        stepMetaById,
        initialStepOutcomes,
      };

      const runActor = { id: input.requesterId, name: input.requesterName, kind: "person" as const };
      const docRun: DocumentRun = {
        id: randomUUID(),
        flow: flowId,
        workspace: ctx.workspace,
        revision: revisionNumber,
        mode: "live",
        state: "queued",
        at: now(),
        event: `approval:${input.requestId}`,
        correlationId: ctx.correlationId ?? ctx.requestId,
        actor: runActor,
        input: workflowInput,
      };

      const runRequester: ExecutionContext = {
        ...ctx,
        actor: runActor,
        scopes: ["read", "write"],
        channel: "automation",
      };
      const started = await runner.start(docRun, runRequester);
      return { flowId, flowRunId: started.run.id, revision: revisionNumber };
    },

    async advanceApprovalRun(ctx, input: AdvanceApprovalRunInput) {
      const run = await repository.documentRun(ctx.workspace, input.flowRunId);
      if (!run) return { advanced: false };

      const waitKey = approvalStepWaitKey(input.stepId);
      const at = now();
      const body = {
        stepId: input.stepId,
        requestId: input.requestId,
        outcome: input.outcome,
        ...(input.comment ? { comment: input.comment } : {}),
        at,
      };

      const settled = await repository.atomically(async (store) => {
        let wait = await store.waitOf(run.id, waitKey);
        if (!wait) {
          const preMade: RunWait = {
            id: randomUUID(),
            workspace: run.workspace,
            run: run.id,
            flow: run.flow,
            step: waitKey,
            kind: "event",
            state: "pending",
            eventType: APPROVAL_WAIT_EVENT,
            createdAt: at,
            until: at + DAY_MS,
            actor: run.actor,
          };
          await store.addWait(preMade);
          wait = (await store.waitOf(run.id, waitKey)) ?? preMade;
        }
        if (wait.state !== "pending") return false;
        return store.settleWait(wait.id, "received", at, body, input.decidedBy);
      });

      if (settled) {
        await runner.wake(run.workspace, run.id);
      }
      const after = await repository.documentRun(ctx.workspace, run.id);
      return { advanced: settled, ...(after ? { state: after.state } : {}) };
    },

    async insertApprovalStep(ctx, input: InsertApprovalStepInput) {
      return repository.atomically(async (store) => {
        const run = await store.documentRun(ctx.workspace, input.flowRunId);
        if (!run || ["done", "failed", "cancelled"].includes(run.state)) {
          return { inserted: false };
        }
        const wfInput = (run.input && typeof run.input === "object" ? run.input : {}) as Partial<ApprovalRunWorkflowInput>;
        const nextStepsBySpecId: Record<string, string[]> = {};
        for (const [k, list] of Object.entries(wfInput.stepsBySpecId ?? {})) {
          nextStepsBySpecId[k] = [...list];
        }
        const nextStepMetaById: ApprovalRunWorkflowInput["stepMetaById"] = {
          ...(wfInput.stepMetaById ?? {}),
          [input.step.stepId]: {
            label: input.step.label,
            assignedUserIds: input.step.assignedUserIds,
            ...(input.step.dueAt !== undefined ? { dueAt: input.step.dueAt } : {}),
          },
        };

        // Insert right after `afterStepId` in its spec bucket so already-completed loop indices never shift.
        let placed = false;
        if (input.afterStepId) {
          for (const [specKey, list] of Object.entries(nextStepsBySpecId)) {
            const idx = list.indexOf(input.afterStepId);
            if (idx !== -1) {
              if (!list.includes(input.step.stepId)) {
                list.splice(idx + 1, 0, input.step.stepId);
              }
              nextStepsBySpecId[specKey] = list;
              placed = true;
              break;
            }
          }
        }
        if (!placed) {
          const fallbackKey = input.step.baseStepSpecId || "fallback-non-submitter";
          const list = nextStepsBySpecId[fallbackKey] ?? [];
          if (!list.includes(input.step.stepId)) list.push(input.step.stepId);
          nextStepsBySpecId[fallbackKey] = list;
        }

        await store.putDocumentRun({
          ...run,
          input: {
            ...wfInput,
            stepsBySpecId: nextStepsBySpecId,
            stepMetaById: nextStepMetaById,
          },
        });
        return { inserted: true };
      });
    },

    async getApprovalRun(ctx, flowRunId: string): Promise<ApprovalFlowRunSnapshot | undefined> {
      const run = await repository.documentRun(ctx.workspace, flowRunId);
      if (!run) return undefined;
      const steps = await repository.steps(run.id);
      return {
        id: run.id,
        flow: run.flow,
        revision: run.revision,
        state: run.state,
        steps: steps.map((s) => ({
          name: s.name,
          pointer: s.pointer,
          state: s.state,
          ...(s.path ? { path: s.path } : {}),
          ...(s.output !== undefined ? { output: s.output } : {}),
        })),
      };
    },
  };

  return { stepCapability, engineStep, port };
}
