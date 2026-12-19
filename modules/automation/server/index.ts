import type { Readable } from "node:stream";
import { FORWARD_RULE_FLOWS } from "@open-workspace/server-core/forward-rule-flows";
import { forwardingFlows } from "./forward-rule-flows.ts";
import { chatMessageStarter } from "./chat-starter.ts";
import { randomUUID } from "node:crypto";
import { checkFlowCreate, checkFlowUpdate, flowEvents, flowOperations, legacyFlowOperations, type FlowCallFilter, type FlowDocument, type FlowRunState } from "@open-workspace/automation-contracts";
import {
  DEFAULT_RUN_DETAILS_RETENTION_DAYS, PERSONAL_CONNECTIONS_DEPARTMENTS, PERSONAL_CONNECTIONS_GROUPS,
  PERSONAL_CONNECTIONS_OUTBOUND_WRITE, PERSONAL_CONNECTIONS_POLICY, RUN_DETAILS_RETENTION_DAYS, dataSyncEvents,
  personalConnectionPolicies, personalOutboundWritePolicies,
} from "@open-workspace/automation-contracts/data-sync";
import { DATA_NODES_PORT, FILE_FRESHNESS_PORT, FILE_LABELS } from "@open-workspace/server-core/data-sync";
import { OUTSIDE_CONNECTIONS_PORT } from "@open-workspace/server-core/outside-connections";
import { AIOPS_AUTOMATION_HEALTH_PORT, AIOPS_SIGNAL_INGESTION_PORT } from "@open-workspace/server-core/aiops";
import { APPROVAL_FLOW_PORT } from "@open-workspace/server-core/approvals";
import { DECISION_SOURCE_PORT, PROJECT_RECORDS_PORT } from "@open-workspace/server-core/projects";
import {
  CROSS_SYSTEM_OUTCOMES_REPOSITORY,
  OUTCOME_LABELS_PORT,
  STAGE_METRICS_PORT,
} from "@open-workspace/server-core/outcomes-stages";
import { CROSS_SYSTEM_TRACES_REPOSITORY, memoryCrossSystemTraces } from "@open-workspace/server-core/trace-propagation";
import { SHARED_COOLDOWNS } from "@open-workspace/server-core/cluster/repository";
import { OUTSIDE_HEALTH_TELEMETRY_REPOSITORY } from "@open-workspace/server-core/outside-health-telemetry";
import { PASSAGE_SOURCES } from "@open-workspace/server-core/knowledge";
import { MINIMUM_GROUP_SIZE } from "@open-workspace/server-core/privacy";
import { createStageMetricsService, stageMetricsEvents } from "./stage-metrics.ts";
import { createGradedOutcomesService, gradedOutcomesEvents } from "./graded-outcomes.ts";
import { createExternalReferencesService, externalReferenceEvents } from "./external-references.ts";
import { createOutsideRecordPassageSource, OUTSIDE_RECORD_ANCHOR_RESOURCE } from "./knowledge-outside-record-anchor.ts";
import { createProcessDriversService, processDriverEvents } from "./process-drivers.ts";
import { createTraceTimelineService, traceSpanEvents } from "./trace-timeline.ts";
import { createOutsideHealthService, outsideHealthEvents, type OutsideHealthService } from "./outside-health.ts";
import { createOutsideAgentTelemetryService } from "./outside-agent-telemetry.ts";
import { APPROVAL_FLOW_STEP, createApprovalFlowEngine } from "./approval-flows.ts";
import { startDataSync, type DataSyncService } from "./data-sync.ts";
import {
  INCOMING_WEBHOOK_ROUTE, INCOMING_WEBHOOKS_ENABLED_SETTING, incomingWebhookEvents,
} from "@open-workspace/automation-contracts/incoming-webhooks";
import { resolveWebhookClientIp, startIncomingWebhooks, type IncomingWebhooks } from "./incoming-webhooks.ts";
import { connectionEvents } from "@open-workspace/automation-contracts/connections";
import { connectorEvents, PEOPLE_ADD_SERVERS, SIGNED_IN_ROUTE } from "@open-workspace/automation-contracts/connectors";
import { connectorLanding } from "./connector-return.ts";
import { durableEvents } from "@open-workspace/automation-contracts/durable";
import { tableEvents } from "@open-workspace/automation-contracts/tables";
import { judgmentEvents } from "@open-workspace/automation-contracts/judgment";
import { ADMIN_PRIVILEGES } from "@open-workspace/server-core/admin-roles";
import { FLOW_AGENTS } from "@open-workspace/server-core/agents";
import { AGENT_RUNS } from "@open-workspace/server-core/agent-runs";
import { AUTHORIZATION } from "@open-workspace/server-core/authorization";
import { addressedGoals } from "./addressed-goals.ts";
import { ORGANIZATION_GOALS, CHAT_ANNOUNCEMENTS, CHAT_POSTS } from "@open-workspace/server-core/chat-posts";
import { IDENTITY } from "@open-workspace/server-core/identity";
import { MENTION_TASKS } from "@open-workspace/server-core/mention-tasks";
import { LOCALIZATION } from "@open-workspace/server-core/localization";
import { NOTIFICATIONS } from "@open-workspace/server-core/notifications";
import { notificationTexts } from "./notification-texts.ts";
import type { CapabilityDefinition } from "@open-workspace/core/capability";
import { translateSettings, type ConfigValue } from "@open-workspace/core/configuration";
import { SYSTEM_ACTOR, type ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { AUDIT_LOG } from "@open-workspace/server-core/audit";
import { CAPABILITIES, contextFor, type Capability } from "@open-workspace/server-core/capabilities";
import { PRIVATE_DATA_SETTING } from "@open-workspace/server-core/data-policy";
import { REGION_POLICY } from "@open-workspace/server-core/region";
import { SECRETS } from "@open-workspace/server-core/config/secrets";
import { BoundedRateLimiter, clientIpAddress, parseTrustedProxies } from "@open-workspace/server-core/transport";
import { CONFIGURATION, placesOf } from "@open-workspace/server-core/config/service";
import type { ServerConfigDefinition } from "@open-workspace/server-core/config/values";
import { DOCUMENTS } from "@open-workspace/server-core/documents";
import { HANDOVERS } from "@open-workspace/server-core/handovers";
import { SKILLS } from "@open-workspace/server-core/skills";
import { EVENTS, type Events } from "@open-workspace/server-core/events";
import { MEMBERSHIPS } from "@open-workspace/server-core/memberships";
import { ORGANIZATION_ROLES } from "@open-workspace/server-core/org-roles";
import { MODELS, translateFeatures } from "@open-workspace/server-core/models";
import { MENTIONABLE } from "@open-workspace/server-core/mentionable";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { SERVER_SKILLS } from "@open-workspace/server-core/server-skills";
import { taskOwners } from "./task-owners.ts";
import settingsZhCN from "./settings.zh-CN.ts";
import featuresZhCN from "./features.zh-CN.ts";
import { FLOW_TASK_REVIEWERS, ORGANIZATION_SENDERS, SERVICE_ACCOUNTS } from "@open-workspace/server-core/service-accounts";
import { REQUESTS } from "@open-workspace/server-core/requests";
import { MENTION_TASK_RECORD, TASK_CREDENTIALS } from "@open-workspace/server-core/task-credentials";
import { TASKS, type Tasks } from "@open-workspace/server-core/tasks";
import { automationFeatures, automationModelUses, startAi } from "./ai.ts";
import { CALLBACK_BODY_LIMIT, CALLBACK_ROUTE, startConnections, type Connections } from "./connections.ts";
import { startConnectors, type Connectors } from "./connectors.ts";
import { mentionableConnectors } from "./mentionable.ts";
import { startMentionDispatch } from "./mention-dispatch.ts";
import { mentionChanged, startMentionTasks } from "./mention-tasks.ts";
import type { OutsideTransport } from "./outside.ts";
import { TIME } from "@open-workspace/server-core/time";
import { createTimeService, epochMilliseconds } from "@open-workspace/intl/time";
import { flowHandover } from "./handover.ts";
import { documentCapabilities, flowCapabilities, FLOW_KIND, type DocumentFlows, type Settings } from "./documents.ts";
import { startDrafts } from "./draft.ts";
import { startDurable } from "./durable.ts";
import { startEngine } from "./engine.ts";
import { AUTOMATION_REPOSITORY, type AutomationRepository, type Flow, type Starter, type Step } from "./repository.ts";
import { EXECUTE, matchesFilter, startRunner, type EngineStep } from "./runner.ts";
import { startSchedules } from "./schedule.ts";
import { agentCapabilities } from "./agents.ts";
import { calendarOffsets } from "./calendar-offsets.ts";
import { calendarOccurrenceDue } from "@open-workspace/core/calendar-occurrence";
import { startTables } from "./tables.ts";
import { startJudgments } from "./judgment.ts";

/*
 * Flows across modules (W7, F1; docs/design/automation.md). A flow's starter is an event some module declares or
 * a person; its steps are capabilities of other modules, both from the registry, so a module that follows the rules
 * is a starter or a step without anyone editing a list (AG-06). Flows run as the person who turned them on, with the
 * permission they have when each step runs (AG-08).
 *
 * W7's flows of one starter and one step stay as they were (engine.ts). F1's are kept as files of Drive: an Open
 * Workflow document drawn as a flowchart, checked before it is turned on (verify.ts), run step by step as tasks with
 * each step's state kept (runner.ts).
 */

const base = {
  version: 1, module: "automation", channels: ["http", "mcp", "cli"], execution: "inline", openWorld: false,
  leftOut: { automation: "Not a step of flows: flows and their runs are made, changed and read by people and the apps acting for them, not by other flows." },
} as const;
const query = { ...base, kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] } } as const;
const command = { ...base, kind: "command", effect: "write", requires: { scopes: ["write"] } } as const;

/** The organization's settings of Flows (FLW-041), with published defaults where there are some. */
export const automationSettings: ServerConfigDefinition[] = [
  { key: "automation.mentionGrantDays", version: 1, type: "integer", default: 7, minimum: 1, maximum: 90, scopes: ["organization"], effect: "live",
    label: "Days to approve a Chat mention", description: "The lifetime of a new mention's consent request. The default is seven days (AGP-032)." },
  { key: "automation.mentionInputHours", version: 1, type: "integer", default: 24, minimum: 1, maximum: 168, scopes: ["organization"], effect: "live",
    label: "Hours a Chat mention waits for its author", description: "How long a mention's task waits for its author to answer the outside agent's question; the agent's time limit is paused meanwhile. Google Chat apps publish no such figure; 24 hours is this workspace's default." },
  { key: "automation.mentionTimeoutMs", version: 1, type: "integer", default: 30_000, minimum: 1, maximum: 120_000, scopes: ["organization"], effect: "live",
    label: "Outside agent task time limit", description: "Milliseconds from dispatch to the outside agent's final answer. The default matches the 30-second outside connection limit." },
  { key: "automation.allowFlows", version: 1, type: "boolean", default: true, scopes: ["organization"], narrows: true, effect: "live",
    label: "People may make flows", description: "Whether the organization's people may make flows. Flows already on keep running; an administrator pauses them from the list of flows." },
  { key: "automation.blockedModules", version: 1, type: "list", default: [], scopes: ["organization"], effect: "live",
    label: "Modules kept from flows", description: "Modules whose starters and steps flows may not use, by id (mail, chat). Flows that use one fail their checks until it is allowed again." },
  { key: "automation.stepsPerRun", version: 1, type: "integer", default: 500, minimum: 1, maximum: 5000, scopes: ["organization"], narrows: true, effect: "live",
    label: "Steps in a flow", description: "The most steps a flow may have and a run may take. 500 is Microsoft Power Automate's limit of actions per workflow." },
  { key: "automation.loopItems", version: 1, type: "integer", default: 5000, minimum: 1, maximum: 100000, scopes: ["organization"], narrows: true, effect: "live",
    label: "Items a loop goes through", description: "The most items one loop of a run goes through. 5,000 is Power Automate's limit for an Apply to each in the low performance profile." },
  { key: "automation.aiStepsPerRun", version: 1, type: "integer", default: 50, minimum: 0, maximum: 500, scopes: ["organization"], narrows: true, effect: "live",
    label: "AI steps in a run", description: "The most AI steps (Ask, Extract, Summarize, Classify, Write, Decide) a run takes. No published default exists; 50 keeps a run's model calls bounded." },
  { key: "automation.branchesPerFlow", version: 1, type: "integer", default: 20, minimum: 1, maximum: 200, scopes: ["organization"], narrows: true, effect: "live",
    label: "Branches in a flow", description: "The most conditional branch (Check if) steps one flow may contain. 20 keeps a flow readable and bounded." },
  { key: "automation.activeScheduledActionsPerPerson", version: 1, type: "integer", default: 10, minimum: 1, maximum: 100, scopes: ["organization"], narrows: true, effect: "live",
    label: "Active scheduled assistant actions per person", description: "The most active scheduled flows with an AI or Workspace Agent step one person may have turned on at once. 10 matches Google Workspace's limit of up to 10 active scheduled actions at a time." },
  { key: "automation.runsPerDay", version: 1, type: "integer", default: 6000, minimum: 1, maximum: 1000000, scopes: ["organization"], narrows: true, effect: "live",
    label: "Runs of a flow in a day", description: "The most runs one flow starts in 24 hours; further events are recorded and not run. 6,000 is the Power Platform's daily request limit for a Microsoft 365 licence." },
  { key: "automation.pauseAfterFailedRuns", version: 1, type: "integer", default: 0, minimum: 0, maximum: 10000, scopes: ["organization"], effect: "live",
    label: "Pause after failed runs in a row", description: "A flow whose live runs fail this many times in a row is paused with the reason. 0 leaves it to the days below." },
  { key: "automation.pauseAfterFailingDays", version: 1, type: "integer", default: 14, minimum: 0, maximum: 365, scopes: ["organization"], effect: "live",
    label: "Pause after days of failing", description: "A flow whose live runs have failed for this many days without one that succeeded is paused, as Power Automate turns off a flow that fails for 14 days. 0 never pauses by time." },
  { key: "automation.callbackSeconds", version: 1, type: "integer", default: 86_400, minimum: 60, maximum: 2_592_000, scopes: ["organization"], narrows: true, effect: "live",
    label: "Longest wait for a callback", description: "The most seconds a flow's step waits for an outside service to call back before it takes its timeout branch. 86,400 is the 24 hours the requirements give (AGF-014); a step may ask for less." },
  { key: "automation.connectionsPrivateOnly", version: 1, type: "boolean", default: false, scopes: ["organization"], effect: "live",
    label: "Flows call only the company's own services", description: "Keeps flows to outside connections marked as running on the company's own machines, so that what a flow sends does not leave the company. A step through any other connection stops and names this setting." },
  { key: "automation.waitDays", version: 1, type: "integer", default: 30, minimum: 1, maximum: 365, scopes: ["organization"], narrows: true, effect: "live",
    label: "Longest wait in a run", description: "The most days a run waits at one step: for a time, an event or a person's approval. A wait for an event or an approval that nobody answers ends after it. 30 days is how long Power Automate lets a flow run, and when its approvals time out." },
  { key: PEOPLE_ADD_SERVERS, version: 1, type: "boolean", default: false, scopes: ["organization"], effect: "live",
    label: "People may add their own MCP servers", description: "Whether people may add MCP servers for their own use in Settings › Connections (AGF-025). Each serves its person alone, under the same policy on data, and is listed for administrators in Admin › Connections › Outside services and agents, who can turn it off. Off unless an administrator turns it on." },
  { key: "automation.researchWeb", version: 1, type: "boolean", default: false, scopes: ["organization"], effect: "live",
    label: "Research in flows may search the web", description: "Whether a flow's research step may search the web as well as the workspace's knowledge. Off, a report is written from the workspace's knowledge only and says so. No web search is connected to the workspace yet, so today a report says which of the two kept it from the web." },
  // BP52 Data Sync in Flows: personal connection policy, decision 0042 outbound-write safety floor, and run history retention.
  { key: PERSONAL_CONNECTIONS_POLICY, version: 1, type: "enum", options: [...personalConnectionPolicies], default: "everyone", scopes: ["organization", "department", "group"], effect: "live",
    label: "Who may add personal data connections", description: "Chooses which members may add personal database or API connections in Settings (nobody, selected departments/groups, or everyone). Configurable per department; defaults to everyone (read-only)." },
  { key: PERSONAL_CONNECTIONS_DEPARTMENTS, version: 1, type: "list", default: [], scopes: ["organization", "department"], effect: "live",
    label: "Departments allowed to add personal data connections", description: "Department ids permitted to add personal data connections when automation.personalConnections.policy is set to selected." },
  { key: PERSONAL_CONNECTIONS_GROUPS, version: 1, type: "list", default: [], scopes: ["organization", "department"], effect: "live",
    label: "Groups allowed to add personal data connections", description: "Group ids permitted to add personal data connections when automation.personalConnections.policy is set to selected." },
  { key: PERSONAL_CONNECTIONS_OUTBOUND_WRITE, version: 1, type: "enum", options: [...personalOutboundWritePolicies], default: "ask_first", floor: true, scopes: ["organization", "department", "group"], effect: "live",
    label: "Writing out through personal connections", description: "Safety floor under decision 0042: writing out of the workspace through a personal connection always requires explicit approval (ask_first) or is forbidden, and can never be loosened by a lower layer." },
  { key: RUN_DETAILS_RETENTION_DAYS, version: 1, type: "integer", default: DEFAULT_RUN_DETAILS_RETENTION_DAYS, minimum: 1, maximum: 365, scopes: ["organization"], effect: "live",
    label: "Run details retention (days)", description: "Number of days to retain flow step input and sample output details before pruning. Defaults to 30 days based on published industry defaults (Microsoft Power Automate 28-day and Zapier 30-day run history retention)." },
  // BP52 Step C Incoming-Webhook Flow Starter: org-wide and per-department enable/disable toggle.
  { key: INCOMING_WEBHOOKS_ENABLED_SETTING, version: 1, type: "boolean", default: true, scopes: ["organization", "department"], effect: "live",
    label: "Incoming webhooks for flows", description: "Whether flows may receive unauthenticated signed HTTP webhook requests. Turning this off at the organization or department level immediately blocks creating new incoming webhooks and stops existing ones from triggering flows." },
];

export function automationCapabilities(repository: AutomationRepository, tasks: Tasks, checked: (flow: Flow) => Flow,
  allowed: Settings["allowed"], events: Events, flows?: DocumentFlows & { remove(id: string, context: ExecutionContext): Promise<{ deleted: string }> }): Capability[] {
  const capability = <Input,>(definition: CapabilityDefinition, run: (input: Input, context: ExecutionContext) => unknown): Capability => ({ definition, run: run as Capability["run"] });
  const mine = async (context: ExecutionContext, id: string) => {
    const flow = await repository.flow(context.workspace, id);
    // Somebody else's flow is theirs to change; the organization's administrators may switch any off (W5 brings sharing).
    if (!flow || (flow.owner.id !== context.actor.id && context.role !== "owner" && context.role !== "admin")) throw new WorkspaceError("not_found", "There is no such flow of yours.");
    return flow;
  };
  const documents = () => {
    if (!flows) throw new WorkspaceError("not_configured", "Flows kept as files need Drive, which this server has not loaded.");
    return flows;
  };
  const ops = flowOperations;
  return [
    capability<{ name?: string; starter?: Starter; step?: Step; definition?: FlowDocument }>({
      ...command, id: ops.create.id, idempotent: false, input: ops.create.input, output: ops.create.output,
      acts: [{ act: "create", resource: "automation.flow", undo: "automation.flow.delete" }],
      description: "Makes a flow that runs as the caller. Give definition alone, an Open Workflow document, to save a new flow as a file of Drive that is off, to check and turn on; or name, starter and step together for a flow of one step that is on at once: when an event of the starter's type happens, it calls the step's capability with the step's input, filled from the event.",
    }, async (input, context) => {
      checkFlowCreate(input);
      if (!await allowed(context.workspace)) throw new WorkspaceError("forbidden", "Your organization does not let people make flows. An administrator can allow it in Admin › Apps › Flows.");
      if (input.definition) return documents().create(input.definition, input.name, context);
      const { name, starter, step } = input as { name: string; starter: Starter; step: Step };
      if (!name.trim()) throw new WorkspaceError("invalid_input", "A flow needs a name.");
      const flow = checked({
        id: randomUUID(), workspace: context.workspace, name: name.trim(), owner: { id: context.actor.id, name: context.actor.name },
        starter, steps: [step], enabled: true, createdAt: Date.now(),
      });
      await repository.atomically(async (store) => {
        await store.putFlow(flow);
        await store.adoptFlow(flow.workspace, flow.id);
        const data = { id: flow.id, revision: flow.createdAt };
        await events.publish(context, flowEvents.created.type, data, { subject: flow.id });
        await events.publish(context, flowEvents.enabled.type, data, { subject: flow.id });
      });
      return flow;
    }),
    capability<{ format?: "document"; starter?: "manual" | "event" | "schedule" | "incoming_webhook"; uses?: FlowCallFilter; activeAsCaller?: boolean }>({
      ...query, id: ops.list.id, acts: [{ act: "read", resource: "automation.flow" }], input: ops.list.input, output: ops.list.output,
      description: "The organization's flows of one step: each with its starter, its step, who it runs as and whether it is on. With format document, the flows kept as files the caller may see, theirs and those shared with them, each with its definition, whether it is on, why it was paused and its last run; starter manual keeps the ones a person runs, each of which says in its definition's input which values it asks for when it is run.",
    }, (input, context) => input.format === "document" ? documents().documentFlows(context, input.starter, input.uses, input.activeAsCaller) : repository.flows(context.workspace)),
    capability<{ id: string; enabled?: boolean; definition?: FlowDocument; expectedRevision?: number }>({
      ...command, id: ops.update.id, idempotent: true, input: ops.update.input, output: ops.update.output,
      // Switching a flow on here turns it on to run continuously, which is granted apart from editing it (AGP-025).
      acts: [{ act: "edit", resource: "automation.flow", target: "id" }, { act: "enable", resource: "automation.flow", target: "id", when: "enabled" }],
      description: "Saves a new draft of a flow kept as a file: give id, the definition and expectedRevision, the draft revision it was made from; what runs does not change until the new revision is checked and turned on. Or switch a flow of one step on or off with id and enabled.",
    }, async (input, context) => {
      checkFlowUpdate(input);
      if (input.definition) return documents().update(input.id, input.definition, input.expectedRevision!, context);
      const flow = { ...await mine(context, input.id), enabled: input.enabled! };
      if (flow.enabled && flow.owner.id !== context.actor.id) throw new WorkspaceError("forbidden", "Only the owner can switch this flow on to run as them.");
      const active = await repository.documentFlow(context.workspace, input.id);
      if (flow.enabled && active && active.activeRevision !== flow.createdAt) {
        if (active.activeRevision === undefined) throw new WorkspaceError("precondition_failed", "Open the flow and turn on a verified revision.");
        await documents().turnOn(input.id, active.activeRevision, context);
        return flow;
      }
      await repository.atomically(async (store) => {
        if (await store.isFileBacked(context.workspace, input.id)) {
          const current = await store.documentFlow(context.workspace, input.id, "update");
          if (!current) throw new WorkspaceError("not_found", "The flow was deleted.");
          // The W7 switch controls the active revision. It never promotes an unverified draft or changes its actor.
          if (current.enabled === flow.enabled) return;
          if (flow.enabled && current.service?.reviewActivation) throw new WorkspaceError("conflict", "An administrator must turn this organization task on with its current service account.");
          if (flow.enabled && current.activeRevision !== flow.createdAt) throw new WorkspaceError("conflict", "The active flow changed. Reload it before switching it on.");
          const { paused, failing, ...rest } = current;
          await store.putDocumentFlow({ ...(flow.enabled ? rest : current), enabled: flow.enabled });
          await events.publish(context, flow.enabled ? flowEvents.enabled.type : flowEvents.disabled.type,
            { id: flow.id, revision: current.activeRevision ?? 0 }, { subject: flow.id });
        } else await store.putFlow(flow);
      });
      return flow;
    }),
    capability<{ id: string }>({
      ...command, id: ops.delete.id, idempotent: true, effect: "destructive", input: ops.delete.input, output: ops.delete.output,
      acts: [{ act: "delete", resource: "automation.flow", target: "id" }],
      description: "Deletes a flow by its id, so that its starter no longer sets it off; a flow kept as a file goes to Drive's Trash with it. Its runs stay in the history. Answers with the id.",
    }, async ({ id }, context) => {
      if (await repository.flow(context.workspace, id)) {
        await mine(context, id);
        if (await repository.isFileBacked(context.workspace, id) && flows) return flows.remove(id, context);
        await repository.atomically(async (store) => {
          if (await store.isFileBacked(context.workspace, id)) {
            await store.trashFlowFile(context.workspace, id, Date.now());
            await store.removeDocumentFlow(context.workspace, id);
            await events.publish(context, flowEvents.deleted.type, { id }, { subject: id });
          }
          await store.removeFlow(context.workspace, id);
        });
        return { deleted: id };
      }
      return documents().remove(id, context);
    }),
    capability<{ flow?: string; limit?: number; format?: "document"; state?: FlowRunState; after?: number; before?: number }>({
      ...query, id: ops.listRuns.id, input: ops.listRuns.input, output: ops.listRuns.output,
      acts: [{ act: "read", resource: "automation.run" }],
      description: "The times flows were set off, newest first: each run with the event that started it and how it went, or why it was suppressed. With format document, the runs of the flows kept as files the caller may see and of those that ran as them, filtered by flow, state and time: Activity.",
    }, async (input, context) => {
      if (input.format === "document") return documents().documentRuns(input, context);
      const { flow, limit } = input;
      return Promise.all((await repository.runs(context.workspace, { ...(flow ? { flow } : {}), limit: limit ?? 50 })).map(async (run) => {
        const shown = { id: run.id, flow: run.flow, event: run.event, at: run.at };
        if (run.suppressed) return { ...shown, state: "suppressed", reason: run.suppressed };
        const task = run.task ? await tasks.get(run.task) : undefined;
        if (!task || task.kind === EXECUTE) {
          const current = await repository.documentRun(context.workspace, run.id);
          if (current) {
            const outputs = current.state === "done" && current.actor.id === context.actor.id
              ? (await repository.steps(run.id)).filter((step) => step.state === "done").map((step) => step.output) : undefined;
            return { ...shown, task: current.task, state: current.state, ...(current.error ? { error: current.error } : {}), ...(outputs ? { output: { outputs } } : {}) };
          }
        }
        return { ...shown, ...(run.task ? { task: run.task } : {}), state: task?.state ?? "queued", ...(task?.error ? { error: task.error } : {}), ...(task?.output !== undefined ? { output: task.output } : {}) };
      }));
    }),
  ];
}

const capability = <Input,>(definition: CapabilityDefinition, run: (input: Input, context: ExecutionContext) => unknown): Capability => ({ definition, run: run as Capability["run"] });

export const automationModule = (transport?: OutsideTransport): ServerModule => ({
  manifest: {
    id: "automation", version: "0.4.0", platform: PLATFORM_API, provides: [FLOW_TASK_REVIEWERS, ORGANIZATION_GOALS, FORWARD_RULE_FLOWS, MENTIONABLE, MENTION_TASKS, MENTION_TASK_RECORD, DATA_NODES_PORT, FILE_FRESHNESS_PORT, APPROVAL_FLOW_PORT, AIOPS_AUTOMATION_HEALTH_PORT, OUTSIDE_CONNECTIONS_PORT, STAGE_METRICS_PORT], requires: [AUTOMATION_REPOSITORY, EVENTS, TASKS, CAPABILITIES], optional: [ORGANIZATION_SENDERS, SERVER_SKILLS, DOCUMENTS, FILE_LABELS, HANDOVERS, CONFIGURATION, SECRETS, AUDIT_LOG, MEMBERSHIPS, { ...ORGANIZATION_ROLES, lookup: "on-use" }, { ...ADMIN_PRIVILEGES, lookup: "on-use" }, TIME, MODELS, SERVICE_ACCOUNTS, FLOW_AGENTS, SKILLS, REGION_POLICY, CHAT_ANNOUNCEMENTS, CHAT_POSTS, AGENT_RUNS, TASK_CREDENTIALS, AUTHORIZATION, IDENTITY, NOTIFICATIONS, LOCALIZATION, REQUESTS, { ...DECISION_SOURCE_PORT, lookup: "on-use" }, { ...PROJECT_RECORDS_PORT, lookup: "on-use" }, CROSS_SYSTEM_OUTCOMES_REPOSITORY, CROSS_SYSTEM_TRACES_REPOSITORY, OUTSIDE_HEALTH_TELEMETRY_REPOSITORY, SHARED_COOLDOWNS, PASSAGE_SOURCES, { ...AIOPS_SIGNAL_INGESTION_PORT, lookup: "on-use" }, { ...OUTCOME_LABELS_PORT, lookup: "on-use" }, { ...MINIMUM_GROUP_SIZE, lookup: "on-use" }],
    events: [...Object.values(flowEvents), ...Object.values(connectionEvents), ...Object.values(connectorEvents), ...Object.values(dataSyncEvents), ...Object.values(incomingWebhookEvents), ...Object.values(durableEvents), ...Object.values(tableEvents), ...Object.values(judgmentEvents), ...stageMetricsEvents, ...gradedOutcomesEvents, ...traceSpanEvents, ...externalReferenceEvents, ...processDriverEvents, ...outsideHealthEvents, mentionChanged], configuration: translateSettings(automationSettings, { "zh-CN": settingsZhCN }),
    // Where flows ask a model (F2): each use is the models module's to resolve, and an administrator's to turn off.
    models: automationModelUses,
    aiFeatures: translateFeatures(automationFeatures, { "zh-CN": featuresZhCN }),
    privileges: [
      {
        id: "automation.flows.manage",
        name: "Flows, incoming webhooks & approvals administration",
        description: "Supervises organization flows, pauses flows, prunes runs, governs incoming webhook starters, creates data-sync templates, and decides administrative flow approvals.",
        acts: ["read", "disable", "create", "edit", "delete", "rotate", "respond"],
        resourceKinds: ["automation.flow", "automation.webhook", "automation.approval", "automation.run"],
        settingPrefixes: ["automation."],
        departmentScopable: false,
      },
      {
        id: "automation.connections.manage",
        name: "Connections, connectors & data nodes",
        description: "Manages organization automation connections, connectors, data connections, personal connection governance, and published data nodes and grants.",
        acts: ["read", "create", "edit", "delete", "rotate", "test_connection", "connect", "disconnect", "use_connection"],
        resourceKinds: ["automation.connection", "automation.connector", "automation.dataconnection", "automation.datanode"],
        departmentScopable: false,
      },
    ],
    resourceRoles: [
      { resourceKind: "automation.flow", label: "Automation flow", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "editor", coreRole: "editor" }, { role: "manager", coreRole: "manager" }] },
      { resourceKind: "automation.run", label: "Flow run", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "editor", coreRole: "editor" }, { role: "manager", coreRole: "manager" }] },
      { resourceKind: "automation.connection", label: "Flow connection", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "editor", coreRole: "editor" }, { role: "manager", coreRole: "manager" }] },
      { resourceKind: "automation.dataconnection", label: "Data sync connection", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "editor", coreRole: "editor" }, { role: "manager", coreRole: "manager" }] },
      { resourceKind: "automation.datanode", label: "Published data sync node", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "editor", coreRole: "editor" }, { role: "manager", coreRole: "manager" }] },
      { resourceKind: "automation.webhook", label: "Incoming flow webhook", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "manager", coreRole: "manager" }] },
      { resourceKind: "automation.connector", label: "External connector", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "manager", coreRole: "manager" }] },
      { resourceKind: "automation.approval", label: "Flow connection approval", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "manager", coreRole: "manager" }] },
      { resourceKind: "automation.decision", label: "Flow decision step", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "editor", coreRole: "editor" }] },
      { resourceKind: "automation.catalog", label: "Flow catalog", roles: [{ role: "viewer", coreRole: "viewer" }] },
    ],
    attentionKinds: [
      {
        id: "automation.decision.pending",
        defaultLevel: "P1",
        decision: true,
        defaultActions: ["automation.decision.answer"],
        p0Criteria: "Flow decision expiring today or blocking an urgent downstream SLA.",
        description: "A paused flow step waiting for human approval or judgment.",
      },
      {
        id: "automation.flow.summary",
        defaultLevel: "P3",
        decision: false,
        p0Criteria: "Never P0; informational batch summary of flow executions.",
        description: "Informational summary of routine flow runs.",
      },
      {
        id: "automation.connector.poisoning",
        defaultLevel: "P1",
        decision: true,
        defaultActions: ["automation.admin.connector.update"],
        p0Criteria: "External MCP server mutated a previously allowed tool to include high-severity prompt-injection instructions.",
        description: "Security warning raised when an external MCP tool triggers prompt-injection detection or is explicitly acknowledged by an administrator.",
      },
    ],
  },
  async start(context, services) {
    // Its runbooks for administrators' agents, beside its code (AGF-018, X9): the registry is the server's, absent in a test that binds none.
    services.find(SERVER_SKILLS)?.add("automation", new URL("../skills/", import.meta.url));
    const repository = services.get(AUTOMATION_REPOSITORY);
    const registry = services.get(CAPABILITIES);
    const mentionable = mentionableConnectors(repository, services.find(MEMBERSHIPS), context.isOn);
    services.provide(MENTIONABLE, mentionable);
    // One clock for what is planned and for what is recorded: the one the server was given, or the system's.
    const time = services.find(TIME) ?? createTimeService();
    const now = () => epochMilliseconds(time.now());
    const tasks = services.get(TASKS);
    const events = services.get(EVENTS);
    const configuration = services.find(CONFIGURATION);
    const documents = services.find(DOCUMENTS);
    const value = async <T extends ConfigValue>(key: string, workspace: string): Promise<T> =>
      (await configuration?.value<T>(key, { organization: workspace })) ?? automationSettings.find((setting) => setting.key === key)!.default as T;
    const settings: Settings = {
      async limits(workspace) {
        const [steps, loop, aiSteps, branches, activeScheduledActionsPerPerson, runsPerDay, pauseAfterFailedRuns, pauseAfterFailingDays] = await Promise.all(
          ["stepsPerRun", "loopItems", "aiStepsPerRun", "branchesPerFlow", "activeScheduledActionsPerPerson", "runsPerDay", "pauseAfterFailedRuns", "pauseAfterFailingDays"].map((key) => value<number>(`automation.${key}`, workspace)));
        return { steps, loop, aiSteps, branches, activeScheduledActionsPerPerson, runsPerDay, pauseAfterFailedRuns, pauseAfterFailingDays };
      },
      allowed: (workspace) => value<boolean>("automation.allowFlows", workspace),
      blocked: (workspace) => value<string[]>("automation.blockedModules", workspace),
    };
    const engine = startEngine({ repository, events, tasks, registry, blocked: settings.blocked, migrated: (event) => runner.starting(event, true) });
    // Outside connections (X6) need the sealed secrets for their proofs and flows kept as files for their steps.
    const traces = services.find(CROSS_SYSTEM_TRACES_REPOSITORY) ?? memoryCrossSystemTraces();
    const secrets = services.find(SECRETS);
    let outsideHealth: OutsideHealthService | undefined;
    const connections: Connections | undefined = secrets && documents ? startConnections({
      repository, secrets, events, tasks, audit: services.find(AUDIT_LOG), memberships: services.find(MEMBERSHIPS), traces,
      outsideHealth: () => outsideHealth,
      settings: {
        callbackSeconds: (workspace) => value<number>("automation.callbackSeconds", workspace),
        privateOnly: (workspace) => value<boolean>("automation.connectionsPrivateOnly", workspace),
      },
      runner: { wake: (workspace, run) => runner.wake(workspace, run), runContext: (run, causation) => runner.runContext(run, causation), taskContext: (run, causation) => runner.taskContext(run, causation) },
      // Where the server may make a request for someone else is one rule, the deployment's, for deliveries and for flows.
      rules: async () => ({ privateNetworks: await configuration?.value<boolean>("workspace.webhooks.privateAddresses") ?? false, loopback: context.config.testing }),
      origin: () => new URL(context.config.url ?? `http://localhost:${context.config.port}`).origin,
      on: (workspace) => context.isOn(workspace),
    }) : undefined;
    const notifications = services.find(NOTIFICATIONS);
    notifications?.catalog("automation", notificationTexts);
    // Connectors to outside MCP/HTTP/Code services and the connections through them (X8, V.1-V.6), for flows, Copilot, Mail AI, and the agent.
    const connectors: Connectors | undefined = secrets ? startConnectors({
      cooldowns: services.find(SHARED_COOLDOWNS),
      repository, secrets, events, transport, traces, outsideHealth: () => outsideHealth, now, questions: connections?.questions, audit: services.find(AUDIT_LOG), notifications,
      fileLabels: services.find(FILE_LABELS), configuration,
      memberships: services.find(MEMBERSHIPS), region: services.find(REGION_POLICY),
      settings: {
        peopleAdd: (workspace) => value<boolean>(PEOPLE_ADD_SERVERS, workspace),
        // The models module declares the policy on kinds of data; without it nothing is held back by that policy.
        privateKinds: async (workspace) => (await configuration?.value<string[]>(PRIVATE_DATA_SETTING, { organization: workspace }).catch(() => undefined)) ?? undefined,
        privateOnly: (workspace) => value<boolean>("automation.connectionsPrivateOnly", workspace),
      },
      runner: { wake: (workspace, run) => runner.wake(workspace, run) },
      rules: async () => ({ privateNetworks: await configuration?.value<boolean>("workspace.webhooks.privateAddresses") ?? false, loopback: context.config.testing }),
      origin: () => new URL(context.config.url ?? `http://localhost:${context.config.port}`).origin,
    }) : undefined;
    if (connectors) services.provide(OUTSIDE_CONNECTIONS_PORT, connectors.outsideConnectionsPort);
    services.find(REGION_POLICY)?.declareProviders("automation", async (workspace) => connectors ? connectors.placements(workspace) : []);
    // The AI steps (F2) ask a model through the models module alone, and make a file through the editors' own capability.
    const origin = () => new URL(context.config.url ?? `http://localhost:${context.config.port}`).origin;
    const timeoutMs = (workspace: string) => value<number>("automation.mentionTimeoutMs", workspace);
    const dispatch = startMentionDispatch({ repository, registry, mentionable, now, origin, timeoutMs, transport, traces,
      credentials: () => services.find(TASK_CREDENTIALS), authorization: services.find(AUTHORIZATION), identity: services.find(IDENTITY), checkSending: connectors?.checkSending });
    const mentionTasks = startMentionTasks({ repository, registry, mentionable, tasks, events, dispatch, now, audit: services.find(AUDIT_LOG), notifications,
      memberships: services.find(MEMBERSHIPS), posts: () => services.find(CHAT_POSTS), runs: () => services.find(AGENT_RUNS),
      requests: services.find(REQUESTS),
      grantDays: workspace => value<number>("automation.mentionGrantDays", workspace), inputHours: workspace => value<number>("automation.mentionInputHours", workspace) });
    services.provide(MENTION_TASKS, mentionTasks);
    services.provide(MENTION_TASK_RECORD, mentionTasks.record);
    const goals = addressedGoals(repository, events, () => services.find(CHAT_ANNOUNCEMENTS), services.find(SERVICE_ACCOUNTS), context.isOn);
    services.provide(ORGANIZATION_GOALS, goals);
    const ai = startAi({ authorizeGoal: goals.authorize, serviceAccounts: services.find(SERVICE_ACCOUNTS), models: services.find(MODELS), registry, origin, researchWeb: (workspace) => value<boolean>("automation.researchWeb", workspace), skills: services.find(SKILLS) });
    // BP52 Data Sync in Flows: three-layer connections, published nodes, hierarchical grants, and all 7 safeguards.
    const dataSync: DataSyncService | undefined = secrets ? startDataSync({
      repository, secrets, events, registry, configuration,
      memberships: services.find(MEMBERSHIPS),
      orgRoles: () => services.find(ORGANIZATION_ROLES),
      documents,
      fileLabels: services.find(FILE_LABELS),
      audit: services.find(AUDIT_LOG),
      notifications,
      requests: services.find(REQUESTS),
      serviceAccounts: services.find(SERVICE_ACCOUNTS),
      rules: async () => ({ privateNetworks: await configuration?.value<boolean>("workspace.webhooks.privateAddresses") ?? false, loopback: context.config.testing }),
      workspaceDataDir: context.config.data,
      allowedSqliteDirs: context.config.dataSyncSqliteDirs,
      transport,
      now,
      ...(documents ? {
        flows: {
          run: async (id, _input, ctx, syncNowFileId) => {
            const started = await flows.run({ id, mode: "live", ...(syncNowFileId ? { syncNowFileId } : {}) }, ctx);
            return { id: started.run, state: started.state };
          },
          create: async (def, name, ctx) => {
            const created = await flows.create(def, name, ctx);
            return { id: created.id, revision: created.draftRevision };
          },
          turnOn: async (id, revision, ctx, opts) => flows.turnOn(id, revision, ctx, opts?.serviceAccount),
          visible: (ctx, id) => flows.visible(ctx, id),
        },
      } : {}),
    }) : undefined;
    if (dataSync) {
      services.provide(DATA_NODES_PORT, dataSync.dataNodesPort);
      services.provide(FILE_FRESHNESS_PORT, dataSync.fileFreshnessPort);
    }
    // The steps the engine runs itself: X6's through connections, BP52's data sync steps, and F3's approval, added once it is made below.
    const steps: Record<string, EngineStep> = { ...(connections?.steps ?? {}), ...(connectors?.steps ?? {}), ...(dataSync?.steps ?? {}) };
    const waitDays = (workspace: string) => value<number>("automation.waitDays", workspace);
    const chatStarter = chatMessageStarter(registry, services.find(MEMBERSHIPS));
    const adminPrivileges = () => services.find(ADMIN_PRIVILEGES);
    const owners = taskOwners(repository, services.find(MEMBERSHIPS), services.find(SERVICE_ACCOUNTS), adminPrivileges);
    services.provide(FLOW_TASK_REVIEWERS, owners);
    services.find(REQUESTS)?.registerManagers(owners.managers);
    const runner = startRunner({
      goals, documents, authorization: services.find(AUTHORIZATION),
      acceptsChat: chatStarter.accepts,
      repository, events, tasks, registry, audit: services.find(AUDIT_LOG), limits: settings.limits, blocked: settings.blocked, now, time, steps, waitDays, traces,
      // A step a rule asks first about waits for its request and goes on when it is decided (AP3, #485).
      ...(services.find(REQUESTS) ? { requests: services.find(REQUESTS)! } : {}),
      standing: (workspace, actor) => durable.standing(workspace, actor),
      ended: (run) => schedules.ended(run),
    });
    const offsets = calendarOffsets({ repository, registry, tasks, events, runner, now, blocked: settings.blocked, runsPerDay: async workspace => (await settings.limits(workspace)).runsPerDay });
    // Durable runs (F3): waits for a time, an event or a decision end and wake their runs; organization flows run as service accounts.
    const durable = startDurable({ owners, requests: services.find(REQUESTS), authorizeGoal: goals.authorize, repository, tasks, events, runner, notifications, localize: services.find(LOCALIZATION)?.resolve, announcements: () => services.find(CHAT_ANNOUNCEMENTS), serviceAccounts: services.find(SERVICE_ACCOUNTS), decisionSources: () => services.find(DECISION_SOURCE_PORT), waitDays, now });
    Object.assign(steps, durable.steps);
    // Flows that start on a table read it through the office module's capabilities, as whom they run as (F4).
    const tables = startTables({ repository, registry, events, runner, blocked: settings.blocked, now, limits: async (workspace) => ({ runsPerDay: (await settings.limits(workspace)).runsPerDay }) });
    // Flows that start on their owner's Workspace Agent's judgment (WA4): the agent is asked only when what it watches changes.
    const judgments = startJudgments({
      repository, tasks, events, runner, agents: () => services.find(FLOW_AGENTS), blocked: settings.blocked, now,
      runsPerDay: async (workspace) => (await settings.limits(workspace)).runsPerDay,
    });
    const schedules = startSchedules({ repository, tasks, events, registry, runner, time, runsPerDay: async (workspace) => (await settings.limits(workspace)).runsPerDay });
    let incomingWebhooks: IncomingWebhooks | undefined;
    const flows = documentCapabilities({ senderAddresses: async (workspace, service) => await services.find(ORGANIZATION_SENDERS)?.addresses(workspace, service) ?? [], owners, goals, repository, documents, registry, events, tasks, runner, settings, schedules, time, serviceAccounts: services.find(SERVICE_ACCOUNTS), waitDays, tables, judgments, chatStarter: chatStarter.verify, calendarStarter: offsets.verify, incomingWebhookStarter: (asking, checked, flowId) => incomingWebhooks?.verifyStarter(asking, checked, flowId) ?? Promise.resolve([]), stepVerifiers: { ...ai.stepVerifiers, ...(connections ? Object.fromEntries(Object.keys(connections.steps).map((id) => [id, connections.verifyStep])) : {}), ...(connectors ? Object.fromEntries(Object.keys(connectors.steps).map((id) => [id, connectors.verifyStep])) : {}), ...(dataSync ? Object.fromEntries(Object.keys(dataSync.steps).map((id) => [id, dataSync.verifyStep])) : {}) } });
    // BP52 Step C: Incoming-Webhook Flow Starter (signed unauthenticated HTTP triggers with replay, schema, size & rate limits).
    incomingWebhooks = secrets && documents ? startIncomingWebhooks({
      repository,
      secrets,
      events,
      configuration,
      audit: services.find(AUDIT_LOG),
      memberships: services.find(MEMBERSHIPS),
      serviceAccounts: services.find(SERVICE_ACCOUNTS),
      adminPrivileges,
      flows,
      runner,
      limits: async (workspace) => ({ runsPerDay: (await settings.limits(workspace)).runsPerDay }),
      origin,
      on: (workspace) => context.isOn(workspace),
      traces,
      now,
    }) : undefined;
    if (documents) services.provide(FORWARD_RULE_FLOWS, forwardingFlows(flows, documents, registry, settings, events, repository, runner));
    const approvalFlows = createApprovalFlowEngine({
      repository,
      runner,
      documents,
      flows,
      durableCapabilities: durable.capabilities,
      waitDays,
      now,
    });
    steps[APPROVAL_FLOW_STEP] = approvalFlows.engineStep;
    services.provide(APPROVAL_FLOW_PORT, approvalFlows.port);
    // A leaver's flows go to their successor in the step Drive's owner transfer runs (ENT-014).
    services.find(HANDOVERS)?.register(flowHandover({ repository, events, turnOff: (id, asked, paused) => flows.turnOff(id, asked, paused) }));
    // A flow drafted from words is checked by the same checks as one made by hand, as the person asking.
    const drafts = startDrafts({
      proactive: async asking => Boolean(services.find(FLOW_AGENTS)) &&
        await configuration?.value<boolean>("copilot.agentProactive", placesOf(asking.workspace, asking.actor.id)) === true,
      models: services.find(MODELS), registry, events: () => events.definitions(), blocked: settings.blocked, allowed: settings.allowed, limits: settings.limits, verify: (asking, definition) => flows.verify(asking, definition) });

    // Where an outside service calls a waiting step back (AGF-014). No session and no token can be asked of it: who
    // calls is asked by the address, which only the service was given, and by the connection's signature over the
    // body, which is why the body is taken as the bytes it came as.
    if (connections) await context.app.register(async (scope) => {
      const callbackTrustedProxy = parseTrustedProxies(context.config.trustedProxies ?? []);
      const callbackRateLimiter = new BoundedRateLimiter({ windowMs: 60_000, maxBuckets: 10_000 });
      const CALLBACK_IP_LIMIT = 120;
      scope.removeAllContentTypeParsers();
      scope.addContentTypeParser("*", { parseAs: "string", bodyLimit: CALLBACK_BODY_LIMIT }, (_request, body, done) => done(null, body));
      scope.post(`${CALLBACK_ROUTE}/:token`, {
        schema: {
          summary: "Call a waiting flow step back", tags: ["automation"],
          description: "For the outside service a flow's step called through a connection and waits for: posts the JSON the step waits for to the address the call carried, signed with the connection's signing secret by the Standard Webhooks scheme (webhook-id, webhook-timestamp, webhook-signature). Valid once, until the address expires. 202 when the run goes on; 401 for a wrong signature, 409 for a second call, 410 for a late one, 400 for a body that does not match.",
          params: { type: "object", required: ["token"], properties: { token: { type: "string", minLength: 16, maxLength: 128 } } },
        },
      }, async (request, reply) => {
        const ip = clientIpAddress(request.raw, callbackTrustedProxy);
        const limit = callbackRateLimiter.check(`callback:ip:${ip}`, CALLBACK_IP_LIMIT);
        if (!limit.allowed) {
          return reply
            .code(429)
            .header("Cache-Control", "no-store")
            .header("Retry-After", String(limit.retryAfterSeconds))
            .send({ code: "rate_limited", message: "Too many callback requests from your network address. Try again later." });
        }
        const answer = await connections.receive((request.params as { token: string }).token, request.headers, typeof request.body === "string" ? request.body : "");
        return reply.code(answer.status).send(answer.body);
      });
    });

    // BP52 Step C: Unauthenticated incoming-webhook starter endpoint (`POST /workspace-api/automation/incoming/:token`).
    // Uses a streaming content-type parser so per-webhook `maxBodyBytes` (<= 1 MiB) is enforced incrementally before buffering,
    // resolves client IP safely via `WORKSPACE_TRUSTED_PROXIES`, and verifies exact raw bytes with constant-time HMAC.
    if (incomingWebhooks) await context.app.register(async (scope) => {
      const isTrustedProxy = parseTrustedProxies(context.config.trustedProxies ?? []);
      scope.removeAllContentTypeParsers();
      scope.addContentTypeParser("*", (_request, payload, done) => done(null, payload));
      scope.post(`${INCOMING_WEBHOOK_ROUTE}/:token`, {
        schema: {
          summary: "Trigger a flow via its incoming webhook", tags: ["automation"],
          description: "Unauthenticated endpoint for third-party systems to trigger an incoming-webhook flow. Verifies HMAC signatures (Standard Webhooks by default or configured provider HMAC), replay IDs, streaming body size limit (413), per-webhook and per-IP rate limits (429), declared JSON Schema (400), and organization/department policy (403). Runs strictly as the flow owner or configured service account, never the caller.",
          params: { type: "object", required: ["token"], properties: { token: { type: "string", minLength: 16, maxLength: 160 } } },
        },
      }, async (request, reply) => {
        const clientIp = resolveWebhookClientIp(
          request.socket?.remoteAddress,
          request.headers["x-forwarded-for"],
          request.ip,
          isTrustedProxy,
        );
        const answer = await incomingWebhooks!.receive(
          (request.params as { token: string }).token,
          request.headers,
          request.body as Readable | Buffer | string | undefined,
          clientIp,
        );
        if (answer.headers) {
          for (const [key, headerVal] of Object.entries(answer.headers)) reply.header(key, headerVal);
        }
        return reply.code(answer.status).send(answer.body);
      });
    });

    // Where an outside service sends a person back after they signed in (X8): the person's own session finishes the
    // connection through the capability, and the page shows how it went.
    if (connectors) {
      context.app.get<{ Querystring: { state?: string; code?: string; error?: string; error_description?: string } }>(SIGNED_IN_ROUTE, {
        preHandler: context.allow("write"),
        schema: {
          summary: "Come back from signing in to an outside service", tags: ["automation"],
          description: "Finishes automation.connector.finish for the signed-in person and returns to the originating workspace page.",
          querystring: { type: "object", properties: { state: { type: "string", maxLength: 200 }, code: { type: "string", maxLength: 4000 }, error: { type: "string", maxLength: 200 }, error_description: { type: "string", maxLength: 1000 } } },
        },
      }, async (request, reply) => {
        const { state, code, error, error_description: errorDescription } = request.query;
        const asked = contextFor(request.principal!, "http", request.id);
        let returnTo = "/";
        let outcome = "connected";
        try {
          const finished = await registry.execute("automation.connector.finish", { state: state ?? "", ...(code ? { code } : {}), ...(error ? { error } : {}), ...(errorDescription ? { errorDescription } : {}) }, asked) as { connection: { state: string }; returnTo?: string };
          if (finished.returnTo) returnTo = finished.returnTo;
          outcome = finished.connection.state;
        } catch (error) {
          if (error instanceof WorkspaceError) {
            const detail = error.toBody().detail;
            if (detail && typeof detail === "object" && typeof detail.returnTo === "string") returnTo = detail.returnTo;
          }
          outcome = "failed";
        }
        return reply.redirect(connectorLanding(returnTo, outcome), 303);
      });
      // A person who leaves a group or the organization stops being offered what was offered through it (AGF-024).
      events.subscribe({
        name: "automation.connectors.audience", types: ["*"],
        wants: async (event) => event.type === "organization.member.changed" || event.type.startsWith("organization.group."),
        handle: (event) => connectors.pruneAll(event.workspace, { workspace: event.workspace, actor: SYSTEM_ACTOR, scopes: [], channel: "automation", requestId: randomUUID() }),
      });
    }
    // BP52 offboarding: when a member leaves or is suspended, their personal data connections immediately stop and credentials never transfer.
    if (dataSync) {
      events.subscribe({
        name: "automation.datasync.offboarding",
        types: ["organization.member.changed"],
        wants: async (event) => {
          const data = event.data as { userId?: string; state?: string; removed?: boolean; action?: string };
          return Boolean(data.userId && (data.removed === true || data.state === "suspended" || data.action === "removed" || data.action === "suspended"));
        },
        handle: async (event) => {
          const data = event.data as { userId?: string; removed?: boolean; action?: string };
          if (!data.userId) return;
          const removed = Boolean(data.removed || data.action === "removed");
          await dataSync.offboardMember(event.workspace, data.userId, removed, {
            workspace: event.workspace,
            actor: SYSTEM_ACTOR,
            scopes: [],
            channel: "automation",
            requestId: randomUUID(),
          });
        },
      });
    }

    // Events start the runs of the flows kept as files whose active revision they match.
    events.subscribe({
      name: "automation.documents", types: ["*"],
      async select(workspace, type, _page, selection) {
        if (selection && repository.eventInterests && !(await selection.read(repository.eventInterests)).documents.has(type)) return () => false;
        // A table's record starts its flow through the table's watch, which publishes this event itself (tables.ts).
        if (type === tableEvents.recordAdded.type || type === calendarOccurrenceDue.type) return () => false;
        const filters: Record<string, unknown>[] = [];
        for (const flow of await repository.startingDocuments(workspace, type)) {
          const revision = flow.activeRevision !== undefined ? await repository.revision(flow.workspace, flow.id, flow.activeRevision) : undefined;
          const filter = (revision?.definition.schedule as { on?: { one?: { with?: Record<string, unknown> } } } | undefined)?.on?.one?.with;
          if (filter) filters.push(filter);
        }
        return event => filters.some(filter => matchesFilter(filter, event));
      },
      handle: (event) => runner.starting(event),
    });
    // A flow whose file went to Trash or was deleted for good is off: its definition is no longer there to run.
    events.subscribe({
      name: "automation.files", types: ["files.file.changed", "files.file.deleted"],
      async wants(event) {
        const data = event.data as { id?: string; ids?: string[]; kind?: string; fields?: string[] };
        if (event.type === "files.file.changed") return data.kind === FLOW_KIND && Boolean(data.fields?.includes("trashedAt"));
        for (const id of data.ids ?? []) if (await repository.documentFlow(event.workspace, id)) return true;
        return false;
      },
      async handle(event) {
        const data = event.data as { id?: string; ids?: string[] };
        for (const id of data.ids ?? (data.id ? [data.id] : [])) {
          const flow = await repository.documentFlow(event.workspace, id);
          if (!flow) continue;
          const trashed = event.type === "files.file.changed" ? Boolean((await documents?.entry(event.workspace, id))?.trashedAt) : true;
          if (trashed && flow.enabled) await repository.putDocumentFlow({ ...flow, enabled: false });
          if (event.type === "files.file.deleted") {
            await repository.removeDocumentFlow(event.workspace, id);
            await incomingWebhooks?.removeForFlow(event.workspace, id);
          }
        }
      },
    });

    const remove = async (id: string, context: ExecutionContext) => {
      await flows.editable(context, id);
      // The file goes to Trash through Drive's own capability, as the caller: who may not trash it may not delete it.
      const { idempotencyKey: _key, ...asked } = context;
      await registry.execute("drive.file.trash", { id }, asked);
      await repository.atomically(async (store) => {
        await store.removeDocumentFlow(context.workspace, id);
        await store.removeAgentWatch(context.workspace, id);
        await events.publish(context, flowEvents.deleted.type, { id }, { subject: id });
      });
      await incomingWebhooks?.removeForFlow(context.workspace, id);
      return { deleted: id };
    };
    const withRemove = { ...flows, remove };
    // Schedules that were on when the server stopped get their waiting tasks back, and new time zone rules their new instants.
    for (const problem of (await schedules.reconcile()).problems) context.app.log.warn({ flow: problem.flow }, `A flow's schedule could not be looked after: ${problem.message}`);
    services.provide(AIOPS_AUTOMATION_HEALTH_PORT, {
      async summary(workspace: string, sinceMs: number) {
        const [docFlows, failedRuns] = await Promise.all([
          repository.documentFlows(workspace),
          repository.documentRuns(workspace, { state: "failed", limit: 200 }),
        ]);
        const activeFailingFlows = docFlows.filter((flow) => Boolean(flow.failing && flow.failing.runs > 0 && !flow.paused));
        const recentFailedRuns = failedRuns.filter((run) => run.at >= sinceMs);
        let syncErrors = 0;
        const syncFlowIds = new Set<string>();
        for (const flow of docFlows) {
          const schemas = await repository.dataSyncSchemas(workspace, flow.id);
          if (schemas.length > 0) syncFlowIds.add(flow.id);
          for (const schema of schemas) {
            if (schema.drift && !schema.acknowledgedAt) syncErrors++;
          }
        }
        for (const run of recentFailedRuns) {
          if (syncFlowIds.has(run.flow) || /sync|drift|schema/i.test(run.error?.message ?? "")) {
            syncErrors++;
          }
        }
        return {
          failedFlows: Math.max(activeFailingFlows.length, recentFailedRuns.length),
          syncErrors,
          failingFlowIds: activeFailingFlows.map((flow) => flow.id),
        };
      },
    });
    const stageMetrics = createStageMetricsService({
      repository: services.find(CROSS_SYSTEM_OUTCOMES_REPOSITORY),
      automationRepository: repository,
      events,
      aiopsSignals: () => services.find(AIOPS_SIGNAL_INGESTION_PORT),
      adminPrivileges,
      decisions: () => services.find(PROJECT_RECORDS_PORT),
      minimumGroupSize: () => services.find(MINIMUM_GROUP_SIZE),
      memberships: services.find(MEMBERSHIPS),
      now,
    });
    const gradedOutcomes = createGradedOutcomesService({
      repository: services.find(CROSS_SYSTEM_OUTCOMES_REPOSITORY),
      automationRepository: repository,
      events,
      adminPrivileges,
      decisions: () => services.find(PROJECT_RECORDS_PORT),
      minimumGroupSize: () => services.find(MINIMUM_GROUP_SIZE),
      memberships: services.find(MEMBERSHIPS),
      outcomeLabels: () => services.find(OUTCOME_LABELS_PORT),
      now,
    });
    services.provide(STAGE_METRICS_PORT, {
      summarizeStages: (ctx, filter) => stageMetrics.summarizeStages(ctx, filter),
      summarizeGradedOutcomes: (ctx, filter) => gradedOutcomes.summarizeOutcomes(ctx, filter),
    });
    const flowsVisibleCheck = documents
      ? async (ctx: ExecutionContext, flowId: string) => {
          try { await flows.visible(ctx, flowId); return true; } catch { return false; }
        }
      : undefined;
    const flowsEditableCheck = documents
      ? async (ctx: ExecutionContext, flowId: string) => {
          try { await flows.editable(ctx, flowId); return true; } catch { return false; }
        }
      : undefined;
    const externalRefs = createExternalReferencesService({
      async connected(caller) {
        const ids = new Set<string>();
        if (connections) {
          for (const connection of await repository.connections(caller.workspace)) {
            if (connection.enabled && await connections.usableBy(connection, caller.actor.id)) ids.add(connection.id);
          }
        }
        if (connectors) {
          for (const operation of await connectors.usable(caller)) {
            if (operation.reads) ids.add(operation.connector);
          }
        }
        return ids;
      },
      repository: traces,
      automationRepository: repository,
      events,
      adminPrivileges,
      memberships: services.find(MEMBERSHIPS),
      decisions: () => services.find(PROJECT_RECORDS_PORT),
      now,
    });
    const processDrivers = createProcessDriversService({
      repository: traces,
      automationRepository: repository,
      events,
      adminPrivileges,
      memberships: services.find(MEMBERSHIPS),
      decisions: () => services.find(PROJECT_RECORDS_PORT),
      flowsVisible: flowsVisibleCheck,
      flowsEditable: flowsEditableCheck,
      now,
    });
    const traceTimeline = createTraceTimelineService({
      repository: traces,
      outcomesRepository: services.find(CROSS_SYSTEM_OUTCOMES_REPOSITORY),
      automationRepository: repository,
      adminPrivileges,
      memberships: services.find(MEMBERSHIPS),
      decisions: () => services.find(PROJECT_RECORDS_PORT),
      flowsVisible: flowsVisibleCheck,
    });
    const outsideHealthRepo = services.find(OUTSIDE_HEALTH_TELEMETRY_REPOSITORY);
    outsideHealth = createOutsideHealthService({
      repository: outsideHealthRepo,
      automationRepository: repository,
      events,
      notifications,
      aiopsSignals: () => services.find(AIOPS_SIGNAL_INGESTION_PORT),
      adminPrivileges,
      memberships: services.find(MEMBERSHIPS),
      runner: () => runner,
      canProbeConnection: async (workspaceId, connectionId) => {
        const flowCheck = await connections?.canProbe(workspaceId, connectionId);
        if (flowCheck) return flowCheck;
        const connector = await repository.connector(workspaceId, connectionId).catch(() => undefined);
        if (connectors && connector?.enabled && connector.kind !== "agent") return { probeable: true };
        if (connector && !connector.enabled) {
          return {
            probeable: false,
            code: "not_enabled",
            reason: `The connector ${connector.name} is turned off and cannot be probed.`,
          };
        }
        return {
          probeable: false,
          code: "not_configured",
          reason: `Connection ${connectionId} has no live probeable endpoint configured.`,
        };
      },
      probeConnection: async (workspaceId, connectionId, ctx) =>
        await connections?.probe(workspaceId, connectionId, ctx) ?? connectors?.probe(ctx, connectionId),
      testing: context.config.testing,
      now,
    });
    const outsideAgentTelemetry = createOutsideAgentTelemetryService({
      repository: outsideHealthRepo,
      adminPrivileges,
      decisions: () => services.find(PROJECT_RECORDS_PORT),
      minimumGroupSize: () => services.find(MINIMUM_GROUP_SIZE),
      memberships: services.find(MEMBERSHIPS),
      now,
    });
    services.find(PASSAGE_SOURCES)?.register(
      OUTSIDE_RECORD_ANCHOR_RESOURCE,
      createOutsideRecordPassageSource({
        repository: traces,
        automationRepository: repository,
        adminPrivileges,
        memberships: services.find(MEMBERSHIPS),
        decisions: () => services.find(PROJECT_RECORDS_PORT),
        capabilities: () => registry,
        isOn: (workspace) => context.isOn(workspace),
      }),
    );
    return {
      measures: connectors?.measures,
      capabilities: [
        ...automationCapabilities(repository, tasks, engine.checked, settings.allowed, events, documents ? withRemove : undefined),
        ...stageMetrics.capabilities,
        ...gradedOutcomes.capabilities,
        ...traceTimeline.capabilities,
        ...externalRefs.capabilities,
        ...processDrivers.capabilities,
        ...outsideHealth.capabilities,
        ...outsideAgentTelemetry.capabilities,
        ...(documents ? flowCapabilities(flows, { repository, runner, tasks, events, settings }) : []),
        ...(connections?.capabilities ?? []),
        ...(connectors?.capabilities ?? []),
        ...(dataSync?.capabilities ?? []),
        ...(incomingWebhooks?.capabilities ?? []),
        ...dispatch.capabilities, ...mentionTasks.capabilities,
        ...(documents ? [...ai.capabilities, ...drafts.capabilities, ...durable.capabilities, ...agentCapabilities(flows, repository)] : []),
        ...tables.capabilities,
        approvalFlows.stepCapability,
        ...(documents ? judgments.capabilities((asking, id) => flows.visible(asking, id)) : []),
        capability<Parameters<typeof schedules.preview>[0]>({
          ...query, id: flowOperations.previewSchedule.id, description: flowOperations.previewSchedule.description, input: flowOperations.previewSchedule.input, output: flowOperations.previewSchedule.output,
          acts: [{ act: "read", resource: "automation.flow" }],
        }, (input, context) => schedules.preview(input, context)),
      ],
    };
  },
});

export const automation = automationModule();
