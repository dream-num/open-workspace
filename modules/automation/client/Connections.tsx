import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from "react";
import { connectorSignIns, mcpProviders, type ConnectorSignInKind, type ConnectorView, type OfferedConnector } from "@open-workspace/automation-contracts/connectors";
import type {
  DataConnectionView, PersonalConnectionPolicy, PersonalOutboundWritePolicy,
} from "@open-workspace/automation-contracts/data-sync";
import { api } from "./api";
import { ProviderMark, RedirectUri, useMcpRegistration } from "./McpProvider";
import type { AppPageProps, ConnectionManagerProps } from "@open-workspace/client-core/apps";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { ProductBar } from "@open-workspace/client-core/home/bar";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { formatWhen } from "@open-workspace/client-core/model";
import { errorText, Modal } from "@open-workspace/client-core/shell";
import { Link, Plus } from "@open-workspace/client-core/ui/icons";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import "./flows.css";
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

type Provider = (typeof mcpProviders)[number];

// Only offer tokens that the hosted endpoint accepts as Authorization: Bearer.
const tokenGuides: Record<string, string> = {
  github: "https://github.com/settings/personal-access-tokens/new",
  linear: "https://linear.app/docs/mcp",
  monday: "https://developer.monday.com/api-reference/docs/integrate-with-monday-mcp",
  notion: "https://developers.notion.com/docs/get-started-with-mcp",
  stripe: "https://docs.stripe.com/mcp",
  intercom: "https://developers.intercom.com/docs/guides/mcp",
};

const tokenLabels: Record<string, string> = {
  github: "flows.connectors.personalToken",
  notion: "flows.connectors.notionToken",
  stripe: "flows.connectors.agentKey",
};

const clientGuides: Record<string, string> = {
  github: "https://github.com/github/github-mcp-server/blob/main/docs/host-integration.md",
  asana: "https://developers.asana.com/docs/integrating-with-asanas-mcp-server",
  hubspot: "https://developers.hubspot.com/ai-tools/mcp",
  salesforce: "https://developer.salesforce.com/docs/platform/hosted-mcp-servers/guide/setup-overview.html",
};

type Listed = { mayAdd: boolean; connectors: OfferedConnector[] };

export default function Connections({ app }: AppPageProps) {
  return <div className="ph cn-shell"><ProductBar app={app}/><ConnectionList/></div>;
}

export function ConnectionManager(props: ConnectionManagerProps) {
  return <ConnectionList manager={props}/>;
}

function ConnectionList({ manager }: { manager?: ConnectionManagerProps }) {
  const t = useT();
  const locale = useLocale();
  const [listed, setListed] = useState<Listed>();
  const [problem, setProblem] = useState("");
  const [keyFor, setKeyFor] = useState<OfferedConnector>();
  const [adding, setAdding] = useState<Provider | "custom">();
  const [checked, setChecked] = useState<Record<string, string>>({});
  // The service sent the person back here: the address says how the sign-in ended.
  const [landed] = useState(() => new URLSearchParams(window.location.hash.split("?")[1] ?? "").get("signIn") ?? "");
  const load = useCallback(() => {
    callCapability<Listed>("automation.connector.list", {}).then(setListed, (error: unknown) => setProblem(errorText(error)));
  }, []);
  useEffect(load, [load]);
  const act = async (work: () => Promise<unknown>) => {
    setProblem("");
    setChecked({});
    try { await work(); manager?.onChanged(); } catch (error) { setProblem(errorText(error)); }
    load();
  };
  const authorize = async (id: string) => {
    const { pathname, search, hash } = window.location;
    const started = await callCapability<{ authorizationUrl?: string }>("automation.connector.connect", { connector: id, returnTo: manager?.returnTo ?? pathname + search + hash });
    if (started.authorizationUrl) {
      manager?.beforeAuthorize();
      window.location.assign(started.authorizationUrl);
    }
  };
  const connect = async (connector: OfferedConnector) => {
    if (connector.signIn === "key") return setKeyFor(connector);
    await act(() => authorize(connector.id));
  };
  const check = (connector: string, connection: string) => act(async () => {
    const result = await callCapability<{ checkedAt: number; reads: number }>("automation.connector.check", { connector, connection });
    setChecked(previous => ({ ...previous, [connector]: t("flows.connectors.checked", { reads: result.reads, at: formatWhen(result.checkedAt, locale) }) }));
  });
  const updated = () => { load(); manager?.onChanged(); };
  const state = (connector: OfferedConnector) => {
    if (connector.connection) return t(`flows.connectors.state.${connector.connection.state}`);
    if (connector.organization.length) return t("flows.connectors.orgReady");
    return t(connector.signIn === "none" ? "flows.connectors.signInKind.none" : "flows.connectors.notConnected");
  };
  const shown = listed?.connectors.filter(connector => !manager || connector.kind === "mcp");
  const Heading = manager ? "h2" : "h1";

  const cards = <>
      <Heading id="cn-manager-title">{t("flows.connectors.title")}</Heading>
      <p className="cn-lead">{t("flows.connectors.lead")}</p>
      {landed && <p className={landed === "connected" ? "cn-note" : "cn-error"} role="status">{t(landed === "connected" ? "flows.connectors.landedConnected" : "flows.connectors.landedNot")}</p>}
      {problem && <p className="cn-error" role="alert">{problem}</p>}
      {!shown ? !problem && <p role="status">{t("flows.loading")}</p>
        : !shown.length && !listed?.mayAdd ? <p className="cn-note">{t("flows.connectors.noneOffered")}</p>
        : shown.map((connector) => <section key={connector.id} className="cn-card" aria-labelledby={`cn-${connector.id}`}>
          <header>
            {connector.providerId ? <ProviderMark id={connector.providerId}/> : <Link size={24}/>}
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
          {checked[connector.id] && <p className="cn-row" role="status">{checked[connector.id]}</p>}
          <div className="cn-actions">
            {connector.enabled && connector.kind === "mcp" && (connector.connection?.state === "connected" || connector.signIn === "none" && !connector.connection) && <button type="button" className="text-button"
              onClick={() => void check(connector.id, connector.connection?.id ?? connector.id)}>{t("flows.connectors.checkConnection")}</button>}
            {connector.enabled && connector.kind === "mcp" && connector.organization.map(link => <button type="button" className="text-button" key={link.id}
              onClick={() => void check(connector.id, link.id)}>{t("flows.connectors.checkNamed", { name: link.name })}</button>)}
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
        <div className="cn-providers">
          {mcpProviders.map(provider => <button type="button" key={provider.id} onClick={() => setAdding(provider)}>
            <ProviderMark id={provider.id} size={32}/>
            {provider.name}
            <span>{t(provider.registrationOrigin ? "flows.connectors.login" : provider.id === "github" ? "flows.connectors.personalToken" : "flows.connectors.appRequired")}</span>
          </button>)}
        </div>
        <div className="cn-actions"><button type="button" className="text-button" onClick={() => setAdding("custom")}>{t("flows.connectors.addServer")}</button></div>
      </section>}

      {!manager && <PersonalDataConnectionsSection/>}
    </>;
  return <>
    {manager ? !adding && !keyFor && <Modal className="file-dialog cn-manager" labelledBy="cn-manager-title" onClose={manager.onClose}>
      {cards}<div className="dialog-actions"><button type="button" className="text-button" onClick={manager.onClose}>{t("flows.connectors.close")}</button></div>
    </Modal> : <main className="cn-page">{cards}</main>}
    {keyFor && <KeyDialog connector={keyFor} onClose={() => setKeyFor(undefined)} onDone={updated}/>}
    {adding && <AddServer provider={adding === "custom" ? undefined : adding} onClose={() => setAdding(undefined)} onDone={async made => {
      setAdding(undefined);
      updated();
      if (made.signIn.kind === "oauth") await act(() => authorize(made.id));
    }}/>}
  </>;
}

function Dialog({ title, action, onClose, onSubmit, disabled, children }: { title: ReactNode; action: string; onClose: () => void; onSubmit: () => Promise<unknown>; disabled?: boolean; children: ReactNode }) {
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

function AddServer({ provider, onClose, onDone }: { provider?: Provider; onClose: () => void; onDone: (made: ConnectorView) => Promise<void> }) {
  const t = useT();
  const preset = provider?.name ?? "";
  const providerId = provider?.id ?? "";
  const [name, setName] = useState(preset);
  const [address, setAddress] = useState(provider?.address ?? "");
  const [key, setKey] = useState("");
  const [kind, setKind] = useState<ConnectorSignInKind>(providerId === "github" ? "key" : "oauth");
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const [scope, setScope] = useState("");
  const registration = useMcpRegistration(preset, address);
  const automatic = kind === "oauth" && registration.automatic;
  const title = provider ? <><ProviderMark id={provider.id}/>{t("flows.connectors.connectTo", { name: preset })}</> : t("flows.connectors.addServer");
  const action = !provider ? t("flows.connectors.add")
    : kind === "key" ? t("flows.connectors.verifyKey") : t("flows.connectors.continue", { name: preset });
  const nameField = <label className="fl-conn-field">{t("flows.mine.name")}<input value={name} maxLength={80} onChange={event => setName(event.target.value)}/></label>;
  const changeKind = (value: ConnectorSignInKind) => {
    setKind(value);
    setClientId(""); setClientSecret(""); setScope(""); setKey("");
    registration.reset();
  };
  return <Dialog title={title} action={action} disabled={!name.trim() || !address.trim() || kind === "oauth" && !automatic && !clientId.trim() || kind === "key" && !key.trim()} onClose={onClose}
    onSubmit={async () => {
      const signIn = kind === "oauth" && !automatic ? { kind, clientId: clientId.trim(), ...(scope.trim() ? { scope: scope.trim() } : {}) } : { kind };
      const made = await callCapability<ConnectorView>("automation.connector.add", { name: name.trim(), address: address.trim(), signIn,
        ...(kind === "key" ? { key: key.trim() } : {}), ...(kind === "oauth" && !automatic && clientSecret.trim() ? { clientSecret: clientSecret.trim() } : {}) });
      await onDone(made);
    }}>
    <p>{t("flows.connectors.addLead")}</p>
    {!provider && <>
      {nameField}
      <label className="fl-conn-field">{t("flows.connectors.address")}<input type="url" value={address} onChange={event => setAddress(event.target.value)}/></label>
      <label className="fl-conn-field">{t("flows.connectors.signIn")}<SelectControl value={kind} onChange={event => changeKind(event.target.value as ConnectorSignInKind)}>
        {connectorSignIns.map(signIn => <option key={signIn} value={signIn}>{t(`flows.connectors.signInKind.${signIn}`)}</option>)}
      </SelectControl></label>
    </>}
    {automatic && <p>{t("flows.connectors.loginHint", { name: preset })}</p>}
    {kind === "oauth" && !automatic && <>
      {clientGuides[providerId] && <p><a href={clientGuides[providerId]} target="_blank" rel="noopener noreferrer">{t("flows.connectors.setupGuide", { name: preset })}</a></p>}
      <RedirectUri/>
      <label className="fl-conn-field">{t("flows.connections.clientId")}<input value={clientId} autoComplete="off" onChange={event => setClientId(event.target.value)}/></label>
      <label className="fl-conn-field">{t("flows.connectors.optionalSecret")}<input type="password" autoComplete="off" value={clientSecret} onChange={event => setClientSecret(event.target.value)}/></label>
      <label className="fl-conn-field">{t("flows.connectors.optionalScope")}<input value={scope} onChange={event => setScope(event.target.value)}/></label>
    </>}
    {kind === "key" && <>
      {provider && <p>
        {providerId === "github" && <>{t("flows.connectors.githubHint")} </>}
        <a href={tokenGuides[providerId]} target="_blank" rel="noopener noreferrer">{t(providerId === "github" ? "flows.connectors.createToken" : "flows.connectors.tokenGuide")}</a>
      </p>}
      <label className="fl-conn-field">{t(provider ? tokenLabels[providerId] ?? "flows.connectors.accessToken" : "flows.connectors.key")}<input type="password" autoComplete="off" value={key} onChange={event => setKey(event.target.value)}/></label>
      {provider && <p className="fl-conn-hint">{t("flows.connectors.tokenHint", { name: preset })}</p>}
    </>}
    {provider && <details className="fl-conn-group">
      <summary>{t("flows.connectors.moreOptions")}</summary>
      {nameField}
      {kind === "oauth" && registration.choice}
      {tokenGuides[providerId] && <button type="button" className="text-button" onClick={() => changeKind(kind === "key" ? "oauth" : "key")}>
        {t(kind === "key" ? "flows.connectors.useOAuth" : "flows.connectors.useToken")}
      </button>}
    </details>}
  </Dialog>;
}

/**
 * Layer 3 — Personal data connections in Settings › Connections (BP52 section 4.1).
 * Members add personal read-only database or HTTP API connections when org/department policy allows.
 * Outbound writes through a personal connection obey the decision 0042 safety floor (explicit approval).
 */
function PersonalDataConnectionsSection() {
  const t = useT();
  const locale = useLocale();
  const [policy, setPolicy] = useState<{ allowed: boolean; policy: PersonalConnectionPolicy; outboundWritePolicy: PersonalOutboundWritePolicy; reason?: string }>();
  const [connections, setConnections] = useState<DataConnectionView[]>([]);
  const [adding, setAdding] = useState(false);
  const [busyId, setBusyId] = useState<string>();
  const [statusById, setStatusById] = useState<Record<string, string>>({});
  const [problem, setProblem] = useState("");

  const load = useCallback(() => {
    void Promise.all([
      api.personalDataPolicy().catch(() => undefined),
      api.dataConnections("personal").then((r) => r.connections, () => [] as DataConnectionView[]),
    ]).then(([pol, list]) => {
      if (pol) setPolicy(pol);
      setConnections(list);
    });
  }, []);
  useEffect(load, [load]);

  const test = async (conn: DataConnectionView) => {
    setBusyId(conn.id);
    setProblem("");
    try {
      const res = await api.testDataConnection(conn.id);
      setStatusById((prev) => ({
        ...prev,
        [conn.id]: res.ok
          ? res.message
          : t("flows.datasync.testFailed", { message: res.message ?? "" }),
      }));
      load();
    } catch (error) {
      setProblem(errorText(error));
    } finally {
      setBusyId(undefined);
    }
  };

  const remove = async (conn: DataConnectionView) => {
    setBusyId(conn.id);
    setProblem("");
    try {
      await api.deleteDataConnection(conn.id);
      load();
    } catch (error) {
      setProblem(errorText(error));
    } finally {
      setBusyId(undefined);
    }
  };

  return <section className="cn-card fl-ds-personal" aria-labelledby="cn-personal-data">
    <header>
      <Link size={24}/>
      <div>
        <h2 id="cn-personal-data">{t("flows.datasync.personal.title")}</h2>
        <p>{t("flows.datasync.personal.lead")}</p>
        {policy && <p className="fl-field-hint">
          {policy.allowed
            ? t("flows.datasync.personal.policyAllowed", { outbound: t(`flows.datasync.outbound.${policy.outboundWritePolicy}`) })
            : t("flows.datasync.personal.policyBlocked")}
        </p>}
      </div>
    </header>
    {problem && <p className="cn-error" role="alert">{problem}</p>}
    {connections.length === 0
      ? <p className="cn-row">{t("flows.datasync.personal.empty")}</p>
      : <div className="fl-ds-personal-list">
        {connections.map((conn) => <div key={conn.id} className="fl-ds-personal-item">
          <div>
            <strong>{conn.name}</strong>{" "}
            <span className="fl-badge">{t(`flows.datasync.kind.${conn.kind}`)}</span>
            <span className="fl-badge">{t(`flows.datasync.mode.${conn.accessMode}`)}</span>
            {!conn.enabled && <span className="fl-badge failed">{t("flows.datasync.disabled")}</span>}
            <div className="fl-conn-sub">{conn.address}</div>
            {conn.lastUsedAt && <div className="fl-conn-sub">{t("flows.datasync.lastUsed", { when: formatWhen(conn.lastUsedAt, locale), count: String(conn.runCount) })}</div>}
            {conn.disabledReason && <div className="fl-conn-sub">{conn.disabledReason}</div>}
            {statusById[conn.id] && <div className="fl-conn-sub" role="status">{statusById[conn.id]}</div>}
          </div>
          <div className="cn-actions">
            {conn.enabled && <button type="button" className="text-button" disabled={busyId === conn.id} onClick={() => void test(conn)}>{t("flows.datasync.test")}</button>}
            <button type="button" className="text-button" disabled={busyId === conn.id} onClick={() => void remove(conn)}>{t("flows.datasync.remove")}</button>
          </div>
        </div>)}
      </div>}
    {policy?.allowed && <div className="cn-actions">
      <button type="button" className="text-button" onClick={() => setAdding(true)}>{t("flows.datasync.personal.add")}</button>
    </div>}
    {adding && <AddPersonalDataConnectionDialog onClose={() => setAdding(false)} onDone={() => { setAdding(false); load(); }}/>}
  </section>;
}

function AddPersonalDataConnectionDialog({ onClose, onDone }: { onClose(): void; onDone(): void }) {
  const t = useT();
  const [name, setName] = useState("");
  const [kind, setKind] = useState<"http" | "postgres">("http");
  const [address, setAddress] = useState("");
  const [pgHost, setPgHost] = useState("");
  const [pgPort, setPgPort] = useState("5432");
  const [pgDatabase, setPgDatabase] = useState("");
  const [pgUser, setPgUser] = useState("");
  const [authHeader, setAuthHeader] = useState("Authorization");
  const [authScheme, setAuthScheme] = useState("Bearer");
  const [secret, setSecret] = useState("");

  const valid = Boolean(name.trim()) && (
    kind === "http" ? Boolean(address.trim())
      : Boolean(pgHost.trim() && pgDatabase.trim())
  );

  return <Dialog title={t("flows.datasync.personal.add")} action={t("flows.connectors.add")} disabled={!valid} onClose={onClose}
    onSubmit={async () => {
      const config = kind === "postgres"
        ? { host: pgHost.trim(), port: Number(pgPort) || 5432, database: pgDatabase.trim(), ...(pgUser.trim() ? { user: pgUser.trim() } : {}) }
        : { authKind: secret.trim() ? (authScheme.trim().toLowerCase() === "bearer" ? "bearer" : "header") : "none", ...(authHeader.trim() ? { headerName: authHeader.trim() } : {}) };
      await api.createDataConnection({
        layer: "personal",
        kind,
        name: name.trim(),
        accessMode: "read_only",
        address: kind === "postgres" ? `${pgHost.trim()}:${Number(pgPort) || 5432}/${pgDatabase.trim()}` : address.trim(),
        config,
        ...(secret.trim() ? { secret: secret.trim() } : {}),
      });
      onDone();
    }}>
    <p>{t("flows.datasync.personal.addLead")}</p>
    <label className="fl-conn-field">{t("flows.mine.name")}<input value={name} maxLength={120} onChange={(e) => setName(e.target.value)}/></label>
    <label className="fl-conn-field">{t("flows.datasync.kindLabel")}
      <SelectControl value={kind} onChange={(e) => setKind(e.target.value as "http" | "postgres")}>
        <option value="http">{t("flows.datasync.kind.http")}</option>
        <option value="postgres">{t("flows.datasync.kind.postgres")}</option>
      </SelectControl>
    </label>
    {kind === "http" && <>
      <label className="fl-conn-field">{t("flows.datasync.baseUrl")}<input type="url" value={address} placeholder={t("flows.datasync.placeholder.baseUrl")} onChange={(e) => setAddress(e.target.value)}/></label>
      <div className="fl-conn-fields">
        <label className="fl-conn-field">{t("flows.datasync.authHeader")}<input value={authHeader} onChange={(e) => setAuthHeader(e.target.value)}/></label>
        <label className="fl-conn-field">{t("flows.datasync.authScheme")}<input value={authScheme} onChange={(e) => setAuthScheme(e.target.value)}/></label>
      </div>
    </>}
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
    <label className="fl-conn-field">{t("flows.datasync.secret")}<input type="password" autoComplete="off" value={secret} onChange={(e) => setSecret(e.target.value)}/></label>
    <p className="fl-conn-hint">{t("flows.datasync.secretHint")}</p>
  </Dialog>;
}
