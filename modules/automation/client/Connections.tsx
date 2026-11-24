import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from "react";
import type { ConnectorView, OfferedConnector } from "@open-workspace/automation-contracts/connectors";
import type { AppPageProps } from "@open-workspace/client-core/apps";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { ProductBar } from "@open-workspace/client-core/home/bar";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { formatWhen } from "@open-workspace/client-core/model";
import { errorText, Modal } from "@open-workspace/client-core/shell";
import { Link, Plus } from "@open-workspace/client-core/ui/icons";
import "./connectors.css";

/*
 * Settings › Connections (X8; AGF-024, AGF-025, AGF-028): the outside services offered to the person, each with how
 * one connects, the operations allowed with which read and which write, the account connected and where it was used;
 * connecting by signing in with one's own account, signing in again and disconnecting; and, where the organization
 * allows it, MCP servers of one's own. Every action is a capability of the automation module; the page does nothing a
 * program cannot.
 *
 * Laid out as "Connect an AI assistant" is, after Google Account's "Your connections to third-party apps & services":
 * a title, a lead and a column of cards. It was not measured against Google's page (docs/ui/flows.md, "Connections").
 */

type Listed = { mayAdd: boolean; connectors: OfferedConnector[] };

export default function Connections({ app }: AppPageProps) {
  const t = useT();
  const locale = useLocale();
  const [listed, setListed] = useState<Listed>();
  const [problem, setProblem] = useState("");
  const [keyFor, setKeyFor] = useState<OfferedConnector>();
  const [adding, setAdding] = useState(false);
  // The service sent the person back here: the address says how the sign-in ended.
  const [landed] = useState(() => new URLSearchParams(window.location.hash.split("?")[1] ?? "").get("signIn") ?? "");
  const load = useCallback(() => {
    callCapability<Listed>("automation.connector.list", {}).then(setListed, (error: unknown) => setProblem(errorText(error)));
  }, []);
  useEffect(load, [load]);
  const act = async (work: () => Promise<unknown>) => {
    setProblem("");
    try { await work(); } catch (error) { setProblem(errorText(error)); }
    load();
  };
  const connect = async (connector: OfferedConnector) => {
    if (connector.signIn === "key") return setKeyFor(connector);
    await act(async () => {
      const started = await callCapability<{ authorizationUrl?: string }>("automation.connector.connect", { connector: connector.id, returnTo: window.location.pathname });
      // The person signs in at the service, which sends them back to the workspace to finish.
      if (started.authorizationUrl) window.location.assign(started.authorizationUrl);
    });
  };
  const state = (connector: OfferedConnector) => connector.connection ? t(`flows.connectors.state.${connector.connection.state}`) : t("flows.connectors.notConnected");

  return <div className="ph cn-shell">
    <ProductBar app={app}/>
    <main className="cn-page">
      <h1>{t("flows.connectors.title")}</h1>
      <p className="cn-lead">{t("flows.connectors.lead")}</p>
      {landed && <p className={landed === "connected" ? "cn-note" : "cn-error"} role="status">{t(landed === "connected" ? "flows.connectors.landedConnected" : "flows.connectors.landedNot")}</p>}
      {problem && <p className="cn-error" role="alert">{problem}</p>}
      {!listed ? !problem && <p role="status">{t("flows.loading")}</p>
        : !listed.connectors.length ? <p className="cn-note">{t("flows.connectors.noneOffered")}</p>
        : listed.connectors.map((connector) => <section key={connector.id} className="cn-card" aria-labelledby={`cn-${connector.id}`}>
          <header>
            <Link size={24}/>
            <div>
              <h2 id={`cn-${connector.id}`}>{connector.name}</h2>
              {connector.description && <p>{connector.description}</p>}
              <p className="cn-state" data-state={connector.enabled ? connector.connection?.state ?? "none" : "off"}>
                {connector.enabled ? state(connector) : t("flows.connectors.serverOff")}
                {connector.connection?.account ? ` · ${connector.connection.account}` : ""}
                {connector.own ? ` · ${t("flows.connectors.ownServer")}` : ""}
              </p>
            </div>
          </header>
          {connector.connection?.reason && <p className="cn-row cn-reason">{connector.connection.reason}</p>}
          <div className="cn-row">
            <h3>{t("flows.connectors.operations")}</h3>
            {connector.operations.length ? <ul className="cn-operations" aria-label={t("flows.connectors.operationsOf", { name: connector.name })}>
              {connector.operations.map((operation) => <li key={operation.name}>
                <code>{operation.title ?? operation.name}</code>
                <span className={operation.reads ? "cn-reads" : "cn-writes"}>{t(operation.reads ? "flows.connectors.reads" : "flows.connectors.writes")}</span>
              </li>)}
            </ul> : <p>{t("flows.connectors.noOperations")}</p>}
          </div>
          {connector.connection && <div className="cn-row">
            <h3>{t("flows.connectors.usedBy")}</h3>
            <p>{[...connector.connection.uses.flows.map((flow) => flow.name), ...connector.connection.uses.assistant ? [t("flows.connectors.assistantAt", { at: formatWhen(connector.connection.uses.assistant, locale) })] : []].join(", ") || t("flows.connectors.notUsed")}</p>
          </div>}
          {connector.organization.length > 0 && <p className="cn-row">{t("flows.connectors.organizationToo", { names: connector.organization.map((entry) => entry.name).join(", ") })}</p>}
          <div className="cn-actions">
            {connector.enabled && connector.signIn !== "none" && connector.connection?.state !== "off" && <button type="button" className="text-button"
              aria-label={t(connector.connection?.state === "connected" || connector.connection?.state === "lapsed" ? "flows.connectors.signInAgainTo" : "flows.connectors.connectTo", { name: connector.name })}
              onClick={() => void connect(connector)}>
              {t(connector.connection?.state === "connected" || connector.connection?.state === "lapsed" ? "flows.connectors.signInAgain" : "flows.connectors.connect")}
            </button>}
            {connector.connection && <button type="button" className="text-button" aria-label={t("flows.connectors.disconnectFrom", { name: connector.name })}
              onClick={() => void act(() => callCapability("automation.connector.disconnect", { connector: connector.id }))}>{t("flows.connectors.disconnect")}</button>}
            {connector.own && <button type="button" className="text-button" aria-label={t("flows.connectors.removeServerNamed", { name: connector.name })}
              onClick={() => void act(() => callCapability("automation.connector.delete", { id: connector.id }))}>{t("flows.connectors.removeServer")}</button>}
          </div>
        </section>)}

      {listed?.mayAdd && <section className="cn-card" aria-labelledby="cn-own">
        <header><Plus size={24}/><div><h2 id="cn-own">{t("flows.connectors.ownTitle")}</h2><p>{t("flows.connectors.ownLead")}</p></div></header>
        <div className="cn-actions"><button type="button" className="text-button" onClick={() => setAdding(true)}>{t("flows.connectors.addServer")}</button></div>
      </section>}
    </main>
    {keyFor && <KeyDialog connector={keyFor} onClose={() => setKeyFor(undefined)} onDone={load}/>}
    {adding && <AddServer onClose={() => setAdding(false)} onDone={load}/>}
  </div>;
}

function Dialog({ title, action, onClose, onSubmit, disabled, children }: { title: string; action: string; onClose: () => void; onSubmit: () => Promise<unknown>; disabled?: boolean; children: ReactNode }) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    try { await onSubmit(); onClose(); } catch (error) { setFailure(errorText(error)); setBusy(false); }
  };
  return <Modal className="file-dialog fl-conn-dialog" labelledBy="cn-dialog-title" onClose={onClose}>
    <form onSubmit={(event) => void submit(event)}>
      <h2 id="cn-dialog-title">{title}</h2>
      {children}
      {failure && <p className="error" role="alert">{failure}</p>}
      <div className="dialog-actions">
        <button type="button" className="text-button" onClick={onClose}>{t("flows.cancel")}</button>
        <button className="text-button" disabled={busy || disabled}>{action}</button>
      </div>
    </form>
  </Modal>;
}

/** A connector signed in to with a key: the person gives theirs, sealed at once and never shown again. */
function KeyDialog({ connector, onClose, onDone }: { connector: OfferedConnector; onClose: () => void; onDone: () => void }) {
  const t = useT();
  const [key, setKey] = useState("");
  return <Dialog title={t("flows.connectors.connectTo", { name: connector.name })} action={t("flows.connectors.connect")} disabled={!key.trim()} onClose={onClose}
    onSubmit={() => callCapability("automation.connector.connect", { connector: connector.id, key: key.trim() }).then(onDone)}>
    <p>{t("flows.connectors.keyLead")}</p>
    <label className="fl-conn-field">{t("flows.connectors.key")}<input type="password" autoComplete="off" value={key} onChange={(event) => setKey(event.target.value)}/></label>
  </Dialog>;
}

/**
 * An MCP server of one's own (AGF-025): its address and how one signs in. Its tools are read when it is added; the
 * person allows the ones listed, and the server serves them alone.
 */
function AddServer({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const t = useT();
  const [name, setName] = useState("");
  const [address, setAddress] = useState("");
  const [key, setKey] = useState("");
  return <Dialog title={t("flows.connectors.addServer")} action={t("flows.connectors.add")} disabled={!name.trim() || !address.trim()} onClose={onClose}
    onSubmit={async () => {
      const made = await callCapability<ConnectorView>("automation.connector.add", { name: name.trim(), address: address.trim(), signIn: key.trim() ? { kind: "key" } : { kind: "none" }, ...(key.trim() ? { key: key.trim() } : {}) });
      // What it lists is allowed for its person's own use: they chose to add this server.
      const tools = made.operations.filter((operation) => operation.state !== "gone").map((operation) => operation.name);
      if (tools.length) await callCapability("automation.connector.change", { id: made.id, expectedVersion: made.version, allow: tools });
      onDone();
    }}>
    <p>{t("flows.connectors.addLead")}</p>
    <label className="fl-conn-field">{t("flows.mine.name")}<input value={name} maxLength={80} onChange={(event) => setName(event.target.value)}/></label>
    <label className="fl-conn-field">{t("flows.connectors.address")}<input type="url" value={address} onChange={(event) => setAddress(event.target.value)}/></label>
    <label className="fl-conn-field">{t("flows.connectors.key")}<input type="password" autoComplete="off" value={key} onChange={(event) => setKey(event.target.value)}/></label>
    <p className="fl-conn-hint">{t("flows.connectors.keyHint")}</p>
  </Dialog>;
}
