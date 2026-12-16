import { onCalendarOffset } from "@open-workspace/automation-contracts/calendar";
import type { TaskOwners } from "./task-owners.ts";
import { sheetWatch } from "@open-workspace/automation-contracts/sheet-ranges";
import { folderSubscriptions, watchedFolder } from "./folder-items.ts";
import { isReactionEvent } from "@open-workspace/automation-contracts/chat";
import { sheetSubscriptions } from "./sheet-ranges.ts";
import { DATA_NODE_READ_STEP, DATA_NODE_WRITE_STEP, DATA_SYNC_STEP } from "@open-workspace/automation-contracts/data-sync";
import { findFlowNodeUpgrades, inspectSyncNowFlow } from "./data-sync.ts";
import { isReportDelivery } from "./draft.ts";
import { startsOnGoal, type AddressedGoals } from "./addressed-goals.ts";
import { chatPlatformEvents } from "@open-workspace/core/chat-platform-installations";
import { needsPersonalActivation } from "@open-workspace/automation-contracts/chat";
import { inputValidators, workflowSchemaError } from "./schema.ts";
import { randomUUID } from "node:crypto";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import {
  checkFlowRun, flowDslVersion, flowEvents, flowFunctionName, flowOperations, type AdminFlow, type FlowDocument, type FlowExportView, type FlowFinding, type FlowFunction,
  type FlowCallFilter, type FlowImportResult, type FlowRevisionEntry, type FlowRunStep, type FlowRunSummary, type FlowRunView, type FlowView,
} from "@open-workspace/automation-contracts";
import { TABLE_RECORD_ADDED } from "@open-workspace/automation-contracts/tables";
import { startsOnIncomingWebhook } from "@open-workspace/automation-contracts/incoming-webhooks";
import { readFlow, requiresOrganizationReview, stepCount, walk } from "@open-workspace/automation-contracts/tree";
import { isExpression } from "@open-workspace/automation-contracts/expression";
import { administrationLeftOut, type CapabilityDefinition } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { contentRevision, type WorkspaceFile } from "@open-workspace/core/files";
import { administers } from "@open-workspace/core/organization";
import type { Capability, CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import { agentCall } from "@open-workspace/server-core/agents";
import { callerOf, type Documents } from "@open-workspace/server-core/documents";
import type { Events } from "@open-workspace/server-core/events";
import { epochMilliseconds, type ITimeService } from "@open-workspace/intl/time";
import type { ServiceAccounts } from "@open-workspace/server-core/service-accounts";
import type { Tasks } from "@open-workspace/server-core/tasks";
import type { AutomationRepository, DocumentFlow, DocumentRun, RunActor } from "./repository.ts";
import type { startRunner } from "./runner.ts";
import { scheduleOf, scheduleView, type startSchedules } from "./schedule.ts";
import type { Tables } from "./tables.ts";
import type { Judgments } from "./judgment.ts";
import { agentStarterOf, AGENT_STEP, startsOnAgent } from "@open-workspace/automation-contracts/judgment";
import { isAiStep } from "@open-workspace/automation-contracts/ai";
import { verifyFlow, type Limits, type VerifyOptions } from "./verify.ts";

/*
 * Flows kept as files (F1; FLW-001 to FLW-042). A flow is a Drive file of kind `flow` whose content is its Open
 * Workflow document, so it has Drive's name, place, sharing and saved revisions; this module keeps what runs beside
 * it. What a person may do with a flow is what they may do with its file: read it to see it and copy it, edit it to
 * change it, turn it on and test it. A flow runs as whoever turned it on, and a run is read in full only by them.
 */

export const FLOW_KIND = "flow";

export interface Settings {
  limits(workspace: string): Promise<Limits & { activeScheduledActionsPerPerson?: number; runsPerDay: number; pauseAfterFailedRuns: number; pauseAfterFailingDays: number }>;
  /** Whether the organization lets people make flows. */
  allowed(workspace: string): Promise<boolean>;
  /** Modules whose starters and steps the organization keeps from flows. */
  blocked(workspace: string): Promise<string[]>;
}

/** Whether a flow runs an AI or Workspace Agent step on a timed schedule (FLW-BP-002). */
export function isScheduledAssistantFlow(definition: FlowDocument): boolean {
  if (!scheduleOf(definition)) return false;
  for (const node of walk(readFlow(definition))) {
    if (node.kind !== "call") continue;
    const id = node.function.split(":")[0];
    if (id === AGENT_STEP || isAiStep(id)) return true;
  }
  return false;
}

/** Finding codes that refuse an Open Workflow import outright because the document uses unsupported structure, calls or limits (FLW-015, FLW-BP-001). */
const IMPORT_BLOCKING_CODES = new Set([
  "document_field", "document_version", "document_schema", "task_shape", "task_name", "task_name_taken", "task_kind",
  "function_name", "function_missing", "function_version", "module_blocked", "starter_unknown", "starter_blocked",
  "expression_invalid", "listen_unknown", "listen_blocked", "listen_calendar", "listen_private",
  "too_many_steps", "too_many_ai_steps", "too_many_branches", "nesting_too_deep",
]);

const MAX_IMPORT_DEPTH = 32;
const FORBIDDEN_IMPORT_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function assertSafeImportedTree(value: unknown, depth = 0): void {
  if (depth > MAX_IMPORT_DEPTH) {
    throw new WorkspaceError("invalid_input", `The imported Open Workflow document exceeds the maximum nesting depth of ${MAX_IMPORT_DEPTH}.`);
  }
  if (!value || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const item of value) assertSafeImportedTree(item, depth + 1);
    return;
  }
  for (const key of Object.getOwnPropertyNames(value)) {
    if (FORBIDDEN_IMPORT_KEYS.has(key)) {
      throw new WorkspaceError("invalid_input", `The imported Open Workflow document contains a forbidden property name (${key}).`);
    }
    assertSafeImportedTree((value as Record<string, unknown>)[key], depth + 1);
  }
}

export interface DocumentOptions {
  owners?: TaskOwners;
  goals?: Pick<AddressedGoals, "publishable">;
  repository: AutomationRepository;
  documents?: Documents;
  registry: CapabilityRegistry;
  events: Events;
  tasks: Tasks;
  runner: ReturnType<typeof startRunner>;
  settings: Settings;
  /** What the steps the engine runs itself find when a flow is checked (X6). */
  stepVerifiers?: VerifyOptions["steps"];
  /** Plans the flows that start on a schedule. Without it such a flow fails its checks and is never turned on. */
  schedules?: ReturnType<typeof startSchedules>;
  time?: ITimeService;
  /** The organization's service accounts, which an organization's flow runs as (F3, decision 0056). */
  serviceAccounts?: ServiceAccounts;
  senderAddresses?(workspace: string, service: string): Promise<string[]>;
  /** The longest a run waits at one step, in days (F3). */
  waitDays?(workspace: string): Promise<number>;
  calendarStarter?: NonNullable<VerifyOptions["starter"]>;
  chatStarter?: NonNullable<VerifyOptions["starter"]>;
  /** Flows that start on a table (F4): their checks, and what the table holds when one is turned on. */
  tables?: Pick<Tables, "verify" | "baseline">;
  /** Flows that start on their owner's agent's judgment (WA4): their checks, and their watch armed and disarmed. */
  judgments?: Pick<Judgments, "verify" | "arm" | "disarm">;
  /** Flows that start on an incoming HTTP webhook (BP52 Step C): policy & schema checks. */
  incomingWebhookStarter?(context: ExecutionContext, definition: FlowDocument, flow?: string): Promise<FlowFinding[]>;
}

/** Whom a run runs as, as a reader is shown it: a name and an id. */
const shownActor = (actor: RunActor) => ({ id: actor.id, name: actor.name });

const mayPropose = (context: ExecutionContext) => context.actor.kind === "person" && !!context.role && context.role !== "guest"
  && !agentCall(context) && !context.taskId && !context.flowStep && context.channel !== "automation";

/** A few lines a file list shows of a flow: its starter and its steps' names. */
export function summaryOf(definition: FlowDocument) {
  const timed = scheduleOf(definition);
  const rule = timed?.cron ?? (timed?.every !== undefined ? `every ${JSON.stringify(timed.every)}` : timed?.after !== undefined ? `after ${JSON.stringify(timed.after)}` : undefined);
  const judged = agentStarterOf(definition);
  const starter = startsOnIncomingWebhook(definition) ? "When an HTTP webhook is received" : judged ? `When the agent decides: ${judged.condition}` : rule ? `On a schedule (${rule})` : definition.schedule && "on" in definition.schedule ? definition.schedule.on?.one?.with?.type : "Started by a person";
  return [starter, ...[...walk(readFlow(definition))].map((node) => node.name)].filter(Boolean).join(" → ").slice(0, 500);
}

/** A definition with the envelope the DSL asks for, filled where it was left out. */
export function normalized(definition: FlowDocument, workspace: string, name: string): FlowDocument {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "flow";
  return {
    ...definition,
    document: { ...definition.document, dsl: flowDslVersion, namespace: definition.document?.namespace || workspace, name: definition.document?.name || slug, version: definition.document?.version || "1.0.0", title: definition.document?.title ?? name },
    do: Array.isArray(definition.do) ? definition.do : [],
  };
}

export function documentCapabilities(options: DocumentOptions) {
  const inputs = inputValidators();
  const { repository, registry, events, runner, settings } = options;
  const sheets = sheetSubscriptions(registry);
  const folders = folderSubscriptions(options.documents);
  const documents = () => {
    if (!options.documents) throw new WorkspaceError("not_configured", "Flows are kept as files, and this server has no Drive. Load the files module.");
    return options.documents;
  };

  /** The flow and its file, when the caller may see it; a flow file Drive copied is taken in on first sight. */
  async function visible(context: ExecutionContext, id: string) {
    const caller = callerOf(context);
    const file = await documents().find(caller, id);
    if (!file || file.kind !== FLOW_KIND) throw new WorkspaceError("not_found", "There is no such flow, or it is not shared with you.");
    let flow = await repository.documentFlow(context.workspace, id);
    if (!flow) {
      if (!await documents().allowed(caller, id, "edit")) throw new WorkspaceError("not_found", "There is no such flow, or it is not shared with you.");
      flow = { id, workspace: context.workspace, name: file.name, owner: { id: context.actor.id, name: context.actor.name }, createdAt: file.createdAt, enabled: false };
      await repository.putDocumentFlow(flow);
    }
    return { flow: { ...flow, name: file.name }, file };
  }
  async function editable(context: ExecutionContext, id: string) {
    const found = await visible(context, id);
    if (!await documents().allowed(callerOf(context), id, "edit")) throw new WorkspaceError("forbidden", `You may read ${found.file.name} and not change it. Make a copy to change it and turn it on as yourself.`);
    return found;
  }

  /** The draft as Drive keeps it now, and its revision, recorded so that what runs stays as it was. */
  async function draft(context: ExecutionContext, flow: DocumentFlow) {
    const { snapshot, revision } = await documents().read(callerOf(context), flow.id);
    const definition = (snapshot ?? { document: { dsl: flowDslVersion, namespace: context.workspace, name: "flow", version: "1.0.0" }, do: [] }) as FlowDocument;
    if (!await repository.revision(context.workspace, flow.id, revision)) {
      await repository.putRevision({ flow: flow.id, workspace: context.workspace, revision, definition, savedAt: revision, by: { id: context.actor.id, name: context.actor.name }, verified: false });
    }
    return { definition, revision };
  }

  /** The definition at a revision: the draft's, or one kept. */
  async function at(context: ExecutionContext, flow: DocumentFlow, revision: number) {
    const current = await draft(context, flow);
    if (current.revision === revision) return current.definition;
    const kept = await repository.revision(context.workspace, flow.id, revision);
    if (!kept) throw new WorkspaceError("not_found", `${flow.name} has no revision ${revision}. Its draft is at ${current.revision}.`);
    return kept.definition;
  }

  async function view(context: ExecutionContext, flow: DocumentFlow, file: WorkspaceFile, revision?: number): Promise<FlowView> {
    const current = await draft(context, flow);
    const definition = revision === undefined || revision === current.revision ? current.definition : await at(context, flow, revision);
    const [canEdit, [last], service] = await Promise.all([
      documents().allowed(callerOf(context), flow.id, "edit"),
      repository.documentRuns(context.workspace, { flow: flow.id, limit: 1 }),
      flow.enabledBy?.kind === "service" ? options.serviceAccounts?.of(flow.enabledBy.id) : undefined,
    ]);
    const actor = service?.workspace === context.workspace && flow.enabledBy ? { ...flow.enabledBy, name: service.name } : flow.enabledBy;
    let reportDelivery: FlowView["reportDelivery"];
    if (flow.enabled && flow.service?.reviewActivation && flow.activeRevision !== undefined && service?.active && service.workspace === context.workspace && service.scopes?.includes("write") && mayPropose(context)) {
      const active = flow.activeRevision === current.revision ? current.definition : (await repository.revision(context.workspace, flow.id, flow.activeRevision))?.definition;
      if (active && isReportDelivery(active)) {
        const review = await options.owners?.reportReviewer(flow);
        if (review) reportDelivery = { senders: await options.senderAddresses?.(context.workspace, service.id) ?? [], ...review };
      }
    }
    const nodeUpgrades = await findFlowNodeUpgrades(repository, context.workspace, definition);
    return {
      id: flow.id, name: file.name, owner: flow.owner, createdAt: flow.createdAt, enabled: flow.enabled, definition, draftRevision: current.revision,
      ...(flow.activeRevision !== undefined ? { activeRevision: flow.activeRevision } : {}), ...(actor ? { enabledBy: shownActor(actor) } : {}),
      ...(actor?.kind === "service" && flow.service ? { service: { id: actor.id, name: actor.name, ...(service?.workspace === context.workspace && service.agentProfile && { face: service.agentProfile.face }), by: flow.service.by, at: flow.service.at, taskOwnerVersion: flow.service.taskOwnerVersion ?? 0, ...(flow.service.taskOwner && { taskOwner: flow.service.taskOwner }) } } : {}),
      ...(flow.paused ? { paused: flow.paused } : {}), ...(flow.failing ? { failing: flow.failing } : {}),
      canEdit, shared: flow.owner.id !== context.actor.id, ...(reportDelivery && { reportDelivery }),
      ...(last ? { lastRun: { id: last.id, state: last.state, at: last.at } } : {}),
      ...(flow.schedule ? { schedule: scheduleView(flow) } : {}),
      ...(nodeUpgrades.length ? { newerVersionAvailable: true, nodeUpgrades } : {}),
    };
  }

  async function verify(context: ExecutionContext, definition: FlowDocument, flow?: string) {
    const [limits, blocked] = await Promise.all([settings.limits(context.workspace), settings.blocked(context.workspace)]);
    const waitDays = await options.waitDays?.(context.workspace);
    return verifyFlow(definition, context, { registry, events: () => events.definitions(), limits, blocked, ...(flow ? { flow } : {}), ...(waitDays ? { waitDays } : {}), ...(options.stepVerifiers ? { steps: options.stepVerifiers } : {}), ...(options.schedules && options.time ? { time: options.time } : {}), starter: async (asking, checked) => [...await options.tables?.verify(asking, checked) ?? [], ...await options.judgments?.verify(asking, checked) ?? [], ...await options.chatStarter?.(asking, checked) ?? [], ...await sheets.verify(asking, checked), ...await folders.verify(asking, checked), ...await options.calendarStarter?.(asking, checked) ?? [], ...await options.incomingWebhookStarter?.(asking, checked, flow) ?? []] });
  }

  /** Pins missing nodeVersion fields on published-node steps to each node's current immutable version at save time (BP52). */
  async function pinDataNodeVersions(workspace: string, definition: FlowDocument): Promise<FlowDocument> {
    const cloned = structuredClone(definition);
    const pinnedSteps = new Set<string>([DATA_NODE_READ_STEP, DATA_NODE_WRITE_STEP, DATA_SYNC_STEP]);
    for (const entry of walk(readFlow(cloned))) {
      const task = entry.task as { call?: string; with?: Record<string, unknown> };
      if (!task.call || !task.with) continue;
      const capId = task.call.split(":")[0];
      if (!pinnedSteps.has(capId)) continue;
      const nodeId = typeof task.with.nodeId === "string" ? task.with.nodeId : undefined;
      if (nodeId && task.with.nodeVersion === undefined) {
        const node = await repository.dataNode(workspace, nodeId);
        if (node) task.with.nodeVersion = node.currentVersion;
      }
    }
    return cloned;
  }

  async function create(definition: FlowDocument, name: string | undefined, context: ExecutionContext, id: string = randomUUID()): Promise<FlowView> {
    const title = (name ?? definition.document?.title ?? "").trim() || "Untitled flow";
    const document = await pinDataNodeVersions(context.workspace, normalized(definition, context.workspace, title));
    const file = await documents().create(callerOf(context), { id, kind: FLOW_KIND, name: title, parentId: null }, { snapshot: document, preview: summaryOf(document) });
    const revision = contentRevision(file);
    const flow: DocumentFlow = { id, workspace: context.workspace, name: title, owner: { id: context.actor.id, name: context.actor.name }, createdAt: file.createdAt, enabled: false };
    await repository.atomically(async (store) => {
      await store.putDocumentFlow(flow);
      await store.putRevision({ flow: id, workspace: context.workspace, revision, definition: document, savedAt: revision, by: { id: context.actor.id, name: context.actor.name }, verified: false });
      await events.publish(context, flowEvents.created.type, { id, revision }, { subject: id });
    });
    return view(context, flow, file);
  }

  async function update(id: string, definition: FlowDocument, expectedRevision: number, context: ExecutionContext): Promise<FlowView> {
    const { flow, file } = await editable(context, id);
    const document = await pinDataNodeVersions(context.workspace, normalized(definition, context.workspace, file.name));
    const saved = await documents().save(callerOf(context), id, { snapshot: document, preview: summaryOf(document) }, expectedRevision);
    const revision = contentRevision(saved);
    await repository.atomically(async (store) => {
      await store.putRevision({ flow: id, workspace: context.workspace, revision, definition: document, savedAt: revision, by: { id: context.actor.id, name: context.actor.name }, verified: false });
      if (flow.name !== saved.name) {
        const current = await store.documentFlow(context.workspace, id, "update");
        if (current) await store.putDocumentFlow({ ...current, name: saved.name });
      }
      await events.publish(context, flowEvents.updated.type, { id, revision }, { subject: id });
    });
    return view(context, flow, saved);
  }

  /**
   * Whom a flow turned on now runs as: the caller, or for an organization's flow a service account of the
   * organization that one of its administrators names (F3; decision 0056, item 7). The checks are then made as that
   * account, which has only the access it was given: installing a flow gives the administrator's own access to nothing.
   */
  async function principal(context: ExecutionContext, serviceAccount?: string): Promise<{ actor: RunActor; asked: ExecutionContext; service?: DocumentFlow["service"] }> {
    if (!serviceAccount) return { actor: { id: context.actor.id, name: context.actor.name }, asked: context };
    if (!administers(context.role)) throw new WorkspaceError("forbidden", "Only the organization's administrators may have a flow run as a service account.");
    const account = await options.serviceAccounts?.of(serviceAccount);
    if (!account || account.workspace !== context.workspace) throw new WorkspaceError("not_found", "There is no such service account in this organization.", { hint: "An administrator makes one in Admin › Security › App access control." });
    if (!account.active) throw new WorkspaceError("precondition_failed", `The service account ${account.name} is turned off.`, { hint: "Turn it on in Admin › Security › App access control, then turn the flow on again." });
    const actor: RunActor = { id: account.id, name: account.name, kind: "service" };
    const { delegation: _delegation, ...rest } = context;
    return { actor, asked: { ...rest, role: "guest", actor: { id: account.id, name: account.name, kind: "service" } }, service: { by: { id: context.actor.id, name: context.actor.name }, at: Date.now() } };
  }

  async function turnOn(id: string, revision: number, context: ExecutionContext, serviceAccount?: string, taskOwner?: string | null): Promise<FlowView> {
    if (context.channel === "mcp" || context.actor.kind !== "person" || context.delegation) throw new WorkspaceError("forbidden", "A person must turn the flow on from their own session.");
    const { flow, file } = await editable(context, id);
    const definition = await at(context, flow, revision);
    const personal = needsPersonalActivation(definition);
    if (personal && serviceAccount) throw new WorkspaceError("invalid_input", "A personal event flow must run as the person turning it on.");
    const review = requiresOrganizationReview(definition);
    if (review || taskOwner !== undefined || flow.service?.reviewActivation) {
      if (!serviceAccount || !options.owners) throw new WorkspaceError("forbidden", "An organization task must stay under an administrator-appointed service account.");
      await options.owners.appointable(context, taskOwner ?? null);
    }
    const runAs = await principal(context, serviceAccount);
    const addressed = startsOnGoal(definition);
    if (addressed) {
      if (!options.goals || !serviceAccount || context.actor.agent) throw new WorkspaceError("forbidden", "An administrator must enable the addressed goal as an authorized service account.");
      await options.goals.publishable(runAs.asked, definition);
    }
    const { findings } = await verify(runAs.asked, definition, id);
    const errors = findings.filter((finding) => finding.severity === "error");
    if (errors.length) {
      throw new WorkspaceError("precondition_failed", `${file.name} stays off: ${errors.length === 1 ? "a check" : `${errors.length} checks`} failed. ${errors[0].message} ${errors[0].fix}`);
    }
    // A flow on its agent's judgment is started by its watch, never by an event alone (WA4).
    const starterEvent = definition.schedule && "on" in definition.schedule && !startsOnAgent(definition) ? definition.schedule.on?.one?.with?.type : undefined;
    const trackActivation = personal || addressed || sheetWatch(definition) || watchedFolder(definition) || onCalendarOffset(definition) || isReactionEvent(starterEvent) || (starterEvent && events.definition(starterEvent)?.flowSubjectRead);
    // A schedule's zone, policy and calendar version are fixed here, as whoever turns it on, and its first occurrence planned (GLB-015, GLB-032).
    const schedule = await options.schedules?.arm(definition, revision, context);
    const scheduledAssistant = !serviceAccount && isScheduledAssistantFlow(definition);
    const activeLimit = scheduledAssistant ? ((await settings.limits(context.workspace)).activeScheduledActionsPerPerson ?? 10) : undefined;
    // A flow on a table counts the table's records now, as whom it will run as: only records added after this start runs (F4).
    const watch = await options.tables?.baseline(definition, id, revision, runAs.asked);
    let on: DocumentFlow = {
      id: flow.id, workspace: flow.workspace, name: file.name, owner: flow.owner, createdAt: flow.createdAt, enabled: true, activeRevision: revision,
      enabledBy: runAs.actor, ...(runAs.service ? { service: runAs.service } : {}), ...(starterEvent ? { starterEvent } : {}), ...(schedule ? { schedule } : {}),
    };
    await repository.atomically(async (store) => {
      const active = await store.documentFlow(flow.workspace, id, "update");
      if (scheduledAssistant && activeLimit !== undefined) {
        const allFlows = await store.documentFlows(context.workspace);
        let activeCount = 0;
        for (const other of allFlows) {
          if (other.id === id || !other.enabled || !other.schedule || other.enabledBy?.kind === "service" || other.enabledBy?.id !== context.actor.id || other.activeRevision === undefined) continue;
          const otherRev = await store.revision(context.workspace, other.id, other.activeRevision);
          if (otherRev && isScheduledAssistantFlow(otherRev.definition)) activeCount++;
        }
        if (activeCount >= activeLimit) {
          throw new WorkspaceError("precondition_failed", `You already have ${activeCount} active scheduled assistant actions, which is the limit your organization sets (${activeLimit}).`, {
            hint: "Turn off or delete another scheduled assistant action before turning this one on, or ask an administrator to raise automation.activeScheduledActionsPerPerson in Admin › Apps › Flows.",
          });
        }
      }
      if (active?.service?.reviewActivation !== flow.service?.reviewActivation || active?.service?.taskOwnerVersion !== flow.service?.taskOwnerVersion)
        throw new WorkspaceError("conflict", "The task assignment changed while this flow was being enabled. Read it again.");
      const prior = active?.enabledBy?.id === serviceAccount ? active?.service : undefined;
      if (on.service && (review || taskOwner !== undefined || active?.service?.reviewActivation)) {
        await options.owners!.appointable(context, taskOwner ?? null, true);
        const owner = taskOwner === undefined ? prior?.taskOwner : taskOwner;
        if (active?.enabled && active.activeRevision === revision && prior?.reviewActivation) {
          if (taskOwner !== undefined && (prior.taskOwner ?? null) !== taskOwner)
            throw new WorkspaceError("conflict", "This revision is already active. Change its task owner using the current assignment version.");
          on = active;
          return;
        }
        on.service = { ...on.service, ...(owner && { taskOwner: owner }), taskOwnerVersion: (active?.service?.taskOwnerVersion ?? 0) + 1, reviewActivation: randomUUID() };
      }
      if (trackActivation) {
        if (active?.enabled && active.activeRevision === revision && active.enabledBy?.id === runAs.actor.id && active.personalActivation) {
          on = active;
          return;
        }
      }
      const kept = await store.revision(context.workspace, id, revision);
      await store.putRevision({ ...(kept ?? { flow: id, workspace: context.workspace, revision, definition, savedAt: revision }), verified: true });
      const enabled = await events.publish(context, flowEvents.enabled.type, { id, revision }, { subject: id });
      if (trackActivation) {
        on.personalActivation = await events.position(context.workspace, enabled.id);
        if (!on.personalActivation) throw new WorkspaceError("unavailable", "The personal activation was not recorded.");
      }
      if (schedule && options.schedules) on = await options.schedules.wait(store, on); else await store.putDocumentFlow(on);
      if (watch) await store.putTableWatch(watch); else await store.removeTableWatch(context.workspace, id);
      await options.judgments?.arm(store, definition, context.workspace, id, revision);
    });
    // What the revision before waited for is let go: its occurrence belongs to a rule that is no longer on.
    if (on.schedule?.task !== flow.schedule?.task) await options.schedules?.release(flow);
    return view(context, on, file);
  }

  async function setTaskOwner(id: string, serviceAccount: string, taskOwner: string | null, expectedVersion: number, context: ExecutionContext) {
    if (!options.owners) throw new WorkspaceError("unavailable", "Organization task appointments are unavailable.");
    await options.owners.appointable(context, taskOwner);
    const { file } = await editable(context, id);
    const updated = await repository.atomically(async store => {
      const flow = await store.documentFlow(context.workspace, id, "update");
      if (!flow?.enabled || !flow.service || flow.enabledBy?.kind !== "service" || flow.enabledBy.id !== serviceAccount)
        throw new WorkspaceError("conflict", "The active service flow changed. Open it again before appointing a reviewer.");
      await options.owners!.appointable(context, taskOwner, true);
      const previous = flow.service.taskOwnerVersion ?? 0;
      if (expectedVersion !== previous) throw new WorkspaceError("conflict", "Another administrator changed this assignment. Open it again.");
      if (flow.service.reviewActivation && (flow.service.taskOwner ?? null) === taskOwner) return flow;
      const { taskOwner: _previous, ...service } = flow.service;
      const version = previous + 1;
      const updated = { ...flow, service: { ...service, ...(taskOwner && { taskOwner }), taskOwnerVersion: version, reviewActivation: service.reviewActivation ?? randomUUID() } };
      await store.putDocumentFlow(updated);
      await events.publish(context, flowEvents.taskOwnerChanged.type, { id, version }, { subject: id });
      return updated;
    });
    return view(context, updated, file);
  }

  async function turnOff(id: string, context: ExecutionContext, paused?: DocumentFlow["paused"]): Promise<DocumentFlow> {
    const flow = await repository.documentFlow(context.workspace, id);
    if (!flow) throw new WorkspaceError("not_found", "There is no such flow, or it is not shared with you.");
    let off: DocumentFlow = flow;
    await options.schedules?.release(flow);
    await repository.atomically(async (store) => {
      const current = await store.documentFlow(flow.workspace, id, "update");
      if (!current) throw new WorkspaceError("not_found", "The flow no longer exists.");
      off = { ...current, enabled: false, ...(paused ? { paused } : {}) };
      await store.putDocumentFlow(off);
      await store.removeTableWatch(flow.workspace, id);
      await options.judgments?.disarm(store, flow.workspace, id);
      if (paused) await events.publish(context, flowEvents.paused.type, { id, owner: (flow.enabledBy ?? flow.owner).id, reason: paused.reason }, { subject: id });
      await events.publish(context, flowEvents.disabled.type, { id, revision: flow.activeRevision ?? 0 }, { subject: id });
    });
    return off;
  }

  /** A run as its reader may see it: what went in and out only for whom it ran as (FLW-031). */
  async function runView(run: DocumentRun, context: ExecutionContext): Promise<FlowRunView> {
    // The service credential may inspect progress. Its one-message handoff never creates a second API for reading Chat.
    const revision = run.actor.kind === "service" && run.event ? await repository.revision(run.workspace, run.flow, run.revision) : undefined;
    const mine = run.actor.id === context.actor.id && !(revision && startsOnGoal(revision.definition));
    const steps: FlowRunStep[] = (await repository.steps(run.id)).map((step) => {
      const ref = (side: string) => ({ workspace: run.workspace, type: "automation.step", id: `${run.id}:${step.key}:${side}` });
      return {
        pointer: step.pointer, name: step.name, ...(step.iteration.length ? { iteration: step.iteration } : {}), state: step.state, attempt: step.attempt,
        ...(step.startedAt !== undefined ? { startedAt: step.startedAt } : {}), ...(step.durationMs !== undefined ? { durationMs: step.durationMs } : {}),
        ...(step.input !== undefined ? { input: ref("input") } : {}), ...(step.output !== undefined ? { output: ref("output") } : {}),
        ...(mine && step.input !== undefined ? { inputValue: step.input } : {}), ...(mine && step.output !== undefined ? { outputValue: step.output } : {}),
        ...(step.preview ? { preview: true as const } : {}), ...(step.confirm ? { confirm: true as const } : {}), ...(step.path !== undefined ? { path: step.path } : {}),
        ...(step.wait && step.state === "waiting" ? { waiting: step.wait } : {}), ...(step.awaiting && step.state === "waiting" ? { awaiting: step.awaiting } : {}),
        ...(step.error ? { error: step.error } : {}),
      };
    });
    // What a run answered is its last step's output, for whom it ran as once it is done: what an agent that started it reads (F4).
    const last = mine && run.state === "done" ? [...steps].reverse().find((step) => step.state === "done" && step.outputValue !== undefined && step.path === undefined) : undefined;
    return { ...summary(run), steps, ...(last ? { answer: last.outputValue } : {}) };
  }
  const summary = (run: DocumentRun, name?: string): FlowRunSummary => ({
    id: run.id, flow: run.flow, ...(name ? { name } : {}), actor: shownActor(run.actor), revision: run.revision, mode: run.mode, state: run.state, at: run.at,
    ...(run.event ? { event: run.event } : {}), ...(run.task ? { task: run.task } : {}), ...(run.reason ? { reason: run.reason } : {}), ...(run.error ? { error: run.error } : {}),
  });

  const isApprovalFlowId = (id: string) => id.startsWith("approval-flow:");
  const isApprovalDefinition = (def?: FlowDocument) =>
    (def?.document?.metadata as { kind?: unknown } | undefined)?.kind === "approval_template";
  const isApprovalRun = (run: DocumentRun) =>
    Boolean(run.event?.startsWith("approval:") || isApprovalFlowId(run.flow));

  /** A run the caller may follow: one that runs as them, or of a flow they may read. */
  async function readableRun(context: ExecutionContext, id: string) {
    const run = await repository.documentRun(context.workspace, id);
    if (!run) throw new WorkspaceError("not_found", "There is no such run.");
    // Approval template runs are strictly governed by BP55 record-level visibility (`approvals.request.get`)
    // and driven solely by `modules/approvals`; never expose or allow cancel/resume via generic Flows run APIs.
    if (isApprovalRun(run)) throw new WorkspaceError("not_found", "There is no such run.");
    const rev = await repository.revision(run.workspace, run.flow, run.revision);
    if (isApprovalDefinition(rev?.definition)) throw new WorkspaceError("not_found", "There is no such run.");
    // An organization's run is followed by its administrators, who see what it did and not what it read (FLW-041).
    const organization = run.actor.kind === "service" && administers(context.role);
    if (run.actor.id !== context.actor.id && !organization && !await documents().find(callerOf(context), run.flow)) throw new WorkspaceError("not_found", "There is no such run.");
    return run;
  }

  async function functions(context: ExecutionContext): Promise<FlowFunction[]> {
    const blocked = new Set(await settings.blocked(context.workspace));
    return (await registry.catalog({ ...context, channel: "automation" }))
      .filter((entry) => entry.channels.includes("automation") && !blocked.has(entry.module) && entry.id !== "automation.approvals.step")
      .map((entry) => ({
        name: flowFunctionName(entry), id: entry.id, version: entry.version, description: entry.description, input: entry.input, output: entry.output as Record<string, unknown>,
        effect: entry.effect, ...(entry.preview ? { preview: true as const } : {}), availability: entry.availability,
      }));
  }

  function activeAsCaller(flow: DocumentFlow, context: ExecutionContext) {
    return flow.enabled && flow.activeRevision !== undefined && flow.enabledBy?.kind !== "service" && flow.enabledBy?.id === context.actor.id;
  }

  async function documentFlows(context: ExecutionContext, starter?: "manual" | "event" | "schedule" | "incoming_webhook", uses?: FlowCallFilter, activeOnly = false): Promise<FlowView[]> {
    const found: FlowView[] = [];
    const containsCall = (document: FlowDocument, filter: FlowCallFilter) => {
      for (const node of walk(readFlow(document))) {
        if (node.kind !== "call" || node.function.split(":")[0] !== filter.capability) continue;
        const value = "with" in node.task ? node.task.with?.[filter.field] : undefined;
        if (typeof value === "string" && (isExpression(value) || filter.values.includes(value))) return true;
      }
      return false;
    };
    for (const flow of await repository.documentFlows(context.workspace)) {
      if (isApprovalFlowId(flow.id) || (activeOnly && !activeAsCaller(flow, context))) continue;
      const file = await documents().find(callerOf(context), flow.id);
      if (!file) continue;
      const shown = await view(context, { ...flow, name: file.name }, file, activeOnly ? flow.activeRevision : undefined);
      if (isApprovalDefinition(shown.definition)) continue;
      const kind = startsOnIncomingWebhook(shown.definition) ? "incoming_webhook" : !shown.definition.schedule ? "manual" : scheduleOf(shown.definition) ? "schedule" : "event";
      if (starter && starter !== kind) continue;
      if (uses && !containsCall(shown.definition, uses)) {
        if (activeOnly || !flow.enabled || !flow.activeRevision || flow.activeRevision === shown.draftRevision) continue;
        const active = await repository.revision(context.workspace, flow.id, flow.activeRevision);
        if (!active || !containsCall(active.definition, uses)) continue;
      }
      found.push(shown);
    }
    return found;
  }

  async function documentRuns(input: { flow?: string; limit?: number; state?: FlowRunSummary["state"]; after?: number; before?: number }, context: ExecutionContext) {
    if (input.flow && isApprovalFlowId(input.flow)) return [];
    const flows = new Map<string, string>();
    const approvalFlowIds = new Set<string>();
    for (const flow of await repository.documentFlows(context.workspace)) {
      if (isApprovalFlowId(flow.id)) {
        approvalFlowIds.add(flow.id);
        continue;
      }
      const latestRev = flow.activeRevision !== undefined
        ? await repository.revision(context.workspace, flow.id, flow.activeRevision)
        : (await repository.revisions(context.workspace, flow.id))[0];
      if (isApprovalDefinition(latestRev?.definition)) {
        approvalFlowIds.add(flow.id);
        continue;
      }
      const file = await documents().find(callerOf(context), flow.id);
      if (file) flows.set(flow.id, file.name);
    }
    if (input.flow && approvalFlowIds.has(input.flow)) return [];
    const limit = input.limit ?? 50;
    const visibleIds = input.flow ? (flows.has(input.flow) ? [input.flow] : []) : [...flows.keys()];
    const filter = { limit, ...(input.state ? { state: input.state } : {}), ...(input.after !== undefined ? { after: input.after } : {}), ...(input.before !== undefined ? { before: input.before } : {}) };
    const runs = (await repository.documentRuns(context.workspace, { ...filter, flows: visibleIds }))
      .filter((run) => !isApprovalRun(run) && !approvalFlowIds.has(run.flow));
    // A run that ran as the caller is theirs to follow, whatever became of the flow's sharing (excluding private approval runs).
    const mine = input.flow && flows.has(input.flow)
      ? []
      : (await repository.documentRuns(context.workspace, { ...filter, ...(input.flow ? { flow: input.flow } : {}), actor: context.actor.id }))
          .filter((run) => !flows.has(run.flow) && !isApprovalRun(run) && !approvalFlowIds.has(run.flow));
    return [...runs, ...mine].sort((left, right) => right.at - left.at || right.id.localeCompare(left.id)).slice(0, limit).map((run) => summary(run, flows.get(run.flow)));
  }

  async function run(input: { id: string; mode: "live" | "test"; revision?: number; manualRevision?: number; input?: unknown; confirmedTasks?: string[]; reportProposal?: { service: string; revision: number }; syncNowFileId?: string }, context: ExecutionContext) {
    checkFlowRun(input);
    const { flow, file } = input.mode === "test"
      ? await editable(context, input.id)
      : input.syncNowFileId
        ? await (async () => {
            const found = await repository.documentFlow(context.workspace, input.id);
            if (!found) throw new WorkspaceError("not_found", "There is no such flow.");
            return { flow: found, file: { id: found.id, name: found.name } };
          })()
        : await visible(context, input.id);
    let revision: number;
    let definition: FlowDocument;
    let reportProposer: string | undefined;
    if (input.mode === "live") {
      if (!flow.enabled || flow.activeRevision === undefined || !flow.enabledBy) throw new WorkspaceError("precondition_failed", `${file.name} is off. Turn it on first, or test it.`);
      revision = flow.activeRevision;
      definition = (await repository.revision(context.workspace, flow.id, revision))!.definition;
      // A skill can be copied or approved much later. Check its reference again at the point of dispatch.
      if (input.manualRevision !== undefined && (input.manualRevision !== revision || !activeAsCaller(flow, context)
        || definition.schedule || startsOnIncomingWebhook(definition) || isApprovalDefinition(definition) || isApprovalFlowId(flow.id)))
        throw new WorkspaceError("precondition_failed", "Choose the current version of a manual flow that runs as you.");
      // Only the prescribed report proposal can be started by another member under a service account.
      const report = flow.enabledBy.kind === "service" && flow.service?.reviewActivation && isReportDelivery(definition);
      if (report || input.reportProposal) {
        if (!mayPropose(context)) throw new WorkspaceError("forbidden", "The employee must release this report for delivery in their own session.");
        if (!report || (input.reportProposal && (input.reportProposal.service !== flow.enabledBy.id || input.reportProposal.revision !== revision)))
          throw new WorkspaceError("precondition_failed", "The active report delivery changed. Review its organization agent and version again.");
        const values = input.input as Record<string, unknown> | undefined;
        const reviewed = typeof values?.report === "string" && /^(?:https?:\/\/[^/?#@\s]+)?\/d\/([\w.~-]+)\?review=([a-f0-9]{64})$/.exec(values.report);
        if (!reviewed) throw new WorkspaceError("invalid_input", "Choose the reviewed version of a report.");
        const [, id, expectedDigest] = reviewed;
        if (!await documents().allowed(callerOf(context), id, "share"))
          throw new WorkspaceError("forbidden", "You need sharing permission on this report to propose its delivery.");
        const addresses = await options.senderAddresses?.(context.workspace, flow.enabledBy.id);
        if (typeof values?.sender !== "string" || !addresses?.includes(values.sender.trim().toLowerCase()))
          throw new WorkspaceError("forbidden", "Choose a sending address currently assigned to this organization agent.");
        const { refusal } = await registry.check("office.doc.read", { id, expectedDigest }, context);
        if (refusal) throw new WorkspaceError(refusal.code, refusal.message);
        const serviceCaller = callerOf({ workspace: context.workspace, requestId: context.requestId, channel: "automation",
          actor: { id: flow.enabledBy.id, name: flow.enabledBy.name, kind: "service" }, role: "guest", scopes: ["read"] });
        if (!await documents().allowed(serviceCaller, id, "read"))
          throw new WorkspaceError("forbidden", "Give this organization agent viewer access to the report before requesting delivery.");
        reportProposer = context.actor.id;
      } else if (input.syncNowFileId) {
        // Defense in depth: verify active revision actually targets `syncNowFileId` and strictly enforce actor rules!
        const { targetsFile, syncOnly } = inspectSyncNowFlow(definition, input.syncNowFileId);
        if (!targetsFile) {
          throw new WorkspaceError("forbidden", `${file.name} does not actively target this file.`);
        }
        if (flow.enabledBy.kind !== "service") {
          if (flow.enabledBy.id !== context.actor.id) {
            throw new WorkspaceError("forbidden", `${file.name} runs as ${flow.enabledBy.name}, so only they can run it.`);
          }
        } else if (!administers(context.role)) {
          if (!syncOnly || !await documents().allowed(callerOf(context), input.syncNowFileId, "edit")) {
            throw new WorkspaceError("forbidden", `${file.name} can only be synced on demand by an administrator or by a file editor when it contains only data-sync steps.`);
          }
        }
      } else if (flow.enabledBy.kind === "service" ? !administers(context.role) : flow.enabledBy.id !== context.actor.id) {
        throw new WorkspaceError("forbidden", flow.enabledBy.kind === "service"
          ? `${file.name} is an organization's flow that runs as ${flow.enabledBy.name}: its administrators run it.`
          : `${file.name} runs as ${flow.enabledBy.name}, so only they can run it. Make a copy to run it as yourself.`);
      }
    } else {
      revision = input.revision!;
      definition = await at(context, flow, revision);
    }
    if (startsOnGoal(definition)) throw new WorkspaceError("forbidden", "Select the organization agent in the configured Chat space to start this flow.");
    if (input.mode === "test") {
      const malformed = workflowSchemaError(definition);
      if (malformed) throw new WorkspaceError("invalid_input", `This draft does not match Open Workflow ${flowDslVersion}: ${malformed.pointer} ${malformed.message}.`);
    }
    let workflowInput: unknown = input.input;
    if (!definition.schedule) {
      const schema = definition.input?.schema?.document;
      workflowInput = input.input ?? {};
      if (schema) {
        const valid = inputs.validator(schema);
        if (!valid(workflowInput)) throw new WorkspaceError("invalid_input", `${file.name} needs other values: ${inputs.errorsText(valid.errors, { dataVar: "input" })}.`);
      }
    } else if ("on" in definition.schedule) {
      if (workflowInput !== undefined && !Array.isArray(workflowInput)) {
        throw new WorkspaceError("invalid_input", `${file.name} starts on an event: give input as a list of events, or leave it out.`);
      }
    } else if (workflowInput !== undefined) {
      const empty = typeof workflowInput === "object" && workflowInput !== null && !Array.isArray(workflowInput) && Object.keys(workflowInput).length === 0;
      if (input.mode !== "test" || !empty) {
        throw new WorkspaceError("invalid_input", `${file.name} runs on a schedule and takes no input.`);
      }
      workflowInput = undefined;
    }
    const kept: DocumentRun = {
      id: randomUUID(), flow: flow.id, workspace: context.workspace, revision, mode: input.mode, state: "queued",
      at: options.time ? epochMilliseconds(options.time.now()) : Date.now(),
      correlationId: context.correlationId ?? context.requestId, actor: input.mode === "live" ? flow.enabledBy! : { id: context.actor.id, name: context.actor.name },
      ...(reportProposer && { reviewActivation: flow.service!.reviewActivation, reportProposer }), ...(workflowInput !== undefined ? { input: workflowInput } : {}), ...(input.confirmedTasks?.length ? { confirmed: input.confirmedTasks } : {}),
    };
    const { run: started, task } = await runner.start(kept, context);
    return { run: started.id, task: task.id, state: task.state, ...(task.position !== undefined ? { position: task.position } : {}) };
  }

  async function adminList(context: ExecutionContext): Promise<AdminFlow[]> {
    administering(context);
    const items = await Promise.all((await repository.documentFlows(context.workspace)).map(async (flow) => {
      if (isApprovalFlowId(flow.id)) return undefined;
      const revision = flow.activeRevision !== undefined ? await repository.revision(context.workspace, flow.id, flow.activeRevision) : (await repository.revisions(context.workspace, flow.id))[0];
      const definition = revision?.definition;
      if (isApprovalDefinition(definition)) return undefined;
      const calls = definition ? [...walk(readFlow(definition))].flatMap((node) => node.kind === "call" ? [node.function.split(":")[0]] : []) : [];
      const starter = definition ? (startsOnIncomingWebhook(definition) ? "incoming_webhook" : definition.schedule ? ("on" in definition.schedule ? definition.schedule.on?.one?.with?.type : "schedule") : "manual") : undefined;
      const lastRuns = (await repository.documentRuns(context.workspace, { flow: flow.id, limit: 5 }))
        .filter((run) => !isApprovalRun(run))
        .map((run) => ({ id: run.id, state: run.state, at: run.at }));
      // What a flow is built from and how it went, never what its runs read (FLW-041).
      return {
        id: flow.id, name: flow.name, owner: flow.owner, enabled: flow.enabled, ...(flow.enabledBy ? { enabledBy: shownActor(flow.enabledBy) } : {}), ...(flow.paused ? { paused: flow.paused } : {}),
        ...(starter ? { starter } : {}), functions: [...new Set(calls)], steps: definition ? stepCount(definition) : 0, lastRuns,
      };
    }));
    return items.filter((item): item is AdminFlow => item !== undefined);
  }
  const administering = (context: ExecutionContext) => {
    if (!administers(context.role)) throw new WorkspaceError("forbidden", "Only the organization's owners and administrators see every flow in Admin.");
  };

  async function exportFlow(id: string, revision: number | undefined, format: "yaml" | "json" = "yaml", context: ExecutionContext): Promise<FlowExportView> {
    const { flow, file } = await visible(context, id);
    const current = await draft(context, flow);
    const resolvedRevision = revision === undefined ? current.revision : revision;
    const definition = resolvedRevision === current.revision ? current.definition : await at(context, flow, resolvedRevision);
    const content = format === "json" ? JSON.stringify(definition, null, 2) : stringifyYaml(definition);
    return {
      id: flow.id,
      name: file.name,
      revision: resolvedRevision,
      format,
      mediaType: format === "json" ? "application/json" : "application/yaml",
      content,
      definition,
    };
  }

  async function importFlow(input: { content: string; format?: "auto" | "yaml" | "json"; name?: string }, context: ExecutionContext): Promise<FlowImportResult> {
    if (!await settings.allowed(context.workspace)) {
      throw new WorkspaceError("forbidden", "Your organization does not let people make flows. An administrator can allow it in Admin › Apps › Flows.");
    }
    const format = input.format ?? "auto";
    let parsed: unknown;
    try {
      parsed = format === "json" ? JSON.parse(input.content) : parseYaml(input.content, { maxAliasCount: 25 });
    } catch (problem) {
      throw new WorkspaceError("invalid_input", `The imported Open Workflow document could not be parsed as ${format === "auto" ? "YAML or JSON" : format.toUpperCase()}: ${problem instanceof Error ? problem.message : String(problem)}`);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new WorkspaceError("invalid_input", "The imported Open Workflow document must be a YAML or JSON object.");
    }
    assertSafeImportedTree(parsed);
    const raw = parsed as FlowDocument;
    if (raw.document !== undefined && (!raw.document || typeof raw.document !== "object" || Array.isArray(raw.document))) {
      throw new WorkspaceError("invalid_input", "The imported Open Workflow document header (document) must be an object.");
    }
    const rawDoc = raw.document as Record<string, unknown> | undefined;
    for (const field of ["title", "name", "namespace", "version"] as const) {
      if (rawDoc && rawDoc[field] !== undefined && typeof rawDoc[field] !== "string") {
        throw new WorkspaceError("invalid_input", `The imported Open Workflow document field document.${field} must be a string.`);
      }
    }
    const docTitle = typeof rawDoc?.title === "string" ? rawDoc.title : undefined;
    const docName = typeof rawDoc?.name === "string" ? rawDoc.name : undefined;
    const docNamespace = typeof rawDoc?.namespace === "string" ? rawDoc.namespace : undefined;
    const docVersion = typeof rawDoc?.version === "string" ? rawDoc.version : undefined;
    const inputName = typeof input.name === "string" ? input.name.trim() : "";
    const title = (inputName || docTitle || docName || "").trim() || "Imported flow";
    const candidate: FlowDocument = {
      ...raw,
      document: {
        ...(rawDoc ?? {} as FlowDocument["document"]),
        namespace: docNamespace?.trim() || context.workspace,
        name: docName?.trim() || title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "flow",
        version: docVersion?.trim() || "1.0.0",
        title: inputName || docTitle || title,
      } as FlowDocument["document"],
    };
    const { findings } = await verify(context, candidate);
    const blocking = findings.filter((finding) => finding.severity === "error" && IMPORT_BLOCKING_CODES.has(finding.code));
    if (blocking.length) {
      const summary = blocking.map((finding) => `${finding.pointer ? `${finding.pointer}: ` : ""}${finding.message}`).join(" ");
      throw new WorkspaceError("invalid_input", `The Open Workflow document cannot be imported: ${summary}`, {
        detail: { findings: blocking.map((finding) => ({ severity: finding.severity, code: finding.code, message: finding.message, fix: finding.fix, ...(finding.pointer ? { pointer: finding.pointer } : {}) })) },
        hint: blocking[0].fix,
      });
    }
    const created = await create(candidate, title, context);
    await events.publish(context, flowEvents.imported.type, { id: created.id, revision: created.draftRevision }, { subject: created.id });
    return { flow: created, findings };
  }

  return { visible, editable, view, verify, create, update, turnOn, setTaskOwner, turnOff, runView, readableRun, functions, documentFlows, documentRuns, run, adminList, administering, draft, at, summary, exportFlow, importFlow };
}

export type DocumentFlows = ReturnType<typeof documentCapabilities>;

const base = {
  version: 1, module: "automation", channels: ["http", "mcp", "cli"], execution: "inline", openWorld: false,
  leftOut: { automation: "Not a step of flows: flows and their runs are made, changed and read by people and the apps acting for them, not by other flows." },
} as const;
const query = { ...base, kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] } } as const;
const command = { ...base, kind: "command", effect: "write", requires: { scopes: ["write"] } } as const;
const capability = <Input,>(definition: CapabilityDefinition, run: (input: Input, context: ExecutionContext) => unknown): Capability => ({ definition, run: run as Capability["run"] });

/** The F1 capabilities beside W7's: reading, checking, turning on and off, running and following flows kept as files. */
export function flowCapabilities(flows: DocumentFlows, options: Pick<DocumentOptions, "repository" | "runner" | "tasks" | "events" | "settings">): Capability[] {
  const { repository, runner, tasks } = options;
  const ops = flowOperations;
  return [
    capability<{ id: string; revision?: number }>({
      ...query, id: ops.get.id, acts: [{ act: "read", resource: "automation.flow", target: "id" }], input: ops.get.input, output: ops.get.output,
      description: "One flow kept as a file, by its id: its Open Workflow definition at its draft revision (or the revision asked for), whether it is on, the revision that runs and whom it runs as, why it was paused, whether it is failing, and its last run.",
    }, async ({ id, revision }, context) => { const { flow, file } = await flows.visible(context, id); return flows.view(context, flow, file, revision); }),
    capability<{ id: string }>({
      ...query, id: ops.listRevisions.id, input: ops.listRevisions.input, output: ops.listRevisions.output,
      acts: [{ act: "read", resource: "automation.flow", target: "id" }],
      description: "The saved revisions of a flow, newest first: when each was saved and by whom, whether it passed the checks when it was turned on, and which one runs. The definition of one is read with automation.flow.get and its revision.",
    }, async ({ id }, context) => {
      const { flow } = await flows.visible(context, id);
      await flows.draft(context, flow);
      return (await repository.revisions(context.workspace, id)).map((entry): FlowRevisionEntry => ({
        revision: entry.revision, savedAt: entry.savedAt, ...(entry.by ? { by: entry.by } : {}), active: entry.revision === flow.activeRevision && flow.enabled, verified: entry.verified,
      }));
    }),
    capability<{ id: string; revision: number }>({
      ...query, id: ops.verify.id, input: ops.verify.input, output: ops.verify.output,
      acts: [{ act: "read", resource: "automation.flow", target: "id" }],
      description: "Runs the checks before turning a flow on, for one revision, as the caller: every step exists, is offered to flows and can run here; every input is filled and of the right type; every variable is there on every path; the caller may do each step now; loops and steps stay within limits. Each finding names its step and how to fix it.",
    }, async ({ id, revision }, context) => {
      const { flow } = await flows.visible(context, id);
      const definition = await flows.at(context, flow, revision);
      return { id, revision, findings: (await flows.verify(context, definition, id)).findings };
    }),
    capability<{ id: string; revision: number; serviceAccount?: string; taskOwner?: string | null }>({
      ...command, id: ops.turnOn.id, idempotent: true, input: ops.turnOn.input, output: ops.turnOn.output,
      acts: [{ act: "enable", resource: "automation.flow", target: "id" }],
      channels: ["http", "cli"],
      leftOut: { ...base.leftOut, mcp: "Turning a flow on is a person's decision (FLW-042): an agent drafts and verifies a flow over MCP, and the person turns it on in Flows or from the command line." },
      description: "Turns a flow on at a revision once its checks pass, so that it runs as the caller from then on: its starter's events start runs of that revision until another is turned on. An administrator may give serviceAccount to make it an organization's flow, which runs as that service account of the organization and is checked as it. Refused, with the first failed check, when a check fails; the flow then stays as it was.",
    }, ({ id, revision, serviceAccount, taskOwner }, context) => flows.turnOn(id, revision, context, serviceAccount, taskOwner)),
    capability<{ id: string; serviceAccount: string; taskOwner: string | null; expectedVersion: number }>({
      ...command, id: ops.taskOwnerSet.id, idempotent: false, input: ops.taskOwnerSet.input, output: ops.taskOwnerSet.output,
      acts: [{ act: "edit", resource: "automation.flow", target: "id" }],
      description: "As a current organization administrator, appoint the active member who alone reviews this service flow's organization actions. Give null for current organization administrators to decide. Give the assignment version shown by the flow.",
    }, ({ id, serviceAccount, taskOwner, expectedVersion }, context) => flows.setTaskOwner(id, serviceAccount, taskOwner, expectedVersion, context)),
    capability<{ id: string }>({
      ...command, id: ops.turnOff.id, idempotent: true, input: ops.turnOff.input, output: ops.turnOff.output,
      acts: [{ act: "disable", resource: "automation.flow", target: "id" }],
      description: "Turns a flow off: its starter starts no more runs, and runs already queued stop before their next step. Its definition and history stay. Answers with the flow as it is now. Its editors may turn it off; administrators pause any flow from Admin.",
    }, async ({ id }, context) => {
      const { file } = await flows.editable(context, id);
      return flows.view(context, await flows.turnOff(id, context), file);
    }),
    capability<{ id: string; mode: "live" | "test"; revision?: number; manualRevision?: number; input?: unknown; confirmedTasks?: string[]; reportProposal?: { service: string; revision: number } }>({
      ...command, id: ops.run.id, idempotent: false, input: ops.run.input, output: ops.run.output,
      acts: [{ act: "run_once", resource: "automation.flow", target: "id" }],
      description: `${ops.run.description} Members with sharing rights on a reviewed report may propose delivery through a shared report flow using reportProposal with its current service id and active revision. Its designated reviewer confirms the send. Follow the run with automation.run.get.`,
    }, (input, context) => flows.run(input, context)),
    capability<{ id: string }>({
      ...query, id: ops.getRun.id, input: ops.getRun.input, output: ops.getRun.output,
      acts: [{ act: "read", resource: "automation.run", target: "id" }],
      description: "One run of a flow kept as a file: its state, the revision it ran, whom it ran as, and each step it reached with its state, how long it took, the path a Check if took, and why a step failed with what fixes it. What went in and out is shown to whom it ran as alone.",
    }, async ({ id }, context) => flows.runView(await flows.readableRun(context, id), context)),
    capability<{ id: string; confirmedTasks?: string[] }>({
      ...command, id: ops.resumeRun.id, acts: [{ act: "resume", resource: "automation.run", target: "id" }], idempotent: false,
      input: { ...ops.resumeRun.input, properties: { ...ops.resumeRun.input.properties, confirmedTasks: { type: "array", uniqueItems: true, items: { type: "string", description: "A JSON Pointer of a step." }, description: "For a test run waiting at a step: the steps the caller confirms may act for real." } } },
      output: ops.resumeRun.output,
      description: "Resumes a run that failed, was cancelled or waits for a confirmation, from the step where it stopped: the steps already done are not done again, and the step is asked again with the access its runner has now. Only whom the run runs as may resume it.",
    }, async ({ id, confirmedTasks }, context) => {
      const run = await flows.readableRun(context, id);
      if (run.actor.kind === "service" ? !administers(context.role) : run.actor.id !== context.actor.id) {
        throw new WorkspaceError("forbidden", run.actor.kind === "service" ? `This run of an organization's flow runs as ${run.actor.name}: its administrators resume it.` : `This run runs as ${run.actor.name}, so only they can resume it.`);
      }
      if (!["failed", "cancelled", "waiting"].includes(run.state)) throw new WorkspaceError("conflict", `The run is ${run.state}; only a run that failed, was cancelled or waits can be resumed.`);
      const confirmed = [...new Set([...(run.confirmed ?? []), ...(confirmedTasks ?? [])])];
      const { task } = await runner.resume(run, confirmed, context);
      return { run: run.id, task: task.id, state: task.state, ...(task.position !== undefined ? { position: task.position } : {}) };
    }),
    capability<{ id: string }>({
      ...command, id: ops.cancelRun.id, idempotent: true, input: ops.cancelRun.input, output: ops.cancelRun.output,
      acts: [{ act: "cancel", resource: "automation.run", target: "id" }],
      description: "Cancels a run that has not ended: one that waits stops at once, one that runs stops before its next step. Steps already done stay done. Whom it runs as, and the flow's editors, may cancel it. Answers with the run and its task.",
    }, async ({ id }, context) => {
      const run = await flows.readableRun(context, id);
      if (run.actor.id !== context.actor.id && !(run.actor.kind === "service" && administers(context.role))) await flows.editable(context, run.flow);
      if (["done", "failed", "cancelled", "suppressed"].includes(run.state)) throw new WorkspaceError("conflict", `The run is ${run.state} already.`);
      const task = run.task ? await tasks.cancel(run.task) : undefined;
      await runner.end(run, "cancelled");
      return { run: run.id, task: run.task ?? "", state: task?.state ?? "cancelled" };
    }),
    capability<Record<string, never>>({
      ...query, id: ops.listFunctions.id, input: ops.listFunctions.input, output: ops.listFunctions.output,
      acts: [{ act: "read", resource: "automation.catalog" }],
      description: "The functions a flow's steps may call, for the caller: one per capability offered to flows, named as a call names it (office.document.create:1@default), with its input and output schemas, its effect, whether it can preview, and whether it can run now and why not.",
    }, (_input, context) => flows.functions(context)),
    capability<Record<string, never>>({
      ...query, id: ops.listStarters.id, input: ops.listStarters.input, output: ops.listStarters.output,
      acts: [{ act: "read", resource: "automation.catalog" }],
      description: "The events a flow may start on, for the caller: each kind of event an installed module publishes, with what it means and the JSON Schema of its data, whose fields a starter filters on and the steps after it read. The organization's blocked modules are left out.",
    }, async (_input, context) => {
      const blocked = new Set(await options.settings.blocked(context.workspace));
      // Automation's own events are of flows, not starters, apart from a record added to a table (F4).
      return options.events.definitions().filter((event) => event.type !== chatPlatformEvents.mention.type && !event.type.startsWith("workspace.") && (!event.type.startsWith("automation.") || event.type === TABLE_RECORD_ADDED) && !blocked.has(event.type.split(".")[0]))
        .map((event) => ({ type: event.type, module: event.type.split(".")[0], description: event.description, ...(event.resource ? { resource: event.resource } : {}), data: event.data }));
    }),
    capability<{ id: string; revision?: number; format?: "yaml" | "json" }>({
      ...query, id: ops.export.id, input: ops.export.input, output: ops.export.output,
      acts: [{ act: "export", resource: "automation.flow", target: "id" }],
      description: ops.export.description,
    }, ({ id, revision, format }, context) => flows.exportFlow(id, revision, format ?? "yaml", context)),
    capability<{ content: string; format?: "auto" | "yaml" | "json"; name?: string }>({
      ...command, id: ops.import.id, idempotent: false, input: ops.import.input, output: ops.import.output,
      acts: [{ act: "import", resource: "automation.flow" }],
      description: ops.import.description,
    }, (input, context) => flows.importFlow(input, context)),
    capability<Record<string, never>>({
      ...query, ...administrativeBase, id: ops.adminList.id, input: ops.adminList.input, output: ops.adminList.output, audited: true,
      acts: [{ act: "read", resource: "automation.flow" }],
      description: "Every flow kept as a file in the organization, for its administrators: its owner, whether it is on and whom it runs as, why it was paused, its starter, the capabilities it is built from, how many steps it has and its last runs. Nothing its runs read is shown.",
    }, (_input, context) => flows.adminList(context)),
    capability<{ id: string; reason?: string }>({
      ...command, ...administrativeBase, id: ops.adminPause.id, idempotent: true, input: ops.adminPause.input, output: ops.adminPause.output,
      acts: [{ act: "disable", resource: "automation.flow", target: "id" }],
      description: "Pauses any flow of the organization, as its administrators may, without opening it: it is turned off with the reason given, which its owner reads in Flows, until someone who may edit it turns it on again. Answers with the flow as Admin lists it.",
    }, async ({ id, reason }, context) => {
      flows.administering(context);
      if (id.startsWith("approval-flow:")) throw new WorkspaceError("not_found", "There is no such flow.");
      await flows.turnOff(id, context, { reason: reason?.trim() || "Paused by an administrator of the organization.", at: Date.now(), by: context.actor.name });
      return (await flows.adminList(context)).find((entry) => entry.id === id)!;
    }),
  ];
}

const administrativeBase = { channels: ["http", "cli"], leftOut: administrationLeftOut, administrative: true } as const;

/** The findings that stop a flow from being turned on. */
export const errorsOf = (findings: FlowFinding[]) => findings.filter((finding) => finding.severity === "error");
