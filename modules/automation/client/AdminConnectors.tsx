import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import type { ConnectorConnectionView, ConnectorView } from "@open-workspace/automation-contracts/connectors";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { formatWhen } from "@open-workspace/client-core/model";
import { errorText, Modal } from "@open-workspace/client-core/shell";
import { Check, Pencil, Plus, RotateCw, Trash2, Users } from "@open-workspace/client-core/ui/icons";
import { useLoaded } from "./api";
import "./flows.css";
import "./connectors.css";

/*
 * Admin › Apps › Connections (X8; AGF-022 to AGF-025, AGF-028): the organization's connectors to outside MCP servers.
 * An administrator adds a server, reads its tools, allows them one by one as reads and writes, and sees the tools the
 * server added or changed waiting to be allowed again; offers a connector to people and groups, who connect with
 * their own accounts; makes the organization's connections with an integration account; sees how many people
 * connected and turns one person's connection, or a server a person added, off; and decides whether people may add
 * servers of their own. A token is never shown. Every action is a capability of the automation module.
 *
 * No Google page was measured for this: it is laid out as the console's own tables and dialogs are, like Connections
 * for flows (docs/ui/flows.md, "Connections").
 */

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

export default function AdminConnectors() {
  const t = useT();
  const locale = useLocale();
  const connectors = useLoaded(() => callCapability<ConnectorView[]>("automation.admin.connector.list", {}), []);
  const setting = useLoaded(async () => (await callCapability<Setting[]>("admin.setting.list", { scope: "organization" })).find((entry) => entry.key === PEOPLE_ADD), []);
  const [editing, setEditing] = useState<ConnectorView | "new">();
  const [people, setPeople] = useState<ConnectorView>();
  const [removing, setRemoving] = useState<ConnectorView>();
  const [reading, setReading] = useState<string>();
  const [problem, setProblem] = useState("");
  const reload = () => { void connectors.reload(); void setting.reload(); };
  const act = async (work: () => Promise<unknown>) => {
    setProblem("");
    try { await work(); } catch (error) { setProblem(errorText(error)); }
    reload();
  };
  const allow = (connector: ConnectorView, names: string[]) => act(() => callCapability("automation.admin.connector.update", { id: connector.id, expectedVersion: connector.version, allow: names }));
  const refresh = async (connector: ConnectorView) => { setReading(connector.id); await act(() => callCapability("automation.admin.connector.refresh", { id: connector.id })); setReading(undefined); };
  const turn = (connector: ConnectorView, enabled: boolean) => act(() => callCapability("automation.admin.connector.update", { id: connector.id, expectedVersion: connector.version, enabled }));
  const mayAdd = setting.value?.effective.value === true;
  const all = connectors.value ?? [];
  const organizations = all.filter((connector) => !connector.addedBy);
  const added = all.filter((connector) => connector.addedBy);
  const waiting = all.flatMap((connector) => connector.operations.filter((operation) => operation.state === "new" || operation.state === "changed").map((operation) => ({ connector, operation })));
  const audience = (connector: ConnectorView) => connector.audience.everyone ? t("flows.connections.everyone")
    : t("flows.connections.some", { people: String(connector.audience.people.length), groups: String(connector.audience.groups.length) });

  return <section className="fl-admin">
    <h1>{t("flows.connectors.adminTitle")}</h1>
    <p className="ad-lead">{t("flows.connectors.adminLead")} <a href="#/admin/automation.connections">{t("flows.connectors.forFlows")}</a></p>
    {problem && <p className="ad-error" role="alert">{problem}</p>}
    {connectors.error ? <p className="ad-error" role="alert">{errorText(connectors.error)}</p> : null}

    <label className="fl-conn-check">
      <input type="checkbox" checked={mayAdd} disabled={!setting.value}
        onChange={(event) => void act(() => callCapability("admin.setting.change", { key: PEOPLE_ADD, value: event.target.checked, expectedVersion: setting.value?.own?.version ?? 0 }))}/>
      {t("flows.connectors.peopleAdd")}
    </label>

    <h2 id="cn-waiting">{t("flows.connectors.waitingTitle")}</h2>
    {!waiting.length ? <p className="ad-message">{t("flows.connectors.noneWaiting")}</p>
      : <table className="ad-table fl-conn-table" aria-labelledby="cn-waiting">
        <thead><tr><th>{t("flows.connectors.connector")}</th><th>{t("flows.connectors.tool")}</th><th>{t("flows.connectors.why")}</th><th>{t("flows.connectors.saysNow")}</th><th><span className="ad-hidden">{t("flows.admin.actions")}</span></th></tr></thead>
        <tbody>{waiting.map(({ connector, operation }) => <tr key={`${connector.id}:${operation.name}`}>
          <td>{connector.name}</td>
          <td><code className="ad-code">{operation.name}</code><span className="fl-conn-sub">{t(operation.reads ? "flows.connectors.reads" : "flows.connectors.writes")}</span></td>
          <td>{t(operation.state === "new" ? "flows.connectors.added" : "flows.connectors.changed")}</td>
          <td className="cn-held">{operation.allowedAs?.description !== undefined && operation.allowedAs.description !== operation.description && <del>{operation.allowedAs.description}</del>}<span>{operation.description}</span></td>
          <td className="fl-conn-actions"><button type="button" className="ad-button primary fl-conn-icon-button" aria-label={t("flows.connectors.allowNamed", { tool: operation.name, name: connector.name })}
            onClick={() => void allow(connector, [operation.name])}><Check size={16}/>{t("flows.connectors.allow")}</button></td>
        </tr>)}</tbody>
      </table>}

    <div className="fl-conn-heading">
      <h2 id="cn-list">{t("flows.connectors.connectors")}</h2>
      <button type="button" className="ad-button primary fl-conn-icon-button" onClick={() => setEditing("new")}><Plus size={18}/>{t("flows.connectors.addConnector")}</button>
    </div>
    {!connectors.value ? !connectors.error && <p className="ad-message" role="status">{t("flows.loading")}</p>
      : !organizations.length ? <p className="ad-message">{t("flows.connectors.none")}</p>
      : <table className="ad-table fl-conn-table" aria-labelledby="cn-list">
        <thead><tr><th>{t("flows.mine.name")}</th><th>{t("flows.connectors.signIn")}</th><th>{t("flows.connections.operations")}</th><th>{t("flows.connectors.offeredTo")}</th><th>{t("flows.connectors.connected")}</th><th>{t("flows.admin.status")}</th><th><span className="ad-hidden">{t("flows.admin.actions")}</span></th></tr></thead>
        <tbody>{organizations.map((connector) => <tr key={connector.id} className={connector.enabled ? undefined : "fl-conn-off"}>
          <td><strong>{connector.name}</strong><span className="fl-conn-sub">{connector.address}</span></td>
          <td>{t(`flows.connectors.signInKind.${connector.signIn.kind}`)}</td>
          <td>{connector.operations.filter((operation) => operation.state === "allowed").map((operation) => <code key={operation.name} className="ad-code fl-conn-operation" title={t(operation.reads ? "flows.connectors.reads" : "flows.connectors.writes")}>{operation.name}</code>)}
            {connector.waiting > 0 && <span className="fl-conn-sub">{t("flows.connectors.waitingCount", { count: String(connector.waiting) })}</span>}</td>
          <td>{audience(connector)}</td>
          <td>{connector.people}</td>
          <td>{!connector.enabled ? <span className="ad-status not_loaded">{t("flows.editor.off")}</span>
            : connector.health && !connector.health.ok ? <span className="fl-conn-problem"><span className="ad-status refused">{t("flows.connections.failing")}</span>{connector.health.message}</span>
            : <span className="ad-status" title={connector.health ? formatWhen(connector.health.at, locale) : undefined}>{t("flows.connections.working")}</span>}</td>
          <td className="fl-conn-actions">
            <button type="button" className="ad-button fl-conn-icon-button" disabled={reading !== undefined} aria-label={t("flows.connectors.refreshNamed", { name: connector.name })} onClick={() => void refresh(connector)}>
              <RotateCw size={16}/>{reading === connector.id ? t("flows.connections.testing") : t("flows.connectors.refresh")}</button>
            <button type="button" className="ad-button fl-conn-icon" aria-label={t("flows.connectors.peopleNamed", { name: connector.name })} title={t("flows.connectors.people")} onClick={() => setPeople(connector)}><Users size={16}/></button>
            <button type="button" className="ad-button fl-conn-icon" aria-label={t("flows.connections.editName", { name: connector.name })} title={t("flows.connections.edit")} onClick={() => setEditing(connector)}><Pencil size={16}/></button>
            <button type="button" className="ad-button fl-conn-icon" aria-label={t("flows.connections.removeName", { name: connector.name })} title={t("flows.connections.remove")} onClick={() => setRemoving(connector)}><Trash2 size={16}/></button>
          </td>
        </tr>)}</tbody>
      </table>}

    <h2 id="cn-added">{t("flows.connectors.addedTitle")}</h2>
    {!added.length ? <p className="ad-message">{t("flows.connectors.noneAdded")}</p>
      : <table className="ad-table fl-conn-table" aria-labelledby="cn-added">
        <thead><tr><th>{t("flows.mine.name")}</th><th>{t("flows.admin.owner")}</th><th>{t("flows.connections.operations")}</th><th>{t("flows.admin.status")}</th><th><span className="ad-hidden">{t("flows.admin.actions")}</span></th></tr></thead>
        <tbody>{added.map((connector) => <tr key={connector.id} className={connector.enabled ? undefined : "fl-conn-off"}>
          <td><strong>{connector.name}</strong><span className="fl-conn-sub">{connector.address}</span></td>
          <td>{connector.addedBy?.name}</td>
          <td>{connector.operations.filter((operation) => operation.state === "allowed").map((operation) => <code key={operation.name} className="ad-code fl-conn-operation">{operation.name}</code>)}</td>
          <td>{connector.enabled ? t("flows.connections.working") : t("flows.editor.off")}</td>
          <td className="fl-conn-actions"><button type="button" className="ad-button fl-conn-icon-button" aria-label={t(connector.enabled ? "flows.connectors.turnOffNamed" : "flows.connectors.turnOnNamed", { name: connector.name })}
            onClick={() => void turn(connector, !connector.enabled)}>{t(connector.enabled ? "flows.connectors.turnOff" : "flows.connectors.turnOn")}</button></td>
        </tr>)}</tbody>
      </table>}

    {editing && <ConnectorForm connector={editing === "new" ? undefined : editing} onClose={() => setEditing(undefined)} onDone={reload}/>}
    {people && <ConnectionsDialog connector={people} onClose={() => { setPeople(undefined); reload(); }}/>}
    {removing && <Dialog title={t("flows.connections.removeTitle", { name: removing.name })} action={t("flows.connections.remove")} onClose={() => setRemoving(undefined)}
      onSubmit={() => callCapability("automation.admin.connector.remove", { id: removing.id }).then(reload)}>
      <p>{t("flows.connectors.removeLead")}</p>
    </Dialog>}
  </section>;
}

/** Adding a connector, or changing one: where it is, how people sign in, who it is offered to, and which tools are allowed. */
function ConnectorForm({ connector, onClose, onDone }: { connector?: ConnectorView; onClose: () => void; onDone: () => void }) {
  const t = useT();
  const [name, setName] = useState(connector?.name ?? "");
  const [address, setAddress] = useState(connector?.address ?? "");
  const [kind, setKind] = useState(connector?.signIn.kind ?? "oauth");
  const [clientId, setClientId] = useState(connector?.signIn.kind === "oauth" ? connector.signIn.clientId : "");
  const [scope, setScope] = useState(connector?.signIn.kind === "oauth" ? connector.signIn.scope ?? "" : "");
  const [clientSecret, setClientSecret] = useState("");
  const [everyone, setEveryone] = useState(connector?.audience.everyone ?? false);
  const [chosenPeople, setChosenPeople] = useState<string[]>(connector?.audience.people ?? []);
  const [chosenGroups, setChosenGroups] = useState<string[]>(connector?.audience.groups ?? []);
  const [region, setRegion] = useState(connector?.data.region ?? "");
  const [own, setOwn] = useState(connector?.data.private ?? false);
  const [allowed, setAllowed] = useState<string[]>(connector?.operations.filter((operation) => operation.state === "allowed").map((operation) => operation.name) ?? []);
  const [enabled, setEnabled] = useState(connector?.enabled ?? true);
  const [members, setMembers] = useState<Member[]>([]);
  const [groups, setGroups] = useState<Group[]>([]);
  useEffect(() => {
    callCapability<Member[]>("organization.member.list", {}).then(setMembers, () => setMembers([]));
    callCapability<Group[]>("organization.group.list", {}).then(setGroups, () => setGroups([]));
  }, []);
  const toggle = (list: string[], id: string) => list.includes(id) ? list.filter((each) => each !== id) : [...list, id];
  const tools = connector?.operations.filter((operation) => operation.state !== "gone") ?? [];
  const submit = async () => {
    const signIn = kind === "oauth" ? { kind, clientId: clientId.trim(), ...(scope.trim() ? { scope: scope.trim() } : {}) } : { kind };
    const fields = { name: name.trim(), address: address.trim(), signIn, audience: { everyone, people: chosenPeople, groups: chosenGroups }, data: { private: own, region: region.trim() }, enabled, ...(clientSecret.trim() ? { clientSecret: clientSecret.trim() } : {}) };
    if (!connector) await callCapability("automation.admin.connector.create", fields);
    else {
      const before = connector.operations.filter((operation) => operation.state === "allowed").map((operation) => operation.name);
      await callCapability("automation.admin.connector.update", {
        id: connector.id, expectedVersion: connector.version, ...fields,
        allow: allowed.filter((each) => !before.includes(each)), disallow: before.filter((each) => !allowed.includes(each)),
      });
    }
    onDone();
  };
  return <Dialog title={connector ? t("flows.connections.editTitle", { name: connector.name }) : t("flows.connectors.addConnector")} action={connector ? t("flows.connections.save") : t("flows.connectors.add")}
    disabled={!name.trim() || !address.trim() || (kind === "oauth" && !clientId.trim())} onClose={onClose} onSubmit={submit}>
    {!connector && <p>{t("flows.connectors.addConnectorLead")}</p>}
    <label className="fl-conn-field">{t("flows.mine.name")}<input value={name} maxLength={80} onChange={(event) => setName(event.target.value)}/></label>
    <label className="fl-conn-field">{t("flows.connectors.address")}<input type="url" value={address} onChange={(event) => setAddress(event.target.value)}/></label>
    <label className="fl-conn-field">{t("flows.connectors.signIn")}
      <select value={kind} onChange={(event) => setKind(event.target.value as typeof kind)}>
        {(["oauth", "key", "none"] as const).map((each) => <option key={each} value={each}>{t(`flows.connectors.signInKind.${each}`)}</option>)}
      </select></label>
    {kind === "oauth" && <div className="fl-conn-fields">
      <label className="fl-conn-field">{t("flows.connections.clientId")}<input value={clientId} onChange={(event) => setClientId(event.target.value)}/></label>
      <label className="fl-conn-field">{t("flows.connections.scope")}<input value={scope} onChange={(event) => setScope(event.target.value)}/></label>
      <label className="fl-conn-field">{t("flows.connections.clientSecret")}<input type="password" autoComplete="off" value={clientSecret} onChange={(event) => setClientSecret(event.target.value)}/></label>
    </div>}
    <fieldset className="fl-conn-group">
      <legend>{t("flows.connectors.offeredTo")}</legend>
      <label className="fl-conn-check"><input type="checkbox" checked={everyone} onChange={(event) => setEveryone(event.target.checked)}/>{t("flows.connections.everyoneChoice")}</label>
      {!everyone && <div className="cn-choices">
        {groups.map((group) => <label key={`g:${group.id}`} className="fl-conn-check"><input type="checkbox" checked={chosenGroups.includes(group.id)} onChange={() => setChosenGroups(toggle(chosenGroups, group.id))}/>{t("flows.connections.groupNamed", { name: group.name })}</label>)}
        {members.map((member) => <label key={`u:${member.userId}`} className="fl-conn-check"><input type="checkbox" checked={chosenPeople.includes(member.userId)} onChange={() => setChosenPeople(toggle(chosenPeople, member.userId))}/>{member.name}</label>)}
      </div>}
    </fieldset>
    {connector && <fieldset className="fl-conn-group">
      <legend>{t("flows.connections.operations")}</legend>
      {!tools.length ? <p className="fl-conn-hint">{t("flows.connectors.noToolsYet")}</p> : <div className="cn-choices">
        {tools.map((operation) => <label key={operation.name} className="fl-conn-check" title={operation.description}>
          <input type="checkbox" checked={allowed.includes(operation.name)} onChange={() => setAllowed(toggle(allowed, operation.name))}/>
          {operation.name} · {t(operation.reads ? "flows.connectors.reads" : "flows.connectors.writes")}
        </label>)}
      </div>}
    </fieldset>}
    <fieldset className="fl-conn-group">
      <legend>{t("flows.connections.data")}</legend>
      <label className="fl-conn-check"><input type="checkbox" checked={own} onChange={(event) => setOwn(event.target.checked)}/>{t("flows.connections.private")}</label>
      <label className="fl-conn-field">{t("flows.connections.region")}<input value={region} maxLength={80} onChange={(event) => setRegion(event.target.value)}/></label>
    </fieldset>
    <label className="fl-conn-check"><input type="checkbox" checked={enabled} onChange={(event) => setEnabled(event.target.checked)}/>{t("flows.connections.enabled")}</label>
  </Dialog>;
}

/** The connections through a connector: each person's own, which an administrator turns off, and the organization's. */
function ConnectionsDialog({ connector, onClose }: { connector: ConnectorView; onClose: () => void }) {
  const t = useT();
  const listed = useLoaded(() => callCapability<ConnectorConnectionView[]>("automation.admin.connector.connections", { connector: connector.id }), [connector.id]);
  const [name, setName] = useState("");
  const [key, setKey] = useState("");
  const [problem, setProblem] = useState("");
  const act = async (work: () => Promise<unknown>) => {
    setProblem("");
    try { await work(); } catch (error) { setProblem(errorText(error)); }
    void listed.reload();
  };
  const signIn = (connection: ConnectorConnectionView) => act(async () => {
    const started = await callCapability<{ authorizationUrl?: string }>("automation.connector.connect", { connector: connector.id, connection: connection.id, returnTo: window.location.pathname });
    if (started.authorizationUrl) window.location.assign(started.authorizationUrl);
  });
  return <Dialog title={t("flows.connectors.peopleTitle", { name: connector.name })} onClose={onClose}>
    {problem && <p className="error" role="alert">{problem}</p>}
    {!listed.value ? <p role="status">{t("flows.loading")}</p> : !listed.value.length ? <p>{t("flows.connectors.nobodyConnected")}</p>
      : <table className="ad-table fl-conn-table" aria-label={t("flows.connectors.peopleTitle", { name: connector.name })}>
        <tbody>{listed.value.map((connection) => <tr key={connection.id}>
          <td>{connection.kind === "personal" ? connection.person?.name : connection.name}<span className="fl-conn-sub">{connection.kind === "personal" ? t("flows.connectors.personal") : t("flows.connectors.organization")}{connection.account ? ` · ${connection.account}` : ""}</span></td>
          <td>{t(`flows.connectors.state.${connection.state}`)}</td>
          <td className="fl-conn-actions">
            {connection.kind === "organization" && connector.signIn.kind === "oauth" && <button type="button" className="ad-button" onClick={() => void signIn(connection)}>{t("flows.connectors.signInIntegration")}</button>}
            {connection.state !== "off" && <button type="button" className="ad-button" aria-label={t("flows.connectors.turnOffNamed", { name: connection.person?.name ?? connection.name ?? connection.id })}
              onClick={() => void act(() => callCapability("automation.admin.connector.connection.update", { id: connection.id, expectedVersion: connection.version, enabled: false }))}>{t("flows.connectors.turnOff")}</button>}
          </td>
        </tr>)}</tbody>
      </table>}
    <fieldset className="fl-conn-group">
      <legend>{t("flows.connectors.organizationNew")}</legend>
      <label className="fl-conn-field">{t("flows.mine.name")}<input value={name} maxLength={80} onChange={(event) => setName(event.target.value)}/></label>
      {connector.signIn.kind === "key" && <label className="fl-conn-field">{t("flows.connectors.key")}<input type="password" autoComplete="off" value={key} onChange={(event) => setKey(event.target.value)}/></label>}
      <button type="button" className="ad-button" disabled={!name.trim()} onClick={() => void act(async () => {
        await callCapability("automation.admin.connector.connection.create", { connector: connector.id, name: name.trim(), users: {}, ...(key.trim() ? { key: key.trim() } : {}) });
        setName(""); setKey("");
      })}>{t("flows.connectors.organizationAdd")}</button>
      <p className="fl-conn-hint">{t("flows.connectors.organizationHint")}</p>
    </fieldset>
  </Dialog>;
}
