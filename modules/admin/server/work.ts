import { auditFamilies, mailDeliveryStatuses, ruleEngines, takeoutAuditStages, takeoutScopes, type AuditFamily } from "@open-workspace/core/audit-families";
import { administrationLeftOut, type CapabilityDefinition, type JsonSchema } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { administers } from "@open-workspace/core/organization";
import { taskStates, type TaskState } from "@open-workspace/core/task";
import { grantedAdminPrivilege, isUnrestrictedOrgAdmin, type AdminPrivilegeService } from "@open-workspace/server-core/admin-roles";
import type { AuditRecord, AuditRepository } from "@open-workspace/server-core/audit";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { Events } from "@open-workspace/server-core/events";
import type { Memberships } from "@open-workspace/server-core/memberships";
import { taskSchema } from "@open-workspace/server-core/tasks/capabilities";
import type { Tasks } from "@open-workspace/server-core/tasks";

/*
 * Reporting in Admin (W7, W14; ADM-04): the organization's audit log, its events, its tasks with cancel and try
 * again, and, for the deployment's administrators, the queues with their limits and what waits in them. An
 * organization's owners and administrators see their organization's; nothing here shows what a file holds.
 */

const base = { version: 1, module: "admin", channels: ["http", "cli"], leftOut: administrationLeftOut, openWorld: false, execution: "inline", administrative: true } as const;
const query = { ...base, kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] } } as const;
const command = { ...base, kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] } } as const;
const limit = { type: "integer", minimum: 1, maximum: 500 };

function administering(context: ExecutionContext) {
  if (!administers(context.role) && !context.scopes.includes("admin") && !grantedAdminPrivilege(context)) {
    throw new WorkspaceError("forbidden", "Only the organization's administrators see its reports.");
  }
}

const auditResource: JsonSchema = {
  type: "object", required: ["workspace", "type", "id"],
  properties: {
    workspace: { type: "string" }, type: { type: "string" }, id: { type: "string" },
    source: { type: "object", required: ["connection", "id"], properties: { connection: { type: "string" }, id: { type: "string" } } },
  },
};

const auditSchema: JsonSchema = {
  type: "object", required: ["id", "at", "actor", "channel", "capability", "outcome", "requestId"],
  properties: {
    id: { type: "string" }, at: { type: "number" }, channel: { type: "string" }, capability: { type: "string" }, outcome: { type: "string" },
    requestId: { type: "string" }, correlationId: { type: "string" }, taskId: { type: "string" }, workspace: { type: "string" },
    task: { type: "string", description: "The task the call belongs to: the same id the person's activity groups by (identity.activity.list)." },
    operationId: { type: "string", description: "The one act the call is: a retry of the same act carries the same id, a second act another." },
    grantItems: { type: "array", items: { type: "string" }, description: "The items of the app's grant that allowed the call." },
    actedBy: { type: "string", enum: ["person", "agent"], description: "Whether a human acted directly (person) or an agent/automation acted on their behalf (agent) (BP66)." },
    agentKind: { type: "string", enum: ["secretary", "workspace_agent", "delegated_app", "automation", "service_account"], description: "Kind of agent when actedBy is agent (BP66)." },
    onBehalfOfUserId: { type: "string", description: "Human member ID when an agent acted on behalf of an employee's credentials (BP66)." },
    externalService: { type: "string", description: "External service or connector reached by this operation (BP66)." },
    actor: { type: "object", properties: { id: { type: "string" }, name: { type: "string" }, kind: { type: "string" } } },
    operation: {
      type: "object", description: "Service and resource attribution, when the operation supplies it.",
      properties: {
        service: { type: "string" }, onBehalfOf: { type: "string" },
        actedBy: { type: "string", enum: ["person", "agent"] }, agentKind: { type: "string" }, onBehalfOfUserId: { type: "string" }, externalService: { type: "string" },
        parent: auditResource, resource: auditResource,
        resourceRevision: { type: "integer" }, model: { type: "string" },
        use: { type: "string" }, engine: { type: "string" }, connection: { type: "string" }, seconds: { type: "number" }, ending: { type: "string" },
        residency: {
          type: "object", description: "For a residency check that refused: what was about to be done with the organization's data, and where.",
          properties: { action: { type: "string", enum: ["store", "process", "send"] }, organizationRegion: { type: "string" }, region: { type: "string" }, destination: { type: "string" } },
        },
        acts: { type: "array", items: { type: "object", properties: { act: { type: "string" }, resource: { type: "string" } } }, description: "For an agent's or app's call: the acts it was, on which kinds of resource." },
        reaches: { type: "array", items: { type: "string" } }, recipients: { type: "array", items: { type: "string" } },
        refusal: { type: "object", properties: { resolution: { type: "string" }, request: { type: "string" } }, description: "For a call refused: the way out it named, and the request that waits." },
        rule: { type: "object", properties: { key: { type: "string" }, level: { type: "string" } }, description: "The policy rule and level that decided this call." },
        appointment: { type: "string", description: "The agent appointment (delegation) id under which the act ran (AGH-005, AGH-034)." },
        meter: { type: "string", description: "The model spend meter line (AGP-073, AGH-031)." },
        place: { type: "object", properties: { type: { type: "string" }, id: { type: "string" } }, description: "The meeting or space served by an appointed agent." },
        queued: { type: "string", description: "The task the call was answered with." }, undoes: { type: "string", description: "For an undo: the operation it undid." },
        adminScope: {
          type: "object", description: "The delegated department admin scope under which the act ran (BP51; DEP-020).",
          properties: { scopeId: { type: "string" }, role: { type: "string" }, departmentId: { type: "string" }, includeDescendants: { type: "boolean" } },
        },
        mail: {
          type: "object", description: "Mail activity metadata (BP37; AUD-BP-001): sender, recipients, messageId and delivery status. Never raw body or credentials.",
          properties: {
            sender: { type: "string" }, recipients: { type: "array", items: { type: "string" } }, messageId: { type: "string" },
            deliveryStatus: { type: "string" }, direction: { type: "string" }, folder: { type: "string" }, ruleId: { type: "string" }, reason: { type: "string" },
          },
        },
        groupChange: {
          type: "object", description: "Enterprise group and department auto-group change metadata (BP37; AUD-BP-002).",
          properties: {
            groupId: { type: "string" }, groupName: { type: "string" }, groupKind: { type: "string" }, action: { type: "string" },
            memberId: { type: "string" }, memberKind: { type: "string" }, role: { type: "string" },
            fields: { type: "array", items: { type: "string" } }, memberCount: { type: "integer" },
          },
        },
        search: {
          type: "object", description: "Organization search and notebook query metadata (BP37; AUD-BP-003): privacy-redacted query preview, hash, scope and result count.",
          properties: {
            queryPreview: { type: "string" }, queryHash: { type: "string" }, redacted: { type: "boolean" },
            scope: { type: "array", items: { type: "string" } }, resultCount: { type: "integer" }, notebookId: { type: "string" }, ranking: { type: "string" },
          },
        },
        profileChange: {
          type: "object", description: "Profile and directory change metadata (BP37; AUD-BP-004): target user, department, changed fields and source.",
          properties: {
            targetUserId: { type: "string" }, departmentId: { type: "string" }, changeKind: { type: "string" },
            fields: { type: "array", items: { type: "string" } }, source: { type: "string" }, affectedCount: { type: "integer" },
          },
        },
        ruleExecution: {
          type: "object", description: "Rules and automation execution metadata (BP37; AUD-BP-005): engine, rule id, trigger, matched target, action and outcome.",
          properties: {
            engine: { type: "string", enum: [...ruleEngines] }, ruleId: { type: "string" }, ruleName: { type: "string" },
            trigger: { type: "string" }, targetType: { type: "string" }, targetId: { type: "string" }, action: { type: "string" }, outcome: { type: "string" },
          },
        },
        takeout: {
          type: "object", description: "Takeout / Data Export lifecycle metadata (BP37; AUD-BP-006): export id, scope, stage, apps and archive size.",
          properties: {
            exportId: { type: "string" }, scope: { type: "string", enum: [...takeoutScopes] }, stage: { type: "string", enum: [...takeoutAuditStages] },
            apps: { type: "array", items: { type: "string" } }, usersCount: { type: "integer" }, fileCount: { type: "integer" }, archiveSize: { type: "integer" }, reason: { type: "string" },
          },
        },
        adminPrivilege: {
          type: "object", description: "Assigned admin role privilege metadata when authorized through a prebuilt or custom role (BP57; ROL-BP-004).",
          properties: {
            roleId: { type: "string" }, roleName: { type: "string" }, privilegeId: { type: "string" },
            scope: { type: "string", enum: ["organization", "department"] }, assignmentId: { type: "string" },
            departmentId: { type: "string" }, includeDescendants: { type: "boolean" },
          },
        },
        promptInjection: {
          type: "object", description: "Prompt-injection detection or administrator acknowledgment metadata (BP60, BP66).",
          properties: {
            flagId: { type: "string" }, sourceKind: { type: "string" }, sourceId: { type: "string" },
            outsideOrg: { type: "boolean" }, matchedRules: { type: "array", items: { type: "string" } },
            action: { type: "string", enum: ["flagged", "cleared"] }, clearReason: { type: "string" },
          },
        },
      },
    },
    delegation: { type: "object", description: "The app the actor acted through, when an app did it for them, with the grant.", properties: { client: { type: "string" }, name: { type: "string" }, grant: { type: "string" }, task: { type: "string" } } },
  },
};
const eventSchema: JsonSchema = {
  type: "object", required: ["id", "type", "time", "actorid", "correlationid"],
  properties: { id: { type: "string" }, type: { type: "string" }, subject: { type: "string" }, time: { type: "string" }, actorid: { type: "string" }, correlationid: { type: "string" }, data: {} },
};

/** What picks records of the audit, for the page and for an export (ENT-015, BP37). */
type AuditQuery = {
  actor?: string; actedBy?: "person" | "agent"; capability?: string; outcome?: string; kind?: string; resource?: string; from?: number; to?: number;
  task?: string; operation?: string; grant?: string; agent?: string; query?: string;
  family?: AuditFamily; sender?: string; recipient?: string; messageId?: string; deliveryStatus?: string;
  ruleId?: string; exportStage?: string; exportScope?: string; searchScope?: string; changeKind?: string; departmentId?: string;
};
const auditQuery = {
  actor: { type: "string", description: "The id of the person, app or service that acted." },
  actedBy: { type: "string", enum: ["person", "agent"], description: "Filter by whether a human acted directly (person) or an agent/automation acted on their behalf (agent) (BP66)." },
  capability: { type: "string", description: "One capability, by its whole id." },
  outcome: { type: "string", description: "done, or the code a call was refused with." },
  kind: { type: "string", description: "A kind of action, as the start of capabilities' ids: drive. for everything about files, drive.file.download for downloads, drive.admin. for what administrators did to files." },
  resource: { type: "string", description: "The id of the file or other resource the records are about." },
  from: { type: "number", description: "The start of the period, in milliseconds since 1970, included." },
  to: { type: "number", description: "The end of the period, in milliseconds since 1970, not included." },
  task: { type: "string", description: "One task, by the id a person's activity shows for it." },
  operation: { type: "string", description: "One operation: an act and every retry of it." },
  grant: { type: "string", description: "The calls made under one grant of an app." },
  agent: { type: "string", description: "The calls made through one agent or app: an app's client id, a service account's id, or the account of a person's Workspace Agent." },
  query: { type: "string", maxLength: 200, description: "Free-text substring search across capability, actor, resource id, outcome, channel and operation details." },
  family: { type: "string", enum: [...auditFamilies], description: "Filter by S15 audit event family: email, groups, search, profile, rules or takeout (BP37)." },
  sender: { type: "string", maxLength: 200, description: "Email family filter: match sender mailbox address." },
  recipient: { type: "string", maxLength: 200, description: "Email family filter: match recipient mailbox address." },
  messageId: { type: "string", maxLength: 200, description: "Email family filter: match message id or send id." },
  deliveryStatus: { type: "string", enum: [...mailDeliveryStatuses], description: "Email family filter: match mail delivery or security status." },
  ruleId: { type: "string", maxLength: 200, description: "Rules family filter: match mail rule, retention rule, alert or flow id." },
  exportStage: { type: "string", enum: [...takeoutAuditStages], description: "Takeout family filter: match export lifecycle stage (requested, started, completed, downloaded, failed, expired, cancelled, deleted)." },
  exportScope: { type: "string", enum: [...takeoutScopes], description: "Takeout family filter: match organization or personal export scope." },
  searchScope: { type: "string", maxLength: 100, description: "Organization search family filter: match searched app or scope (e.g. drive, mail, notebook, all)." },
  changeKind: { type: "string", maxLength: 100, description: "Groups or Profile family filter: match group action or profile change kind." },
  departmentId: { type: "string", minLength: 1, maxLength: 128, description: "Optional department scope filter; department-scoped audit readers must pass a department inside their assigned scope." },
} as const;
/** The most records one export holds. Google's Admin console exports a log's search to a sheet by the same tens of thousands. */
const EXPORT_MOST = 10_000;
/** Cap on total audit records scanned when filtering for a delegated department admin (matches reports.ts SCAN_LIMIT). */
const SCOPED_AUDIT_SCAN_LIMIT = 20_000;

const CSV_COLUMNS = ["time", "actor_id", "actor_name", "actor_kind", "app", "channel", "capability", "outcome", "resource_type", "resource_id", "request_id", "correlation_id", "task_id", "task", "operation_id", "grant_id", "details"];
function auditSummaryOf(record: AuditRecord): string | undefined {
  const op = record.operation;
  const parts: string[] = [];
  const actedBy = record.actedBy ?? op?.actedBy;
  const agentKind = record.agentKind ?? op?.agentKind;
  const onBehalfOfUserId = record.onBehalfOfUserId ?? op?.onBehalfOfUserId;
  const externalService = record.externalService ?? op?.externalService;
  if (actedBy === "agent") {
    parts.push([
      `acted_by=agent`,
      agentKind ? `agent_kind=${agentKind}` : "",
      onBehalfOfUserId ? `on_behalf_of=${onBehalfOfUserId}` : "",
    ].filter(Boolean).join(" "));
  }
  if (externalService) parts.push(`external_service=${externalService}`);
  if (op?.mail) {
    const m = op.mail;
    parts.push([
      m.sender ? `from=${m.sender}` : "",
      m.recipients?.length ? `to=${m.recipients.slice(0, 5).join(";")}` : "",
      m.messageId ? `msg=${m.messageId}` : "",
      m.deliveryStatus ? `status=${m.deliveryStatus}` : "",
      m.ruleId ? `rule=${m.ruleId}` : "",
    ].filter(Boolean).join(" "));
  }
  if (op?.groupChange) {
    const g = op.groupChange;
    parts.push([`group=${g.groupId}`, `action=${g.action}`, g.memberId ? `member=${g.memberId}` : "", g.role ? `role=${g.role}` : ""].filter(Boolean).join(" "));
  }
  if (op?.search) {
    const s = op.search;
    parts.push([`scope=${s.scope.join(";")}`, `results=${s.resultCount}`, s.queryPreview ? `q=${s.queryPreview}` : `hash=${s.queryHash}`].filter(Boolean).join(" "));
  }
  if (op?.profileChange) {
    const p = op.profileChange;
    parts.push([`kind=${p.changeKind}`, p.targetUserId ? `user=${p.targetUserId}` : "", p.departmentId ? `dept=${p.departmentId}` : "", p.source ? `source=${p.source}` : ""].filter(Boolean).join(" "));
  }
  if (op?.ruleExecution) {
    const r = op.ruleExecution;
    parts.push([`engine=${r.engine}`, `rule=${r.ruleId}`, `trigger=${r.trigger}`, `action=${r.action}`, `outcome=${r.outcome}`].filter(Boolean).join(" "));
  }
  if (op?.takeout) {
    const t = op.takeout;
    parts.push([`export=${t.exportId}`, `scope=${t.scope}`, `stage=${t.stage}`, `apps=${t.apps.join(";")}`].filter(Boolean).join(" "));
  }
  const text = parts.filter(Boolean).join(" | ");
  return text || undefined;
}
/**
 * A field as CSV writes it (RFC 4180): quoted when it holds a comma, a quote or a line break. A field a spreadsheet
 * would take for a formula is written as text, with a leading apostrophe, as OWASP's CSV injection advice has it:
 * a name in the audit is whatever someone typed.
 */
function csvField(value: string | number | undefined) {
  let text = value === undefined ? "" : String(value);
  if (/^[ \t\r\n]*[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}
export function auditCsv(records: AuditRecord[]) {
  const rows = records.map((record) => [
    new Date(record.at).toISOString(), record.actor.id, record.actor.name, record.actor.kind, record.delegation?.name, record.channel, record.capability, record.outcome,
    record.operation?.resource?.type, record.operation?.resource?.id, record.requestId, record.correlationId, record.taskId,
    record.task, record.operationId, record.delegation?.grant ?? record.operation?.appointment, auditSummaryOf(record),
  ].map(csvField).join(","));
  return [CSV_COLUMNS.join(","), ...rows].join("\r\n") + "\r\n";
}

export function workCapabilities(options: { tasks?: Tasks; audit?: AuditRepository; events?: Events; memberships?: Memberships; adminPrivileges?: AdminPrivilegeService }): Capability[] {
  const { tasks, audit, events, memberships, adminPrivileges } = options;
  /** Returns undefined for unfiltered org-wide admins, or the set of allowed actor ids for a department filter or scoped admin. */
  const auditScope = async (context: ExecutionContext, departmentId?: string): Promise<Set<string> | undefined> => {
    const orgWide = isUnrestrictedOrgAdmin(context)
      || Boolean(await adminPrivileges?.isUnrestrictedAdmin(context))
      || (await adminPrivileges?.scopeForPrivileges(context, ["audit.read", "reports.read"]))?.mode === "organization"
      || (!adminPrivileges && (administers(context.role) || context.scopes.includes("admin")));
    if (orgWide) {
      if (!departmentId) return undefined;
      if (!adminPrivileges) return undefined;
      const deptMembers = await adminPrivileges.departmentMemberIds(context.workspace, departmentId);
      if (deptMembers === undefined) {
        throw new WorkspaceError("not_found", `Department "${departmentId}" does not exist in this organization.`);
      }
      return new Set(deptMembers);
    }
    const byPrivilege = await adminPrivileges?.scopedMemberIdsForPrivilege(
      context.workspace, context.actor.id, ["audit.read", "reports.read"], departmentId,
    );
    const scoped = byPrivilege ?? await memberships?.scopedMemberIds?.(context.workspace, context.actor.id, "reports.read");
    if (!scoped) throw new WorkspaceError("forbidden", "Only the organization's administrators or department administrators with audit.read or reports.read see audit logs.");
    return new Set([...scoped, context.actor.id]);
  };
  const capability = <Input,>(definition: CapabilityDefinition, run: (input: Input, context: ExecutionContext) => unknown): Capability => ({ definition, run: run as Capability["run"] });
  const theirs = async (context: ExecutionContext, id: string) => {
    administering(context);
    const task = await tasks!.get(id);
    if (!task || task.workspace !== context.workspace) throw new WorkspaceError("not_found", "There is no such task in this organization.");
    return task;
  };
  const found: Capability[] = [];
  if (audit) found.push(capability<AuditQuery & { before?: string; limit?: number }>({
    ...query, id: "admin.audit.list", acts: [{ act: "read", resource: "admin.audit" }],
    description: "The organization's audit log, newest first: every command run and every call refused, with who, through what, as part of which request and chain, and how it ended. Each names its task, its operation and, for an app's call, the grant and its items: the ids a person's activity shows (identity.activity.list), so that two tasks, one act retried and one act shown twice are told apart. Filter by a period, a person, a file, a kind of action, a capability, an outcome, a task, an operation, a grant or an agent; `before` is the last record of the page before.",
    input: { type: "object", additionalProperties: false, properties: { ...auditQuery, before: { type: "string" }, limit } },
    output: { type: "array", items: auditSchema },
  }, async (input, context) => {
    const { departmentId, ...queryFilter } = input;
    const allowedActors = await auditScope(context, departmentId);
    if (allowedActors && queryFilter.actor && !allowedActors.has(queryFilter.actor)) return [];
    const want = queryFilter.limit ?? 100;
    if (!allowedActors) return audit.list({ workspace: context.workspace, ...queryFilter, limit: want });
    const records: AuditRecord[] = [];
    let before = queryFilter.before;
    let scanned = 0;
    while (records.length < want && scanned < SCOPED_AUDIT_SCAN_LIMIT) {
      const page = await audit.list({ workspace: context.workspace, ...queryFilter, ...(before ? { before } : {}), limit: 200 });
      scanned += page.length;
      for (const entry of page) {
        if (allowedActors.has(entry.actor.id)) {
          records.push(entry);
          if (records.length >= want) break;
        }
      }
      if (page.length < 200) break;
      before = page[page.length - 1].id;
    }
    return records;
  }), capability<AuditQuery & { format: "csv" | "json"; limit?: number }>({
    ...query, id: "admin.audit.export", acts: [{ act: "export", resource: "admin.audit" }], audited: true,
    description: "The organization's audit log as a file to keep: the records a period, a person, a file and a kind of action pick, newest first, as CSV or JSON, with the file's name and media type. At most `limit` records (10,000 unless fewer are asked for); `truncated` says when there were more. For the organization's administrators (ENT-015).",
    input: {
      type: "object", required: ["format"], additionalProperties: false,
      properties: { ...auditQuery, format: { enum: ["csv", "json"], description: "csv for a spreadsheet, json for a program." }, limit: { type: "integer", minimum: 1, maximum: EXPORT_MOST } },
      examples: [{ format: "csv", from: 1767225600000, to: 1769904000000, kind: "drive." }],
    },
    output: {
      type: "object", required: ["name", "mediaType", "content", "count", "truncated"],
      properties: {
        name: { type: "string", description: "A file name for the export, with the organization's records' period." },
        mediaType: { type: "string", description: "text/csv or application/json." },
        content: { type: "string", description: "The export itself: CSV with a header row, or a JSON array of audit records." },
        count: { type: "integer", description: "How many records it holds." },
        truncated: { type: "boolean", description: "Whether more records matched than it holds." },
      },
    },
  }, async ({ format, limit: most = EXPORT_MOST, departmentId, ...filter }, context) => {
    const allowedActors = await auditScope(context, departmentId);
    const records: AuditRecord[] = [];
    let before: string | undefined;
    let truncated = false;
    let scanned = 0;
    if (!allowedActors || !filter.actor || allowedActors.has(filter.actor)) {
      // Page by page, so that a large export never asks the database for everything at once.
      while (records.length <= most) {
        if (allowedActors && scanned >= SCOPED_AUDIT_SCAN_LIMIT) { truncated = true; break; }
        const page = await audit.list({ workspace: context.workspace, ...filter, ...(before ? { before } : {}), limit: 500 });
        scanned += page.length;
        for (const entry of page) {
          if (!allowedActors || allowedActors.has(entry.actor.id)) records.push(entry);
        }
        if (page.length < 500) break;
        before = page[page.length - 1].id;
      }
    }
    if (records.length > most) { records.length = most; truncated = true; }
    const day = (time: number) => new Date(time).toISOString().slice(0, 10);
    const span = records.length ? `${day(records[records.length - 1].at)}-${day(records[0].at)}` : "empty";
    return format === "json"
      ? { name: `audit-${span}.json`, mediaType: "application/json", content: JSON.stringify(records), count: records.length, truncated }
      : { name: `audit-${span}.csv`, mediaType: "text/csv", content: auditCsv(records), count: records.length, truncated };
  }));
  if (events) found.push(capability<{ type?: string; before?: string; limit?: number }>({
    ...query, id: "admin.event.list", acts: [{ act: "read", resource: "workspace.event" }],
    description: "The organization's events, newest first, as their subscribers receive them: what happened, to what, caused by whom, in which chain of work.",
    input: { type: "object", additionalProperties: false, properties: { type: { type: "string" }, before: { type: "string" }, limit } },
    output: { type: "array", items: eventSchema },
  }, async (input, context) => {
    administering(context);
    return events.list({ workspace: context.workspace, ...input, limit: input.limit ?? 100, reader: context.actor });
  }));
  if (tasks) found.push(
    capability<{ queue?: string; states?: TaskState[]; before?: number; limit?: number }>({
      ...query, id: "admin.task.list", acts: [{ act: "read", resource: "workspace.task" }],
      description: "The organization's tasks, newest first, whoever asked for them: event deliveries, flow runs and the rest, each with where it stands.",
      input: { type: "object", additionalProperties: false, properties: { queue: { type: "string" }, states: { type: "array", items: { enum: [...taskStates] } }, before: { type: "number" }, limit } },
      output: { type: "array", items: taskSchema },
    }, async (input, context) => {
      administering(context);
      return tasks.list({ workspace: context.workspace, ...input, limit: input.limit ?? 100 });
    }),
    capability<{ id: string }>({
      ...command, id: "admin.task.cancel", acts: [{ act: "cancel", resource: "workspace.task" }],
      description: "Stops one of the organization's tasks: at once while it waits, as soon as it can while it runs.",
      input: { type: "object", required: ["id"], additionalProperties: false, properties: { id: { type: "string" } } }, output: taskSchema,
    }, async ({ id }, context) => { await theirs(context, id); return (await tasks.cancel(id))!; }),
    capability<{ id: string }>({
      ...command, id: "admin.task.retry", acts: [{ act: "resume", resource: "workspace.task" }],
      description: "Puts a failed or cancelled task of the organization back in its queue, with its attempts counted afresh: an event's delivery is handed on again.",
      input: { type: "object", required: ["id"], additionalProperties: false, properties: { id: { type: "string" } } }, output: taskSchema,
    }, async ({ id }, context) => {
      const task = await theirs(context, id);
      if (task.state !== "failed" && task.state !== "cancelled") throw new WorkspaceError("conflict", "Only a task that failed or was cancelled is tried again.");
      return (await tasks.retry(id))!;
    }),
    capability<Record<string, never>>({
      ...query, id: "admin.queue.list", acts: [{ act: "read", resource: "workspace.queue" }],
      description: "The deployment's queues: each with its limits, how many tasks it has in each state, how many run in this process, and whether it rests because the service behind it is out of reach. For the deployment's administrators.",
      input: { type: "object", additionalProperties: false, properties: {} },
      output: { type: "array", items: { type: "object", required: ["queue", "counts", "runningHere"], properties: { queue: { type: "object" }, counts: { type: "object" }, runningHere: { type: "integer" }, restingUntil: { type: "number" } } } },
    }, async (_input, context) => {
      if (!context.scopes.includes("admin")) throw new WorkspaceError("forbidden", "Only the deployment's administrators see its queues.");
      return tasks.stats();
    }),
  );
  return found;
}
