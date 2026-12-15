import { useEffect, useRef, useState } from "react";
import { importImapProviders, type ImportImapProvider, type MailImportView } from "@open-workspace/core/mail-import";
import { callCapability, CapabilityRefusal } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { PrivateImportLogin } from "./PrivateImportLogin.tsx";
import "./mail-import.css";
import type { MailOverview } from "@open-workspace/mail-contracts";

type ImportProps = { overview: MailOverview; members: { userId: string; name: string }[]; mailbox?: never } | { mailbox: string; overview?: never; members?: never };

export function MailImports({ overview, members, mailbox }: ImportProps) {
  const t = useT();
  const sources = (overview?.connected?.accounts ?? []).filter(account => account.provider === "imap" && account.state === "active");
  const [source, setSource] = useState(""), [adminTarget, setTarget] = useState("");
  const [imports, setImports] = useState<MailImportView[]>([]), [error, setError] = useState(""), [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState<{ id: string; revision: number }>();
  const [loaded, setLoaded] = useState(false), [refresh, setRefresh] = useState(0);
  const [owner, setOwner] = useState(""), [privateAddress, setPrivateAddress] = useState(""), [host, setHost] = useState("");
  const [security, setSecurity] = useState("tls"), [port, setPort] = useState("993");
  const [imapProvider, setImapProvider] = useState<ImportImapProvider | "">("");
  const preset = imapProvider ? importImapProviders[imapProvider] : undefined;
  const sourceServer = preset ? { host: preset.host, security: "tls", port: 993 } : { host: host.trim(), security, port: Number(port) };
  const personal = mailbox !== undefined, separate = personal || source === "private";
  const authorizationIssue = /(?:[?&]import=|\/import-)(denied|failed)$/.test(location.hash);
  const target = mailbox ?? adminTarget;
  const [canStart, setCanStart] = useState(!personal);
  const creation = useRef<{ pair: string; id: string } | undefined>(undefined);
  const pending = imports.some(item => item.pending);
  const generation = useRef(0);
  useEffect(() => {
    let mounted = true;
    const load = async () => {
      const request = ++generation.current;
      try {
        const answer = mailbox === undefined
          ? { canStart: true, imports: await callCapability<MailImportView[]>("mail.import.list") }
          : await callCapability<{ canStart: boolean; imports: MailImportView[] }>("mail.import.personal.list", { target: mailbox });
        if (mounted && request === generation.current) { setImports(answer.imports); setCanStart(answer.canStart); setLoaded(true); }
      } catch (failure) { if (mounted && request === generation.current) setError(errorText(failure)); }
    };
    void load();
    const timer = pending ? window.setInterval(() => void load(), 1500) : undefined;
    return () => { mounted = false; window.clearInterval(timer); };
  }, [pending, refresh, mailbox]);
  function received(item: MailImportView) {
    generation.current++;
    setImports(rows => [...rows.filter(row => row.id !== item.id), item].sort((a, b) => a.id.localeCompare(b.id)));
    setConfirm(undefined);
  }
  async function run(operation: string, input: object) {
    setBusy(true);
    setError("");
    try {
      const item = await callCapability<MailImportView>(`mail.import.${personal ? "personal." : ""}${operation}`, personal ? { ...input, target } : input);
      received(item);
      if (operation === "create") {
        creation.current = undefined;
        setTarget("");
      }
      setConfirm(undefined);
    } catch (failure) {
      setError(errorText(failure));
      if (failure instanceof CapabilityRefusal && failure.code === "conflict") {
        setConfirm(undefined);
        setRefresh(value => value + 1);
      }
    } finally { setBusy(false); }
  }
  const selected = sources.find(account => JSON.stringify([account.user, account.address]) === source);
  const targets = [...new Set([...(overview?.bindings ?? []), ...(overview?.testMailboxes ?? [])].map(mailbox => mailbox.address))];
  return <>
    {authorizationIssue && <p role="alert" className="ad-error">{t("mail.import.authorizeAgain")}</p>}
    {!personal && <details className="mail-import-cutover"><summary>{t("mail.import.cutover")}</summary>
      <ol>
        <li>{t("mail.import.cutover.sample")}</li>
        <li>{t("mail.import.cutover.ttl")}</li>
        <li>{t("mail.import.cutover.preflight")}</li>
        <li>{t("mail.import.cutover.switch")}</li>
        <li>{t("mail.import.cutover.delivery")}</li>
        <li>{t("mail.import.cutover.end")}</li>
      </ol>
    </details>}
    {personal && <p>{t("mail.import.toPersonal", { address: target })}</p>}
    {personal && loaded && !canStart && <p role="status">{t("mail.import.personalUnavailable")}</p>}
    {(!personal || canStart) && <form className="ad-form" onSubmit={event => {
      event.preventDefault();
      if (!loaded || !canStart || (!separate && !selected) || !target.trim()) return;
      const input = separate ? { ...(personal ? {} : { sourceOwner: owner }), source: privateAddress.trim(), sourceServer, ...(imapProvider && { imapProvider }) }
        : { sourceOwner: selected!.user, source: selected!.address };
      const pair = JSON.stringify([input, target.trim()]);
      if (creation.current?.pair !== pair) creation.current = { pair, id: crypto.randomUUID() };
      void run("create", { id: creation.current.id, ...input, target: target.trim() });
    }}>
      {!personal && <label className="ad-field">{t("mail.import.source")}<SelectControl required value={source} onChange={event => setSource(event.target.value)}>
        <option value="">{t("mail.import.choose")}</option>
        <option value="private">{t("mail.import.separate")}</option>
        {sources.map(account => <option key={JSON.stringify([account.user, account.address])} value={JSON.stringify([account.user, account.address])}>{account.name} · {account.address}</option>)}
      </SelectControl></label>}
      {separate && <>
        {members && <label className="ad-field">{t("mail.import.person")}<SelectControl required value={owner} onChange={event => setOwner(event.target.value)}>
          <option value="">{t("mail.import.choose")}</option>{members.map(person => <option value={person.userId} key={person.userId}>{person.name}</option>)}
        </SelectControl></label>}
        <label className="ad-field">{t("mail.import.oldAddress")}<input required type="email" value={privateAddress} onChange={event => setPrivateAddress(event.target.value)}/></label>
        <label className="ad-field">{t("mail.import.imapProvider")}<SelectControl value={imapProvider} onChange={event => setImapProvider(event.target.value as ImportImapProvider | "")}>
          <option value="">{t("mail.import.customImap")}</option><option value="gmail">{t("mail.add.gmail")}</option><option value="microsoft">{t("mail.add.microsoft")}</option>
        </SelectControl></label>
        {preset && <p className="ad-hint">{t("mail.import.allowedHost", { host: preset.host })}</p>}
        <label className="ad-field">{t("mail.import.host")}<input required readOnly={Boolean(preset)} value={preset?.host ?? host} onChange={event => setHost(event.target.value)}/></label>
        <label className="ad-field">{t("mail.import.transport")}<SelectControl disabled={Boolean(preset)} value={sourceServer.security} onChange={event => {
          setSecurity(event.target.value); setPort(event.target.value === "tls" ? "993" : "143");
        }}><option value="tls">TLS</option><option value="starttls">STARTTLS</option><option value="none">{t("mail.import.loopback")}</option></SelectControl></label>
        <label className="ad-field">{t("mail.import.port")}<input required type="number" min="1" max="65535" readOnly={Boolean(preset)} value={preset ? 993 : port} onChange={event => setPort(event.target.value)}/></label>
      </>}
      {!personal && <><label className="ad-field">{t("mail.import.target")}<input required type="email" value={target} list="mail-import-targets" onChange={event => setTarget(event.target.value)}/></label>
      <datalist id="mail-import-targets">{targets.map(address => <option key={address} value={address}/>)}</datalist></>}
      <button className="ad-button" disabled={!loaded || busy || !(separate ? (personal || owner) && privateAddress.trim() && sourceServer.host : selected) || !target.trim()}>{t(separate ? "mail.import.prepare" : "mail.import.test")}</button>
    </form>}
    {!separate && !sources.length && <p className="ad-hint">{t("mail.import.noSource")}</p>}
    {error && <p role="alert" className="ad-error">{error}</p>}
    {!loaded && error && <button className="ad-button" onClick={() => { setError(""); setRefresh(value => value + 1); }}>{t("mail.compose.tryAgain")}</button>}
    {imports.map(item => <section key={item.id} data-import-id={item.id} aria-label={item.source + " → " + item.target}>
      <h3>{item.source} → {item.target}</h3>
      <p role="status">{t(`mail.import.state.${item.state}`)}{item.pending && " · " + t(`mail.import.pending.${item.pending}`)}{item.reason && " · " + t(`mail.import.reason.${item.reason}`)}</p>
      {canStart && item.privateSource && (item.state === "awaiting_source" || item.reason === "reconnect") && <PrivateImportLogin personal={personal} item={item} onReady={received}/>}
      {item.folders.length > 0 && <table className="ad-table mail-import-counts"><thead><tr>
        {["folder", "sourceCount", "targetCount", "copied", "skipped", "failed"].map(key => <th key={key}>{t(`mail.import.${key}`)}</th>)}
      </tr></thead><tbody>{item.folders.map(folder => <tr key={folder.folder}><th scope="row">{folder.folder}</th>
        {(["source", "target", "copied", "skipped", "failed"] as const).map(key => <td key={key}><span className="mail-import-count-label" aria-hidden="true">
          {t(`mail.import.${key === "source" || key === "target" ? key + "Count" : key}`)}</span>{folder[key]}</td>)}</tr>)}</tbody></table>}
      {item.failures.length > 0 && <ul>{item.failures.map(failure => <li key={failure.folder + "-" + failure.uid}>
        {t("mail.import.failure", { folder: failure.folder, uid: failure.uid, size: failure.size, reason: t(`mail.import.reason.${failure.reason}`) })}</li>)}</ul>}
      {item.state !== "ended" && <div className="ad-actions">
        {canStart && !item.pending && item.state !== "awaiting_source" && <button className="ad-button" disabled={busy} onClick={() => void run("run", { id: item.id, revision: item.revision })}>{t(item.state === "ready" ? "mail.import.start" : "mail.import.again")}</button>}
        {canStart && !item.pending && item.failures.length > 0 && <button className="ad-button" disabled={busy} onClick={() => void run("retry", { id: item.id, revision: item.revision })}>{t("mail.import.retry")}</button>}
        {(item.pending === "run" || item.pending === "retry") && <button className="ad-button" disabled={busy} onClick={() => void run("stop", { id: item.id, revision: item.revision })}>{t("mail.import.stop")}</button>}
        {item.pending !== "end" && <button className="ad-button" disabled={busy} onClick={() => setConfirm({ id: item.id, revision: item.revision })}>{t("mail.import.end")}</button>}
      </div>}
      {confirm?.id === item.id && <div><p>{t("mail.import.eraseHelp")}</p><div className="ad-actions">
        <button className="ad-button" disabled={busy} onClick={() => void run("end", confirm)}>{t("mail.import.erase")}</button>
        <button className="ad-button" disabled={busy} onClick={() => setConfirm(undefined)}>{t("mail.import.cancel")}</button>
      </div></div>}
    </section>)}
  </>;
}
