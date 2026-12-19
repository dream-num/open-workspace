import { useEffect, useState, type FormEvent } from "react";
import type { AdminPageProps } from "@open-workspace/client-core/admin";
import { callCapability, CapabilityRefusal } from "@open-workspace/client-core/capabilities";
import { Dialog } from "@open-workspace/client-core/home/dialogs";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { displayFormats } from "@open-workspace/client-core/localization";
import { useLiveEvents } from "@open-workspace/client-core/live";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { ArrowLeft, Copy, RefreshCw } from "@open-workspace/client-core/ui/icons";
import type { PlatformSupport } from "@open-workspace/core/chat-platform";
import { chatPlatformCapabilities as ops, chatPlatformEvents, type ChatInstallation } from "@open-workspace/core/chat-platform-installations";
import { chatTargetCapabilities as targetOps, chatTargetEvents, type AdministeredTarget } from "@open-workspace/core/chat-platform-targets";
import { NewAppTarget, NewWebhook, TargetDetail, TargetsSection, type Webhook } from "./ChatTargets";
import "./apps.css";
import "./chat-platforms.css";

interface Platform { platform: string; supports: PlatformSupport; credentials: { id: string; secret: boolean }[]; installationFrom?: string; keptConnection?: boolean; privatePairing?: boolean }
interface Created { installation: ChatInstallation }
const home = "#/admin/p/identity.platforms";
const credentialInput = "credential.";
const features = {
  identify: "identity.platformSetup.identify", privateReplies: "identity.platformSetup.privateReplies",
  threads: "identity.platformSetup.threads", editAnswer: "identity.platformSetup.editAnswer", states: "identity.platformSetup.states",
  directMessages: "identity.platformSetup.directMessages", files: "identity.platformSetup.files", links: "identity.platformSetup.links",
} satisfies Record<keyof PlatformSupport, string>;
/** A message of the platform's own, or the fallback where the page has no words for that platform. */
function platformText(t: ReturnType<typeof useT>, id: string, fallback: string) {
  const text = t(id);
  return text === id ? fallback : text;
}
/** The platform's name, or its id where the page has none. */
const platformName = (t: ReturnType<typeof useT>, platform: string) => platformText(t, `identity.platformName.${platform}`, platform);
/** A credential's label in the platform's words, or its id where the page has none. */
const credentialLabel = (t: ReturnType<typeof useT>, platform: string, field: string) => platformText(t, `identity.platformCredential.${platform}.${field}`, field);
/** The platform's own name for the id an installation is made under, where the administrator names it on creating. */
const installationLabel = (t: ReturnType<typeof useT>, platform: string) => platformText(t, `identity.platformInstallation.${platform}`, t("identity.platformSetup.installation"));
/** How an installation is named on the page: the platform's id once it is known, and the app's name before. */
const titleOf = (row: ChatInstallation) => row.installation ?? row.appName;

function Status({ row }: { row: ChatInstallation }) {
  const t = useT();
  const locale = useLocale();
  const style = { pending: "planned", off: "not_loaded", active: "" };
  const label = row.state === "active" && row.verifiedAt === undefined ? "waiting" : row.state;
  const options = { dateStyle: "medium", timeStyle: "short" } as const;
  return <><span className={`ad-status ${style[row.state]}`}>{t(`identity.platformSetup.${label}`)}</span>
    {row.reason === "revoked" && row.revokedAt !== undefined && <span>{t("identity.platformSetup.revoked", {
      time: displayFormats()?.dateTime(row.revokedAt, options) ?? new Intl.DateTimeFormat(locale, options).format(row.revokedAt),
    })}</span>}</>;
}

/** Where a kept connection stands (BRG-061), on a platform that delivers over one. */
function Connection({ row }: { row: ChatInstallation }) {
  const t = useT();
  const locale = useLocale();
  const { connection } = row;
  if (!connection) return null;
  const options = { dateStyle: "medium", timeStyle: "short" } as const;
  const time = (at: number) => displayFormats()?.dateTime(at, options) ?? new Intl.DateTimeFormat(locale, options).format(at);
  const text = connection.state === "connected" ? connection.since !== undefined ? t("identity.platformSetup.connected", { time: time(connection.since) }) : t("identity.platformSetup.connectedNow")
    : connection.state === "reconnecting" ? t("identity.platformSetup.reconnecting", { reason: t(`identity.platformSetup.reason.${connection.reason ?? "dropped"}`) })
      : t("identity.platformSetup.connectionOff");
  return <><p className="id-connection" role="status" aria-label={t("identity.platformSetup.connection")}>
    <span className={`ad-status ${connection.state === "connected" ? "" : connection.state === "off" ? "not_loaded" : "planned"}`}>{t("identity.platformSetup.connection")}</span> {text}</p>
    {connection.notes?.map(note => <p className="id-connection" role="note" key={note}>{t(`identity.platformSetup.note.${note}`)}</p>)}</>;
}

export default function ChatPlatforms({ route }: AdminPageProps) {
  const t = useT();
  const [catalog, setCatalog] = useState<{ platforms: Platform[]; installations: ChatInstallation[]; targets: AdministeredTarget[]; webhooks: Webhook[] }>();
  const [revision, setRevision] = useState(0);
  const [failed, setFailed] = useState(false);
  const refresh = () => setRevision(value => value + 1);
  useLiveEvents([chatPlatformEvents.changed.type, chatPlatformEvents.connection.type, chatTargetEvents.changed.type], refresh, refresh);
  useEffect(() => {
    let current = true;
    Promise.all([callCapability<Platform[]>(ops.platforms.id), callCapability<ChatInstallation[]>(ops.list.id),
      callCapability<AdministeredTarget[]>(targetOps.list.id), callCapability<Webhook[]>(targetOps.webhooks.id)])
      .then(([platforms, installations, targets, webhooks]) => {
        if (current) { setCatalog({ platforms, installations, targets, webhooks }); setFailed(false); }
      }, () => { if (current) setFailed(true); });
    return () => { current = false; };
  }, [revision]);

  const back = <a className="id-platform-back" href={home}><ArrowLeft size={18}/>{t("identity.platformSetup.title")}</a>;
  if (failed) return <section className="id-platforms">
    {route ? back : <h1>{t("identity.platformSetup.title")}</h1>}
    <div className="ad-card">
      <p className="ad-error" role="alert">{t("identity.platformSetup.loadError")}</p>
      <div className="ad-actions"><button type="button" className="ad-button" onClick={refresh}>{t("identity.platformSetup.refresh")}</button></div>
    </div>
  </section>;
  if (!catalog) return <LoadingBar label={t("identity.platformSetup.loading")}/>;
  const { platforms, installations, targets, webhooks } = catalog;
  if (route.startsWith("targets/")) {
    const id = decodeURIComponent(route.slice("targets/".length));
    const show = (target: AdministeredTarget) => {
      setCatalog({ ...catalog, targets: [...targets.filter(item => item.id !== target.id), target] });
      location.replace(home + "/targets/" + encodeURIComponent(target.id));
      refresh();
    };
    const target = targets.find(item => item.id === id);
    return <section className="id-platforms id-platform-detail">{back}
      {id === "new/webhook" ? <NewWebhook webhooks={webhooks} onCreated={show}/>
        : id === "new/app" ? <NewAppTarget installations={installations} onCreated={show}/>
        : target ? <TargetDetail key={target.id} target={target} webhooks={webhooks} onChange={updated => {
          setCatalog({ ...catalog, targets: targets.map(item => item.id === updated.id ? updated : item) });
        }} onRemove={() => {
          setCatalog({ ...catalog, targets: targets.filter(item => item.id !== id) });
          location.hash = home;
          refresh();
        }}/> : <p role="status">{t("identity.platformTarget.missing")}</p>}
    </section>;
  }
  if (route) {
    const row = installations.find(item => item.id === route);
    const platform = platforms.find(item => row ? item.platform === row.platform : route === `new/${encodeURIComponent(item.platform)}`);
    const add = (result: Created) => {
      setCatalog({ ...catalog, installations: [...installations.filter(item => item.id !== result.installation.id), result.installation] });
      location.replace(home + "/" + result.installation.id);
      refresh();
    };
    return <section className="id-platforms id-platform-detail">{back}
      {row ? <Installation key={row.id} row={row} platform={platform}
        onUpdate={updated => {
          setCatalog({ ...catalog, installations: installations.map(item => item.id === updated.id ? updated : item) });
          refresh();
        }} refresh={refresh} onRemove={() => {
          setCatalog({ ...catalog, installations: installations.filter(item => item.id !== row.id) });
          location.hash = home;
          refresh();
        }}/> : platform ? <Create key={platform.platform} platform={platform.platform} installationFrom={platform.installationFrom} onCreate={add}/> :
          <p role="status">{t("identity.platformSetup.missing")}</p>}
    </section>;
  }
  return <div className="id-platforms">
    <h1>{t("identity.platformSetup.title")}</h1>
    <p className="ad-lead">{t("identity.platformSetup.lead")}</p>
    <section className="ad-section">
      <h2>{t("identity.platformSetup.registered")}</h2>
      {!platforms.length ? <p>{t("identity.platformSetup.noPlatforms")}</p> : platforms.map(entry =>
        <div className="ad-card id-platform-card" key={entry.platform}>
          <div className="id-heading"><h3>{platformName(t, entry.platform)}</h3><a className="ad-button primary" href={home + "/new/" + encodeURIComponent(entry.platform)}
            aria-label={t("identity.platformSetup.setupFor", { platform: platformName(t, entry.platform) })}>{t("identity.platformSetup.setUp")}</a></div>
          <dl>{Object.entries(features).map(([key, label]) => <div key={key}>
            <dt>{t(label)}</dt><dd>{t(entry.supports[key as keyof PlatformSupport] ? "identity.platformSetup.supported" : "identity.platformSetup.unsupported")}</dd>
          </div>)}</dl>
          {/* What the setup will ask for, in the order and with the labels the installation's form uses. */}
          <h4>{t("identity.platformSetup.credentials")}</h4>
          <dl aria-label={t("identity.platformSetup.credentialsOf", { platform: platformName(t, entry.platform) })}>{entry.credentials.map(field => <div key={field.id}>
            <dt>{credentialLabel(t, entry.platform, field.id)}</dt><dd>{t(field.secret ? "identity.platformSetup.secret" : "identity.platformSetup.notSecret")}</dd>
          </div>)}</dl>
        </div>)}
    </section>
    <section className="ad-section"><h2>{t("identity.platformSetup.installations")}</h2>
      {!installations.length ? <p>{t("identity.platformSetup.empty")}</p> : <div className="id-scroll"><table className="ad-table" aria-label={t("identity.platformSetup.installations")}>
        <thead><tr><th>{t("identity.platformSetup.installation")}</th><th>{t("identity.platformSetup.platform")}</th><th>{t("identity.platformSetup.status")}</th></tr></thead>
        <tbody>{installations.map(row => <tr key={row.id}><td><a href={home + "/" + row.id}>{titleOf(row)}</a></td><td>{platformName(t, row.platform)}</td><td><Status row={row}/></td></tr>)}</tbody>
      </table></div>}
    </section>
    <TargetsSection targets={targets} installations={installations.filter(row => row.state === "active")}/>
  </div>;
}

function Create({ platform, installationFrom, onCreate }: { platform: string; installationFrom?: string; onCreate: (result: Created) => void }) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const appName = String(fields.get("appName")).trim();
    setBusy(true);
    setError("");
    try {
      // A platform that takes the installation id from a credential is asked for it once, with the credentials.
      const installation = installationFrom === undefined ? { installation: String(fields.get("installation")).trim() } : {};
      onCreate(await callCapability<Created>(ops.create.id, { platform, appName, ...installation }));
    } catch (cause) {
      setError(cause instanceof CapabilityRefusal && cause.code === "not_configured" ? "identity.platformSetup.publicUrl" :
        cause instanceof CapabilityRefusal && cause.code === "conflict" ? "identity.platformSetup.conflict" : "identity.platformSetup.createError");
    } finally { setBusy(false); }
  }
  return <><h1>{t("identity.platformSetup.setupFor", { platform: platformName(t, platform) })}</h1>
    <form className="ad-card id-form" onSubmit={submit}>
      <h2>{t("identity.platformSetup.nameApp")}</h2>
      <label htmlFor="platform-name">{t("identity.platformSetup.appName")}</label><input id="platform-name" name="appName" required/>
      {installationFrom === undefined ? <>
        <label htmlFor="platform-installation">{installationLabel(t, platform)}</label>
        <input id="platform-installation" name="installation" required/>
      </> : <p>{t("identity.platformSetup.installationLater", { field: credentialLabel(t, platform, installationFrom) })}</p>}
      {error && <p className="ad-error" role="alert">{t(error)}</p>}
      <div><button className="ad-button primary" disabled={busy}>{t("identity.platformSetup.create")}</button></div>
    </form>
    <ol start={2} className="id-platform-next">
      <li>{t("identity.platformSetup.configuration")}</li>
      <li>{t("identity.platformSetup.credentials")}</li>
      <li>{t("identity.platformSetup.status")}</li>
    </ol></>;
}

function CopyValue({ label, value }: { label: string; value: string }) {
  const t = useT();
  const [result, setResult] = useState("");
  async function copy() {
    try { await navigator.clipboard.writeText(value); setResult("identity.platformSetup.copied"); }
    catch { setResult("identity.platformSetup.copyError"); }
  }
  return <div className="id-copy"><span>{label}</span><code aria-label={label}>{value}</code>
    <button className="ad-button" aria-label={t("identity.platformSetup.copyOf", { label })} onClick={copy}><Copy size={16}/>{t("identity.platformSetup.copy")}</button>
    {result && <small role="status">{t(result)}</small>}</div>;
}

function Installation({ row, platform, onUpdate, refresh, onRemove }: {
  row: ChatInstallation; platform?: Platform; onUpdate: (row: ChatInstallation) => void; refresh: () => void; onRemove: () => void;
}) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [removing, setRemoving] = useState(false);
  async function update(fields: object) {
    setBusy(true);
    setError("");
    try { onUpdate(await callCapability<ChatInstallation>(ops.update.id, { id: row.id, ...fields })); }
    catch { setError("identity.platformSetup.updateError"); }
    finally { setBusy(false); }
  }
  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const entered = [...new FormData(form)].filter(([, value]) => value !== "").map(([name, value]) => [name, String(value)] as const);
    if (!entered.length) { setError("identity.platformSetup.enterValue"); return; }
    // The connector declares the credentials, and the capability takes them as a map by their ids.
    const credentials = Object.fromEntries(entered.filter(([name]) => name.startsWith(credentialInput)).map(([name, value]) => [name.slice(credentialInput.length), value]));
    const botUserId = entered.find(([name]) => name === "botUserId")?.[1];
    form.reset();
    void update({ ...(Object.keys(credentials).length ? { credentials } : {}), ...(botUserId === undefined ? {} : { botUserId }) });
  }
  async function remove() {
    setBusy(true);
    setError("");
    try { await callCapability(ops.remove.id, { id: row.id }); onRemove(); }
    catch { setError("identity.platformSetup.removeError"); }
    finally { setBusy(false); }
  }
  return <>
    <h1>{titleOf(row)}</h1>
    <section className="ad-card"><div className="id-heading"><h2>{t("identity.platformSetup.status")}</h2>
      <button className="ad-button" onClick={refresh} disabled={busy}><RefreshCw size={16}/>{t("identity.platformSetup.refresh")}</button></div>
      <div role="status"><Status row={row}/> {row.botUserId ? t("identity.platformSetup.identified", { id: row.botUserId }) : t("identity.platformSetup.unidentified")}</div>
      <Connection row={row}/>
    </section>
    <section className="ad-card"><h2>{t("identity.platformSetup.nameApp")}</h2><p>{row.appName} · {platformName(t, row.platform)}</p></section>
    <section className="ad-card"><h2>{t("identity.platformSetup.configuration")}</h2>
      <p>{t("identity.platformSetup.copyInstructions")}</p>
      {platform?.privatePairing && <label><input type="checkbox" checked={Boolean(row.privateChannelMessages)} disabled={busy}
        onChange={event => void update({ privateChannelMessages: event.currentTarget.checked })}/> {t("identity.platformSetup.privateChannelMessages", { platform: platformName(t, row.platform) })}</label>}
      <CopyValue label={t("identity.platformSetup.manifest")} value={JSON.stringify(row.manifest, null, 2)}/>
      {platform?.keptConnection ? <p role="note">{t("identity.platformSetup.keptConnection", { platform: platformName(t, row.platform) })}</p> :
        row.requestUrl !== undefined ? <CopyValue label={t("identity.platformSetup.address")} value={row.requestUrl}/> :
          <p role="note">{t("identity.platformSetup.addressLater", { field: credentialLabel(t, row.platform, platform?.installationFrom ?? "") })}</p>}
    </section>
    <form className="ad-card id-form" onSubmit={save}><h2>{t("identity.platformSetup.credentials")}</h2>
      {platform?.supports.identify && <p>{t("identity.platformSetup.identifyOnSave", { platform: platformName(t, row.platform) })}</p>}
      {row.credentials.map(field => {
        const input = credentialInput + field.id, label = credentialLabel(t, row.platform, field.id);
        // One input for each credential the platform's connector declares. A platform this page has no words for shows the field's id.
        return <fieldset key={field.id}>
          <label htmlFor={input}>{label}</label>
          <small id={input + "-state"}>{field.set && field.value !== undefined ? t("identity.platformSetup.setTo", { value: field.value }) : t(field.set ? "identity.platformSetup.set" : "identity.platformSetup.notSet")}</small>
          <input id={input} name={input} type={field.secret ? "password" : "text"} autoComplete={field.secret ? "new-password" : "off"} aria-describedby={input + "-state"} disabled={busy}/>
        </fieldset>;
      })}
      {platform?.supports.identify === false && <><label htmlFor="bot-id">{t("identity.platformSetup.botId")}</label>
        <input id="bot-id" name="botUserId" disabled={busy}/></>}
      <div><button className="ad-button primary" disabled={busy}>{t("identity.platformSetup.save")}</button></div>
    </form>
    <div className="id-actions">
      {row.state === "off" ? <button className="ad-button" disabled={busy || (row.reason === "revoked" && row.credentials.some(field => !field.set))}
        onClick={() => void update({ state: "on" })}>{t("identity.platformSetup.turnOn")}</button> :
        <button className="ad-button" disabled={busy} onClick={() => void update({ state: "off" })}>{t("identity.platformSetup.turnOff")}</button>}
      <button className="ad-button" disabled={busy} onClick={() => { setError(""); setRemoving(true); }}>{t("identity.platformSetup.remove")}</button></div>
    {error && !removing && <p role="alert" className="ad-error">{t(error)}</p>}
    {removing && <Dialog title={t("identity.platformSetup.removeNamed", { name: titleOf(row) })} className="id-dialog" onClose={() => { if (!busy) setRemoving(false); }}>
      <p>{t("identity.platformSetup.removeNote")}</p>{error && <p role="alert" className="ad-error">{t(error)}</p>}
      <div className="ad-actions"><button className="ad-button" disabled={busy} onClick={() => setRemoving(false)}>{t("identity.platformSetup.cancel")}</button>
        <button className="ad-button primary" disabled={busy} onClick={remove}>{t("identity.platformSetup.remove")}</button></div>
    </Dialog>}
  </>;
}
