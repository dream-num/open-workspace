import { useEffect, useState, type FormEvent } from "react";
import type { AdminPageProps } from "@open-workspace/client-core/admin";
import { callCapability, CapabilityRefusal } from "@open-workspace/client-core/capabilities";
import { Dialog } from "@open-workspace/client-core/home/dialogs";
import { useT } from "@open-workspace/client-core/i18n";
import { useLiveEvents } from "@open-workspace/client-core/live";
import { ArrowLeft, Copy, RefreshCw } from "@open-workspace/client-core/ui/icons";
import type { PlatformSupport } from "@open-workspace/core/chat-platform";
import { chatPlatformCapabilities as ops, chatPlatformEvents, type ChatInstallation } from "@open-workspace/core/chat-platform-installations";
import "./apps.css";
import "./chat-platforms.css";

interface Platform { platform: string; supports: PlatformSupport }
interface Created { installation: ChatInstallation; manifest: Record<string, unknown>; requestUrl: string }
const home = "#/admin/p/identity.platforms";
const features = {
  identify: "identity.platformSetup.identify", privateReplies: "identity.platformSetup.privateReplies",
  threads: "identity.platformSetup.threads", editAnswer: "identity.platformSetup.editAnswer", states: "identity.platformSetup.states",
  directMessages: "identity.platformSetup.directMessages", files: "identity.platformSetup.files",
} satisfies Record<keyof PlatformSupport, string>;

function Status({ state }: Pick<ChatInstallation, "state">) {
  const t = useT();
  const style = { pending: "planned", off: "not_loaded", active: "" };
  return <span className={`ad-status ${style[state]}`}>{t(`identity.platformSetup.${state}`)}</span>;
}

export default function ChatPlatforms({ route }: AdminPageProps) {
  const t = useT();
  const [catalog, setCatalog] = useState<{ platforms: Platform[]; installations: ChatInstallation[] }>();
  const [created, setCreated] = useState<Created & { appName: string }>();
  const [revision, setRevision] = useState(0);
  const [failed, setFailed] = useState(false);
  const refresh = () => setRevision(value => value + 1);
  useLiveEvents([chatPlatformEvents.changed.type], refresh, refresh);
  useEffect(() => {
    let current = true;
    Promise.all([callCapability<Platform[]>(ops.platforms.id), callCapability<ChatInstallation[]>(ops.list.id)])
      .then(([platforms, installations]) => {
        if (current) { setCatalog({ platforms, installations }); setFailed(false); }
      }, () => { if (current) setFailed(true); });
    return () => { current = false; };
  }, [revision]);

  const back = <a className="id-platform-back" href={home}><ArrowLeft size={18}/>{t("identity.platformSetup.title")}</a>;
  if (failed) return <section className="id-platforms">{back}<p className="ad-error" role="alert">{t("identity.platformSetup.loadError")}</p>
    <button className="ad-button" onClick={refresh}>{t("identity.platformSetup.refresh")}</button></section>;
  if (!catalog) return <p role="status">{t("identity.platformSetup.loading")}</p>;
  const { platforms, installations } = catalog;
  if (route) {
    const row = installations.find(item => item.id === route);
    const platform = platforms.find(item => row ? item.platform === row.platform : route === `new/${encodeURIComponent(item.platform)}`);
    const add = (result: Created, appName: string) => {
      setCreated({ ...result, appName });
      setCatalog({ platforms, installations: [...installations.filter(item => item.id !== result.installation.id), result.installation] });
      location.replace(home + "/" + result.installation.id);
      refresh();
    };
    return <section className="id-platforms id-platform-detail">{back}
      {row ? <Installation key={row.id} row={row} platform={platform} config={created?.installation.id === row.id ? created : undefined}
        onUpdate={updated => {
          setCatalog({ platforms, installations: installations.map(item => item.id === updated.id ? updated : item) });
          refresh();
        }} refresh={refresh} onRemove={() => {
          setCatalog({ platforms, installations: installations.filter(item => item.id !== row.id) });
          setCreated(undefined);
          location.hash = home;
          refresh();
        }}/> : platform ? <Create key={platform.platform} platform={platform.platform} onCreate={add}/> :
          <p role="status">{t("identity.platformSetup.missing")}</p>}
    </section>;
  }
  return <div className="id-platforms">
    <a className="id-platform-back" href="#/admin/p/console.apps"><ArrowLeft size={18}/>{t("identity.platformSetup.apps")}</a>
    <h1>{t("identity.platformSetup.title")}</h1>
    <section className="ad-section">
      <h2>{t("identity.platformSetup.registered")}</h2>
      {!platforms.length ? <p>{t("identity.platformSetup.noPlatforms")}</p> : platforms.map(entry =>
        <div className="ad-card id-platform-card" key={entry.platform}>
          <div className="id-heading"><h3>{entry.platform}</h3><a className="ad-button primary" href={home + "/new/" + encodeURIComponent(entry.platform)}>{t("identity.platformSetup.setUp")}</a></div>
          <dl>{Object.entries(features).map(([key, label]) => <div key={key}>
            <dt>{t(label)}</dt><dd>{t(entry.supports[key as keyof PlatformSupport] ? "identity.platformSetup.supported" : "identity.platformSetup.unsupported")}</dd>
          </div>)}</dl>
        </div>)}
    </section>
    <section className="ad-section"><h2>{t("identity.platformSetup.installations")}</h2>
      {!installations.length ? <p>{t("identity.platformSetup.empty")}</p> : <div className="id-scroll"><table className="ad-table" aria-label={t("identity.platformSetup.installations")}>
        <thead><tr><th>{t("identity.platformSetup.installation")}</th><th>{t("identity.platformSetup.platform")}</th><th>{t("identity.platformSetup.status")}</th></tr></thead>
        <tbody>{installations.map(row => <tr key={row.id}><td><a href={home + "/" + row.id}>{row.installation}</a></td><td>{row.platform}</td><td><Status state={row.state}/></td></tr>)}</tbody>
      </table></div>}
    </section>
  </div>;
}

function Create({ platform, onCreate }: { platform: string; onCreate: (result: Created, appName: string) => void }) {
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
      onCreate(await callCapability<Created>(ops.create.id, { platform, appName, installation: String(fields.get("installation")).trim() }), appName);
    } catch (cause) {
      setError(cause instanceof CapabilityRefusal && cause.code === "not_configured" ? "identity.platformSetup.publicUrl" :
        cause instanceof CapabilityRefusal && cause.code === "conflict" ? "identity.platformSetup.conflict" : "identity.platformSetup.createError");
    } finally { setBusy(false); }
  }
  return <><h1>{t("identity.platformSetup.setupFor", { platform })}</h1>
    <form className="ad-card id-form" onSubmit={submit}>
      <h2>{t("identity.platformSetup.nameApp")}</h2>
      <label htmlFor="platform-name">{t("identity.platformSetup.appName")}</label><input id="platform-name" name="appName" required/>
      <label htmlFor="platform-installation">{t(platform === "slack" ? "identity.platformSetup.slackTeam" : "identity.platformSetup.installation")}</label>
      <input id="platform-installation" name="installation" required/>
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

function Installation({ row, platform, config, onUpdate, refresh, onRemove }: {
  row: ChatInstallation; platform?: Platform; config?: Created & { appName: string }; onUpdate: (row: ChatInstallation) => void; refresh: () => void; onRemove: () => void;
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
    const fields = Object.fromEntries([...new FormData(form)].filter(([, value]) => value !== ""));
    if (!Object.keys(fields).length) { setError("identity.platformSetup.enterValue"); return; }
    form.reset();
    void update(fields);
  }
  async function remove() {
    setBusy(true);
    setError("");
    try { await callCapability(ops.remove.id, { id: row.id }); onRemove(); }
    catch { setError("identity.platformSetup.removeError"); }
    finally { setBusy(false); }
  }
  return <>
    <h1>{config ? t("identity.platformSetup.setupFor", { platform: row.platform }) : row.installation}</h1>
    {config ? <section className="ad-card"><h2>{t("identity.platformSetup.nameApp")}</h2>
      <p>{config.appName} · {row.installation}</p></section> : <p className="ad-lead">{row.platform}</p>}
    <section className="ad-card"><h2>{t("identity.platformSetup.configuration")}</h2>
      {config && <p>{t("identity.platformSetup.copyInstructions")}</p>}
      {config ? <><CopyValue label={t("identity.platformSetup.manifest")} value={JSON.stringify(config.manifest, null, 2)}/>
        <CopyValue label={t("identity.platformSetup.address")} value={config.requestUrl}/></> : <p>{t("identity.platformSetup.creationOnly")}</p>}
    </section>
    <form className="ad-card id-form" onSubmit={save}><h2>{t("identity.platformSetup.credentials")}</h2>
      {platform?.supports.identify && <p>{t("identity.platformSetup.identifyOnSave", { platform: row.platform })}</p>}
      {(["signingSecret", "botToken"] as const).map(field => <fieldset key={field}>
        <label htmlFor={field}>{t(`identity.platformSetup.${field}`)}</label>
        <small id={field + "-state"}>{t(row[`${field}Set`] ? "identity.platformSetup.set" : "identity.platformSetup.notSet")}</small>
        <input id={field} name={field} type="password" autoComplete="new-password" aria-describedby={field + "-state"} disabled={busy}/>
      </fieldset>)}
      {platform?.supports.identify === false && <><label htmlFor="bot-id">{t("identity.platformSetup.botId")}</label>
        <input id="bot-id" name="botUserId" disabled={busy}/></>}
      <div><button className="ad-button primary" disabled={busy}>{t("identity.platformSetup.save")}</button></div>
    </form>
    <section className="ad-card"><div className="id-heading"><h2>{t("identity.platformSetup.status")}</h2>
      <button className="ad-button" onClick={refresh} disabled={busy}><RefreshCw size={16}/>{t("identity.platformSetup.refresh")}</button></div>
      <div role="status"><Status state={row.state}/> {row.botUserId ? t("identity.platformSetup.identified", { id: row.botUserId }) : t("identity.platformSetup.unidentified")}</div>
      <div className="id-actions">
        {row.state !== "active" && <button className="ad-button" disabled={busy || !row.signingSecretSet || !row.botTokenSet || !row.botUserId}
          onClick={() => void update({ state: "active" })}>{t("identity.platformSetup.activate")}</button>}
        <button className="ad-button" disabled={busy || row.state === "off"} onClick={() => void update({ state: "off" })}>{t("identity.platformSetup.turnOff")}</button>
        <button className="ad-button" disabled={busy} onClick={() => { setError(""); setRemoving(true); }}>{t("identity.platformSetup.remove")}</button></div>
    </section>
    {error && !removing && <p role="alert" className="ad-error">{t(error)}</p>}
    {removing && <Dialog title={t("identity.platformSetup.removeNamed", { name: row.installation })} className="id-dialog" onClose={() => { if (!busy) setRemoving(false); }}>
      <p>{t("identity.platformSetup.removeNote")}</p>{error && <p role="alert" className="ad-error">{t(error)}</p>}
      <div className="ad-actions"><button className="ad-button" disabled={busy} onClick={() => setRemoving(false)}>{t("identity.platformSetup.cancel")}</button>
        <button className="ad-button primary" disabled={busy} onClick={remove}>{t("identity.platformSetup.remove")}</button></div>
    </Dialog>}
  </>;
}
