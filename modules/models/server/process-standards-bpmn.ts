import { WorkspaceError } from "@open-workspace/core/errors";
import type { ProcessCatalogEntry, ProcessStepDefinition } from "@open-workspace/core/process-ops";
import type {
  Bpmn2ExportResult,
  Bpmn2Node,
  Bpmn2NodeKind,
  Bpmn2ProcessModel,
  Bpmn2SequenceFlow,
} from "@open-workspace/core/process-standards";
import { slugifyProcessName } from "./process-standards-ocel.ts";
import {
  assertSafeXmlInput,
  decodeXmlEntities,
  escapeXmlAttr,
  MAX_XML_DEPTH,
  parseXmlAttributes,
  stripXmlCommentsAndPis,
} from "./process-standards-xes.ts";

/*
 * Y.8 — Pure-TypeScript BPMN 2.0 Safe XXE-Free Linear Parser & Stated-Partial Exporter (`BP80`).
 *
 * - Import: single-pass O(N) linear parser (zero quadratic `[\s\S]*?` block regexes) importing
 *   `<process>` (`startEvent`, `userTask`, `serviceTask`, `exclusiveGateway`, `parallelGateway`,
 *   `inclusiveGateway`, `endEvent`, `sequenceFlow`, and `<lane>` / `<flowNodeRef>` roles) into
 *   declared `M.2` processes so discovered maps can be compared with declared diagrams.
 * - Export: stated-partial export of Open Workflow DSL 1.0 flows (or `M.2` processes) to BPMN 2.0 XML,
 *   ALWAYS returning `partial: true` and `omittedFeatures: [...]` (keeping Open Workflow DSL 1.0 as
 *   native flow format per ADR 0036).
 */

const MAX_BPMN_NODES = 2_000;
const MAX_BPMN_FLOWS = 5_000;

const BPMN_TAG_TO_KIND: Record<string, Bpmn2NodeKind> = {
  startEvent: "startEvent",
  userTask: "userTask",
  serviceTask: "serviceTask",
  task: "task",
  scriptTask: "serviceTask",
  businessRuleTask: "serviceTask",
  sendTask: "serviceTask",
  receiveTask: "serviceTask",
  manualTask: "userTask",
  callActivity: "serviceTask",
  subProcess: "serviceTask",
  exclusiveGateway: "exclusiveGateway",
  parallelGateway: "parallelGateway",
  inclusiveGateway: "inclusiveGateway",
  endEvent: "endEvent",
};

// ---------------------------------------------------------------------------
// BPMN 2.0 Safe Single-Pass O(N) XXE-Free Parser
// ---------------------------------------------------------------------------

export function parseBpmn2Xml(xml: string): Bpmn2ProcessModel {
  assertSafeXmlInput(xml, "BPMN 2.0");

  const stripped = stripXmlCommentsAndPis(xml, "BPMN 2.0");

  const warnings: string[] = [];
  const nodes: Bpmn2Node[] = [];
  const nodeIds = new Set<string>();
  const sequenceFlows: Bpmn2SequenceFlow[] = [];
  const roleByNodeId = new Map<string, string>();

  let foundProcess = false;
  let inFirstProcess = false;
  let firstProcessClosed = false;
  let processId = "bpmn-process";
  let processName = "bpmn-process";

  // Linear single-pass XML tag scanner with bounded nesting depth (zero quadratic backtracking).
  const openTags: string[] = [];
  const laneStack: string[] = [];
  let flowNodeRefStartIdx = -1;

  const tagRe = /<(\/?)([A-Za-z_][\w:.-]*)((?:\s+[^<>]*?)?)(\/?)>/g;
  let match: RegExpExecArray | null;

  while ((match = tagRe.exec(stripped)) !== null) {
    const isClose = match[1] === "/";
    const rawTag = match[2]!;
    const localTag = rawTag.includes(":") ? rawTag.split(":").pop()! : rawTag;
    const attrText = match[3] ?? "";
    const isSelfClose = match[4] === "/";

    if (isClose) {
      if (localTag === "flowNodeRef" && flowNodeRefStartIdx >= 0) {
        const inner = decodeXmlEntities(stripped.slice(flowNodeRefStartIdx, match.index)).trim();
        const activeLane = laneStack[laneStack.length - 1];
        if (inner && activeLane) roleByNodeId.set(inner, activeLane);
        flowNodeRefStartIdx = -1;
      }
      if (localTag === "lane" && laneStack.length > 0) {
        laneStack.pop();
      }
      if (localTag === "process" && inFirstProcess) {
        inFirstProcess = false;
        firstProcessClosed = true;
      }
      if (openTags.length > 0 && openTags[openTags.length - 1] === localTag) {
        openTags.pop();
      }
      continue;
    }

    if (!isSelfClose) {
      if (openTags.length + 1 > MAX_XML_DEPTH) {
        throw new WorkspaceError("invalid_input", `BPMN 2.0 XML exceeds maximum nesting depth of ${MAX_XML_DEPTH}.`);
      }
      openTags.push(localTag);
    }

    if (localTag === "lane") {
      if (!isSelfClose) {
        const laneAttrs = parseXmlAttributes(attrText);
        laneStack.push(laneAttrs.name?.trim() ?? "");
      }
      continue;
    }

    if (localTag === "flowNodeRef") {
      if (!isSelfClose && laneStack.length > 0) {
        flowNodeRefStartIdx = match.index + match[0].length;
      }
      continue;
    }

    if (localTag === "process" && !foundProcess) {
      foundProcess = true;
      const procAttrs = parseXmlAttributes(attrText);
      processId = procAttrs.id?.trim() || "bpmn-process";
      processName = procAttrs.name?.trim() || processId;
      if (!isSelfClose) inFirstProcess = true;
      continue;
    }

    if (!inFirstProcess || firstProcessClosed) continue;

    if (localTag === "sequenceFlow") {
      if (sequenceFlows.length >= MAX_BPMN_FLOWS) {
        throw new WorkspaceError("invalid_input", `BPMN 2.0 XML exceeds maximum of ${MAX_BPMN_FLOWS} sequenceFlow elements.`);
      }
      const attrs = parseXmlAttributes(attrText);
      const id = attrs.id?.trim() || `flow-${sequenceFlows.length + 1}`;
      const sourceRef = attrs.sourceRef?.trim() ?? "";
      const targetRef = attrs.targetRef?.trim() ?? "";
      if (!sourceRef || !targetRef) {
        warnings.push(`Skipped sequenceFlow "${id}" missing sourceRef or targetRef.`);
        continue;
      }
      sequenceFlows.push({
        id,
        sourceRef,
        targetRef,
        ...(attrs.name?.trim() ? { name: attrs.name.trim() } : {}),
      });
      continue;
    }

    const kind = BPMN_TAG_TO_KIND[localTag];
    if (!kind) continue;
    if (nodes.length >= MAX_BPMN_NODES) {
      throw new WorkspaceError("invalid_input", `BPMN 2.0 XML exceeds maximum of ${MAX_BPMN_NODES} flow nodes.`);
    }
    const attrs = parseXmlAttributes(attrText);
    const id = attrs.id?.trim() || `${kind}-${nodes.length + 1}`;
    if (nodeIds.has(id)) {
      warnings.push(`Duplicate BPMN node id "${id}" skipped.`);
      continue;
    }
    nodeIds.add(id);
    const name = attrs.name?.trim() || id;
    nodes.push({
      id,
      kind,
      name,
    });
  }

  if (!foundProcess) {
    throw new WorkspaceError("invalid_input", "BPMN 2.0 XML must contain a <process> element.");
  }
  if (nodes.length === 0) {
    throw new WorkspaceError("invalid_input", "BPMN 2.0 <process> does not contain any recognizable BPMN flow nodes.");
  }

  // Attach roles discovered in `<lane>` blocks (works whether `<laneSet>` appeared before or after nodes).
  for (const node of nodes) {
    const laneRole = roleByNodeId.get(node.id);
    if (laneRole) node.role = laneRole;
  }

  const validFlows: Bpmn2SequenceFlow[] = [];
  for (const flow of sequenceFlows) {
    if (!nodeIds.has(flow.sourceRef) || !nodeIds.has(flow.targetRef)) {
      warnings.push(`sequenceFlow "${flow.id}" references unknown node (${flow.sourceRef} -> ${flow.targetRef}).`);
      continue;
    }
    validFlows.push(flow);
  }

  return {
    id: processId,
    name: processName,
    nodes,
    sequenceFlows: validFlows,
    warnings,
  };
}

/** Converts a parsed BPMN 2.0 model into M.2 `ProcessStepDefinition[]` sorted from `startEvent`s. */
export function bpmn2ModelToProcessSteps(model: Bpmn2ProcessModel): ProcessStepDefinition[] {
  const outgoing = new Map<string, string[]>();
  for (const flow of model.sequenceFlows) {
    const list = outgoing.get(flow.sourceRef) ?? [];
    if (!list.includes(flow.targetRef)) list.push(flow.targetRef);
    outgoing.set(flow.sourceRef, list);
  }

  const nodeById = new Map(model.nodes.map((n) => [n.id, n]));
  const ordered: Bpmn2Node[] = [];
  const visited = new Set<string>();
  const queue: string[] = model.nodes.filter((n) => n.kind === "startEvent").map((n) => n.id);
  if (!queue.length && model.nodes[0]) queue.push(model.nodes[0].id);

  while (queue.length > 0) {
    const id = queue.shift()!;
    if (visited.has(id)) continue;
    visited.add(id);
    const node = nodeById.get(id);
    if (node) ordered.push(node);
    for (const next of outgoing.get(id) ?? []) {
      if (!visited.has(next)) queue.push(next);
    }
  }
  for (const node of model.nodes) {
    if (!visited.has(node.id)) ordered.push(node);
  }

  return ordered.map((node) => ({
    id: node.id,
    name: node.name,
    app: node.kind === "userTask"
      ? "human"
      : node.kind === "serviceTask"
        ? "service"
        : node.kind === "exclusiveGateway" || node.kind === "parallelGateway" || node.kind === "inclusiveGateway"
          ? "gateway"
          : "bpmn",
    ...(node.role ? { role: node.role } : {}),
    transitionsTo: outgoing.get(node.id) ?? [],
  }));
}

// ---------------------------------------------------------------------------
// Stated-Partial BPMN 2.0 Export (Open Workflow DSL 1.0 Flow OR M.2 Process)
// ---------------------------------------------------------------------------

interface FlowStepLike {
  name: string;
  body: Record<string, unknown>;
}

function extractWorkflowSteps(definition: Record<string, unknown>): FlowStepLike[] {
  const rawDo = definition.do;
  if (!Array.isArray(rawDo)) return [];
  const out: FlowStepLike[] = [];
  for (let i = 0; i < rawDo.length; i++) {
    const entry = rawDo[i];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const entries = Object.entries(entry as Record<string, unknown>);
    if (!entries.length) continue;
    const [stepName, stepVal] = entries[0]!;
    if (stepVal && typeof stepVal === "object" && !Array.isArray(stepVal)) {
      out.push({ name: stepName, body: stepVal as Record<string, unknown> });
    }
  }
  return out;
}

function detectOpenWorkflowOmittedFeatures(definition: Record<string, unknown>, steps: readonly FlowStepLike[]): string[] {
  const omitted = new Set<string>([
    "open_workflow_dsl_native_runtime: Open Workflow DSL 1.0 remains the executable flow format (ADR 0036); this BPMN 2.0 export is a stated-partial documentation and audit view.",
    "capability_input_output_schemas: exact capability argument mappings, output projections, and JSON Schema contracts are omitted.",
    "execution_identity_and_permissions: owner/service-account execution identity, approval scopes, and outbound DLP rules are omitted.",
  ]);

  const jsonText = JSON.stringify(definition);
  if (jsonText.includes("${")) {
    omitted.add("expression_evaluation: runtime jq/template expressions (${ ... }) cannot be represented losslessly in BPMN 2.0.");
  }
  if (definition.schedule !== undefined || (definition.document && typeof definition.document === "object" && "metadata" in definition.document)) {
    omitted.add("starter_and_schedule_configuration: cron/RRULE DST rules, incoming-webhook HMAC settings, and event filters are omitted.");
  }
  if (definition.timeout !== undefined || steps.some((s) => "timeout" in s.body || "try" in s.body || "catch" in s.body)) {
    omitted.add("try_catch_retry_and_timeouts: try/catch handlers, retry backoff policies, and step timeouts are omitted.");
  }
  if (steps.some((s) => "for" in s.body)) {
    omitted.add("loop_iteration_bindings: Open Workflow `for` loop collection bindings and per-item variables are omitted.");
  }
  if (steps.some((s) => typeof s.body.call === "string" && (s.body.call.includes("ai") || s.body.call.includes("copilot") || s.body.call.includes("model")))) {
    omitted.add("ai_model_step_bindings: AI model role routing, task cards, prompts, and guardrail policies are omitted.");
  }
  return [...omitted];
}

function classifyWorkflowStepKind(step: FlowStepLike): Bpmn2NodeKind {
  const b = step.body;
  if ("switch" in b) return "exclusiveGateway";
  if ("fork" in b) return "parallelGateway";
  if ("wait" in b || "listen" in b) return "userTask";
  const callName = typeof b.call === "string" ? b.call.toLowerCase() : "";
  if (callName.includes("approval") || callName.includes("review") || callName.includes("ask") || callName.includes("decision")) {
    return "userTask";
  }
  return "serviceTask";
}

function renderBpmn2Xml(
  processId: string,
  processName: string,
  nodes: readonly Bpmn2Node[],
  flows: readonly Bpmn2SequenceFlow[],
  omittedFeatures: readonly string[],
): string {
  const lines: string[] = [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" id="Definitions_${escapeXmlAttr(slugifyProcessName(processId))}" targetNamespace="https://open-workspace.dev/bpmn/partial">`,
    `  <!-- Stated-partial BPMN 2.0 export (ADR 0036). Omitted features: ${escapeXmlAttr(omittedFeatures.map((f) => f.split(":")[0]!).join(", "))} -->`,
    `  <bpmn:process id="${escapeXmlAttr(processId)}" name="${escapeXmlAttr(processName)}" isExecutable="false">`,
  ];

  for (const node of nodes) {
    lines.push(`    <bpmn:${node.kind} id="${escapeXmlAttr(node.id)}" name="${escapeXmlAttr(node.name)}"/>`);
  }
  for (const flow of flows) {
    const nameAttr = flow.name ? ` name="${escapeXmlAttr(flow.name)}"` : "";
    lines.push(
      `    <bpmn:sequenceFlow id="${escapeXmlAttr(flow.id)}" sourceRef="${escapeXmlAttr(flow.sourceRef)}" targetRef="${escapeXmlAttr(flow.targetRef)}"${nameAttr}/>`,
    );
  }
  lines.push(`  </bpmn:process>`);
  lines.push(`</bpmn:definitions>`);
  return lines.join("\n");
}

/**
 * Exports an Open Workflow DSL 1.0 flow document into a stated-partial BPMN 2.0 XML view.
 * Always marks `partial: true` and enumerates omitted Open Workflow features.
 */
export function exportOpenWorkflowToBpmn2(
  flowId: string,
  flowName: string,
  definition: Record<string, unknown>,
): Bpmn2ExportResult {
  const steps = extractWorkflowSteps(definition);
  const omittedFeatures = detectOpenWorkflowOmittedFeatures(definition, steps);

  const nodes: Bpmn2Node[] = [
    { id: "StartEvent_1", kind: "startEvent", name: "Start" },
  ];
  const flows: Bpmn2SequenceFlow[] = [];
  const stepNodeId = (idx: number, name: string) => `Step_${idx + 1}_${slugifyProcessName(name).replaceAll("-", "_")}`;
  const nameToNodeId = new Map<string, string>();
  steps.forEach((s, idx) => nameToNodeId.set(s.name, stepNodeId(idx, s.name)));

  steps.forEach((step, idx) => {
    const id = stepNodeId(idx, step.name);
    const kind = classifyWorkflowStepKind(step);
    const callLabel = typeof step.body.call === "string" ? `${step.name} (${step.body.call})` : step.name;
    nodes.push({ id, kind, name: callLabel });
  });

  const endId = "EndEvent_1";
  nodes.push({ id: endId, kind: "endEvent", name: "End" });

  let flowSeq = 1;
  const addFlow = (sourceRef: string, targetRef: string, name?: string) => {
    flows.push({ id: `Flow_${flowSeq++}`, sourceRef, targetRef, ...(name ? { name } : {}) });
  };

  if (steps.length === 0) {
    addFlow("StartEvent_1", endId);
  } else {
    addFlow("StartEvent_1", stepNodeId(0, steps[0]!.name));
    for (let i = 0; i < steps.length; i++) {
      const step = steps[i]!;
      const curId = stepNodeId(i, step.name);
      const nextDefault = i + 1 < steps.length ? stepNodeId(i + 1, steps[i + 1]!.name) : endId;

      if (Array.isArray(step.body.switch)) {
        let addedBranch = false;
        for (const branch of step.body.switch) {
          if (!branch || typeof branch !== "object") continue;
          const entries = Object.entries(branch as Record<string, unknown>);
          if (!entries.length) continue;
          const [branchName, branchVal] = entries[0]!;
          const targetName = branchVal && typeof branchVal === "object" && typeof (branchVal as Record<string, unknown>).then === "string"
            ? String((branchVal as Record<string, unknown>).then)
            : undefined;
          const targetId = targetName === "exit" || targetName === "end"
            ? endId
            : (targetName && nameToNodeId.get(targetName)) || nextDefault;
          addFlow(curId, targetId, branchName);
          addedBranch = true;
        }
        if (!addedBranch) addFlow(curId, nextDefault);
      } else if (typeof step.body.then === "string") {
        const target = step.body.then === "exit" || step.body.then === "end"
          ? endId
          : nameToNodeId.get(step.body.then) ?? nextDefault;
        addFlow(curId, target);
      } else {
        addFlow(curId, nextDefault);
      }
    }
  }

  const xml = renderBpmn2Xml(`Process_${slugifyProcessName(flowId)}`, flowName || flowId, nodes, flows, omittedFeatures);
  return {
    xml,
    partial: true,
    omittedFeatures,
    nodeCount: nodes.length,
    flowCount: flows.length,
  };
}

/** Exports an `M.2` catalogued `ProcessCatalogEntry` into a stated-partial BPMN 2.0 XML view. */
export function exportProcessCatalogToBpmn2(process: ProcessCatalogEntry): Bpmn2ExportResult {
  const omittedFeatures = [
    "process_slo_thresholds: M.2 process SLO targets (cycle time, first-pass yield, cost per case, satisfaction) are omitted.",
    "ai_task_card_bindings: AI task card bindings, model overrides, and quality metrics are omitted.",
    "stage_time_and_graded_outcomes: separated stage time breakdowns and Y.3/Y.9 graded outcome ladders are omitted.",
    "s1_privacy_suppression_rules: S.1 minimum group size and complementary suppression policies are omitted.",
  ];

  const nodes: Bpmn2Node[] = [{ id: "StartEvent_1", kind: "startEvent", name: "Start" }];
  const flows: Bpmn2SequenceFlow[] = [];
  const stepNodeIds = new Map<string, string>();

  process.steps.forEach((step, idx) => {
    const id = `Task_${idx + 1}_${slugifyProcessName(step.id).replaceAll("-", "_")}`;
    stepNodeIds.set(step.id, id);
    const kind: Bpmn2NodeKind = step.app === "human" || step.app === "approvals" || step.app === "decisions"
      ? "userTask"
      : step.app === "gateway"
        ? "exclusiveGateway"
        : "serviceTask";
    nodes.push({ id, kind, name: step.name });
  });

  const endId = "EndEvent_1";
  nodes.push({ id: endId, kind: "endEvent", name: "End" });

  let seq = 1;
  const addFlow = (sourceRef: string, targetRef: string) => {
    flows.push({ id: `Flow_${seq++}`, sourceRef, targetRef });
  };

  if (process.steps.length === 0) {
    addFlow("StartEvent_1", endId);
  } else {
    const incomingCount = new Map<string, number>();
    for (const s of process.steps) {
      for (const to of s.transitionsTo) {
        incomingCount.set(to, (incomingCount.get(to) ?? 0) + 1);
      }
    }
    const roots = process.steps.filter((s) => (incomingCount.get(s.id) ?? 0) === 0);
    for (const root of roots.length ? roots : [process.steps[0]!]) {
      addFlow("StartEvent_1", stepNodeIds.get(root.id)!);
    }

    for (let i = 0; i < process.steps.length; i++) {
      const s = process.steps[i]!;
      const curId = stepNodeIds.get(s.id)!;
      const validTargets = s.transitionsTo
        .map((t) => stepNodeIds.get(t))
        .filter((t): t is string => Boolean(t));
      if (validTargets.length > 0) {
        for (const targetId of validTargets) addFlow(curId, targetId);
      } else if (i + 1 < process.steps.length && process.steps.every((p) => p.transitionsTo.length === 0)) {
        addFlow(curId, stepNodeIds.get(process.steps[i + 1]!.id)!);
      } else {
        addFlow(curId, endId);
      }
    }
  }

  const xml = renderBpmn2Xml(`Process_${slugifyProcessName(process.slug)}`, process.name, nodes, flows, omittedFeatures);
  return {
    xml,
    partial: true,
    omittedFeatures,
    nodeCount: nodes.length,
    flowCount: flows.length,
  };
}
