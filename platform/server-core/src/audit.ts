import { activityTaskOf } from "@open-workspace/core/agent-activity";
import type { Delegation } from "@open-workspace/core/api";
import {
  matchesAuditFamily,
  type AuditFamily,
  type AuditGroupChangeOperation,
  type AuditMailOperation,
  type AuditProfileChangeOperation,
  type AuditRuleExecutionOperation,
  type AuditSearchOperation,
  type AuditTakeoutOperation,
} from "@open-workspace/core/audit-families";
import type { Actor, ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError, type ErrorCode } from "@open-workspace/core/errors";
import type { ResourceRef } from "@open-workspace/core/resource";
import { taskPrincipal } from "./agent-grants.ts";
import type { AgentAttributionKind } from "./agents.ts";
import { token } from "./module.ts";

/*
 * The audit log (W7, decision 0021): one record for every command run through the capability pipeline and every
 * call it refused, with who, through what, as part of which request and chain, and how it ended. It says what was
 * done and not what was read or written: content stays where it is kept. An organization's administrators read
 * their organization's records in Admin.
 */

export interface AuditRecord {
  id: string;
  workspace: string;
  at: number;
  actor: Actor;
  channel: ExecutionContext["channel"];
  capability: string;
  /** `done`, or the code it was refused with. */
  outcome: "done" | ErrorCode;
  requestId: string;
  correlationId?: string;
  taskId?: string;
  /**
   * The task the call belongs to, as a person's activity groups it (AGP-044): `activityTaskOf`. The pipeline writes it
   * on every record; `taskId` stays the queued task a step ran in.
   */
  task?: string;
  /** The one act the call is (AGP-044): a retry of the same act carries the same id, a second act another. */
  operationId?: string;
  /** The app the call came through, when an app acted for the actor (AG-03). */
  delegation?: Delegation;
  /** The items of `delegation.grant` that allowed the call (AGP-020). */
  grantItems?: string[];
  /** Whether a human acted directly (`person`) or an agent/automation acted on their behalf (`agent`) (BP66). */
  actedBy?: "person" | "agent";
  /** Kind of agent when `actedBy === "agent"` (BP66). */
  agentKind?: AgentAttributionKind;
  /** Human person's user ID when an agent acted using or on behalf of an employee's credentials (BP66). */
  onBehalfOfUserId?: string;
  /** External service or connector name reached by this operation (BP66). */
  externalService?: string;
  /** Service and resource identifiers for this operation. Content and credentials stay out of the audit. */
  operation?: {
    service?: string;
    onBehalfOf?: string;
    /** Optional duplicate attribution inside operation details when supplied via `noteAudit` (BP66). */
    actedBy?: "person" | "agent";
    agentKind?: AgentAttributionKind;
    onBehalfOfUserId?: string;
    externalService?: string;
    /** Sanitized arguments dispatched outside the workspace for argument transparency (V.4). */
    sentArguments?: Record<string, unknown>;
    parent?: ResourceRef;
    resource?: ResourceRef;
    resourceRevision?: number;
    model?: string;
    /** Identifiers of the declared use and the resolved engine and connection. */
    use?: string;
    engine?: string;
    connection?: string;
    /** Duration and terminal state of a measured operation. */
    seconds?: number;
    ending?: string;
    /** For a call of a model: whose cost it is, an inside agent's line or a workspace service (modules/models; AGP-073, AGH-031). */
    meter?: "conversation" | "onItsOwn" | "meetingHost" | "spaceAgent" | "organizationAgent" | "service" | "replay";
    /** For a model call or agent action under a meeting or space appointment: the place it ran for (AGH-031, AGH-033). */
    place?: { type: "rtc.call" | "chat.conversation"; id: string };
    /** For a residency check that refused: what was about to be done with the data, and where (region.ts). */
    residency?: { action: "store" | "process" | "send"; organizationRegion: string; region?: string; destination?: string };
    /** For something handed from one owner to another (ENT-014): whose it was and whose it became, by their ids. */
    handover?: { from: string; to: string };
    /** For a call a person's agent was refused or asked about: the rule of the agent's that decided, and who set it (decision 0042). */
    rule?: { key: string; level: string; decision: "forbidden" | "ask" };
    /**
     * For a call that ran without asking under a rule that says "ask first", because its person trusts the terminal
     * its app signed in from (a device sign-in): the rule, its level, and until when the trust holds.
     */
    trusted?: { rule: string; level: string; until: number };
    /**
     * For a machine joining, leaving or removed from the cluster (N2): which machine, what it asked to run, where it
     * called from, and for a refused join, why (`JoinRefusal` in platform/core/src/cluster.ts).
     */
    cluster?: { node?: string; name?: string; roles?: string[]; from?: string; refusal?: string; token?: string };
    /**
     * For protected content and approved browsers (ENT-027): the browser key's thumbprint, whether it is bound to
     * hardware, the address the request came from, and why it was refused. Never key material or a proof.
     */
    browser?: { key?: string; hardware?: boolean; address?: string; reason?: string; use?: string };
    /** For a call an agent or app made: the acts it was, on which kinds of resource, as the capability declared them then. */
    acts?: { act: string; resource: string }[];
    /** Whom else those acts reach, as declared: people, systems outside the workspace. */
    reaches?: ("people" | "outside")[];
    /** Whom it was sent to, by their ids or addresses, when the capability's module notes them (`noteAudit`). */
    recipients?: string[];
    /** Link or explicitly exported copy per file in a forwarded Chat message, without its name or content. */
    forwardedFiles?: { id: string; mode: "link" | "copy" }[];
    /** For a call refused: the way out the refusal named (AGP-034), and the request that now waits to be decided, if one was made. */
    refusal?: { resolution?: string; request?: string };
    /** For an act that ran once a request let it: the confirmation, or the plan of an administrator's own agent, that approved it. */
    confirmedBy?: string;
    /**
     * For an act of an agent appointed to a place (AX1): the delegation the call was ruled by, in the run its place
     * started. It is the grant id of such an act (AGP-044): My agents and the audit name the same appointment.
     */
    appointment?: string;
    /** For a call answered with a task to follow: that task. */
    queued?: string;
    /** For an undo: the operation it undid. */
    undoes?: string;
    /** For a policy-driven deletion recorded through RETENTION_PORT (BP21; RET-004). Never includes content. */
    retention?: { app: string; ruleId?: string; count?: number; reason?: string };
    /** For a file-based archive/export import preview, execution or cancellation (BP53). Never includes file contents. */
    exportImport?: {
      jobId: string;
      source: string;
      targetUserId: string;
      stage: "previewed" | "started" | "completed" | "failed" | "cancelled" | "expired";
      willImport?: number;
      willSkip?: number;
      succeeded?: number;
      skipped?: number;
      failed?: number;
    };
    /** For a delegated department administrator's act: the admin scope id, role and matched department target (BP51; DEP-020). */
    adminScope?: { scopeId: string; role: string; departmentId: string; includeDescendants: boolean };
    /** For a unified Pending Change decision (BP60; Part N.4–N.6): exact shown snapshot, fingerprint, and training label. */
    pendingChange?: {
      id: string;
      fingerprint: string;
      decisionLabel?: { kind: string; weight: string; sampledForReview?: boolean };
      shownSummary?: string;
      shownFacts?: string[];
      requiresDetailReview?: boolean;
      detailOpened?: boolean;
      comparisonOpened?: boolean;
      knownAt?: number;
    };
    /** For physical bitemporal knowledge erasure of a person's data (BP68 U.6). Never contains any erased content. */
    knowledgeErasure?: {
      userId: string;
      factsDeleted: number;
      relationsDeleted: number;
      conflictsCleaned: number;
      exclusionsDeleted: number;
      reason?: string;
    };
    /** For a prompt-injection detection or human clearance (BP60; Part N.5). */
    promptInjection?: {
      flagId: string;
      sourceKind: string;
      sourceId: string;
      outsideOrg: boolean;
      matchedRules: string[];
      action: "flagged" | "cleared";
      clearReason?: string;
    };
    /** For an act authorized via an assigned prebuilt or custom admin role (BP57; ROL-BP-004). */
    adminPrivilege?: {
      roleId: string;
      roleName?: string;
      privilegeId: string;
      scope: "organization" | "department";
      assignmentId?: string;
      departmentId?: string;
      includeDescendants?: boolean;
    };
    /** Mail activity metadata (BP37; AUD-BP-001): sender, recipients, messageId and delivery status. Never raw body/credentials. */
    mail?: AuditMailOperation;
    /** Enterprise group & department auto-group change metadata (BP37; AUD-BP-002). */
    groupChange?: AuditGroupChangeOperation;
    /** Organization search & notebook query metadata (BP37; AUD-BP-003): redacted preview, hash, scope and result count. */
    search?: AuditSearchOperation;
    /** Profile & directory change metadata (BP37; AUD-BP-004): target user, department, fields and source. */
    profileChange?: AuditProfileChangeOperation;
    /** Rules & automation execution metadata (BP37; AUD-BP-005): engine, rule id, trigger, target, action and outcome. */
    ruleExecution?: AuditRuleExecutionOperation;
    /** Takeout / Data Export lifecycle metadata (BP37; AUD-BP-006): export id, scope, stage and apps. */
    takeout?: AuditTakeoutOperation;
    /** Regional legal duty confirmation metadata recorded when learning content capture changes (BP59; Part L.6). */
    learningConsent?: {
      scopeType: string;
      scopeId: string;
      app: string;
      structureCapture: boolean;
      contentCapture: boolean;
      regionalDutiesConfirmed: boolean;
      euWorksCouncilConfirmed: boolean;
      jpAppiNoticeConfirmed: boolean;
    };
  };
}

/**
 * Whose call gives its result only after its audit record is written (AGP-043, AGP-070; decided on issue 454,
 * 2026-11-26): a call made for a person through an app, with a task's credential, which is an app's too, or as a
 * service account, and a step of the work such a caller queued. What they did is known only from the record, so a
 * call that cannot be recorded gives nothing. A person's own call from the page, and their own agent's, are answered
 * whether or not the record could be kept, as before.
 */
export function recordedFirst(context: ExecutionContext): boolean {
  if (context.delegation || context.actor.kind === "service") return true;
  // A step that names no app is checked as the app whose task it is (agent-grants.ts), and recorded as strictly.
  const task = taskPrincipal.getStore();
  return Boolean(task?.delegation || task?.actor.kind === "service") && context.actor.kind !== "system";
}

/**
 * What a call whose record comes first answers when the record could not be written: `unavailable`, and nothing of
 * its result. `changed` says a change was made all the same: the caller reads it back or repeats the call with the
 * same idempotency key, and the queue does not run such a step a second time.
 */
export class Unrecorded extends WorkspaceError {
  readonly changed: boolean;
  constructor(changed = false) {
    super("unavailable", "This call could not be recorded in the audit log, so its result is withheld.", {
      retryable: !changed, ...(changed ? {} : { retryAfter: 5 }),
      hint: changed ? "The change may have been made. Read it back before sending it again, or send it again with the same idempotency key."
        : "Ask again in a few seconds.",
    });
    this.changed = changed;
  }
}

/**
 * The agent or app a record was made through, by its id: the app's client, which is also a service account's own, or
 * the account of the person's Workspace Agent. Absent for what a person did themselves.
 */
export function auditAgentOf(record: Pick<AuditRecord, "actor" | "delegation">): string | undefined {
  return record.delegation?.client ?? record.actor.agent?.id ?? (record.actor.kind === "service" || record.actor.kind === "agent" ? record.actor.id : undefined);
}

/**
 * Classifies an audit record as direct human (`person`), agent/automation acting on a person's or org's
 * behalf (`agent`), or background `system` work (BP66). Falls back cleanly to `auditAgentOf` for legacy rows.
 */
export function auditActedByOf(record: Pick<AuditRecord, "actor" | "delegation" | "actedBy" | "operation">): "person" | "agent" | "system" {
  const explicit = record.actedBy ?? record.operation?.actedBy;
  if (explicit === "agent") return "agent";
  if (explicit === "person") return record.actor.kind === "person" ? "person" : (record.actor.kind === "system" ? "system" : "agent");
  if (auditAgentOf(record) !== undefined) return "agent";
  return record.actor.kind === "person" ? "person" : (record.actor.kind === "system" ? "system" : "agent");
}

const notes = Symbol("what a capability adds to its own audit record");
type Noted = { [notes]?: NonNullable<AuditRecord["operation"]> };

/**
 * The pipeline's: the context a capability runs in, carrying the record's operation for `noteAudit` to add to. It is
 * not copied with the context: a call a capability makes in turn has a record of its own.
 */
export function withAuditNotes<Context extends ExecutionContext>(context: Context, operation: NonNullable<AuditRecord["operation"]>): Context {
  return Object.defineProperty({ ...context }, notes, { value: operation, enumerable: false });
}

/**
 * Adds identifiers to the audit record of the call a capability is running: the resource it acted on or made, its
 * revision, whom it was sent to, the operation it undid. Identifiers only: content and credentials stay out. Outside
 * a call of the pipeline it does nothing.
 */
export function noteAudit(context: ExecutionContext, note: Partial<NonNullable<AuditRecord["operation"]>>): boolean {
  const operation = (context as Noted)[notes];
  if (!operation) return false;
  Object.assign(operation, note);
  return true;
}

export interface AuditFilter {
  workspace: string;
  actor?: string;
  capability?: string;
  outcome?: string;
  /** Records whose capability starts with this, such as `drive.` or `drive.admin.`: a kind of action (ENT-015). */
  kind?: string;
  /** Records about this resource, by its id: `operation.resource.id` (ENT-015). */
  resource?: string;
  /** Records at or after this time, in milliseconds since 1970 (ENT-015). */
  from?: number;
  /** Records before this time, in milliseconds since 1970 (ENT-015). */
  to?: number;
  /** Records of this task, as `AuditRecord.task` names it (AGP-044). */
  task?: string;
  /** Records of this operation: one act and its retries. */
  operation?: string;
  /** Records made under this grant. */
  grant?: string;
  /** Records made through this agent or app (`auditAgentOf`); `true` for any agent or app, leaving out what people did themselves. */
  agent?: string | true;
  /** Filter by direct human (`person`) vs agent/automation acting on someone's behalf (`agent`) (BP66). */
  actedBy?: "person" | "agent";
  /** Case-insensitive free-text substring search across capability, actor, resource, outcome and operation metadata. */
  query?: string;
  /** S15 audit event family filter (BP37): email, groups, search, profile, rules or takeout. */
  family?: AuditFamily;
  /** Mail family filter: case-insensitive match on sender address (`operation.mail.sender`). */
  sender?: string;
  /** Mail family filter: case-insensitive match on recipient address (`operation.mail.recipients` or `operation.recipients`). */
  recipient?: string;
  /** Mail family filter: case-insensitive match on message or send id (`operation.mail.messageId`). */
  messageId?: string;
  /** Mail family filter: exact match on delivery status (`operation.mail.deliveryStatus`). */
  deliveryStatus?: string;
  /** Rules family filter: exact match on rule or flow id (`operation.ruleExecution.ruleId`, `operation.mail.ruleId` or `operation.retention.ruleId`). */
  ruleId?: string;
  /** Takeout family filter: exact match on lifecycle stage (`operation.takeout.stage`). */
  exportStage?: string;
  /** Takeout family filter: exact match on export scope (`operation.takeout.scope`: organization or personal). */
  exportScope?: string;
  /** Search family filter: match on searched app/module scope (`operation.search.scope`). */
  searchScope?: string;
  /** Groups/Profile family filter: exact match on group action or profile change kind. */
  changeKind?: string;
  /** Only records before this one, for the next page. */
  before?: string;
  limit: number;
}

export interface AuditRepository {
  add(record: AuditRecord, options?: { ifAbsent?: boolean }): Promise<void>;
  /** Newest first. */
  list(filter: AuditFilter): Promise<AuditRecord[]>;
  atomically<T>(change: (store: AuditRepository) => Promise<T>): Promise<T>;
}

export const AUDIT_LOG = token<AuditRepository>("workspace.audit", "the audit log");

export function memoryAudit(): AuditRepository {
  let records: AuditRecord[] = [];
  const store: AuditRepository = {
    async add(record, options) {
      if (!options?.ifAbsent || !records.some(row => row.id === record.id)) records.push(structuredClone(record));
    },
    async list({ workspace, actor, capability, outcome, kind, resource, from, to, task, operation, grant, agent, actedBy, query, family, sender, recipient, messageId, deliveryStatus, ruleId, exportStage, exportScope, searchScope, changeKind, before, limit }) {
      const needle = query?.trim().toLowerCase();
      const senderNeedle = sender?.trim().toLowerCase();
      const recipientNeedle = recipient?.trim().toLowerCase();
      const messageIdNeedle = messageId?.trim().toLowerCase();
      const deliveryStatusNeedle = deliveryStatus?.trim().toLowerCase();
      const ruleIdNeedle = ruleId?.trim();
      const exportStageNeedle = exportStage?.trim().toLowerCase();
      const exportScopeNeedle = exportScope?.trim().toLowerCase();
      const searchScopeNeedle = searchScope?.trim().toLowerCase();
      const changeKindNeedle = changeKind?.trim().toLowerCase();
      const mine = records.filter((record) => record.workspace === workspace && (!actor || record.actor.id === actor)
        && (!capability || record.capability === capability) && (!outcome || record.outcome === outcome)
        && (!kind || record.capability.startsWith(kind)) && (!resource || record.operation?.resource?.id === resource)
        && (from === undefined || record.at >= from) && (to === undefined || record.at < to)
        && (!task || (record.task ?? activityTaskOf(record)) === task) && (!operation || record.operationId === operation)
        && (!grant || (record.delegation?.grant ?? record.operation?.appointment) === grant)
        && (agent === undefined || (agent === true ? auditAgentOf(record) !== undefined : auditAgentOf(record) === agent))
        && (actedBy === undefined || auditActedByOf(record) === actedBy)
        && (!family || matchesAuditFamily(record, family))
        && (!senderNeedle || Boolean(record.operation?.mail?.sender?.toLowerCase().includes(senderNeedle)))
        && (!recipientNeedle || Boolean(
          record.operation?.mail?.recipients?.some((r) => r.toLowerCase().includes(recipientNeedle))
          || record.operation?.recipients?.some((r) => r.toLowerCase().includes(recipientNeedle)),
        ))
        && (!messageIdNeedle || Boolean(record.operation?.mail?.messageId?.toLowerCase().includes(messageIdNeedle)))
        && (!deliveryStatusNeedle || record.operation?.mail?.deliveryStatus?.toLowerCase() === deliveryStatusNeedle)
        && (!ruleIdNeedle || record.operation?.ruleExecution?.ruleId === ruleIdNeedle
          || record.operation?.mail?.ruleId === ruleIdNeedle
          || record.operation?.retention?.ruleId === ruleIdNeedle)
        && (!exportStageNeedle || record.operation?.takeout?.stage?.toLowerCase() === exportStageNeedle)
        && (!exportScopeNeedle || record.operation?.takeout?.scope?.toLowerCase() === exportScopeNeedle)
        && (!searchScopeNeedle || Boolean(record.operation?.search?.scope?.some((s) => s.toLowerCase() === searchScopeNeedle)))
        && (!changeKindNeedle || record.operation?.groupChange?.action?.toLowerCase() === changeKindNeedle
          || record.operation?.profileChange?.changeKind?.toLowerCase() === changeKindNeedle)
        && (!needle || [
          record.capability, record.actor.id, record.actor.name, record.outcome, record.channel, record.requestId,
          record.actedBy ?? "", record.agentKind ?? "", record.onBehalfOfUserId ?? "", record.externalService ?? "",
          record.operation?.resource?.id ?? "", record.operation ? JSON.stringify(record.operation) : "",
        ].some((field) => field.toLowerCase().includes(needle))));
      const end = before === undefined ? mine.length : mine.findIndex((record) => record.id === before);
      return mine.slice(0, end < 0 ? mine.length : end).reverse().slice(0, limit).map((record) => structuredClone(record));
    },
    async atomically(change) {
      const before = structuredClone(records);
      try { return await change(store); } catch (error) { records = before; throw error; }
    },
  };
  return store;
}
