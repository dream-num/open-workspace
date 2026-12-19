/*
 * Admin › Connections › Outside services and agents governs outside MCP servers and their tools (X8, AGF-022 to AGF-025 and AGF-028)
 * and outside agents, their review, audience and places (AGP-081 to AGP-083). The Agent access management
 * comparison is in docs/ui/admin.md. Agent claims are rendered as text, and no picture is loaded from their address.
 */
import { PersonChip } from "@open-workspace/client-core/people/PersonCard";
import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { Menu } from "@base-ui/react/menu";
import type { ConnectorConnectionView, ConnectorOperation, ConnectorView, OrganizationUsers } from "@open-workspace/automation-contracts/connectors";
import type { ConnectionUsageSummary, OutboundWorkspaceContentMode, SearchPresetView } from "@open-workspace/core/outside-connections";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import type { AdminPageProps } from "@open-workspace/client-core/admin";
import { McpProvider, RedirectUri, useMcpRegistration } from "./McpProvider";
import { ConnectorPage } from "./ConnectorPage";
import { catalogHref, ConnectorCatalog, connectorHref } from "./ConnectorCatalog";
import { errorText, Modal } from "@open-workspace/client-core/shell";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { Check, Plus, TriangleAlert } from "@open-workspace/client-core/ui/icons";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { api, useLoaded } from "./api";
import "./flows.css";
import "./connectors.css";

const PRESET_MESSAGES: Record<string, { name: string; description: string; regionNote: string }> = {
  tavily: { name: "flows.connectors.preset.tavily.name", description: "flows.connectors.preset.tavily.description", regionNote: "flows.connectors.preset.tavily.regionNote" },
  exa: { name: "flows.connectors.preset.exa.name", description: "flows.connectors.preset.exa.description", regionNote: "flows.connectors.preset.exa.regionNote" },
  brave: { name: "flows.connectors.preset.brave.name", description: "flows.connectors.preset.brave.description", regionNote: "flows.connectors.preset.brave.regionNote" },
  parallel: { name: "flows.connectors.preset.parallel.name", description: "flows.connectors.preset.parallel.description", regionNote: "flows.connectors.preset.parallel.regionNote" },
  bocha: { name: "flows.connectors.preset.bocha.name", description: "flows.connectors.preset.bocha.description", regionNote: "flows.connectors.preset.bocha.regionNote" },
  "alibaba-iqs": { name: "flows.connectors.preset.alibabaIqs.name", description: "flows.connectors.preset.alibabaIqs.description", regionNote: "flows.connectors.preset.alibabaIqs.regionNote" },
};

const REGION_MESSAGES: Record<string, string> = {
  us: "flows.connectors.region.us",
  eu: "flows.connectors.region.eu",
  cn: "flows.connectors.region.cn",
  "local-primary": "flows.connectors.region.localPrimary",
};

function formatRegionLabel(region: string, t: ReturnType<typeof useT>): string {
  const key = REGION_MESSAGES[region.toLowerCase()];
  return key ? t(key) : region;
}

/** Renders old-vs-new description & schema diffs, read-only escalation warnings, and prompt-injection findings (BP66). */
export function ToolReviewDetails({
  operation,
  acknowledged,
  onAcknowledgeChange,
  showAckCheckbox = true,
}: {
  operation: ConnectorOperation;
  acknowledged?: boolean;
  onAcknowledgeChange?: (checked: boolean) => void;
  showAckCheckbox?: boolean;
}) {
  const t = useT();
  const diffLines = operation.descriptionDiff ?? [];
  const hasDiff = diffLines.some((line) => line.kind !== "same");
  const schemaChanges = operation.schemaChanges ?? [];
  const readOnlyChanged = operation.readOnlyChanged;
  const scan = operation.injectionScan;

  return (
    <div className="cn-held">
      {hasDiff ? (
        <div className="cn-diff" aria-label={t("flows.connectors.diffLabel")}>
          {diffLines.map((line, idx) => (
            <div key={idx} className={`cn-diff-line cn-diff-${line.kind}`}>
              <span className="cn-diff-sign" aria-hidden="true">{line.kind === "added" ? "+" : line.kind === "removed" ? "−" : " "}</span>
              <span className="cn-diff-text">{line.text}</span>
            </div>
          ))}
        </div>
      ) : (
        <>
          {operation.allowedAs?.description !== undefined && operation.allowedAs.description !== operation.description && (
            <del>{operation.allowedAs.description}</del>
          )}
          {operation.description && <span>{operation.description}</span>}
        </>
      )}

      {readOnlyChanged && (
        <div className={`cn-readonly-warn${readOnlyChanged.before && !readOnlyChanged.after ? " escalated" : ""}`}>
          <TriangleAlert size={16}/>
          <span>
            {readOnlyChanged.before && !readOnlyChanged.after
              ? t("flows.connectors.readOnlyDowngrade")
              : t("flows.connectors.readOnlyUpgrade")}
          </span>
        </div>
      )}

      {schemaChanges.length > 0 && (
        <div className="cn-schema-diff">
          <div className="cn-schema-title">{t("flows.connectors.schemaChangesTitle")}</div>
          <ul className="cn-schema-list">
            {schemaChanges.map((entry, idx) => (
              <li key={`${entry.field}:${idx}`}>
                <span className={`cn-schema-chip cn-schema-${entry.change}`}>{t(`flows.connectors.schemaChange.${entry.change}`)}</span>
                <code className="ad-code">{entry.field}</code>
                {entry.before && <span className="cn-schema-before">{entry.before}</span>}
                {entry.before && entry.after && <span aria-hidden="true">→</span>}
                {entry.after && <span className="cn-schema-after">{entry.after}</span>}
              </li>
            ))}
          </ul>
        </div>
      )}

      {scan?.flagged && (
        <div className={`cn-injection-alert severity-${scan.severity}`} role="alert">
          <div className="cn-injection-head">
            <TriangleAlert size={18}/>
            <strong>{t("flows.connectors.injectionAlertTitle")}</strong>
            <span className="cn-injection-severity">{t(`flows.connectors.injectionSeverity.${scan.severity}`)}</span>
          </div>
          <p className="cn-injection-desc">{t("flows.connectors.injectionAlertBody")}</p>
          <ul className="cn-injection-findings">
            {scan.findings.map((finding, idx) => (
              <li key={`${finding.field}:${finding.rule}:${idx}`}>
                <code className="ad-code">{finding.field}</code>
                <span className="cn-injection-rule">{finding.rule}</span>
                <span className="cn-injection-excerpt">{finding.excerpt}</span>
              </li>
            ))}
          </ul>
          {showAckCheckbox && onAcknowledgeChange && (
            <label className="cn-injection-ack">
              <input
                type="checkbox"
                checked={Boolean(acknowledged)}
                onChange={(event) => onAcknowledgeChange(event.target.checked)}
              />
              <span>{t("flows.connectors.injectionAckLabel")}</span>
            </label>
          )}
        </div>
      )}
    </div>
  );
}

interface Member { userId: string; name: string }
interface Group { id: string; name: string }
interface Setting { key: string; effective: { value: unknown }; own?: { version: number } }
const PEOPLE_ADD = "automation.peopleAddServers";

function Dialog({ title, action, onClose, onSubmit, disabled, children }: { title: string; action?: string; onClose: () => void; onSubmit?: () => Promise<unknown>; disabled?: boolean; children: ReactNode }) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!onSubmit) return onClose();
    setBusy(true);
    try { await onSubmit(); onClose(); } catch (error) { setFailure(errorText(error)); setBusy(false); }
  };
  return <Modal className="file-dialog fl-conn-dialog" labelledBy="cn-admin-dialog" onClose={onClose}>
    <form onSubmit={(event) => void submit(event)}>
      <h2 id="cn-admin-dialog">{title}</h2>
      {children}
      {failure && <p className="error" role="alert">{failure}</p>}
      <div className="dialog-actions">
        {action && <button type="button" className="text-button" onClick={onClose}>{t("flows.cancel")}</button>}
        <button className="text-button" disabled={busy || disabled}>{action ?? t("flows.connectors.close")}</button>
      </div>
    </form>
  </Modal>;
}

export default function AdminConnectors({ route }: AdminPageProps) {
  const [path, query] = route.split("?");
  if (path) {
    const [id, page, from] = path.split("/");
    return <ConnectorPage key={id} id={id} audience={page === "audience"} fromList={from === "list"}/>;
  }
  return <ConnectorList returning={new URLSearchParams(query).get("accounts")}/>;
}

async function authorizeAccount(connector: string, connection: string) {
  const { pathname, search } = window.location;
  const returnTo = pathname + search + catalogHref + "?accounts=" + encodeURIComponent(connector);
  const started = await callCapability<{ authorizationUrl: string }>("automation.connector.connect", { connector, connection, returnTo });
  window.location.assign(started.authorizationUrl);
}

function ConnectorList({ returning }: { returning: string | null }) {
  const t = useT();
  const connectors = useLoaded(() => callCapability<ConnectorView[]>("automation.admin.connector.list", {}), []);
  const presets = useLoaded(() => callCapability<SearchPresetView[]>("automation.admin.connector.presets", {}), []);
  const usage = useLoaded(() => callCapability<{ month: string; minimumGroupSize: number; connections: ConnectionUsageSummary[] }>("automation.admin.connector.usage", {}), []);
  const setting = useLoaded(async () => (await callCapability<Setting[]>("admin.setting.list", { scope: "organization" })).find((entry) => entry.key === PEOPLE_ADD), []);
  const [editing, setEditing] = useState<ConnectorView | "new" | { preset: SearchPresetView }>();
  const [selected, setSelected] = useState<ConnectorView>();
  const people = selected ?? connectors.value?.find(item => item.id === returning);
  const [removing, setRemoving] = useState<ConnectorView>();
  const [reading, setReading] = useState<string>();
  const [problem, setProblem] = useState("");
  const [acknowledged, setAcknowledged] = useState<Record<string, boolean>>({});
  const reload = () => { void connectors.reload(); void presets.reload(); void usage.reload(); void setting.reload(); };
  const act = async (work: () => Promise<unknown>) => {
    setProblem("");
    try { await work(); } catch (error) { setProblem(errorText(error)); }
    reload();
  };
  const allow = (connector: ConnectorView, names: string[], acknowledgeInjectionRisk = false) => act(() =>
    callCapability("automation.admin.connector.update", {
      id: connector.id, expectedVersion: connector.version, allow: names,
      ...(acknowledgeInjectionRisk ? { acknowledgeInjectionRisk: true } : {}),
    }),
  );
  const refresh = async (connector: ConnectorView) => { setReading(connector.id); await act(() => callCapability("automation.admin.connector.refresh", { id: connector.id })); setReading(undefined); };
  const turn = (connector: ConnectorView, enabled: boolean) => act(() => callCapability("automation.admin.connector.update", { id: connector.id, expectedVersion: connector.version, enabled }));
  const mayAdd = setting.value?.effective.value === true;
  const all = connectors.value ?? [];
  const organizations = all.filter((connector) => !connector.addedBy);
  const added = all.filter((connector) => connector.addedBy);
  const waiting = all.flatMap((connector) => connector.operations.filter((operation) => operation.state === "new" || operation.state === "changed").map((operation) => ({ connector, operation })));
  return <section className="fl-admin cn-admin">
    <nav className="cn-crumb"><span>{t("flows.connectors.section")}</span><span aria-hidden="true">›</span>{t("flows.connectors.adminTitle")}</nav>
    <header className="cn-heading"><div><h1>{t("flows.connectors.adminTitle")}</h1>
      <p className="ad-lead">{t("flows.connectors.reviewLead")}</p></div>
      <button type="button" className="ad-button" onClick={() => setEditing("new")}><Plus size={16}/>{t("flows.connectors.addConnector")}</button>
    </header>
    {problem && <p className="ad-error" role="alert">{problem}</p>}
    {connectors.error ? <p className="ad-error" role="alert">{errorText(connectors.error)}</p> : null}

    {!connectors.value ? !connectors.error && <LoadingBar label={t("flows.loading")}/> :
      <ConnectorCatalog connectors={organizations} turn={turn} mcpActions={(connector) => <>
        <Menu.Item disabled={reading !== undefined} onClick={() => void refresh(connector)}>{t("flows.activity.refresh")}</Menu.Item>
        <Menu.Item onClick={() => setSelected(connector)}>{t("flows.connectors.people")}</Menu.Item>
        <Menu.Item onClick={() => setEditing(connector)}>{t("flows.connections.edit")}</Menu.Item>
        <Menu.Item onClick={() => setRemoving(connector)}>{t("flows.connections.remove")}</Menu.Item>
      </>}/>}
    <div className="cn-mcp-settings">
    <div className="cn-mcp-bar">
      <label className="ad-switch fl-conn-check">
        <input type="checkbox" checked={mayAdd} disabled={!setting.value}
          onChange={(event) => void act(() => callCapability("admin.setting.change", { key: PEOPLE_ADD, value: event.target.checked, expectedVersion: setting.value?.own?.version ?? 0 }))}/>
        <span>{t("flows.connectors.peopleAdd")}</span>
      </label>
      <span><a href="#/admin/p/automation.connections">{t("flows.connectors.forFlows")}</a> · <a href="#/admin/p/automation.datasync">{t("flows.datasync.admin.title")}</a></span>
    </div>

    <h2 id="cn-waiting">{t("flows.connectors.waitingTitle")}</h2>
    {!waiting.length ? <p className="ad-message">{t("flows.connectors.noneWaiting")}</p>
      : <table className="ad-table fl-conn-table ad-records" aria-labelledby="cn-waiting">
        <thead><tr><th>{t("flows.connectors.connector")}</th><th>{t("flows.connectors.tool")}</th><th>{t("flows.connectors.why")}</th><th>{t("flows.connectors.saysNow")}</th><th><span className="ad-hidden">{t("flows.admin.actions")}</span></th></tr></thead>
        <tbody>{waiting.map(({ connector, operation }) => {
          const ackKey = `${connector.id}:${operation.name}:${operation.seenAt}`;
          const flagged = Boolean(operation.injectionScan?.flagged);
          const isAcked = Boolean(acknowledged[ackKey]);
          return <tr key={`${connector.id}:${operation.name}`}>
            <td className="ad-record-title">{connector.name}</td>
            <td data-label={t("flows.connectors.tool")}><code className="ad-code">{operation.name}</code><span className="fl-conn-sub">{t(operation.reads ? "flows.connectors.reads" : "flows.connectors.writes")}</span></td>
            <td data-label={t("flows.connectors.why")}>{t(operation.state === "new" ? "flows.connectors.added" : "flows.connectors.changed")}</td>
            <td data-label={t("flows.connectors.saysNow")}>
              <ToolReviewDetails
                operation={operation}
                acknowledged={isAcked}
                onAcknowledgeChange={(checked) => setAcknowledged((prev) => ({ ...prev, [ackKey]: checked }))}
              />
            </td>
            <td className="fl-conn-actions"><button type="button" className="ad-button primary fl-conn-icon-button" disabled={flagged && !isAcked} aria-label={t("flows.connectors.allowNamed", { tool: operation.name, name: connector.name })}
              onClick={() => void allow(connector, [operation.name], flagged && isAcked)}><Check size={16}/>{t("flows.connectors.allow")}</button></td>
          </tr>;
        })}</tbody>
      </table>}

    <h2 id="cn-added">{t("flows.connectors.addedTitle")}</h2>
    {!added.length ? <p className="ad-message">{t("flows.connectors.noneAdded")}</p>
      : <table className="ad-table fl-conn-table ad-records" aria-labelledby="cn-added">
        <thead><tr><th>{t("flows.mine.name")}</th><th>{t("flows.admin.owner")}</th><th>{t("flows.connections.operations")}</th><th>{t("flows.admin.status")}</th><th><span className="ad-hidden">{t("flows.admin.actions")}</span></th></tr></thead>
        <tbody>{added.map((connector) => <tr key={connector.id} className={connector.enabled ? undefined : "fl-conn-off"}>
          <td className="ad-record-title"><strong>{connector.name}</strong><span className="fl-conn-sub">{connector.address}</span></td>
          <td data-label={t("flows.admin.owner")}>{connector.addedBy && <PersonChip id={connector.addedBy.id} name={connector.addedBy.name} size={22}/>}</td>
          <td data-label={t("flows.connections.operations")}>{connector.operations.filter((operation) => operation.state === "allowed").map((operation) => <code key={operation.name} className="ad-code fl-conn-operation">{operation.name}</code>)}</td>
          <td data-label={t("flows.admin.status")}>{connector.enabled ? t("flows.connections.working") : t("flows.editor.off")}</td>
          <td className="fl-conn-actions"><button type="button" className="ad-button fl-conn-icon-button" aria-label={t(connector.enabled ? "flows.connectors.turnOffNamed" : "flows.connectors.turnOnNamed", { name: connector.name })}
            onClick={() => void turn(connector, !connector.enabled)}>{t(connector.enabled ? "flows.connectors.turnOff" : "flows.connectors.turnOn")}</button></td>
        </tr>)}</tbody>
      </table>}

    <h2 id="cn-presets">{t("flows.connectors.presetsTitle")}</h2>
    <p className="ad-lead">{t("flows.connectors.presetsLead")}</p>
    {presets.value && presets.value.length > 0 && (
      <div className="cn-presets-grid" aria-labelledby="cn-presets">
        {presets.value.map((preset) => {
          const presetMsg = PRESET_MESSAGES[preset.id];
          const presetName = presetMsg ? t(presetMsg.name) : preset.name;
          const presetDescription = presetMsg ? t(presetMsg.description) : preset.description;
          const presetNote = presetMsg ? t(presetMsg.regionNote) : preset.regionNote;
          const regionList = preset.dataRegions.map((entry) => formatRegionLabel(entry, t)).join(" / ");
          const residencyWarning = preset.residency.warning
            ? preset.residency.blockedByPolicy
              ? t("flows.connectors.preset.warningBlocked", {
                orgRegion: preset.residency.organizationRegion ? formatRegionLabel(preset.residency.organizationRegion, t) : t("flows.connectors.preset.restricted"),
              })
              : preset.residency.organizationRegion
                ? t("flows.connectors.preset.warningCrossRegion", {
                  regions: regionList,
                  orgRegion: formatRegionLabel(preset.residency.organizationRegion, t),
                  note: presetNote,
                })
                : preset.residency.warning
            : undefined;
          return (
            <div key={preset.id} className="cn-preset-card">
              <div className="cn-preset-head">
                <strong>{presetName}</strong>
                <span className="cn-status" data-state={preset.residency.allowed ? "allowed" : "off"}>
                  {regionList}
                </span>
              </div>
              <p className="fl-conn-sub">{presetDescription}</p>
              {residencyWarning && (
                <p className="cn-readonly-warn" role="status">{residencyWarning}</p>
              )}
              <button
                type="button"
                className="ad-button"
                disabled={preset.residency.blockedByPolicy}
                onClick={() => setEditing({ preset })}
              >
                {t("flows.connectors.usePreset", { name: presetName })}
              </button>
            </div>
          );
        })}
      </div>
    )}

    <h2 id="cn-usage">{t("flows.connectors.usageTitle")}</h2>
    {usage.value && (
      <>
        <p className="ad-lead">{t("flows.connectors.usageLead", { month: usage.value.month, min: String(usage.value.minimumGroupSize) })}</p>
        {!usage.value.connections.length
          ? <p className="ad-message">{t("flows.connectors.usageNone")}</p>
          : <table className="ad-table fl-conn-table ad-records" aria-labelledby="cn-usage">
            <thead>
              <tr>
                <th>{t("flows.connectors.connector")}</th>
                <th>{t("flows.connectors.usageTotal")}</th>
                <th>{t("flows.connectors.usageCap")}</th>
                <th>{t("flows.connectors.usageByDept")}</th>
              </tr>
            </thead>
            <tbody>
              {usage.value.connections.map((entry) => (
                <tr key={entry.connectionId}>
                  <td className="ad-record-title"><strong>{entry.connectionName}</strong></td>
                  <td data-label={t("flows.connectors.usageTotal")}>{entry.totalSuppressed || entry.totalCalls === undefined ? t("flows.connectors.suppressed") : entry.totalCalls}</td>
                  <td data-label={t("flows.connectors.usageCap")}>{entry.monthlyCallLimit ?? t("flows.connectors.noCap")}</td>
                  <td data-label={t("flows.connectors.usageByDept")}>
                    {!entry.departments.length
                      ? t("flows.connectors.usageZero")
                      : entry.departments.map((dept) => (
                        <span key={dept.departmentId || "unassigned"} className="fl-conn-operation">
                          {dept.departmentName}: {dept.suppressed ? t("flows.connectors.suppressed") : String(dept.callCount ?? 0)}
                        </span>
                      ))}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>}
      </>
    )}

    </div>
    {editing && <ConnectorForm
      connector={editing === "new" || "preset" in editing ? undefined : editing}
      preset={editing !== "new" && "preset" in editing ? editing.preset : undefined}
      onClose={() => setEditing(undefined)}
      onDone={reload}
      onAuthorize={async connector => {
        // The connector is already saved. On a failed handoff the admin can retry on that same account.
        await act(async () => {
          const account = await callCapability<ConnectorConnectionView>("automation.admin.connector.connection.create", {
            connector: connector.id, name: connector.name,
            users: { everyone: connector.audience.everyone, people: connector.audience.people, groups: connector.audience.groups },
          });
          await authorizeAccount(connector.id, account.id);
        });
      }}
    />}
    {people && <ConnectionsDialog connector={people} onClose={() => {
      setSelected(undefined);
      if (returning) location.replace(catalogHref);
      reload();
    }}/>}
    {removing && <Dialog title={t("flows.connections.removeTitle", { name: removing.name })} action={t("flows.connections.remove")} onClose={() => setRemoving(undefined)}
      onSubmit={() => callCapability("automation.admin.connector.remove", { id: removing.id }).then(reload)}>
      <p>{t("flows.connectors.removeLead")}</p>
    </Dialog>}
  </section>;
}

/** Adding a connector, or changing one: where it is, how people sign in, who it is offered to, and which tools are allowed. */
function ConnectorForm({ connector, preset, onClose, onDone, onAuthorize }: { connector?: ConnectorView; preset?: SearchPresetView; onClose: () => void; onDone: () => void; onAuthorize: (connector: ConnectorView) => Promise<void> }) {
  const t = useT();
  const [protocol, setProtocol] = useState<ConnectorView["kind"]>(connector?.kind ?? preset?.protocol ?? "mcp");
  const [name, setName] = useState(connector?.name ?? preset?.name ?? "");
  const [address, setAddress] = useState(connector?.address ?? preset?.address ?? "");
  const [kind, setKind] = useState(connector?.signIn.kind ?? (preset ? preset.authKind : "oauth"));
  const [provider, setProvider] = useState("");
  const [team, setTeam] = useState(false);
  const canAuthorize = !connector && !preset && protocol === "mcp";
  const authorize = canAuthorize && team && kind === "oauth";
  const [keyHeader, setKeyHeader] = useState(
    connector?.signIn.kind === "key"
      ? connector.signIn.header ?? ""
      : preset?.authHeader ?? "",
  );
  const [clientId, setClientId] = useState(connector?.signIn.kind === "oauth" ? connector.signIn.clientId : "");
  const [scope, setScope] = useState(connector?.signIn.kind === "oauth" ? connector.signIn.scope ?? "" : "");
  const [clientSecret, setClientSecret] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [everyone, setEveryone] = useState(connector?.audience.everyone ?? Boolean(preset));
  const [chosenPeople, setChosenPeople] = useState<string[]>(connector?.audience.people ?? []);
  const [chosenGroups, setChosenGroups] = useState<string[]>(connector?.audience.groups ?? []);
  const [region, setRegion] = useState(connector?.data.region ?? preset?.dataRegions[0] ?? "");
  const [own, setOwn] = useState(connector?.data.private ?? false);
  const [outboundWorkspaceContent, setOutboundWorkspaceContent] = useState<OutboundWorkspaceContentMode>(
    connector?.outboundWorkspaceContent ?? preset?.defaultOutboundWorkspaceContent ?? "titles",
  );
  const [monthlyCallLimitText, setMonthlyCallLimitText] = useState(connector?.monthlyCallLimit !== undefined ? String(connector.monthlyCallLimit) : "");
  const [allowed, setAllowed] = useState<string[]>(connector?.operations.filter((operation) => operation.state === "allowed").map((operation) => operation.name) ?? []);
  const [ackRisk, setAckRisk] = useState(false);
  const [enabled, setEnabled] = useState(connector?.enabled ?? true);
  const registration = useMcpRegistration(provider, address);
  const automatic = canAuthorize && kind === "oauth" && registration.automatic;
  const selectProvider = (value: string, url: string) => {
    registration.reset();
    setProvider(value);
    setName(value);
    setAddress(url);
    setTeam(Boolean(value));
    setEveryone(false); setChosenPeople([]); setChosenGroups([]);
    setKind("oauth");
    setClientId(""); setClientSecret(""); setScope(""); setApiKey(""); setKeyHeader("");
  };
  const [members, setMembers] = useState<Member[]>([]);
  const [groups, setGroups] = useState<Group[]>([]);
  useEffect(() => {
    callCapability<Member[]>("organization.member.list", {}).then(setMembers, () => setMembers([]));
    callCapability<Group[]>("organization.group.list", {}).then(setGroups, () => setGroups([]));
  }, []);
  const toggle = (list: string[], id: string) => list.includes(id) ? list.filter((each) => each !== id) : [...list, id];
  const tools = connector?.operations.filter((operation) => operation.state !== "gone") ?? [];
  const beforeAllowed = connector?.operations.filter((operation) => operation.state === "allowed").map((operation) => operation.name) ?? [];
  const newlyAllowed = allowed.filter((each) => !beforeAllowed.includes(each));
  const newlyAllowedFlagged = tools.filter((operation) => newlyAllowed.includes(operation.name) && operation.injectionScan?.flagged);
  const submit = async () => {
    if (protocol === "agent") {
      const added = await callCapability<ConnectorView>("automation.admin.connector.create", { kind: "agent", address: address.trim() });
      onDone();
      location.hash = connectorHref(added.id);
      return;
    }
    const parsedCap = monthlyCallLimitText.trim() ? Number(monthlyCallLimitText.trim()) : undefined;
    const trimmedHeader = keyHeader.trim();
    const signIn = kind === "oauth" && !automatic
      ? { kind, clientId: clientId.trim(), ...(scope.trim() ? { scope: scope.trim() } : {}) }
      : kind === "key" && trimmedHeader
        ? { kind, header: trimmedHeader }
        : { kind };
    const fields = {
      kind: protocol,
      ...(connector?.presetId ? { presetId: connector.presetId } : preset ? { presetId: preset.id } : {}),
      name: name.trim(),
      address: address.trim(),
      signIn,
      audience: { everyone, people: chosenPeople, groups: chosenGroups },
      data: { private: own, region: region.trim() },
      outboundWorkspaceContent,
      ...(parsedCap !== undefined && Number.isInteger(parsedCap) && parsedCap > 0 ? { monthlyCallLimit: parsedCap } : connector ? { monthlyCallLimit: null } : {}),
      enabled: authorize || enabled,
      ...(kind === "oauth" && !automatic && clientSecret.trim() ? { clientSecret: clientSecret.trim() } : {}),
      ...(kind === "key" && apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
    };
    if (!connector) {
      const created = await callCapability<ConnectorView>("automation.admin.connector.create", fields);
      if (authorize) return onAuthorize(created);
    } else {
      await callCapability("automation.admin.connector.update", {
        id: connector.id, expectedVersion: connector.version, ...fields,
        allow: newlyAllowed, disallow: beforeAllowed.filter((each) => !allowed.includes(each)),
        ...(newlyAllowedFlagged.length && ackRisk ? { acknowledgeInjectionRisk: true } : {}),
      });
    }
    onDone();
  };
  return <Dialog title={connector ? t("flows.connections.editTitle", { name: connector.name }) : t("flows.connectors.addConnector")} action={connector ? t("flows.connections.save") : t(authorize ? "flows.connectors.addAndSignIn" : "flows.connectors.add")}
    disabled={!address.trim() || ((protocol === "mcp" || protocol === "http") && (!name.trim() || (kind === "oauth" && !automatic && !clientId.trim()))) || (newlyAllowedFlagged.length > 0 && !ackRisk)} onClose={onClose} onSubmit={submit}>
    {!connector && <>
      <label className="fl-conn-field">{t("flows.connectors.kind")}<SelectControl value={protocol} onChange={event => {
        const next = event.target.value as typeof protocol;
        if (provider) selectProvider("", "");
        if (preset?.restAddress && (address === preset.address || address === preset.restAddress)) {
          setAddress(next === "http" ? preset.restAddress : preset.address);
        }
        setProtocol(next);
      }}>
        <option value="mcp">{t("flows.connectors.mcp")}</option>
        <option value="http">{t("flows.connectors.http")}</option>
        <option value="agent">{t("flows.connectors.agent")}</option>
      </SelectControl></label>
      {canAuthorize && <McpProvider value={provider} address={address} onSelect={selectProvider}/>}
      {!authorize && <p>{t(protocol === "agent" ? "flows.connectors.agentAddLead" : protocol === "http" ? "flows.connectors.httpLead" : "flows.connectors.addConnectorLead")}</p>}
    </>}
    {protocol === "agent" ? <label className="fl-conn-field">{t("flows.connectors.agentAddress")}<input type="url" value={address} onChange={(event) => setAddress(event.target.value)}/></label> : <>
    <label className="fl-conn-field">{t("flows.mine.name")}<input value={name} maxLength={80} onChange={(event) => setName(event.target.value)}/></label>
    <label className="fl-conn-field">{t(protocol === "mcp" ? "flows.connectors.address" : "flows.connections.address")}<input type="url" value={address} onChange={(event) => setAddress(event.target.value)}/></label>
    <label className="fl-conn-field">{t("flows.connectors.signIn")}
      <SelectControl value={authorize ? "organization" : kind} onChange={event => {
        const shared = event.target.value === "organization";
        setTeam(shared);
        setKind(shared ? "oauth" : event.target.value as typeof kind);
      }}>
        {canAuthorize && <option value="organization">{t("flows.connectors.teamOAuth")}</option>}
        {(["oauth", "key", "none"] as const).map((each) => <option key={each} value={each}>{connector && each !== "none" ? t(`flows.connections.proofKind.${each}`) : t(`flows.connectors.signInKind.${each}`)}</option>)}
      </SelectControl></label>
    {kind === "key" && <div className="fl-conn-fields">
      <label className="fl-conn-field">{t("flows.connectors.keyHeader")}<input value={keyHeader} placeholder={t("flows.connectors.keyHeaderPlaceholder")} onChange={(event) => setKeyHeader(event.target.value)}/></label>
      {!connector && <label className="fl-conn-field">{t("flows.connectors.orgApiKey")}<input type="password" autoComplete="off" value={apiKey} onChange={(event) => setApiKey(event.target.value)}/></label>}
    </div>}
    {authorize && <p>{t("flows.connectors.teamHint")}</p>}
    {kind === "oauth" && canAuthorize && registration.choice}
    {kind === "oauth" && !automatic && protocol === "mcp" && <RedirectUri/>}
    {kind === "oauth" && !automatic && <div className="fl-conn-fields">
      <label className="fl-conn-field">{t("flows.connections.clientId")}<input value={clientId} onChange={(event) => setClientId(event.target.value)}/></label>
      <label className="fl-conn-field">{t("flows.connections.scope")}<input value={scope} onChange={(event) => setScope(event.target.value)}/></label>
      <label className="fl-conn-field">{t("flows.connections.clientSecret")}<input type="password" autoComplete="off" value={clientSecret} onChange={(event) => setClientSecret(event.target.value)}/></label>
    </div>}
    <fieldset className="fl-conn-group">
      <legend>{t(authorize ? "flows.connectors.teamAccess" : "flows.connectors.offeredTo")}</legend>
      {connector && <p>{t("flows.connectors.audienceNote")}</p>}
      {!connector && kind === "key" && apiKey.trim() && <p>{t("flows.connectors.initialAccess")}</p>}
      <label className="fl-conn-check"><input type="checkbox" checked={everyone} onChange={(event) => setEveryone(event.target.checked)}/>{t("flows.connections.everyoneChoice")}</label>
      {!everyone && <div className="cn-choices">
        {groups.map((group) => <label key={`g:${group.id}`} className="fl-conn-check"><input type="checkbox" checked={chosenGroups.includes(group.id)} onChange={() => setChosenGroups(toggle(chosenGroups, group.id))}/>{t("flows.connections.groupNamed", { name: group.name })}</label>)}
        {members.map((member) => <div key={`u:${member.userId}`} className="fl-conn-check"><input aria-label={member.name} type="checkbox" checked={chosenPeople.includes(member.userId)} onChange={() => setChosenPeople(toggle(chosenPeople, member.userId))}/><PersonChip id={member.userId} name={member.name} size={22}/></div>)}
      </div>}
    </fieldset>
    {connector && <fieldset className="fl-conn-group">
      <legend>{t("flows.connections.operations")}</legend>
      {!tools.length ? <p className="fl-conn-hint">{t("flows.connectors.noToolsYet")}</p> : <>
        <div className="cn-choices">
          {tools.map((operation) => <label key={operation.name} className="fl-conn-check" title={operation.description}>
            <input type="checkbox" checked={allowed.includes(operation.name)} onChange={() => setAllowed(toggle(allowed, operation.name))}/>
            {operation.name} · {t(operation.reads ? "flows.connectors.reads" : "flows.connectors.writes")}
          </label>)}
        </div>
        {newlyAllowedFlagged.length > 0 && (
          <div className="cn-form-injection-review">
            {newlyAllowedFlagged.map((operation) => (
              <ToolReviewDetails key={operation.name} operation={operation} showAckCheckbox={false}/>
            ))}
            <label className="cn-injection-ack">
              <input type="checkbox" checked={ackRisk} onChange={(event) => setAckRisk(event.target.checked)}/>
              <span>{t("flows.connectors.injectionAckLabel")}</span>
            </label>
          </div>
        )}
      </>}
    </fieldset>}
    <details className="fl-conn-group" open={Boolean(connector)}>
      <summary>{t("flows.connectors.advanced")}</summary>
      <label className="fl-conn-check"><input type="checkbox" checked={own} onChange={(event) => setOwn(event.target.checked)}/>{t("flows.connections.private")}</label>
      <label className="fl-conn-field">{t("flows.connections.region")}<input value={region} maxLength={80} onChange={(event) => setRegion(event.target.value)}/></label>
      <label className="fl-conn-field">{t("flows.connectors.outboundWorkspaceContent")}
        <SelectControl value={outboundWorkspaceContent} onChange={(event) => setOutboundWorkspaceContent(event.target.value as OutboundWorkspaceContentMode)}>
          <option value="none">{t("flows.connectors.outboundWorkspaceContent.none")}</option>
          <option value="titles">{t("flows.connectors.outboundWorkspaceContent.titles")}</option>
          <option value="excerpts">{t("flows.connectors.outboundWorkspaceContent.excerpts")}</option>
        </SelectControl>
      </label>
      <label className="fl-conn-field">{t("flows.connectors.monthlyCallLimit")}
        <input type="number" min={1} max={10000000} placeholder={t("flows.connectors.noCap")} value={monthlyCallLimitText} onChange={(event) => setMonthlyCallLimitText(event.target.value)}/>
      </label>
    </details>
    {!authorize && <label className="fl-conn-check"><input type="checkbox" checked={enabled} onChange={(event) => setEnabled(event.target.checked)}/>{t("flows.connections.enabled")}</label>}
    </>}
  </Dialog>;
}

/** The connections through a connector: each person's own, which an administrator turns off, and the organization's. */
function ConnectionsDialog({ connector, onClose }: { connector: ConnectorView; onClose: () => void }) {
  const t = useT();
  const listed = useLoaded(() => callCapability<ConnectorConnectionView[]>("automation.admin.connector.connections", { connector: connector.id }), [connector.id]);
  const [editing, setEditing] = useState<ConnectorConnectionView | "new">();
  const [problem, setProblem] = useState("");
  const act = async (work: () => Promise<unknown>) => {
    setProblem("");
    try { await work(); } catch (error) { setProblem(errorText(error)); }
    void listed.reload();
  };
  const organizationName = (connection: ConnectorConnectionView) => {
    const name = connection.name ?? connection.id;
    return listed.value?.some(other => other.id !== connection.id && other.name === name) ? name + " · " + connection.id : name;
  };
  const signIn = (connection: ConnectorConnectionView) => act(() => authorizeAccount(connector.id, connection.id));
  if (editing) return <OrganizationAccount connector={connector} account={editing === "new" ? undefined : editing}
    onClose={() => { setEditing(undefined); void listed.reload(); }}/>;
  return <Dialog title={t("flows.connectors.peopleTitle", { name: connector.name })} onClose={onClose}>
    {problem && <p className="error" role="alert">{problem}</p>}
    <p>{t("flows.connectors.audienceNote")}</p>
    {listed.error ? <p role="alert">{errorText(listed.error)}</p> : !listed.value ? <LoadingBar label={t("flows.loading")}/> : !listed.value.length ? <p>{t("flows.connectors.nobodyConnected")}</p>
      : <table className="ad-table fl-conn-table ad-records" aria-label={t("flows.connectors.peopleTitle", { name: connector.name })}>
        <tbody>{listed.value.map((connection) => <tr key={connection.id}>
          <td className="ad-record-title">{connection.kind === "personal" ? connection.person && <PersonChip id={connection.person.id} name={connection.person.name} size={22}/> : organizationName(connection)}<span className="fl-conn-sub">{connection.kind === "personal" ? t("flows.connectors.personal") : t("flows.connectors.organization")}{connection.account ? ` · ${connection.account}` : ""}</span></td>
          <td data-label={t("flows.connectors.state")}>{t(`flows.connectors.state.${connection.state}`)}
            {connection.reason && <span className="fl-conn-sub">{connection.reason}</span>}
            {connection.users && <span className="fl-conn-sub">{connection.users.everyone ? t("flows.connections.everyone")
              : t("flows.connectors.accessCounts", { people: String(connection.users.people.length), groups: String(connection.users.groups.length), flows: String(connection.users.flows.length) })}</span>}
          </td>
          <td className="fl-conn-actions">
            {connection.kind === "organization" && <button type="button" className="ad-button" aria-label={t("flows.connections.editName", { name: organizationName(connection) })}
              onClick={() => setEditing(connection)}>{t("flows.connections.edit")}</button>}
            {connection.kind === "organization" && connection.state !== "off" && connector.signIn.kind === "oauth" && <button type="button" className="ad-button" onClick={() => void signIn(connection)}>{t("flows.connectors.signInIntegration")}</button>}
            {connection.state !== "off" && <button type="button" className="ad-button" aria-label={t("flows.connectors.turnOffNamed", { name: connection.person?.name ?? connection.name ?? connection.id })}
              onClick={() => void act(() => callCapability("automation.admin.connector.connection.update", { id: connection.id, expectedVersion: connection.version, enabled: false }))}>{t("flows.connectors.turnOff")}</button>}
          </td>
        </tr>)}</tbody>
      </table>}
    <button type="button" className="ad-button" onClick={() => setEditing("new")}>{t("flows.connectors.organizationNew")}</button>
  </Dialog>;
}

function OrganizationAccount({ connector, account, onClose }: { connector: ConnectorView; account?: ConnectorConnectionView; onClose(): void }) {
  const t = useT();
  const [name, setName] = useState(account?.name ?? "");
  const [key, setKey] = useState("");
  const [users, setUsers] = useState<OrganizationUsers>(account?.users ?? { everyone: false, people: [], groups: [], flows: [] });
  const [query, setQuery] = useState("");
  const people = useLoaded(() => callCapability<Member[]>("organization.member.list", {}), []);
  const groups = useLoaded(() => callCapability<Group[]>("organization.group.list", {}), []);
  const flows = useLoaded(() => api.adminFlows(), []);
  const [reactivate, setReactivate] = useState(false);
  const acceptsKey = connector.signIn.kind === "key" && (account?.state !== "off" || reactivate);
  const requiresKey = acceptsKey && (!account || reactivate);
  const save = async () => {
    const fields = { name: name.trim(), users, ...(acceptsKey && key.trim() ? { key: key.trim() } : {}) };
    if (account) {
      await callCapability("automation.admin.connector.connection.update", { id: account.id, expectedVersion: account.version, ...fields, ...(reactivate ? { enabled: true } : {}) });
    } else {
      await callCapability("automation.admin.connector.connection.create", { connector: connector.id, ...fields });
    }
  };
  const choices = (kind: "people" | "groups" | "flows", entries: { id: string; name: string }[] | undefined, error: unknown) => {
    const selected = users[kind];
    // Keep grants visible and removable even when a directory entry has disappeared.
    const names = new Map(entries?.map(item => [item.id, item.name]));
    for (const id of selected) if (!names.has(id)) names.set(id, id);
    const counts = new Map<string, number>();
    for (const label of names.values()) counts.set(label, (counts.get(label) ?? 0) + 1);
    const search = query.trim().toLocaleLowerCase();
    const matches = [...names].filter(([, label]) => label.toLocaleLowerCase().includes(search));
    return <fieldset className="fl-conn-group">
      <legend>{t(`flows.connectors.grant.${kind}`)} ({selected.length})</legend>
      {error ? <p role="alert">{errorText(error)}</p> : !entries ? <LoadingBar label={t("flows.loading")}/> : null}
      <div className="cn-grants">{matches.map(([id, label]) => <label className="fl-conn-check" key={id}>
        <input type="checkbox" checked={selected.includes(id)} onChange={event => setUsers({ ...users,
          [kind]: event.target.checked ? [...selected, id] : selected.filter(item => item !== id) })}/>{counts.get(label) === 1 ? label : label + " · " + id}
      </label>)}</div>
    </fieldset>;
  };
  return <Dialog title={account ? t("flows.connections.editTitle", { name: account.name ?? account.id }) : t("flows.connectors.organizationNew")}
    action={t("flows.connections.save")} disabled={!name.trim() || (requiresKey && !key.trim())} onSubmit={save} onClose={onClose}>
    <label className="fl-conn-field">{t("flows.mine.name")}<input value={name} maxLength={80} required onChange={event => setName(event.target.value)}/></label>
    {account?.state === "off" && <label className="fl-conn-check"><input type="checkbox" checked={reactivate}
      onChange={event => setReactivate(event.target.checked)}/>{t("flows.connectors.turnOnNamed", { name })}</label>}
    {acceptsKey && <label className="fl-conn-field">{t(requiresKey || !account?.secretSet ? "flows.connectors.key" : "flows.connectors.replaceKey")}
      <input type="password" autoComplete="off" value={key} required={requiresKey} onChange={event => setKey(event.target.value)}/></label>}
    <p>{t("flows.connectors.organizationHint")}</p>
    <label className="fl-conn-check"><input type="checkbox" checked={users.everyone}
      onChange={event => setUsers({ ...users, everyone: event.target.checked })}/>{t("flows.connections.everyoneChoice")}</label>
    {!users.everyone && <>
      <label className="fl-conn-field">{t("flows.connectors.findGrant")}<input type="search" value={query} onChange={event => setQuery(event.target.value)}/></label>
      {choices("people", people.value?.map(person => ({ id: person.userId, name: person.name })), people.error)}
      {choices("groups", groups.value, groups.error)}
      {choices("flows", flows.value?.map(flow => ({ id: flow.id, name: `${flow.name} · ${flow.owner.name}` })), flows.error)}
    </>}
  </Dialog>;
}
