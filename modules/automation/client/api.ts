import type { OfferedConnector, UsableOperation } from "@open-workspace/automation-contracts/connectors";
import { adminPrivilegeIds, type AdminMeResult } from "@open-workspace/core/admin-roles";
import { flowOperations } from "@open-workspace/automation-contracts";
import { ownMentionCapabilities, type OwnMentionSource } from "@open-workspace/core/chat-platform-installations";
import { useCallback, useEffect, useRef, useState } from "react";
import type {
  AdminFlow, FlowDocument, FlowExportView, FlowFinding, FlowFunction, FlowImportResult, FlowRevisionEntry, FlowRunSummary, FlowRunView, FlowScheduleOccurrence, FlowStarter, FlowView,
} from "@open-workspace/automation-contracts";
import type { DstPolicy } from "@open-workspace/core/localization";
import { draftOperations, type FlowDiscover, type FlowDraft, type StepSuggestion, type StepSuggestionRequest } from "@open-workspace/automation-contracts/ai";
import type { ApprovalView, ConnectionView, ConnectionWithSecret, UsableConnection } from "@open-workspace/automation-contracts/connections";
import type {
  DataConnectionView, DataNodeAdminView, DataNodeGrantView, DataNodeVersionView,
  DataSyncSchemaView, PersonalConnectionPolicy, PersonalOutboundWritePolicy, UsableDataNode,
} from "@open-workspace/automation-contracts/data-sync";
import type { FlowDecision } from "@open-workspace/automation-contracts/durable";
import type {
  IncomingWebhookListView, IncomingWebhookView, IncomingWebhookWithSecret,
} from "@open-workspace/automation-contracts/incoming-webhooks";
import type { FlowJudgmentView } from "@open-workspace/automation-contracts/judgment";
import { serviceAccountCapabilities, type ServiceAccount } from "@open-workspace/core/service-account";
import { callCapability, capabilityAvailability } from "@open-workspace/client-core/capabilities";

/*
 * The page's calls of the automation module's capabilities: the same ones programs reach over HTTP and MCP, so the
 * page does nothing a program cannot (decision 0028). Each answers or is refused with a code and a reason in words.
 */

export type RunHandle = { run: string; task: string; state: string };
/** What a spreadsheet keeps in its place, as office.range.list answers it. */
export interface SheetRanges {
  sheets: { id: string; name: string }[];
  names: { id: string; name: string; sheet: string | null; range: string | null }[];
  tables: { id: string; name: string; sheet: string; range: string }[];
}
export interface EventPage { events: { id: string; time: string; subject?: string; data: Record<string, unknown> }[]; more: boolean; cursor?: string }

interface ChatParticipant { id: string; name: string }
interface ChatRoom { kind: string; id: string; name: string; people: ChatParticipant[]; memberCount: number; encrypted?: boolean; mentionableConnectors: ChatParticipant[] }

export interface SchedulePreview {
  cron: string;
  timeZone: string;
  dst: DstPolicy;
  defaults: string[];
  tzdb: string;
  occurrences: FlowScheduleOccurrence[];
}

/** A grant exposes a query target by its published name. Several nodes can share one connection. */
export function sharedSqlTargets(nodes: UsableDataNode[]) {
  const names = new Map<string, string>();
  for (const node of nodes) {
    if (node.adhocConnectionId && !names.has(node.adhocConnectionId)) names.set(node.adhocConnectionId, node.name);
  }
  return Array.from(names, ([id, name]) => ({ id, name }));
}

export const api = {
  folders: () => callCapability<{ id: string; name: string; kind: string }[]>("drive.file.list", {}),
  calendars: () => callCapability<{ id: string; name: string; access: string }[]>("calendar.calendar.list"),
  timeZones: () => callCapability<{ zones: string[]; authoritative: boolean; tzdb: string }>("calendar.timezone.list").catch(() => undefined),
  mentionSources: () => callCapability<OwnMentionSource[]>(ownMentionCapabilities.list.id),
  chatRooms: () => callCapability<ChatRoom[]>("chat.conversation.list"),
  async chatRoom(conversation: string) {
    const room = await callCapability<ChatRoom>("chat.conversation.get", { conversation });
    if (room.people.length >= room.memberCount) return room;
    const people = await callCapability<ChatParticipant[]>("chat.member.list", { conversation });
    return { ...room, people };
  },
  async pairedChannels(conversation: string) {
    const channels: ChatParticipant[] = [];
    let after: string | undefined;
    do {
      const page: { rules: { rule: { id: string }; destinations: { name: string }[] }[]; next?: string } =
        await callCapability("chat.forwardrule.list", { conversation, incomingOnly: true, limit: 100, after });
      for (const { rule, destinations } of page.rules) {
        if (destinations[0]) channels.push({ id: "rule:" + rule.id, name: destinations[0].name });
      }
      after = page.next;
    } while (after);
    return { conversation, channels };
  },
  flows: (starter?: "manual" | "event" | "schedule" | "incoming_webhook") => callCapability<FlowView[]>("automation.flow.list", { format: "document", ...(starter ? { starter } : {}) }),
  flow: (id: string) => callCapability<FlowView>("automation.flow.get", { id }),
  flowAt: (id: string, revision: number) => callCapability<FlowView>("automation.flow.get", { id, revision }),
  create: (definition: FlowDocument, name?: string) => callCapability<FlowView>("automation.flow.create", { definition, ...(name ? { name } : {}) }),
  exportFlow: (id: string, format: "yaml" | "json", revision?: number) => callCapability<FlowExportView>("automation.flow.export", { id, format, ...(revision !== undefined ? { revision } : {}) }),
  importFlow: (input: { content: string; format?: "auto" | "yaml" | "json"; name?: string }) => callCapability<FlowImportResult>("automation.flow.import", input),
  previewSchedule: (input: { cron: string; timeZone?: string; dst?: DstPolicy; count?: number }) => callCapability<SchedulePreview>("automation.schedule.preview", input),
  save: (id: string, expectedRevision: number, definition: FlowDocument) => callCapability<FlowView>("automation.flow.update", { id, expectedRevision, definition }),
  verify: (id: string, revision: number) => callCapability<{ findings: FlowFinding[] }>("automation.flow.verify", { id, revision }),
  turnOn: (id: string, revision: number, organization?: { serviceAccount: string; taskOwner: string | null }) => callCapability<FlowView>(flowOperations.turnOn.id, { id, revision, ...organization }),
  taskOwner: (id: string, serviceAccount: string, taskOwner: string | null, expectedVersion: number) => callCapability<FlowView>(flowOperations.taskOwnerSet.id, { id, serviceAccount, taskOwner, expectedVersion }),
  turnOff: (id: string) => callCapability<FlowView>("automation.flow.turnoff", { id }),
  remove: (id: string) => callCapability<{ deleted: string }>("automation.flow.delete", { id }),
  rename: (id: string, name: string) => callCapability<unknown>("drive.file.update", { id, name }),
  revisions: (id: string) => callCapability<FlowRevisionEntry[]>("automation.flow.revision.list", { id }),
  run: (input: { id: string; mode: "live" | "test"; revision?: number; input?: unknown; confirmedTasks?: string[] }) => callCapability<RunHandle>("automation.flow.run", input),
  runs: (filter: { flow?: string; state?: string; after?: number; limit?: number } = {}) => callCapability<FlowRunSummary[]>("automation.run.list", { format: "document", ...filter }),
  getRun: (id: string) => callCapability<FlowRunView>("automation.run.get", { id }),
  /** What the owner's agent decided about a flow that starts on its judgment (WA4). */
  judgments: (flow: string) => callCapability<FlowJudgmentView[]>("automation.judgment.list", { flow }),
  resume: (id: string, confirmedTasks?: string[]) => callCapability<RunHandle>("automation.run.resume", { id, ...(confirmedTasks ? { confirmedTasks } : {}) }),
  cancel: (id: string) => callCapability<RunHandle>("automation.run.cancel", { id }),
  // Flows from words and from templates (F2): a draft is a proposal the page saves as a flow that is off.
  discover: () => callCapability<FlowDiscover>("automation.template.list", {}),
  suggestionAvailability: () => capabilityAvailability(draftOperations.suggest.id),
  suggest: (input: StepSuggestionRequest, signal: AbortSignal) =>
    callCapability<{ suggestions: StepSuggestion[] }>(draftOperations.suggest.id, input, { signal }),
  draft: (description: string) => callCapability<FlowDraft>("automation.flow.draft", { description }),
  functions: () => callCapability<FlowFunction[]>("automation.function.list", {}),
  starters: () => callCapability<FlowStarter[]>("automation.starter.list", {}),
  // A spreadsheet's tables and named ranges, through the office module's capability, as the person choosing one (F4).
  tables: (file: string) => callCapability<SheetRanges>("office.range.list", { id: file }),
  templates: () => callCapability<{ id: string; title: string; status: string }[]>("office.template.org.list", {}),
  async recentEvents(type: string, signal: AbortSignal) {
    const recent: EventPage["events"] = [];
    let after: string | undefined;
    do {
      const page: EventPage = await callCapability("workspace.event.list", { types: [type], newestFirst: true, limit: 20 - recent.length, after }, { signal });
      recent.push(...page.events);
      after = page.more ? page.cursor : undefined;
    } while (after && recent.length < 20 && !signal.aborted);
    return recent;
  },
  adminFlows: () => callCapability<AdminFlow[]>("automation.admin.flow.list", {}),
  pause: (id: string, reason?: string) => callCapability<AdminFlow>("automation.admin.flow.pause", { id, ...(reason ? { reason } : {}) }),
  // Outside connections (X6): what a step may name, and what the organization's administrators manage.
  connectorChoices: async (signal: AbortSignal) => {
    const [operations, offered] = await Promise.all([
      callCapability<UsableOperation[]>("automation.connection.operations", {}, { signal }),
      callCapability<{ connectors: OfferedConnector[] }>("automation.connector.list", {}, { signal }),
    ]);
    return { operations, connectors: offered.connectors };
  },
  usableConnections: () => callCapability<UsableConnection[]>("automation.connection.list", {}),
  connections: () => callCapability<ConnectionView[]>("automation.admin.connection.list", {}),
  createConnection: (input: object) => callCapability<ConnectionWithSecret>("automation.admin.connection.create", input),
  updateConnection: (input: object) => callCapability<ConnectionView>("automation.admin.connection.update", input),
  removeConnection: (id: string) => callCapability<{ removed: string }>("automation.admin.connection.remove", { id }),
  testConnection: (id: string) => callCapability<{ ok: boolean; status?: number; message?: string; connection: ConnectionView }>("automation.admin.connection.test", { id }),
  rotateConnection: (id: string) => callCapability<ConnectionWithSecret>("automation.admin.connection.rotate", { id }),
  approvals: (state?: "pending" | "approved" | "declined") => callCapability<ApprovalView[]>("automation.admin.approval.list", state ? { state } : {}),
  // Decisions flows ask of the reader, and their answers (F3).
  decisions: () => callCapability<FlowDecision[]>("automation.decision.list", {}),
  answer: (id: string, approved: boolean, note?: string) => callCapability<FlowDecision>("automation.decision.answer", { id, approved, ...(note ? { note } : {}) }),
  decide: (id: string, decision: "approve" | "decline", note?: string) => callCapability<ApprovalView>("automation.admin.approval.decide", { id, decision, ...(note ? { note } : {}) }),
  // BP52 Data Sync: three-layer connections, published nodes, grants, schema drift & run detail pruning.
  personalDataPolicy: () => callCapability<{ allowed: boolean; policy: PersonalConnectionPolicy; outboundWritePolicy: PersonalOutboundWritePolicy; reason?: string }>("automation.dataconnection.personal.policy", {}),
  dataConnections: (layer?: "organization" | "department" | "personal") =>
    callCapability<{ connections: DataConnectionView[] }>("automation.dataconnection.list", layer ? { layer } : {}),
  personalDataConnectionsAdmin: () =>
    callCapability<{ connections: DataConnectionView[] }>("automation.dataconnection.personal.list", {}),
  disablePersonalDataConnection: (id: string, enabled = false, reason?: string) =>
    callCapability<DataConnectionView>("automation.dataconnection.personal.disable", { id, enabled, ...(reason ? { reason } : {}) }),
  createDataConnection: (input: object) => callCapability<DataConnectionView>("automation.dataconnection.create", input),
  updateDataConnection: (input: object) => callCapability<DataConnectionView>("automation.dataconnection.update", input),
  deleteDataConnection: (id: string) => callCapability<{ deleted: string }>("automation.dataconnection.delete", { id }),
  createAdminDataConnection: (input: object) => callCapability<DataConnectionView>("automation.dataconnection.admin.create", input),
  updateAdminDataConnection: (input: object) => callCapability<DataConnectionView>("automation.dataconnection.admin.update", input),
  deleteAdminDataConnection: (id: string) => callCapability<{ deleted: string }>("automation.dataconnection.admin.delete", { id }),
  testDataConnection: (id: string) => callCapability<{ ok: boolean; message: string }>("automation.dataconnection.test", { id }),
  adminDataNodes: (layer?: "organization" | "department") =>
    callCapability<{ nodes: DataNodeAdminView[] }>("automation.datanode.admin.list", layer ? { layer } : {}),
  dataNodes: () => callCapability<{ nodes: UsableDataNode[] }>("automation.datanode.list", {}),
  createDataNode: (input: object) => callCapability<DataNodeAdminView>("automation.datanode.create", input),
  updateDataNode: (input: object) => callCapability<DataNodeAdminView>("automation.datanode.update", input),
  dataNodeVersions: (nodeId: string) => callCapability<{ versions: DataNodeVersionView[] }>("automation.datanode.versions", { nodeId }),
  deleteDataNode: (id: string) => callCapability<{ deleted: string }>("automation.datanode.delete", { id }),
  dataNodeGrants: (nodeId: string) => callCapability<{ grants: DataNodeGrantView[] }>("automation.datanode.grant.list", { nodeId }),
  createDataNodeGrant: (input: object) => callCapability<DataNodeGrantView>("automation.datanode.grant.create", input),
  revokeDataNodeGrant: (grantId: string) => callCapability<{ nodeId: string; revokedIds: string[] }>("automation.datanode.grant.revoke", { grantId }),
  dataSyncSchemas: (flowId: string) => callCapability<{ schemas: DataSyncSchemaView[] }>("automation.datasync.schema.list", { flowId }),
  acknowledgeSchemaDrift: (input: { flowId: string; stepKey: string; resume?: boolean }) =>
    callCapability<{ schema: DataSyncSchemaView; resumed: boolean }>("automation.datasync.schema.acknowledge", input),
  pruneRunDetails: (retentionDays?: number) =>
    callCapability<{ prunedSteps: number; retentionDays: number; cutoffAt: number }>("automation.runs.prune", retentionDays !== undefined ? { retentionDays } : {}),
  departments: () => callCapability<{ departments: { id: string; name: string; displayPath?: string }[] }>("organization.department.list", {}).then((r) => r.departments ?? []).catch(() => []),
  groups: () => callCapability<{ id: string; name: string }[]>("organization.group.list", {}).catch(() => []),
  members: () => callCapability<{ userId: string; name: string; email?: string }[]>("organization.member.list", {}).catch(() => []),
  labels: () => callCapability<{ id: string; name: string; color?: string; state: string }[]>("drive.label.definition.list", { includeArchived: false }).catch(() => []),
  // BP52 Step C: Incoming-webhook flow starters.
  webhooks: (flowId?: string) => callCapability<IncomingWebhookListView>("automation.webhook.list", flowId ? { flowId } : {}),
  webhook: (id: string) => callCapability<IncomingWebhookView>("automation.webhook.get", { id }),
  createWebhook: (input: object) => callCapability<IncomingWebhookWithSecret>("automation.webhook.create", input),
  updateWebhook: (input: object) => callCapability<IncomingWebhookView>("automation.webhook.update", input),
  rotateWebhookSecret: (id: string) => callCapability<IncomingWebhookWithSecret>("automation.webhook.rotatesecret", { id }),
  deleteWebhook: (id: string) => callCapability<{ deleted: string }>("automation.webhook.delete", { id }),
  serviceAccounts: () => callCapability<{ accounts: ServiceAccount[] }>(serviceAccountCapabilities.list.id)
    .then((result) => result.accounts.filter((account) => account.state === "active"), () => [] as ServiceAccount[]),
  adminMe: () => callCapability<AdminMeResult>("admin.me"),
};

/** Reads the caller's BP57 administrative privileges from the admin-me capability (never raw administers(role)). */
export function useAutomationAdminPrivileges() {
  const [me, setMe] = useState<AdminMeResult>();
  useEffect(() => {
    let alive = true;
    void api.adminMe().then(
      (res) => { if (alive) setMe(res); },
      () => { if (alive) setMe(undefined); },
    );
    return () => { alive = false; };
  }, []);
  const isUnrestrictedAdmin = Boolean(me?.isUnrestrictedAdmin);
  const privileges = me?.privileges ?? [];
  return {
    me,
    isUnrestrictedAdmin,
    canManageFlows: isUnrestrictedAdmin || privileges.includes(adminPrivilegeIds.automationFlowsManage) || privileges.includes(adminPrivilegeIds.adminServicesManage),
    canManageConnections: isUnrestrictedAdmin || privileges.includes(adminPrivilegeIds.automationConnectionsManage),
  };
}

/** An answer read when a page opens and again on `reload`; a newer reading wins over an older one. */
export function useLoaded<T>(load: (signal: AbortSignal) => Promise<T>, keys: unknown[]) {
  const [value, setValue] = useState<T>();
  const [error, setError] = useState<unknown>();
  const controller = useRef<AbortController | undefined>(undefined);
  const reload = useCallback(() => {
    controller.current?.abort();
    const request = new AbortController();
    controller.current = request;
    return load(request.signal).then((answer) => { if (!request.signal.aborted) { setValue(answer); setError(undefined); } return answer; })
      .catch((problem: unknown) => { if (!request.signal.aborted) setError(problem); return undefined; });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, keys);
  useEffect(() => { void reload(); return () => controller.current?.abort(); }, [reload]);
  return { value, error, reload, setValue };
}

/** Reads again every `ms` while `active`, for a run that is still going. */
export function usePolling(active: boolean, reload: () => unknown, ms = 700) {
  useEffect(() => {
    if (!active) return;
    let stopped = false;
    const poll = async () => {
      await reload();
      if (!stopped) timer = setTimeout(poll, ms);
    };
    let timer = setTimeout(poll, ms);
    return () => { stopped = true; clearTimeout(timer); };
  }, [active, reload, ms]);
}

export const finished = (state: string) => ["done", "failed", "cancelled", "suppressed"].includes(state);
