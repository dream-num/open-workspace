import { PersonChip } from "@open-workspace/client-core/people/PersonCard";
import { activityCalendar, displayDate } from "@open-workspace/client-core/model";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useSession } from "@open-workspace/client-core/account";
import { callCapability as capability } from "@open-workspace/client-core/capabilities";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { ChevronDown } from "@open-workspace/client-core/ui/icons";
import { Dialog } from "@open-workspace/client-core/home/dialogs";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import {
  auditFamilies,
  mailDeliveryStatuses,
  takeoutAuditStages,
  takeoutScopes,
  type AuditFamily,
  type AuditGroupChangeOperation,
  type AuditMailOperation,
  type AuditProfileChangeOperation,
  type AuditRuleExecutionOperation,
  type AuditSearchOperation,
  type AuditTakeoutOperation,
} from "@open-workspace/core/audit-families";
import { finished, type TaskView } from "@open-workspace/core/task";

/*
 * Reporting (W7, W14): the organization's audit log, and its tasks with the deployment's queues. They take the
 * places the console kept for them (console.tsx) and call Admin's capabilities (modules/admin/server/work.ts).
 */

interface AuditRecord {
  id: string; at: number; actor: { id: string; name: string; kind: string; agent?: { id: string; name: string } }; channel: string; capability: string; outcome: string; requestId: string; correlationId?: string; taskId?: string;
  /** The task and the operation the record belongs to: the ids the person's own activity shows (AGP-044). */
  task?: string; operationId?: string;
  /** The app the person acted through, with the grant it acted under. */
  delegation?: { client: string; name: string; grant?: string };
  /** Explicit person vs. agent attribution (BP66). */
  actedBy?: "person" | "agent";
  agentKind?: string;
  onBehalfOfUserId?: string;
  externalService?: string;
  /** The file or other resource the record is about, and structured family attribution when available. */
  operation?: {
    resource?: { type: string; id: string };
    appointment?: string;
    undoes?: string;
    actedBy?: "person" | "agent";
    agentKind?: string;
    onBehalfOfUserId?: string;
    externalService?: string;
    mail?: AuditMailOperation;
    groupChange?: AuditGroupChangeOperation;
    search?: AuditSearchOperation;
    profileChange?: AuditProfileChangeOperation;
    ruleExecution?: AuditRuleExecutionOperation;
    takeout?: AuditTakeoutOperation;
  };
}
interface QueueStats { queue: { name: string; concurrency: number; maxWaiting: number; organizationShare: number }; counts: Record<string, number>; runningHere: number; restingUntil?: number }

function useWhen() {
  const locale = useLocale();
  return (time: number) => displayDate(time, locale, { dateStyle: "medium", timeStyle: "medium" });
}

/**
 * The kinds of action the audit is filtered by: the start of the capabilities' ids each covers (ENT-015). They are
 * written from the module's name because they are capability ids, which the page's check of messages would otherwise
 * take for message ids, as it does not for a capability named to `capability(...)`.
 */
const cap = (module: string, rest = "") => `${module}.${rest}`;
const KINDS = [
  [cap("drive"), "admin.audit.kind.files"],
  [cap("drive", "file.download"), "admin.audit.kind.downloads"],
  [cap("drive", "access."), "admin.audit.kind.sharing"],
  [cap("drive", "admin."), "admin.audit.kind.administration"],
  [cap("office"), "admin.audit.kind.office"],
  [cap("media"), "admin.audit.kind.images"],
  [cap("chat"), "admin.audit.kind.chat"],
  [cap("chat", "agent."), "admin.audit.kind.spaceAgents"],
  [cap("meet"), "admin.audit.kind.meet"],
  [cap("meet", "agent."), "admin.audit.kind.meetingAgents"],
  [cap("calendar"), "admin.audit.kind.calendar"],
  [cap("contacts"), "admin.audit.kind.contacts"],
  [cap("mail"), "admin.audit.kind.mail"],
  [cap("knowledge"), "admin.audit.kind.search"],
  [cap("sites"), "admin.audit.kind.sites"],
  [cap("automation"), "admin.audit.kind.automation"],
  [cap("copilot"), "admin.audit.kind.copilot"],
  [cap("identity"), "admin.audit.kind.signIn"],
  [cap("identity", "saml."), "admin.audit.kind.samlSignIn"],
  [cap("identity", "delegation."), "admin.audit.kind.appointments"],
  [cap("identity", "activity."), "admin.audit.kind.agentUndo"],
  [cap("organization"), "admin.audit.kind.organization"],
  [cap("organization", "group."), "admin.audit.kind.groups"],
  [cap("admin"), "admin.audit.kind.adminConsole"],
  [cap("admin", "export."), "admin.audit.kind.dataExport"],
  [cap("admin", "retention."), "admin.audit.kind.retention"],
  [cap("admin", "alert."), "admin.audit.kind.securityAlerts"],
] as const;

const FAMILY_TABS: readonly [AuditFamily | "", string][] = [
  ["", "admin.audit.family.all"],
  ["email", "admin.audit.family.email"],
  ["groups", "admin.audit.family.groups"],
  ["search", "admin.audit.family.search"],
  ["profile", "admin.audit.family.profile"],
  ["rules", "admin.audit.family.rules"],
  ["takeout", "admin.audit.family.takeout"],
];

const DELIVERY_STATUS_OPTIONS: readonly [typeof mailDeliveryStatuses[number], string][] = [
  ["queued", "admin.audit.deliveryStatus.queued"],
  ["sent", "admin.audit.deliveryStatus.sent"],
  ["delivered", "admin.audit.deliveryStatus.delivered"],
  ["retrying", "admin.audit.deliveryStatus.retrying"],
  ["bounced", "admin.audit.deliveryStatus.bounced"],
  ["rejected", "admin.audit.deliveryStatus.rejected"],
  ["quarantined", "admin.audit.deliveryStatus.quarantined"],
  ["spam", "admin.audit.deliveryStatus.spam"],
  ["blocked", "admin.audit.deliveryStatus.blocked"],
  ["received", "admin.audit.deliveryStatus.received"],
  ["imported", "admin.audit.deliveryStatus.imported"],
];

const TAKEOUT_STAGE_OPTIONS: readonly [typeof takeoutAuditStages[number], string][] = [
  ["requested", "admin.audit.takeoutStage.requested"],
  ["started", "admin.audit.takeoutStage.started"],
  ["completed", "admin.audit.takeoutStage.completed"],
  ["downloaded", "admin.audit.takeoutStage.downloaded"],
  ["failed", "admin.audit.takeoutStage.failed"],
  ["expired", "admin.audit.takeoutStage.expired"],
  ["cancelled", "admin.audit.takeoutStage.cancelled"],
  ["deleted", "admin.audit.takeoutStage.deleted"],
];

const TAKEOUT_SCOPE_OPTIONS: readonly [typeof takeoutScopes[number], string][] = [
  ["organization", "admin.audit.takeoutScope.organization"],
  ["personal", "admin.audit.takeoutScope.personal"],
];

const GROUP_CHANGE_OPTIONS: readonly [string, string][] = [
  ["create", "admin.audit.changeKind.create"],
  ["update", "admin.audit.changeKind.update"],
  ["delete", "admin.audit.changeKind.delete"],
  ["member_add", "admin.audit.changeKind.member_add"],
  ["member_remove", "admin.audit.changeKind.member_remove"],
  ["role_change", "admin.audit.changeKind.role_change"],
  ["nesting_add", "admin.audit.changeKind.nesting_add"],
  ["nesting_remove", "admin.audit.changeKind.nesting_remove"],
  ["join_request", "admin.audit.changeKind.join_request"],
  ["join_decision", "admin.audit.changeKind.join_decision"],
  ["moderation", "admin.audit.changeKind.moderation"],
  ["settings_change", "admin.audit.changeKind.settings_change"],
  ["department_sync", "admin.audit.changeKind.department_sync"],
];

const PROFILE_CHANGE_OPTIONS: readonly [string, string][] = [
  ["profile_fields", "admin.audit.changeKind.profile_fields"],
  ["departments", "admin.audit.changeKind.departments"],
  ["manager", "admin.audit.changeKind.manager"],
  ["directory_visibility", "admin.audit.changeKind.directory_visibility"],
  ["scim_sync", "admin.audit.changeKind.scim_sync"],
  ["csv_import", "admin.audit.changeKind.csv_import"],
  ["member_role", "admin.audit.changeKind.member_role"],
  ["department_structure", "admin.audit.changeKind.department_structure"],
  ["directory_export", "admin.audit.changeKind.directory_export"],
];

const SEARCH_SCOPE_OPTIONS: readonly [string, string][] = [
  ["all", "admin.audit.searchScope.all"],
  ["drive", "admin.audit.searchScope.drive"],
  ["mail", "admin.audit.searchScope.mail"],
  ["chat", "admin.audit.searchScope.chat"],
  ["calendar", "admin.audit.searchScope.calendar"],
  ["contacts", "admin.audit.searchScope.contacts"],
  ["todos", "admin.audit.searchScope.todos"],
  ["sites", "admin.audit.searchScope.sites"],
  ["meet", "admin.audit.searchScope.meet"],
  ["notebook", "admin.audit.searchScope.notebook"],
  ["entity", "admin.audit.searchScope.entity"],
];

const AGENT_KINDS = ["secretary", "workspace_agent", "delegated_app", "automation", "service_account"] as const;

function parseActedBy(value: string | null): "" | "person" | "agent" {
  return value === "person" || value === "agent" ? value : "";
}

function auditAttributionOf(record: AuditRecord): {
  actedBy: "person" | "agent" | "system";
  agentKind?: string;
  onBehalfOfUserId?: string;
  externalService?: string;
} {
  const explicit = record.actedBy ?? record.operation?.actedBy;
  const agentKind = record.agentKind ?? record.operation?.agentKind;
  const onBehalfOfUserId = record.onBehalfOfUserId ?? record.operation?.onBehalfOfUserId;
  const externalService = record.externalService ?? record.operation?.externalService;
  const inferredAgent = Boolean(record.delegation || record.actor.agent || record.actor.kind === "agent" || record.actor.kind === "service");
  const actedBy: "person" | "agent" | "system" = explicit === "agent" || inferredAgent
    ? "agent"
    : record.actor.kind === "system"
      ? "system"
      : "person";
  return { actedBy, agentKind, onBehalfOfUserId, externalService };
}

function parseFamily(value: string | null): AuditFamily | "" {
  return value && (auditFamilies as readonly string[]).includes(value) ? (value as AuditFamily) : "";
}

function recordMetaSummary(record: AuditRecord): string | undefined {
  const op = record.operation;
  if (!op) return undefined;
  if (op.mail) {
    return [op.mail.sender, op.mail.deliveryStatus, op.mail.messageId].filter(Boolean).join(" · ") || undefined;
  }
  if (op.groupChange) {
    return [op.groupChange.action, op.groupChange.groupName ?? op.groupChange.groupId, op.groupChange.role].filter(Boolean).join(" · ") || undefined;
  }
  if (op.search) {
    return [op.search.scope.join(", "), `${op.search.resultCount}`, op.search.queryPreview].filter(Boolean).join(" · ") || undefined;
  }
  if (op.profileChange) {
    return [op.profileChange.changeKind, op.profileChange.targetUserId ?? op.profileChange.departmentId, op.profileChange.source].filter(Boolean).join(" · ") || undefined;
  }
  if (op.ruleExecution) {
    return [op.ruleExecution.engine, op.ruleExecution.ruleId, op.ruleExecution.action, op.ruleExecution.outcome].filter(Boolean).join(" · ") || undefined;
  }
  if (op.takeout) {
    return [op.takeout.scope, op.takeout.stage, op.takeout.apps.join(", ")].filter(Boolean).join(" · ") || undefined;
  }
  return undefined;
}

function parseAuditRoute(route?: string): URLSearchParams {
  if (!route) return new URLSearchParams();
  const idx = route.indexOf("?");
  return new URLSearchParams(idx >= 0 ? route.slice(idx + 1) : route);
}

/** A day of the date field as the start of that day where the administrator is, in milliseconds. */

/** Offers a text as a file to keep, as a download from the page. */
function keep(name: string, mediaType: string, content: string) {
  const address = URL.createObjectURL(new Blob([content], { type: mediaType }));
  const link = Object.assign(document.createElement("a"), { href: address, download: name });
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(address), 1000);
}

/**
 * Reporting › Audit and investigation: who did what, through what, and how it ended. It answers for a period and a
 * person or a file, by a kind of action, and exports what it shows as CSV or JSON (ENT-015).
 */
export function Audit({ route }: { route?: string } = {}) {
  const t = useT();
  const when = useWhen();
  const initial = useMemo(() => parseAuditRoute(route), [route]);
  const [records, setRecords] = useState<AuditRecord[]>();
  const [more, setMore] = useState(false);
  const [failure, setFailure] = useState("");
  const [outcome, setOutcome] = useState(() => initial.get("outcome") ?? "");
  const [search, setSearch] = useState(() => initial.get("capability") ?? "");
  const [queryText, setQueryText] = useState(() => initial.get("query") ?? "");
  const [kind, setKind] = useState(() => initial.get("kind") ?? "");
  const [actedBy, setActedBy] = useState<"" | "person" | "agent">(() => parseActedBy(initial.get("actedBy")));
  const [person, setPerson] = useState(() => initial.get("actor") ?? "");
  const [file, setFile] = useState(() => initial.get("resource") ?? "");
  // The ids a person's activity shows for a task, an act and a grant: asked by one, the audit tells two tasks, one
  // act retried and one act shown twice apart (AGP-044).
  const [task, setTask] = useState(() => initial.get("task") ?? "");
  const [operation, setOperation] = useState(() => initial.get("operation") ?? "");
  const [grant, setGrant] = useState(() => initial.get("grant") ?? "");
  const [from, setFrom] = useState(() => initial.get("from") ?? "");
  const [to, setTo] = useState(() => initial.get("to") ?? "");
  const [family, setFamily] = useState<AuditFamily | "">(() => parseFamily(initial.get("family")));
  const [sender, setSender] = useState(() => initial.get("sender") ?? "");
  const [recipient, setRecipient] = useState(() => initial.get("recipient") ?? "");
  const [messageId, setMessageId] = useState(() => initial.get("messageId") ?? "");
  const [deliveryStatus, setDeliveryStatus] = useState(() => initial.get("deliveryStatus") ?? "");
  const [ruleId, setRuleId] = useState(() => initial.get("ruleId") ?? "");
  const [exportStage, setExportStage] = useState(() => initial.get("exportStage") ?? "");
  const [exportScope, setExportScope] = useState(() => initial.get("exportScope") ?? "");
  const [searchScope, setSearchScope] = useState(() => initial.get("searchScope") ?? "");
  const [changeKind, setChangeKind] = useState(() => initial.get("changeKind") ?? "");
  const [exporting, setExporting] = useState(false);
  const [inspecting, setInspecting] = useState<AuditRecord>();
  const closeDetails = useRef<HTMLButtonElement>(null);
  const [advanced, setAdvanced] = useState(false);
  const advancedCount = [outcome, search, kind, actedBy, person, file, task, operation, grant].filter((value) => value.trim()).length;
  const clearAdvanced = () => {
    setOutcome("");
    setSearch("");
    setKind("");
    setActedBy("");
    setPerson("");
    setFile("");
    setTask("");
    setOperation("");
    setGrant("");
  };
  useEffect(() => {
    if (!route) return;
    const params = parseAuditRoute(route);
    setAdvanced(["outcome", "capability", "kind", "actedBy", "actor", "resource", "task", "operation", "grant"].some((key) => params.get(key)));
    setOutcome(params.get("outcome") ?? "");
    setSearch(params.get("capability") ?? "");
    setQueryText(params.get("query") ?? "");
    setKind(params.get("kind") ?? "");
    setActedBy(parseActedBy(params.get("actedBy")));
    setPerson(params.get("actor") ?? "");
    setFile(params.get("resource") ?? "");
    setTask(params.get("task") ?? "");
    setOperation(params.get("operation") ?? "");
    setGrant(params.get("grant") ?? "");
    setFrom(params.get("from") ?? "");
    setTo(params.get("to") ?? "");
    setFamily(parseFamily(params.get("family")));
    setSender(params.get("sender") ?? "");
    setRecipient(params.get("recipient") ?? "");
    setMessageId(params.get("messageId") ?? "");
    setDeliveryStatus(params.get("deliveryStatus") ?? "");
    setRuleId(params.get("ruleId") ?? "");
    setExportStage(params.get("exportStage") ?? "");
    setExportScope(params.get("exportScope") ?? "");
    setSearchScope(params.get("searchScope") ?? "");
    setChangeKind(params.get("changeKind") ?? "");
  }, [route]);
  const selectFamily = (next: AuditFamily | "") => {
    setFamily(next);
    if (next !== "email") { setSender(""); setRecipient(""); setMessageId(""); setDeliveryStatus(""); }
    if (next !== "rules") setRuleId("");
    if (next !== "takeout") { setExportStage(""); setExportScope(""); }
    if (next !== "search") setSearchScope("");
    if (next !== "groups" && next !== "profile") setChangeKind("");
    if (next) setKind("");
  };
  const page = 100;
  const filter = useMemo(() => {
    const calendar = activityCalendar();
    const start = calendar.bounds(from)?.start;
    // The last day chosen is included: the period ends where the next day starts.
    const end = calendar.bounds(to)?.end;
    return {
      ...(outcome ? { outcome } : {}), ...(search.trim() ? { capability: search.trim() } : {}),
      ...(queryText.trim() ? { query: queryText.trim() } : {}), ...(kind ? { kind } : {}),
      ...(actedBy ? { actedBy } : {}),
      ...(person.trim() ? { actor: person.trim() } : {}), ...(file.trim() ? { resource: file.trim() } : {}),
      ...(task.trim() ? { task: task.trim() } : {}), ...(operation.trim() ? { operation: operation.trim() } : {}), ...(grant.trim() ? { grant: grant.trim() } : {}),
      ...(family ? { family } : {}),
      ...(sender.trim() ? { sender: sender.trim() } : {}),
      ...(recipient.trim() ? { recipient: recipient.trim() } : {}),
      ...(messageId.trim() ? { messageId: messageId.trim() } : {}),
      ...(deliveryStatus ? { deliveryStatus } : {}),
      ...(ruleId.trim() ? { ruleId: ruleId.trim() } : {}),
      ...(exportStage ? { exportStage } : {}),
      ...(exportScope ? { exportScope } : {}),
      ...(searchScope ? { searchScope } : {}),
      ...(changeKind ? { changeKind } : {}),
      ...(start !== undefined ? { from: start } : {}), ...(end !== undefined ? { to: end } : {}),
    };
  }, [outcome, search, queryText, kind, actedBy, person, file, task, operation, grant, family, sender, recipient, messageId, deliveryStatus, ruleId, exportStage, exportScope, searchScope, changeKind, from, to]);
  const load = useCallback((before?: string) => {
    capability<AuditRecord[]>("admin.audit.list", { ...filter, ...(before ? { before } : {}), limit: page })
      .then((found) => { setRecords((shown) => before ? [...(shown ?? []), ...found] : found); setMore(found.length === page); setFailure(""); })
      .catch((error: unknown) => setFailure(errorText(error)));
  }, [filter]);
  useEffect(() => load(), [load]);
  const download = (format: "csv" | "json") => {
    setExporting(true);
    capability<{ name: string; mediaType: string; content: string }>("admin.audit.export", { ...filter, format })
      .then((made) => keep(made.name, made.mediaType, made.content))
      .catch((error: unknown) => setFailure(errorText(error)))
      .finally(() => setExporting(false));
  };
  return <>
    <h1>{t("admin.audit.title")}</h1>
    <p className="ad-lead">{t("admin.audit.lead")}</p>
    <div className="ad-audit-tools">
      <div className="ad-family-tabs" role="tablist" aria-label={t("admin.audit.families")}>
        {FAMILY_TABS.map(([id, label]) => (
          <button
            key={id || "all"}
            type="button"
            role="tab"
            aria-selected={family === id}
            className={`ad-family-tab${family === id ? " active" : ""}`}
            onClick={() => selectFamily(id)}
          >
            {t(label)}
          </button>
        ))}
      </div>
      <div className="ad-audit-export">
        <button type="button" className="ad-button" disabled={exporting} onClick={() => download("csv")}>{t("admin.audit.exportCsv")}</button>
        <button type="button" className="ad-button" disabled={exporting} onClick={() => download("json")}>{t("admin.audit.exportJson")}</button>
      </div>
    </div>
    <form className="ad-filters ad-audit-filters" onSubmit={(event) => { event.preventDefault(); load(); }}>
      <label className="ad-field">{t("admin.audit.from")}<input className="ad-input" aria-label={t("admin.audit.from")} type="date" value={from} max={to || undefined} onChange={(event) => setFrom(event.target.value)}/></label>
      <label className="ad-field">{t("admin.audit.to")}<input className="ad-input" aria-label={t("admin.audit.to")} type="date" value={to} min={from || undefined} onChange={(event) => setTo(event.target.value)}/></label>
      <label className="ad-field">{t("admin.audit.search")}<input className="ad-input" aria-label={t("admin.audit.search")} placeholder={t("admin.audit.searchHint")} value={queryText} onChange={(event) => setQueryText(event.target.value)}/></label>
      <button type="button" className="ad-button ad-audit-toggle" aria-expanded={advanced} onClick={() => setAdvanced(!advanced)}>
        {advancedCount ? t("admin.audit.activeFilters", { count: advancedCount }) : t("admin.audit.moreFilters")}
        <ChevronDown size={16}/>
      </button>
      {family === "email" && <>
        <label className="ad-field">{t("admin.audit.mail.sender")}<input className="ad-input" aria-label={t("admin.audit.mail.sender")} placeholder={t("admin.audit.mail.senderHint")} value={sender} onChange={(event) => setSender(event.target.value)}/></label>
        <label className="ad-field">{t("admin.audit.mail.recipient")}<input className="ad-input" aria-label={t("admin.audit.mail.recipient")} placeholder={t("admin.audit.mail.recipientHint")} value={recipient} onChange={(event) => setRecipient(event.target.value)}/></label>
        <label className="ad-field">{t("admin.audit.mail.messageId")}<input className="ad-input" aria-label={t("admin.audit.mail.messageId")} placeholder={t("admin.audit.mail.messageIdHint")} value={messageId} onChange={(event) => setMessageId(event.target.value)}/></label>
        <label className="ad-field">{t("admin.audit.mail.deliveryStatus")}<SelectControl className="ad-input" aria-label={t("admin.audit.mail.deliveryStatus")} value={deliveryStatus} onChange={(event) => setDeliveryStatus(event.target.value)}>
          <option value="">{t("admin.audit.anyStatus")}</option>
          {DELIVERY_STATUS_OPTIONS.map(([code, label]) => <option key={code} value={code}>{t(label)}</option>)}
        </SelectControl></label>
      </>}
      {family === "groups" && (
        <label className="ad-field">{t("admin.audit.changeKind")}<SelectControl className="ad-input" aria-label={t("admin.audit.changeKind")} value={changeKind} onChange={(event) => setChangeKind(event.target.value)}>
          <option value="">{t("admin.audit.anyChangeKind")}</option>
          {GROUP_CHANGE_OPTIONS.map(([code, label]) => <option key={code} value={code}>{t(label)}</option>)}
        </SelectControl></label>
      )}
      {family === "search" && (
        <label className="ad-field">{t("admin.audit.searchScope")}<SelectControl className="ad-input" aria-label={t("admin.audit.searchScope")} value={searchScope} onChange={(event) => setSearchScope(event.target.value)}>
          <option value="">{t("admin.audit.anyScope")}</option>
          {SEARCH_SCOPE_OPTIONS.map(([code, label]) => <option key={code} value={code}>{t(label)}</option>)}
        </SelectControl></label>
      )}
      {family === "profile" && (
        <label className="ad-field">{t("admin.audit.changeKind")}<SelectControl className="ad-input" aria-label={t("admin.audit.changeKind")} value={changeKind} onChange={(event) => setChangeKind(event.target.value)}>
          <option value="">{t("admin.audit.anyChangeKind")}</option>
          {PROFILE_CHANGE_OPTIONS.map(([code, label]) => <option key={code} value={code}>{t(label)}</option>)}
        </SelectControl></label>
      )}
      {family === "rules" && (
        <label className="ad-field">{t("admin.audit.ruleId")}<input className="ad-input" aria-label={t("admin.audit.ruleId")} placeholder={t("admin.audit.ruleIdHint")} value={ruleId} onChange={(event) => setRuleId(event.target.value)}/></label>
      )}
      {family === "takeout" && <>
        <label className="ad-field">{t("admin.audit.takeoutStage")}<SelectControl className="ad-input" aria-label={t("admin.audit.takeoutStage")} value={exportStage} onChange={(event) => setExportStage(event.target.value)}>
          <option value="">{t("admin.audit.anyStage")}</option>
          {TAKEOUT_STAGE_OPTIONS.map(([code, label]) => <option key={code} value={code}>{t(label)}</option>)}
        </SelectControl></label>
        <label className="ad-field">{t("admin.audit.takeoutScope")}<SelectControl className="ad-input" aria-label={t("admin.audit.takeoutScope")} value={exportScope} onChange={(event) => setExportScope(event.target.value)}>
          <option value="">{t("admin.audit.anyScope")}</option>
          {TAKEOUT_SCOPE_OPTIONS.map(([code, label]) => <option key={code} value={code}>{t(label)}</option>)}
        </SelectControl></label>
      </>}
      {advanced && <div className="ad-audit-advanced">
        <label className="ad-field">{t("admin.audit.actedBy")}<SelectControl className="ad-input" aria-label={t("admin.audit.actedBy")} value={actedBy} onChange={(event) => setActedBy(parseActedBy(event.target.value))}>
          <option value="">{t("admin.audit.actedBy.all")}</option>
          <option value="person">{t("admin.audit.actedBy.person")}</option>
          <option value="agent">{t("admin.audit.actedBy.agent")}</option>
        </SelectControl></label>
        <label className="ad-field">{t("admin.audit.person")}<input className="ad-input" aria-label={t("admin.audit.person")} placeholder={t("admin.audit.personHint")} value={person} onChange={(event) => setPerson(event.target.value)}/></label>
        <label className="ad-field">{t("admin.audit.file")}<input className="ad-input" aria-label={t("admin.audit.file")} placeholder={t("admin.audit.fileHint")} value={file} onChange={(event) => setFile(event.target.value)}/></label>
        <label className="ad-field">{t("admin.audit.task")}<input className="ad-input" aria-label={t("admin.audit.task")} placeholder={t("admin.audit.taskHint")} value={task} onChange={(event) => setTask(event.target.value)}/></label>
        <label className="ad-field">{t("admin.audit.operation")}<input className="ad-input" aria-label={t("admin.audit.operation")} placeholder={t("admin.audit.operationHint")} value={operation} onChange={(event) => setOperation(event.target.value)}/></label>
        <label className="ad-field">{t("admin.audit.grant")}<input className="ad-input" aria-label={t("admin.audit.grant")} placeholder={t("admin.audit.grantHint")} value={grant} onChange={(event) => setGrant(event.target.value)}/></label>
        <label className="ad-field">{t("admin.audit.kind")}<SelectControl className="ad-input" aria-label={t("admin.audit.kind")} value={kind} onChange={(event) => setKind(event.target.value)}>
          <option value="">{t("admin.audit.anyKind")}</option>
          {KINDS.map(([prefix, label]) => <option key={prefix} value={prefix}>{t(label)}</option>)}
        </SelectControl></label>
        <label className="ad-field">{t("admin.audit.capability")}<input className="ad-input" aria-label={t("admin.audit.capability")} placeholder={t("admin.audit.capabilityHint")} value={search} onChange={(event) => setSearch(event.target.value)}/></label>
        <label className="ad-field">{t("admin.audit.outcome")}<SelectControl className="ad-input" aria-label={t("admin.audit.outcome")} value={outcome} onChange={(event) => setOutcome(event.target.value)}>
          <option value="">{t("admin.audit.anyOutcome")}</option>
          {["done", "forbidden", "invalid_input", "not_found", "conflict", "unavailable", "internal"].map((code) => <option key={code} value={code}>{t(`admin.outcome.${code}`)}</option>)}
        </SelectControl></label>
        <button type="button" className="ad-text-button" disabled={!advancedCount} onClick={clearAdvanced}>{t("admin.audit.clearAdvanced")}</button>
      </div>}
    </form>
    <p className="ad-hint">{t("admin.audit.copiesLeft")}</p>
    {failure && <p className="ad-error" role="alert">{failure}</p>}
    {!records && !failure && <LoadingBar label={t("admin.loading")}/>}
    {records && (records.length === 0 ? <p className="ad-message">{t("admin.audit.none")}</p> : <div className="ad-scroll"><table className="ad-table ad-records ad-audit-table" aria-label={t("admin.audit.title")}>
      <thead><tr><th>{t("admin.audit.when")}</th><th>{t("admin.audit.who")}</th><th>{t("admin.audit.capability")}</th><th>{t("admin.audit.about")}</th><th>{t("admin.audit.ids")}</th><th>{t("admin.audit.through")}</th><th>{t("admin.audit.outcome")}</th><th><span className="ad-hidden">{t("admin.audit.details")}</span></th></tr></thead>
      <tbody>{records.map((record) => {
        const attr = auditAttributionOf(record);
        const knownKind = attr.agentKind && (AGENT_KINDS as readonly string[]).includes(attr.agentKind) ? attr.agentKind : undefined;
        return <tr key={record.id}>
        <td className="ad-record-title ad-audit-when">{when(record.at)}</td>
        <td>
          <div className="ad-actor-cell">
            <span>{record.actor.kind === "system" ? t("admin.audit.system") : record.delegation ? t("admin.audit.byApp", { person: record.actor.name, app: record.delegation.name })
              : record.actor.agent ? t("admin.audit.byApp", { person: record.actor.name, app: record.actor.agent.name }) : record.actor.kind === "person" ? <PersonChip id={record.actor.id} name={record.actor.name}/> : record.actor.name}</span>
            <div className="ad-actor-badges">
              {attr.actedBy === "agent" ? (
                <span className="ad-actor-badge agent">
                  {record.actor.kind === "person" || attr.onBehalfOfUserId
                    ? t("admin.audit.badge.agentOnBehalfOf", { name: record.actor.name })
                    : t("admin.audit.badge.agent")}
                </span>
              ) : attr.actedBy === "person" ? (
                <span className="ad-actor-badge person">{t("admin.audit.badge.person")}</span>
              ) : (
                <span className="ad-actor-badge system">{t("admin.audit.system")}</span>
              )}
              {knownKind && <span className="ad-actor-badge kind">{t(`admin.audit.agentKind.${knownKind}`)}</span>}
              {attr.externalService && <span className="ad-service-badge">{attr.externalService}</span>}
            </div>
          </div>
        </td>
        <td><code className="ad-code" title={record.correlationId ? t("admin.audit.chain", { id: record.correlationId }) : undefined}>{record.capability}</code></td>
        <td>
          {record.operation?.resource && <button type="button" className="ad-link" onClick={() => { setFile(record.operation!.resource!.id); setAdvanced(true); }}><code className="ad-code">{record.operation.resource.id}</code></button>}
          {recordMetaSummary(record) && <div className="ad-audit-meta">{recordMetaSummary(record)}</div>}
        </td>
        <td className="ad-audit-ids">
          {record.task && <button type="button" className="ad-link" data-label={t("admin.audit.task")} aria-label={t("admin.audit.taskOf", { id: record.task })} title={t("admin.audit.taskOf", { id: record.task })} onClick={() => { setTask(record.task!); setAdvanced(true); }}><code className="ad-code">{record.task}</code></button>}
          {record.operationId && <button type="button" className="ad-link" data-label={t("admin.audit.operation")} aria-label={t("admin.audit.operationOf", { id: record.operationId })} title={t("admin.audit.operationOf", { id: record.operationId })} onClick={() => { setOperation(record.operationId!); setAdvanced(true); }}><code className="ad-code">{record.operationId}</code></button>}
          {(record.delegation?.grant ?? record.operation?.appointment) && (() => {
            const grantId = (record.delegation?.grant ?? record.operation?.appointment)!;
            return <button type="button" className="ad-link" data-label={t("admin.audit.grant")} aria-label={t("admin.audit.grantOf", { id: grantId })} title={t("admin.audit.grantOf", { id: grantId })} onClick={() => { setGrant(grantId); setAdvanced(true); }}><code className="ad-code">{grantId}</code></button>;
          })()}
        </td>
        <td className="ad-channel">{t(`admin.channel.${record.channel}`)}</td>
        <td className="ad-record-status"><span className={`ad-status${record.outcome === "done" ? "" : " refused"}`}>{t(`admin.outcome.${record.outcome}`)}</span></td>
        <td className="ad-row-actions"><button type="button" className="ad-button" onClick={() => setInspecting(record)}>{t("admin.audit.inspect")}</button></td>
      </tr>;
      })}</tbody>
    </table></div>)}
    {more && records && <button type="button" className="ad-button ad-more" onClick={() => load(records[records.length - 1].id)}>{t("admin.more")}</button>}
    {inspecting && (
      <Dialog title={inspecting.capability} focus={closeDetails} onClose={() => setInspecting(undefined)}>
        <dl className="ad-detail-list">
          <dt>{t("admin.audit.when")}</dt><dd>{when(inspecting.at)}</dd>
          <dt>{t("admin.audit.who")}</dt><dd>{inspecting.actor.kind === "person" ? <PersonChip id={inspecting.actor.id} name={inspecting.actor.name}/> : inspecting.actor.name} (<code className="ad-code">{inspecting.actor.id}</code> · {inspecting.actor.kind})</dd>
          {(() => {
            const attr = auditAttributionOf(inspecting);
            const knownKind = attr.agentKind && (AGENT_KINDS as readonly string[]).includes(attr.agentKind) ? attr.agentKind : undefined;
            return <>
              <dt>{t("admin.audit.actedBy")}</dt>
              <dd>{attr.actedBy === "agent" ? t("admin.audit.actedBy.agent") : attr.actedBy === "person" ? t("admin.audit.actedBy.person") : t("admin.audit.system")}{knownKind ? ` · ${t(`admin.audit.agentKind.${knownKind}`)}` : ""}</dd>
              {attr.onBehalfOfUserId && <><dt>{t("admin.audit.detail.onBehalfOf")}</dt><dd><PersonChip id={attr.onBehalfOfUserId}/> <code className="ad-code">{attr.onBehalfOfUserId}</code></dd></>}
              {attr.externalService && <><dt>{t("admin.audit.detail.externalService")}</dt><dd><code className="ad-code">{attr.externalService}</code></dd></>}
            </>;
          })()}
          <dt>{t("admin.audit.through")}</dt><dd>{t(`admin.channel.${inspecting.channel}`)}</dd>
          <dt>{t("admin.audit.outcome")}</dt><dd>{t(`admin.outcome.${inspecting.outcome}`)}</dd>
          <dt>{t("admin.audit.requestId")}</dt><dd><code className="ad-code">{inspecting.requestId}</code></dd>
          {inspecting.correlationId && <><dt>{t("admin.audit.correlationId")}</dt><dd><code className="ad-code">{inspecting.correlationId}</code></dd></>}
          {inspecting.operation?.resource && <><dt>{t("admin.audit.about")}</dt><dd><code className="ad-code">{inspecting.operation.resource.type}: {inspecting.operation.resource.id}</code></dd></>}
          {inspecting.delegation && <><dt>{t("admin.audit.app")}</dt><dd>{inspecting.delegation.name} (<code className="ad-code">{inspecting.delegation.client}</code>)</dd></>}
          {inspecting.operation?.mail && <>
            {inspecting.operation.mail.sender && <><dt>{t("admin.audit.mail.sender")}</dt><dd><code className="ad-code">{inspecting.operation.mail.sender}</code></dd></>}
            {inspecting.operation.mail.recipients?.length ? <><dt>{t("admin.audit.mail.recipient")}</dt><dd><code className="ad-code">{inspecting.operation.mail.recipients.join(", ")}</code></dd></> : null}
            {inspecting.operation.mail.messageId && <><dt>{t("admin.audit.mail.messageId")}</dt><dd><code className="ad-code">{inspecting.operation.mail.messageId}</code></dd></>}
            {inspecting.operation.mail.deliveryStatus && <><dt>{t("admin.audit.mail.deliveryStatus")}</dt><dd>{inspecting.operation.mail.deliveryStatus}</dd></>}
          </>}
          {inspecting.operation?.groupChange && <>
            <dt>{t("admin.audit.changeKind")}</dt><dd>{inspecting.operation.groupChange.action}{inspecting.operation.groupChange.role ? ` (${inspecting.operation.groupChange.role})` : ""}</dd>
            {inspecting.operation.groupChange.memberId && <><dt>{t("admin.audit.detail.member")}</dt><dd><code className="ad-code">{inspecting.operation.groupChange.memberId}</code></dd></>}
          </>}
          {inspecting.operation?.search && <>
            <dt>{t("admin.audit.searchScope")}</dt><dd>{inspecting.operation.search.scope.join(", ")}</dd>
            <dt>{t("admin.audit.detail.resultCount")}</dt><dd>{inspecting.operation.search.resultCount}</dd>
            {inspecting.operation.search.queryPreview && <><dt>{t("admin.audit.detail.queryPreview")}</dt><dd><code className="ad-code">{inspecting.operation.search.queryPreview}</code></dd></>}
          </>}
          {inspecting.operation?.profileChange && <>
            <dt>{t("admin.audit.changeKind")}</dt><dd>{inspecting.operation.profileChange.changeKind}{inspecting.operation.profileChange.source ? ` (${inspecting.operation.profileChange.source})` : ""}</dd>
            {inspecting.operation.profileChange.fields?.length ? <><dt>{t("admin.audit.detail.fields")}</dt><dd>{inspecting.operation.profileChange.fields.join(", ")}</dd></> : null}
          </>}
          {inspecting.operation?.ruleExecution && <>
            <dt>{t("admin.audit.ruleId")}</dt><dd><code className="ad-code">{inspecting.operation.ruleExecution.ruleId}</code>{inspecting.operation.ruleExecution.ruleName ? ` (${inspecting.operation.ruleExecution.ruleName})` : ""}</dd>
            <dt>{t("admin.audit.detail.ruleAction")}</dt><dd>{inspecting.operation.ruleExecution.trigger} → {inspecting.operation.ruleExecution.action} ({inspecting.operation.ruleExecution.outcome})</dd>
          </>}
          {inspecting.operation?.takeout && <>
            <dt>{t("admin.audit.takeoutStage")}</dt><dd>{inspecting.operation.takeout.stage} ({inspecting.operation.takeout.scope})</dd>
            <dt>{t("admin.audit.detail.apps")}</dt><dd>{inspecting.operation.takeout.apps.join(", ")}</dd>
          </>}
        </dl>
        <div className="ad-actions">
          <button type="button" className="ad-button" onClick={() => { setPerson(inspecting.actor.id); setAdvanced(true); setInspecting(undefined); }}>{t("admin.audit.filterActor")}</button>
          {inspecting.operation?.resource && <button type="button" className="ad-button" onClick={() => { setFile(inspecting.operation!.resource!.id); setAdvanced(true); setInspecting(undefined); }}>{t("admin.audit.filterResource")}</button>}
          <button type="button" ref={closeDetails} className="ad-button primary" onClick={() => setInspecting(undefined)}>{t("admin.dataExport.close")}</button>
        </div>
      </Dialog>
    )}
  </>;
}

/** Reporting › Tasks: the organization's tasks, and for the deployment's administrators its queues. */
export function Tasks() {
  const t = useT();
  const when = useWhen();
  const deployment = Boolean(useSession()?.principal?.scopes.includes("admin"));
  const [tasks, setTasks] = useState<TaskView[]>();
  const [queues, setQueues] = useState<QueueStats[]>();
  const [failure, setFailure] = useState("");
  const load = useCallback(() => {
    capability<TaskView[]>("admin.task.list", { limit: 200 }).then((found) => { setTasks(found); setFailure(""); }).catch((error: unknown) => setFailure(errorText(error)));
    if (deployment) capability<QueueStats[]>("admin.queue.list", {}).then(setQueues).catch(() => undefined);
  }, [deployment]);
  useEffect(() => {
    load();
    // What a task does changes while one looks at it.
    const timer = window.setInterval(load, 5000);
    return () => window.clearInterval(timer);
  }, [load]);
  const act = (id: string, action: "cancel" | "retry") => {
    capability(`admin.task.${action}`, { id }).then(load).catch((error: unknown) => setFailure(errorText(error)));
  };
  return <>
    <h1>{t("admin.tasks.title")}</h1>
    <p className="ad-lead">{t("admin.tasks.lead")}</p>
    {failure && <p className="ad-error" role="alert">{failure}</p>}
    {queues && <section className="ad-section">
      <h2>{t("admin.tasks.queues")}</h2>
      <div className="ad-scroll"><table className="ad-table ad-records ad-queues ad-tasks-queues" aria-label={t("admin.tasks.queues")}>
        <thead><tr><th>{t("admin.tasks.queue")}</th><th>{t("admin.tasks.waiting")}</th><th>{t("admin.tasks.running")}</th><th>{t("admin.tasks.failed")}</th><th>{t("admin.tasks.limits")}</th></tr></thead>
        <tbody>{queues.map(({ queue, counts, restingUntil }) => <tr key={queue.name}>
          <td><code className="ad-code">{queue.name}</code>{restingUntil && <span className="ad-status refused">{t("admin.tasks.resting")}</span>}</td>
          <td className="ad-queue-count" data-label={t("admin.tasks.waiting")}>{(counts.queued ?? 0) + (counts.waiting ?? 0) + (counts.retrying ?? 0)}</td>
          <td className="ad-queue-count" data-label={t("admin.tasks.running")}>{counts.running ?? 0}</td>
          <td className="ad-queue-count" data-label={t("admin.tasks.failed")}>{counts.failed ?? 0}</td>
          <td className="ad-queue-limits">{t("admin.tasks.limitsOf", { concurrency: queue.concurrency, share: queue.organizationShare, waiting: queue.maxWaiting })}</td>
        </tr>)}</tbody>
      </table></div>
    </section>}
    {!tasks && !failure && <LoadingBar label={t("admin.loading")}/>}
    {tasks && (tasks.length === 0 ? <p className="ad-message">{t("admin.tasks.none")}</p> : <div className="ad-scroll"><table className="ad-table ad-records" aria-label={t("admin.tasks.title")}>
      <thead><tr><th>{t("admin.tasks.what")}</th><th>{t("admin.tasks.state")}</th><th>{t("admin.audit.who")}</th><th>{t("admin.tasks.asked")}</th><th>{t("admin.tasks.attempts")}</th><th><span className="ad-hidden">{t("admin.tasks.actions")}</span></th></tr></thead>
      <tbody>{tasks.map((task) => <tr key={task.id}>
        <td className="ad-record-title"><code className="ad-code">{task.kind}</code>{task.error && <div className="ad-hint">{task.error.message}</div>}</td>
        <td className="ad-record-status"><span className={`ad-status task-${task.state}`}>{t(`admin.task.state.${task.state}`)}</span>
          {task.position !== undefined && <div className="ad-hint">{t("admin.tasks.position", { position: task.position + 1 })}</div>}
          {task.waitingFor && <div className="ad-hint">{task.waitingFor}</div>}</td>
        <td data-label={t("admin.audit.who")}>{task.actor.kind === "system" ? t("admin.audit.system") : task.actor.kind === "person" ? <PersonChip id={task.actor.id} name={task.actor.name}/> : task.actor.name}</td>
        <td data-label={t("admin.tasks.asked")}>{when(task.createdAt)}</td>
        <td data-label={t("admin.tasks.attempts")}>{t("admin.tasks.attemptsOf", { attempts: task.attempts, most: task.maxAttempts })}</td>
        <td className="ad-row-actions">
          {!finished(task.state) && !task.cancelRequested && <button type="button" className="ad-button" onClick={() => act(task.id, "cancel")}>{t("admin.cancel")}</button>}
          {(task.state === "failed" || task.state === "cancelled") && <button type="button" className="ad-button" onClick={() => act(task.id, "retry")}>{t("admin.tasks.retry")}</button>}
        </td>
      </tr>)}</tbody>
    </table></div>)}
  </>;
}
