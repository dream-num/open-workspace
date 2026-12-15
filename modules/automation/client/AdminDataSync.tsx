import { useCallback, useEffect, useMemo, useState, type FormEvent, type ReactNode } from "react";
import type { AdminPageProps } from "@open-workspace/client-core/admin";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { formatWhen } from "@open-workspace/client-core/model";
import { errorText, Modal } from "@open-workspace/client-core/shell";
import type { OrganizationRole } from "@open-workspace/core/org-roles";
import {
  DEFAULT_MAX_CONCURRENT_QUERIES, DEFAULT_ROW_LIMIT, DEFAULT_RUN_DETAILS_RETENTION_DAYS,
  type CallerBindingTarget, type DataConnectionAccessMode, type DataConnectionKind, type DataConnectionView,
  type DataNodeAccessMode, type DataNodeAdminView, type DataNodeGrantSubjectKind, type DataNodeGrantView, type DataNodeHttpSpec,
  type DataNodeParameterField, type DataNodeVersionView,
} from "@open-workspace/automation-contracts/data-sync";
import { Check, History, Pencil, Plus, RotateCw, ShieldCheck, Trash2, X } from "@open-workspace/client-core/ui/icons";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { api, useAutomationAdminPrivileges } from "./api";
import "./flows.css";

/*
 * Admin › Apps › Data connections & nodes (BP52 — 2026-12-06 supplement section 4).
 * Serves both organization administrators (Layers 1, 2, and Layer 3 personal oversight + retention pruning)
 * and delegated department administrators holding `departments.connections` and/or `departments.nodeGrants`
 * strictly within their delegated department scope.
 */

type Tab = "connections" | "nodes" | "personal";

function Dialog({
  title,
  action,
  onClose,
  onSubmit,
  disabled,
  children,
}: {
  title: string;
  action: string;
  onClose(): void;
  onSubmit(): Promise<unknown>;
  disabled?: boolean;
  children: ReactNode;
}) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setFailure("");
    try {
      await onSubmit();
      onClose();
    } catch (error) {
      setFailure(errorText(error));
      setBusy(false);
    }
  };
  return <Modal className="file-dialog fl-conn-dialog" labelledBy="fl-ds-dialog-title" onClose={onClose}>
    <form onSubmit={(event) => void submit(event)}>
      <h2 id="fl-ds-dialog-title">{title}</h2>
      {children}
      {failure && <p className="error" role="alert">{failure}</p>}
      <div className="dialog-actions">
        <button type="button" className="text-button" onClick={onClose}>{t("flows.cancel")}</button>
        <button type="submit" className="text-button" disabled={busy || disabled}>{action}</button>
      </div>
    </form>
  </Modal>;
}

const splitCsv = (text: string) => text.split(",").map((v) => v.trim()).filter(Boolean);

function parseParameterLines(text: string): DataNodeParameterField[] {
  return text.split("\n").map((line) => line.trim()).filter(Boolean).map((line) => {
    const [name = "", typeRaw = "string", label = ""] = line.split(":").map((part) => part.trim());
    const type = (["string", "number", "integer", "boolean"].includes(typeRaw) ? typeRaw : "string") as DataNodeParameterField["type"];
    return { name, type, label: label || name, required: true };
  }).filter((field) => field.name);
}

function formatParameterLines(fields: DataNodeParameterField[]): string {
  return fields.map((f) => `${f.name}:${f.type}:${f.label ?? f.name}`).join("\n");
}

function parseCallerBindingLines(text: string): Record<string, CallerBindingTarget> {
  const out: Record<string, CallerBindingTarget> = {};
  const valid = new Set<CallerBindingTarget>(["caller.id", "caller.email", "caller.department", "caller.departmentPath"]);
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line || !line.includes("=")) continue;
    const [key, target] = line.split("=").map((p) => p.trim());
    if (key && valid.has(target as CallerBindingTarget)) out[key] = target as CallerBindingTarget;
  }
  return out;
}

function formatCallerBindingLines(bindings: Record<string, CallerBindingTarget>): string {
  return Object.entries(bindings).map(([k, v]) => `${k}=${v}`).join("\n");
}

export default function AdminDataSync({ delegatedScopes }: AdminPageProps) {
  const t = useT();
  const locale = useLocale();
  const { isUnrestrictedAdmin, canManageConnections: hasConnectionsPrivilege } = useAutomationAdminPrivileges();
  const isOrgAdmin = isUnrestrictedAdmin || hasConnectionsPrivilege;
  const connScopes = useMemo(
    () => (delegatedScopes ?? []).filter((s) => s.privileges.includes("departments.connections")),
    [delegatedScopes],
  );
  const grantScopes = useMemo(
    () => (delegatedScopes ?? []).filter((s) => s.privileges.includes("departments.nodeGrants")),
    [delegatedScopes],
  );
  const canManageConnections = isOrgAdmin || connScopes.length > 0;
  const canManageGrants = isOrgAdmin || connScopes.length > 0 || grantScopes.length > 0;

  const [tab, setTab] = useState<Tab>("connections");
  const [connections, setConnections] = useState<DataConnectionView[]>([]);
  const [personalConnections, setPersonalConnections] = useState<DataConnectionView[]>([]);
  const [nodes, setNodes] = useState<DataNodeAdminView[]>([]);
  const [departments, setDepartments] = useState<{ id: string; name: string; displayPath?: string }[]>([]);
  const [groups, setGroups] = useState<{ id: string; name: string }[]>([]);
  const [members, setMembers] = useState<{ userId: string; name: string; email?: string }[]>([]);
  const [labels, setLabels] = useState<{ id: string; name: string; color?: string }[]>([]);
  const [problem, setProblem] = useState("");
  const [notice, setNotice] = useState("");
  const [testingId, setTestingId] = useState<string>();
  const [addingConn, setAddingConn] = useState(false);
  const [addingNode, setAddingNode] = useState(false);
  const [editingNode, setEditingNode] = useState<DataNodeAdminView>();
  const [grantsFor, setGrantsFor] = useState<DataNodeAdminView>();
  const [versionsFor, setVersionsFor] = useState<DataNodeAdminView>();
  const [pruning, setPruning] = useState(false);

  const load = useCallback(async () => {
    setProblem("");
    try {
      const [allConns, allPersonal, allNodes, depts, grps, mems, lbls] = await Promise.all([
        api.dataConnections().then((r) => r.connections, () => [] as DataConnectionView[]),
        isOrgAdmin ? api.personalDataConnectionsAdmin().then((r) => r.connections, () => [] as DataConnectionView[]) : Promise.resolve([] as DataConnectionView[]),
        api.adminDataNodes().then((r) => r.nodes, () => [] as DataNodeAdminView[]),
        api.departments(),
        api.groups(),
        api.members(),
        api.labels(),
      ]);
      setConnections(allConns.filter((c) => c.layer !== "personal"));
      setPersonalConnections(allPersonal);
      setNodes(allNodes);
      setDepartments(depts);
      setGroups(grps);
      setMembers(mems);
      setLabels(lbls);
    } catch (error) {
      setProblem(errorText(error));
    }
  }, [isOrgAdmin]);

  useEffect(() => { void load(); }, [load]);

  const act = async (work: () => Promise<unknown>, okMessage?: string) => {
    setProblem("");
    setNotice("");
    try {
      await work();
      if (okMessage) setNotice(okMessage);
      await load();
    } catch (error) {
      setProblem(errorText(error));
    }
  };

  const testConn = async (conn: DataConnectionView) => {
    setTestingId(conn.id);
    setProblem("");
    setNotice("");
    try {
      const res = await api.testDataConnection(conn.id);
      setNotice(res.ok ? res.message : t("flows.datasync.testFailed", { message: res.message ?? "" }));
      await load();
    } catch (error) {
      setProblem(errorText(error));
    } finally {
      setTestingId(undefined);
    }
  };

  const pruneRuns = async () => {
    setPruning(true);
    setProblem("");
    setNotice("");
    try {
      const res = await api.pruneRunDetails();
      setNotice(t("flows.datasync.prunedNotice", { count: String(res.prunedSteps), days: String(res.retentionDays) }));
    } catch (error) {
      setProblem(errorText(error));
    } finally {
      setPruning(false);
    }
  };

  const managedDepartments = useMemo(() => {
    if (isOrgAdmin) return departments;
    const allowedIds = new Set(connScopes.flatMap((s) => s.scopes.map((t) => t.departmentId)));
    return departments.filter((d) => allowedIds.has(d.id));
  }, [isOrgAdmin, departments, connScopes]);

  return <section className="fl-admin fl-ds-admin">
    <h1>{t("flows.datasync.admin.title")}</h1>
    <p className="ad-lead">{t("flows.datasync.admin.lead")}</p>
    {problem && <p className="ad-error" role="alert">{problem}</p>}
    {notice && <p className="ad-message" role="status">{notice}</p>}

    <div className="fl-panel-tabs fl-ds-tabs" role="tablist" aria-label={t("flows.datasync.admin.title")}>
      <button type="button" role="tab" aria-selected={tab === "connections"} className={tab === "connections" ? "on" : ""} onClick={() => setTab("connections")}>
        {t("flows.datasync.tab.connections")} ({connections.length})
      </button>
      <button type="button" role="tab" aria-selected={tab === "nodes"} className={tab === "nodes" ? "on" : ""} onClick={() => setTab("nodes")}>
        {t("flows.datasync.tab.nodes")} ({nodes.length})
      </button>
      {isOrgAdmin && <button type="button" role="tab" aria-selected={tab === "personal"} className={tab === "personal" ? "on" : ""} onClick={() => setTab("personal")}>
        {t("flows.datasync.tab.personal")} ({personalConnections.length})
      </button>}
    </div>

    {tab === "connections" && <div className="fl-admin-section">
      <div className="fl-conn-heading">
        <div>
          <h2>{t("flows.datasync.tab.connections")}</h2>
          <p className="fl-field-hint">{t("flows.datasync.readReplicaHint")}</p>
        </div>
        {canManageConnections && <button type="button" className="ad-button primary fl-conn-icon-button" onClick={() => setAddingConn(true)}>
          <Plus size={18}/>{t("flows.datasync.addConnection")}
        </button>}
      </div>
      {connections.length === 0 ? <p className="ad-message">{t("flows.datasync.emptyConnections")}</p>
        : <div className="fl-ds-table-wrap"><table className="ad-table fl-conn-table">
          <thead>
            <tr>
              <th>{t("flows.mine.name")}</th>
              <th>{t("flows.datasync.layer")}</th>
              <th>{t("flows.datasync.kindLabel")}</th>
              <th>{t("flows.datasync.limits")}</th>
              <th>{t("flows.connectors.state")}</th>
              <th>{t("flows.datasync.actions")}</th>
            </tr>
          </thead>
          <tbody>
            {connections.map((conn) => <tr key={conn.id} className={conn.enabled ? undefined : "fl-conn-off"}>
              <td>
                <strong>{conn.name}</strong>
                <span className="fl-conn-sub">{conn.address}</span>
              </td>
              <td>
                <span className="fl-badge">{t(`flows.datasync.layer.${conn.layer}`)}</span>
                {conn.departmentName && <span className="fl-conn-sub">{conn.departmentName}</span>}
              </td>
              <td>
                {t(`flows.datasync.kind.${conn.kind}`)}
                <span className="fl-conn-sub">{t(`flows.datasync.mode.${conn.accessMode}`)}</span>
              </td>
              <td>
                <span className="fl-conn-sub">{t("flows.datasync.concurrencySummary", { max: String(conn.maxConcurrentQueries) })}</span>
                {conn.allowedRunWindow && <span className="fl-conn-sub">
                  {t("flows.datasync.windowSummary", { start: String(conn.allowedRunWindow.startHour), end: String(conn.allowedRunWindow.endHour), tz: conn.allowedRunWindow.timezone })}
                </span>}
                {conn.allowAdhocSql && <span className="fl-badge">{t("flows.datasync.adhocEnabled")}</span>}
              </td>
              <td>
                <span className={`fl-badge ${conn.enabled ? "done" : "failed"}`}>{t(conn.enabled ? "flows.datasync.enabled" : "flows.datasync.disabled")}</span>
                {conn.secretSet && <span className="fl-conn-sub">{t("flows.datasync.secretHint")}</span>}
              </td>
              <td>
                <div className="fl-conn-actions">
                  <button type="button" className="ad-button" disabled={testingId === conn.id} onClick={() => void testConn(conn)}><RotateCw size={16}/>{t("flows.datasync.test")}</button>
                  {canManageConnections && <button type="button" className="ad-button" onClick={() => void act(() => api.updateAdminDataConnection({ id: conn.id, enabled: !conn.enabled }))}>
                    {t(conn.enabled ? "flows.connectors.turnOff" : "flows.connectors.turnOn")}
                  </button>}
                  {canManageConnections && <button type="button" className="ad-button" aria-label={t("flows.datasync.remove")} onClick={() => void act(() => api.deleteAdminDataConnection(conn.id))}><Trash2 size={16}/></button>}
                </div>
              </td>
            </tr>)}
          </tbody>
        </table></div>}
    </div>}

    {tab === "nodes" && <div className="fl-admin-section">
      <div className="fl-conn-heading">
        <div>
          <h2>{t("flows.datasync.tab.nodes")}</h2>
          <p className="fl-field-hint">{t("flows.datasync.nodesLead")}</p>
        </div>
        {canManageConnections && connections.length > 0 && <button type="button" className="ad-button primary fl-conn-icon-button" onClick={() => setAddingNode(true)}>
          <Plus size={18}/>{t("flows.datasync.publishNode")}
        </button>}
      </div>
      {nodes.length === 0 ? <p className="ad-message">{t("flows.datasync.emptyNodes")}</p>
        : <div className="fl-ds-table-wrap"><table className="ad-table fl-conn-table">
          <thead>
            <tr>
              <th>{t("flows.mine.name")}</th>
              <th>{t("flows.datasync.layer")}</th>
              <th>{t("flows.datasync.version")}</th>
              <th>{t("flows.datasync.protections")}</th>
              <th>{t("flows.connectors.state")}</th>
              <th>{t("flows.datasync.actions")}</th>
            </tr>
          </thead>
          <tbody>
            {nodes.map((node) => <tr key={node.id} className={node.enabled ? undefined : "fl-conn-off"}>
              <td>
                <strong>{node.name}</strong>
                <span className="fl-conn-sub">{node.description}</span>
                {node.connectionName && <span className="fl-conn-sub">{t("flows.datasync.connectionLabel", { name: node.connectionName })}</span>}
              </td>
              <td>
                <span className="fl-badge">{t(`flows.datasync.layer.${node.layer}`)}</span>
                <span className="fl-badge">{t(`flows.datasync.accessMode.${node.accessMode}`)}</span>
              </td>
              <td>v{node.currentVersion}</td>
              <td>
                <span className="fl-conn-sub">{t("flows.datasync.rowLimitSummary", { limit: String(node.rowLimit) })}</span>
                {node.sensitivityLabelName && <span className="fl-badge">{t("flows.datasync.labelBadge", { name: node.sensitivityLabelName })}</span>}
                {Object.keys(node.callerBindings).length > 0 && <span className="fl-conn-sub">
                  {t("flows.datasync.step.callerBound", { fields: Object.values(node.callerBindings).join(", ") })}
                </span>}
              </td>
              <td>
                <span className={`fl-badge ${node.enabled ? "done" : "failed"}`}>{t(node.enabled ? "flows.datasync.enabled" : "flows.datasync.disabled")}</span>
              </td>
              <td>
                <div className="fl-conn-actions">
                  {canManageGrants && <button type="button" className="ad-button" onClick={() => setGrantsFor(node)}><ShieldCheck size={16}/>{t("flows.datasync.grants")}</button>}
                  <button type="button" className="ad-button" onClick={() => setVersionsFor(node)}><History size={16}/>{t("flows.datasync.versions")}</button>
                  {canManageConnections && (isOrgAdmin || node.layer === "department") && <button type="button" className="ad-button" onClick={() => setEditingNode(node)}><Pencil size={16}/>{t("flows.datasync.edit")}</button>}
                  {canManageConnections && (isOrgAdmin || node.layer === "department") && <button type="button" className="ad-button" onClick={() => void act(() => api.updateDataNode({ id: node.id, enabled: !node.enabled }))}>
                    {t(node.enabled ? "flows.connectors.turnOff" : "flows.connectors.turnOn")}
                  </button>}
                </div>
              </td>
            </tr>)}
          </tbody>
        </table></div>}
    </div>}

    {tab === "personal" && isOrgAdmin && <div className="fl-admin-section">
      <div className="fl-conn-heading">
        <div>
          <h2>{t("flows.datasync.personalOversightTitle")}</h2>
          <p className="fl-field-hint">{t("flows.datasync.personalOversightLead")}</p>
        </div>
      </div>
      {personalConnections.length === 0 ? <p className="ad-message">{t("flows.datasync.personalOversightEmpty")}</p>
        : <div className="fl-ds-table-wrap"><table className="ad-table fl-conn-table">
          <thead>
            <tr>
              <th>{t("flows.datasync.owner")}</th>
              <th>{t("flows.mine.name")}</th>
              <th>{t("flows.datasync.kindLabel")}</th>
              <th>{t("flows.datasync.usage")}</th>
              <th>{t("flows.connectors.state")}</th>
              <th>{t("flows.datasync.actions")}</th>
            </tr>
          </thead>
          <tbody>
            {personalConnections.map((conn) => <tr key={conn.id} className={conn.enabled ? undefined : "fl-conn-off"}>
              <td>{conn.ownerName ?? conn.ownerUserId}</td>
              <td>
                <strong>{conn.name}</strong>
                <span className="fl-conn-sub">{conn.address}</span>
              </td>
              <td>
                {t(`flows.datasync.kind.${conn.kind}`)}
                <span className="fl-conn-sub">{t(`flows.datasync.mode.${conn.accessMode}`)}</span>
              </td>
              <td>
                {conn.lastUsedAt
                  ? t("flows.datasync.lastUsed", { when: formatWhen(conn.lastUsedAt, locale), count: String(conn.runCount) })
                  : t("flows.connectors.notUsed")}
              </td>
              <td><span className={`fl-badge ${conn.enabled ? "done" : "failed"}`}>{t(conn.enabled ? "flows.datasync.enabled" : "flows.datasync.disabled")}</span></td>
              <td>
                <div className="fl-conn-actions">
                  {conn.enabled && <button type="button" className="ad-button" onClick={() => void act(() => api.disablePersonalDataConnection(conn.id, false, "Disabled by organization administrator."), t("flows.datasync.disabledNotice"))}>
                    {t("flows.datasync.killSwitch")}
                  </button>}
                </div>
              </td>
            </tr>)}
          </tbody>
        </table></div>}

      <div className="fl-conn-heading">
        <div>
          <h2>{t("flows.datasync.retentionTitle")}</h2>
          <p className="fl-field-hint">{t("flows.datasync.retentionLead", { days: String(DEFAULT_RUN_DETAILS_RETENTION_DAYS) })}</p>
        </div>
        <button type="button" className="ad-button" disabled={pruning} onClick={() => void pruneRuns()}>
          {t("flows.datasync.pruneNow")}
        </button>
      </div>
    </div>}

    {addingConn && <CreateConnectionModal
      isOrgAdmin={isOrgAdmin}
      departments={managedDepartments}
      onClose={() => setAddingConn(false)}
      onDone={() => void load()}/>}
    {(addingNode || editingNode) && <PublishNodeModal
      editing={editingNode}
      connections={connections}
      labels={labels}
      onClose={() => { setAddingNode(false); setEditingNode(undefined); }}
      onDone={() => void load()}/>}
    {grantsFor && <NodeGrantsModal
      node={grantsFor}
      isOrgAdmin={isOrgAdmin}
      departments={departments}
      groups={groups}
      members={members}
      onClose={() => setGrantsFor(undefined)}/>}
    {versionsFor && <NodeVersionsModal node={versionsFor} onClose={() => setVersionsFor(undefined)}/>}
  </section>;
}

function CreateConnectionModal({
  isOrgAdmin,
  departments,
  onClose,
  onDone,
}: {
  isOrgAdmin: boolean;
  departments: { id: string; name: string; displayPath?: string }[];
  onClose(): void;
  onDone(): void;
}) {
  const t = useT();
  const [layer, setLayer] = useState<"organization" | "department">(isOrgAdmin ? "organization" : "department");
  const [departmentId, setDepartmentId] = useState(departments[0]?.id ?? "");
  const [kind, setKind] = useState<DataConnectionKind>("sqlite");
  const [mode, setMode] = useState<DataConnectionAccessMode>("read_only");
  const [name, setName] = useState("");
  const [sqlitePath, setSqlitePath] = useState("");
  const [pgHost, setPgHost] = useState("");
  const [pgPort, setPgPort] = useState("5432");
  const [pgDatabase, setPgDatabase] = useState("");
  const [pgUser, setPgUser] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [secret, setSecret] = useState("");
  const [maxConcurrentQueries, setMaxConcurrentQueries] = useState(String(DEFAULT_MAX_CONCURRENT_QUERIES));
  const [useWindow, setUseWindow] = useState(false);
  const [startHour, setStartHour] = useState("22");
  const [endHour, setEndHour] = useState("6");
  const [timezone, setTimezone] = useState("UTC");
  const [allowAdhocSql, setAllowAdhocSql] = useState(false);

  const valid = Boolean(name.trim()) && (layer === "organization" || Boolean(departmentId)) && (
    kind === "sqlite" ? Boolean(sqlitePath.trim())
      : kind === "postgres" ? Boolean(pgHost.trim() && pgDatabase.trim())
        : Boolean(baseUrl.trim())
  );

  return <Dialog title={t("flows.datasync.addConnection")} action={t("flows.connectors.add")} disabled={!valid} onClose={onClose}
    onSubmit={async () => {
      const config = kind === "sqlite"
        ? { sqlitePath: sqlitePath.trim() }
        : kind === "postgres"
          ? { host: pgHost.trim(), port: Number(pgPort) || 5432, database: pgDatabase.trim(), ...(pgUser.trim() ? { user: pgUser.trim() } : {}) }
          : { authKind: secret.trim() ? "bearer" : "none" };
      const address = kind === "sqlite" ? sqlitePath.trim()
        : kind === "postgres" ? `${pgHost.trim()}:${Number(pgPort) || 5432}/${pgDatabase.trim()}`
          : baseUrl.trim();
      await api.createAdminDataConnection({
        layer,
        ...(layer === "department" ? { departmentId } : {}),
        kind,
        accessMode: mode,
        name: name.trim(),
        address,
        config,
        ...(secret.trim() ? { secret: secret.trim() } : {}),
        maxConcurrentQueries: Math.max(1, Number(maxConcurrentQueries) || DEFAULT_MAX_CONCURRENT_QUERIES),
        ...(useWindow ? { allowedRunWindow: { startHour: startHour === "" ? 0 : Number(startHour), endHour: endHour === "" ? 23 : Number(endHour), timezone: timezone.trim() || "UTC" } } : {}),
        allowAdhocSql,
      });
      onDone();
    }}>
    <div className="fl-conn-fields">
      <label className="fl-conn-field">{t("flows.datasync.layer")}
        <SelectControl value={layer} onChange={(e) => setLayer(e.target.value as "organization" | "department")}>
          {isOrgAdmin && <option value="organization">{t("flows.datasync.layer.organization")}</option>}
          <option value="department">{t("flows.datasync.layer.department")}</option>
        </SelectControl>
      </label>
      <label className="fl-conn-field">{t("flows.datasync.kindLabel")}
        <SelectControl value={kind} onChange={(e) => setKind(e.target.value as DataConnectionKind)}>
          <option value="sqlite">{t("flows.datasync.kind.sqlite")}</option>
          <option value="postgres">{t("flows.datasync.kind.postgres")}</option>
          <option value="http">{t("flows.datasync.kind.http")}</option>
        </SelectControl>
      </label>
    </div>
    {layer === "department" && <label className="fl-conn-field">{t("flows.datasync.department")}
      <SelectControl value={departmentId} onChange={(e) => setDepartmentId(e.target.value)}>
        <option value="">{t("flows.panel.choose")}</option>
        {departments.map((d) => <option key={d.id} value={d.id}>{d.displayPath ?? d.name}</option>)}
      </SelectControl>
    </label>}
    <label className="fl-conn-field">{t("flows.mine.name")}<input value={name} maxLength={120} onChange={(e) => setName(e.target.value)}/></label>
    {kind === "sqlite" && <label className="fl-conn-field">{t("flows.datasync.sqlitePath")}<input value={sqlitePath} placeholder={t("flows.datasync.placeholder.sqlitePath")} onChange={(e) => setSqlitePath(e.target.value)}/></label>}
    {kind === "postgres" && <>
      <div className="fl-conn-fields">
        <label className="fl-conn-field">{t("flows.datasync.pgHost")}<input value={pgHost} onChange={(e) => setPgHost(e.target.value)}/></label>
        <label className="fl-conn-field">{t("flows.datasync.pgPort")}<input type="number" value={pgPort} onChange={(e) => setPgPort(e.target.value)}/></label>
      </div>
      <div className="fl-conn-fields">
        <label className="fl-conn-field">{t("flows.datasync.pgDatabase")}<input value={pgDatabase} onChange={(e) => setPgDatabase(e.target.value)}/></label>
        <label className="fl-conn-field">{t("flows.datasync.pgUser")}<input value={pgUser} onChange={(e) => setPgUser(e.target.value)}/></label>
      </div>
    </>}
    {kind === "http" && <label className="fl-conn-field">{t("flows.datasync.baseUrl")}<input type="url" value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)}/></label>}
    <label className="fl-conn-field">{t("flows.datasync.secret")}<input type="password" autoComplete="off" value={secret} onChange={(e) => setSecret(e.target.value)}/></label>
    <div className="fl-conn-fields">
      <label className="fl-conn-field">{t("flows.datasync.modeLabel")}
        <SelectControl value={mode} onChange={(e) => setMode(e.target.value as DataConnectionAccessMode)}>
          <option value="read_only">{t("flows.datasync.mode.read_only")}</option>
          <option value="read_write">{t("flows.datasync.mode.read_write")}</option>
        </SelectControl>
      </label>
      <label className="fl-conn-field">{t("flows.datasync.maxConcurrentQueries")}
        <input type="number" min={1} max={100} value={maxConcurrentQueries} onChange={(e) => setMaxConcurrentQueries(e.target.value)}/>
      </label>
    </div>
    <label className="fl-conn-check"><input type="checkbox" checked={useWindow} onChange={(e) => setUseWindow(e.target.checked)}/>{t("flows.datasync.enableRunWindow")}</label>
    {useWindow && <div className="fl-conn-fields">
      <label className="fl-conn-field">{t("flows.datasync.startHour")}<input type="number" min={0} max={23} value={startHour} onChange={(e) => setStartHour(e.target.value)}/></label>
      <label className="fl-conn-field">{t("flows.datasync.endHour")}<input type="number" min={0} max={24} value={endHour} onChange={(e) => setEndHour(e.target.value)}/></label>
      <label className="fl-conn-field">{t("flows.datasync.timezone")}<input value={timezone} onChange={(e) => setTimezone(e.target.value)}/></label>
    </div>}
    {kind !== "http" && <label className="fl-conn-check"><input type="checkbox" checked={allowAdhocSql} onChange={(e) => setAllowAdhocSql(e.target.checked)}/>{t("flows.datasync.allowAdhocSql")}</label>}
  </Dialog>;
}

function PublishNodeModal({
  editing,
  connections,
  labels,
  onClose,
  onDone,
}: {
  editing?: DataNodeAdminView;
  connections: DataConnectionView[];
  labels: { id: string; name: string }[];
  onClose(): void;
  onDone(): void;
}) {
  const t = useT();
  const [connectionId, setConnectionId] = useState(editing?.connectionId ?? connections[0]?.id ?? "");
  const conn = connections.find((c) => c.id === connectionId);
  const isHttp = (editing ? editing.kind === "http_operation" : conn?.kind === "http");
  const [name, setName] = useState(editing?.name ?? "");
  const [description, setDescription] = useState(editing?.description ?? "");
  const [accessMode, setAccessMode] = useState<DataNodeAccessMode>(editing?.accessMode ?? "read");
  const [queryTemplate, setQueryTemplate] = useState(
    editing?.spec && "queryTemplate" in editing.spec ? editing.spec.queryTemplate : "SELECT * FROM records WHERE department = :dept",
  );
  const [httpMethod, setHttpMethod] = useState(editing?.spec && "method" in editing.spec ? editing.spec.method : "GET");
  const [httpPath, setHttpPath] = useState(editing?.spec && "path" in editing.spec ? editing.spec.path : "/rows");
  const [rowsPath, setRowsPath] = useState(editing?.spec && "rowsPath" in editing.spec ? (editing.spec.rowsPath ?? "") : "");
  const [parameterLines, setParameterLines] = useState(editing ? formatParameterLines(editing.parameterSchema) : "");
  const [callerBindingLines, setCallerBindingLines] = useState(editing ? formatCallerBindingLines(editing.callerBindings) : "");
  const [allowedTables, setAllowedTables] = useState(editing ? editing.allowedTables.join(", ") : "");
  const [allowedColumns, setAllowedColumns] = useState(editing ? editing.allowedColumns.join(", ") : "");
  const [rowLimit, setRowLimit] = useState(String(editing?.rowLimit ?? DEFAULT_ROW_LIMIT));
  const [sensitivityLabelId, setSensitivityLabelId] = useState(editing?.sensitivityLabelId ?? "");
  const [adminContact, setAdminContact] = useState(editing?.adminContact ?? "");

  const valid = Boolean(name.trim() && description.trim() && (editing || connectionId)) && (isHttp ? Boolean(httpPath.trim()) : Boolean(queryTemplate.trim()));

  return <Dialog
    title={editing ? t("flows.datasync.editNodeTitle", { version: String(editing.currentVersion + 1) }) : t("flows.datasync.publishNode")}
    action={t(editing ? "flows.datasync.publishNewVersion" : "flows.datasync.publishNode")}
    disabled={!valid}
    onClose={onClose}
    onSubmit={async () => {
      const spec = isHttp
        ? { method: httpMethod, path: httpPath.trim(), ...(rowsPath.trim() ? { rowsPath: rowsPath.trim() } : {}) }
        : { queryTemplate: queryTemplate.trim() };
      const payload = {
        name: name.trim(),
        description: description.trim(),
        accessMode,
        spec,
        parameterSchema: parseParameterLines(parameterLines),
        callerBindings: parseCallerBindingLines(callerBindingLines),
        allowedTables: splitCsv(allowedTables),
        allowedColumns: splitCsv(allowedColumns),
        rowLimit: Math.max(1, Number(rowLimit) || DEFAULT_ROW_LIMIT),
        ...(sensitivityLabelId ? { sensitivityLabelId } : editing ? { sensitivityLabelId: null } : {}),
        ...(adminContact.trim() ? { adminContact: adminContact.trim() } : {}),
      };
      if (editing) await api.updateDataNode({ id: editing.id, ...payload });
      else await api.createDataNode({ connectionId, kind: isHttp ? "http_operation" : "database_query", ...payload });
      onDone();
    }}>
    {!editing && <label className="fl-conn-field">{t("flows.datasync.connection")}
      <SelectControl value={connectionId} onChange={(e) => setConnectionId(e.target.value)}>
        {connections.map((c) => <option key={c.id} value={c.id}>{c.name} ({c.kind})</option>)}
      </SelectControl>
    </label>}
    <label className="fl-conn-field">{t("flows.mine.name")}<input value={name} maxLength={120} onChange={(e) => setName(e.target.value)}/></label>
    <label className="fl-conn-field">{t("flows.connectors.description")}<textarea rows={2} value={description} onChange={(e) => setDescription(e.target.value)}/></label>
    <div className="fl-conn-fields">
      <label className="fl-conn-field">{t("flows.datasync.accessModeLabel")}
        <SelectControl value={accessMode} onChange={(e) => setAccessMode(e.target.value as DataNodeAccessMode)}>
          <option value="read">{t("flows.datasync.accessMode.read")}</option>
          <option value="write">{t("flows.datasync.accessMode.write")}</option>
        </SelectControl>
      </label>
      <label className="fl-conn-field">{t("flows.datasync.rowLimit")}<input type="number" min={1} max={10000} value={rowLimit} onChange={(e) => setRowLimit(e.target.value)}/></label>
    </div>
    {isHttp ? <>
      <div className="fl-conn-fields">
        <label className="fl-conn-field">{t("flows.datasync.httpMethod")}
          <SelectControl value={httpMethod} onChange={(e) => setHttpMethod(e.target.value as DataNodeHttpSpec["method"])}>
            {["GET", "POST", "PUT", "PATCH", "DELETE"].map((m) => <option key={m} value={m}>{m}</option>)}
          </SelectControl>
        </label>
        <label className="fl-conn-field">{t("flows.datasync.httpPath")}<input value={httpPath} onChange={(e) => setHttpPath(e.target.value)}/></label>
      </div>
      <label className="fl-conn-field">{t("flows.datasync.rowsPath")}<input value={rowsPath} placeholder={t("flows.datasync.placeholder.rowsPath")} onChange={(e) => setRowsPath(e.target.value)}/></label>
    </> : <label className="fl-conn-field">{t("flows.datasync.queryTemplate")}<textarea rows={3} value={queryTemplate} onChange={(e) => setQueryTemplate(e.target.value)}/></label>}
    <label className="fl-conn-field">{t("flows.datasync.parameterSchema")}
      <textarea rows={2} value={parameterLines} placeholder={t("flows.datasync.placeholder.parameterSchema")} onChange={(e) => setParameterLines(e.target.value)}/>
    </label>
    <label className="fl-conn-field">{t("flows.datasync.callerBindings")}
      <textarea rows={2} value={callerBindingLines} placeholder={t("flows.datasync.placeholder.callerBindings")} onChange={(e) => setCallerBindingLines(e.target.value)}/>
    </label>
    {!isHttp && <div className="fl-conn-fields">
      <label className="fl-conn-field">{t("flows.datasync.allowedTables")}<input value={allowedTables} placeholder={t("flows.datasync.placeholder.allowedTables")} onChange={(e) => setAllowedTables(e.target.value)}/></label>
      <label className="fl-conn-field">{t("flows.datasync.allowedColumns")}<input value={allowedColumns} placeholder={t("flows.datasync.placeholder.allowedColumns")} onChange={(e) => setAllowedColumns(e.target.value)}/></label>
    </div>}
    <div className="fl-conn-fields">
      <label className="fl-conn-field">{t("flows.datasync.sensitivityLabel")}
        <SelectControl value={sensitivityLabelId} onChange={(e) => setSensitivityLabelId(e.target.value)}>
          <option value="">{t("flows.datasync.noLabel")}</option>
          {labels.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
        </SelectControl>
      </label>
      <label className="fl-conn-field">{t("flows.datasync.adminContact")}<input value={adminContact} placeholder={t("flows.datasync.placeholder.adminContact")} onChange={(e) => setAdminContact(e.target.value)}/></label>
    </div>
  </Dialog>;
}

function NodeGrantsModal({
  node,
  isOrgAdmin,
  departments,
  groups,
  members,
  onClose,
}: {
  node: DataNodeAdminView;
  isOrgAdmin: boolean;
  departments: { id: string; name: string; displayPath?: string }[];
  groups: { id: string; name: string }[];
  members: { userId: string; name: string; email?: string }[];
  onClose(): void;
}) {
  const t = useT();
  const [grants, setGrants] = useState<DataNodeGrantView[]>([]);
  const [orgRoles, setOrgRoles] = useState<OrganizationRole[]>([]);
  const [subjectKind, setSubjectKind] = useState<DataNodeGrantSubjectKind>("department");
  const [subjectId, setSubjectId] = useState(departments[0]?.id ?? "");
  const [includeDescendants, setIncludeDescendants] = useState(true);
  const [canRegrant, setCanRegrant] = useState(false);
  const [allowAdhocSql, setAllowAdhocSql] = useState(false);
  const [problem, setProblem] = useState("");
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => {
    void api.dataNodeGrants(node.id).then((r) => setGrants(r.grants), (e: unknown) => setProblem(errorText(e)));
  }, [node.id]);
  useEffect(load, [load]);
  useEffect(() => {
    if (!isOrgAdmin) return;
    void callCapability<{ roles: OrganizationRole[] }>("organization.role.list", {}).then((r) => setOrgRoles(r.roles ?? []), () => undefined);
  }, [isOrgAdmin]);

  const add = async (event: FormEvent) => {
    event.preventDefault();
    if (!subjectId || busy) return;
    setBusy(true);
    setProblem("");
    try {
      await api.createDataNodeGrant({
        nodeId: node.id,
        subjectKind,
        subjectId,
        includeDescendants,
        canRegrant,
        allowAdhocSql,
      });
      load();
    } catch (error) {
      setProblem(errorText(error));
    } finally {
      setBusy(false);
    }
  };

  const revoke = async (grantId: string) => {
    setBusy(true);
    setProblem("");
    try {
      await api.revokeDataNodeGrant(grantId);
      load();
    } catch (error) {
      setProblem(errorText(error));
    } finally {
      setBusy(false);
    }
  };

  const labelFor = (g: DataNodeGrantView) => {
    if (g.subjectName) return g.subjectName;
    if (g.subjectKind === "department") return departments.find((d) => d.id === g.subjectId)?.displayPath ?? g.subjectId;
    if (g.subjectKind === "group") return groups.find((x) => x.id === g.subjectId)?.name ?? g.subjectId;
    if (g.subjectKind === "organization.role") return orgRoles.find((r) => r.id === g.subjectId)?.name ?? g.subjectId;
    return members.find((m) => m.userId === g.subjectId)?.name ?? g.subjectId;
  };

  return <Modal className="file-dialog fl-conn-dialog" labelledBy="fl-ds-grants-title" onClose={onClose}>
    <h2 id="fl-ds-grants-title">{t("flows.datasync.grantsTitle", { name: node.name })}</h2>
    {problem && <p className="error" role="alert">{problem}</p>}
    <form onSubmit={(e) => void add(e)} className="fl-ds-grant-form">
      <div className="fl-conn-fields">
        <label className="fl-conn-field">{t("flows.datasync.principalType")}
          <SelectControl value={subjectKind} onChange={(e) => {
            const next = e.target.value as DataNodeGrantSubjectKind;
            setSubjectKind(next);
            setSubjectId(
              next === "department" ? (departments[0]?.id ?? "")
              : next === "group" ? (groups[0]?.id ?? "")
              : next === "organization.role" ? (orgRoles[0]?.id ?? "")
              : (members[0]?.userId ?? ""),
            );
          }}>
            <option value="department">{t("flows.datasync.principal.department")}</option>
            {isOrgAdmin && <option value="group">{t("flows.datasync.principal.group")}</option>}
            {isOrgAdmin && <option value="organization.role">{t("flows.datasync.principal.organization.role")}</option>}
            <option value="user">{t("flows.datasync.principal.user")}</option>
          </SelectControl>
        </label>
        <label className="fl-conn-field">{t("flows.datasync.principalTarget")}
          <SelectControl value={subjectId} onChange={(e) => setSubjectId(e.target.value)}>
            <option value="">{t("flows.panel.choose")}</option>
            {subjectKind === "department" && departments.map((d) => <option key={d.id} value={d.id}>{d.displayPath ?? d.name}</option>)}
            {subjectKind === "group" && groups.map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}
            {subjectKind === "organization.role" && orgRoles.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
            {subjectKind === "user" && members.map((m) => <option key={m.userId} value={m.userId}>{m.name} ({m.email ?? m.userId})</option>)}
          </SelectControl>
        </label>
      </div>
      {subjectKind === "department" && <>
        <label className="fl-conn-check"><input type="checkbox" checked={includeDescendants} onChange={(e) => setIncludeDescendants(e.target.checked)}/>{t("flows.datasync.includeDescendants")}</label>
        <label className="fl-conn-check"><input type="checkbox" checked={canRegrant} onChange={(e) => setCanRegrant(e.target.checked)}/>{t("flows.datasync.canRegrant")}</label>
      </>}
      {node.kind === "database_query" && <label className="fl-conn-check"><input type="checkbox" checked={allowAdhocSql} onChange={(e) => setAllowAdhocSql(e.target.checked)}/>{t("flows.datasync.grantAdhocSql")}</label>}
      <button type="submit" className="ad-button primary" disabled={busy || !subjectId}><Check size={16}/>{t("flows.datasync.grantAccess")}</button>
    </form>

    <div className="fl-ds-grant-list">
      {grants.length === 0 ? <p className="fl-field-hint">{t("flows.datasync.noGrants")}</p>
        : grants.map((g) => <div key={g.id} className={`fl-ds-grant-row ${g.parentGrantId ? "child" : ""}`}>
          <div>
            <strong>{labelFor(g)}</strong>{" "}
            <span className="fl-badge">{t(`flows.datasync.principal.${g.subjectKind}`)}</span>
            {g.includeDescendants && <span className="fl-badge">{t("flows.datasync.andBelow")}</span>}
            {g.canRegrant && <span className="fl-badge">{t("flows.datasync.regrantBadge")}</span>}
            {g.parentGrantId && <span className="fl-conn-sub">{t("flows.datasync.delegatedGrant")}</span>}
          </div>
          <button type="button" className="text-button" disabled={busy} onClick={() => void revoke(g.id)}><X size={16}/>{t("flows.datasync.revoke")}</button>
        </div>)}
    </div>
    <div className="dialog-actions"><button type="button" className="text-button" onClick={onClose}>{t("flows.connectors.close")}</button></div>
  </Modal>;
}

function NodeVersionsModal({ node, onClose }: { node: DataNodeAdminView; onClose(): void }) {
  const t = useT();
  const locale = useLocale();
  const [versions, setVersions] = useState<DataNodeVersionView[]>([]);
  useEffect(() => {
    void api.dataNodeVersions(node.id).then((r) => setVersions(r.versions), () => setVersions([]));
  }, [node.id]);

  return <Modal className="file-dialog fl-conn-dialog" labelledBy="fl-ds-versions-title" onClose={onClose}>
    <h2 id="fl-ds-versions-title">{t("flows.datasync.versionsTitle", { name: node.name })}</h2>
    <div className="fl-ds-grant-list">
      {versions.map((ver) => <div key={ver.version} className="fl-ds-version-row">
        <div>
          <strong>v{ver.version}</strong> · {formatWhen(ver.createdAt, locale)}
          <span className="fl-conn-sub">{t("flows.datasync.rowLimitSummary", { limit: String(ver.rowLimit) })}</span>
          {ver.sensitivityLabelName && <span className="fl-badge">{ver.sensitivityLabelName}</span>}
        </div>
      </div>)}
    </div>
    <div className="dialog-actions"><button type="button" className="text-button" onClick={onClose}>{t("flows.connectors.close")}</button></div>
  </Modal>;
}
