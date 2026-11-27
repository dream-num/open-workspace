import { useEffect, useState, type FormEvent } from "react";
import type { AdminPageProps } from "@open-workspace/client-core/admin";
import { callCapability, CapabilityRefusal } from "@open-workspace/client-core/capabilities";
import { Dialog } from "@open-workspace/client-core/home/dialogs";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { displayFormats } from "@open-workspace/client-core/localization";
import { useLiveEvents } from "@open-workspace/client-core/live";
import { ArrowLeft, Copy, RefreshCw } from "@open-workspace/client-core/ui/icons";
import type { PlatformSupport } from "@open-workspace/core/chat-platform";
import { chatPlatformCapabilities as ops, chatPlatformEvents, type ChatInstallation } from "@open-workspace/core/chat-platform-installations";
import "./apps.css";
import "./chat-platforms.css";

interface Platform { platform: string; supports: PlatformSupport }
interface Created { installation: ChatInstallation }
const home = "#/admin/p/identity.platforms";
const features = {
  identify: "identity.platformSetup.identify", privateReplies: "identity.platformSetup.privateReplies",
  threads: "identity.platformSetup.threads", editAnswer: "identity.platformSetup.editAnswer", states: "identity.platformSetup.states",
  directMessages: "identity.platformSetup.directMessages", files: "identity.platformSetup.files", links: "identity.platformSetup.links",
} satisfies Record<keyof PlatformSupport, string>;
// A platform's own names for what an administrator enters, where they differ from the workspace's.
const feishuNames = { installation: "identity.platformSetup.feishuTenant", signingSecret: "identity.platformSetup.feishuSigning", botToken: "identity.platformSetup.feishuBot" };
const named: Record<string, { installation?: string; signingSecret?: string; botToken?: string }> = {
  slack: { installation: "identity.platformSetup.slackTeam" }, feishu: feishuNames, lark: feishuNames,
};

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

export default function ChatPlatforms({ route }: AdminPageProps) {
  const t = useT();
  const [catalog, setCatalog] = useState<{ platforms: Platform[]; installations: ChatInstallation[] }>();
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
    const add = (result: Created) => {
      setCatalog({ platforms, installations: [...installations.filter(item => item.id !== result.installation.id), result.installation] });
      location.replace(home + "/" + result.installation.id);
      refresh();
    };
    return <section className="id-platforms id-platform-detail">{back}
      {row ? <Installation key={row.id} row={row} platform={platform}
        onUpdate={updated => {
          setCatalog({ platforms, installations: installations.map(item => item.id === updated.id ? updated : item) });
          refresh();
        }} refresh={refresh} onRemove={() => {
          setCatalog({ platforms, installations: installations.filter(item => item.id !== row.id) });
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
        <tbody>{installations.map(row => <tr key={row.id}><td><a href={home + "/" + row.id}>{row.installation}</a></td><td>{row.platform}</td><td><Status row={row}/></td></tr>)}</tbody>
      </table></div>}
    </section>
  </div>;
}

function Create({ platform, onCreate }: { platform: string; onCreate: (result: Created) => void }) {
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
      onCreate(await callCapability<Created>(ops.create.id, { platform, appName, installation: String(fields.get("installation")).trim() }));
    } catch (cause) {
      setError(cause instanceof CapabilityRefusal && cause.code === "not_configured" ? "identity.platformSetup.publicUrl" :
        cause instanceof CapabilityRefusal && cause.code === "conflict" ? "identity.platformSetup.conflict" : "identity.platformSetup.createError");
    } finally { setBusy(false); }
  }
  return <><h1>{t("identity.platformSetup.setupFor", { platform })}</h1>
    <form className="ad-card id-form" onSubmit={submit}>
      <h2>{t("identity.platformSetup.nameApp")}</h2>
      <label htmlFor="platform-name">{t("identity.platformSetup.appName")}</label><input id="platform-name" name="appName" required/>
      <label htmlFor="platform-installation">{t(named[platform]?.installation ?? "identity.platformSetup.installation")}</label>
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
    <h1>{row.installation}</h1>
    <section className="ad-card"><div className="id-heading"><h2>{t("identity.platformSetup.status")}</h2>
      <button className="ad-button" onClick={refresh} disabled={busy}><RefreshCw size={16}/>{t("identity.platformSetup.refresh")}</button></div>
      <div role="status"><Status row={row}/> {row.botUserId ? t("identity.platformSetup.identified", { id: row.botUserId }) : t("identity.platformSetup.unidentified")}</div>
    </section>
    <section className="ad-card"><h2>{t("identity.platformSetup.nameApp")}</h2><p>{row.appName} · {row.platform}</p></section>
    <section className="ad-card"><h2>{t("identity.platformSetup.configuration")}</h2>
      <p>{t("identity.platformSetup.copyInstructions")}</p>
      <CopyValue label={t("identity.platformSetup.manifest")} value={JSON.stringify(row.manifest, null, 2)}/>
      <CopyValue label={t("identity.platformSetup.address")} value={row.requestUrl}/>
    </section>
    <form className="ad-card id-form" onSubmit={save}><h2>{t("identity.platformSetup.credentials")}</h2>
      {platform?.supports.identify && <p>{t("identity.platformSetup.identifyOnSave", { platform: row.platform })}</p>}
      {(["signingSecret", "botToken"] as const).map(field => <fieldset key={field}>
        <label htmlFor={field}>{t(named[row.platform]?.[field] ?? `identity.platformSetup.${field}`)}</label>
        <small id={field + "-state"}>{t(row[`${field}Set`] ? "identity.platformSetup.set" : "identity.platformSetup.notSet")}</small>
        <input id={field} name={field} type="password" autoComplete="new-password" aria-describedby={field + "-state"} disabled={busy}/>
      </fieldset>)}
      {platform?.supports.identify === false && <><label htmlFor="bot-id">{t("identity.platformSetup.botId")}</label>
        <input id="bot-id" name="botUserId" disabled={busy}/></>}
      <div><button className="ad-button primary" disabled={busy}>{t("identity.platformSetup.save")}</button></div>
    </form>
    <div className="id-actions">
      {row.state === "off" ? <button className="ad-button" disabled={busy || (row.reason === "revoked" && !row.botTokenSet)}
        onClick={() => void update({ state: "on" })}>{t("identity.platformSetup.turnOn")}</button> :
        <button className="ad-button" disabled={busy} onClick={() => void update({ state: "off" })}>{t("identity.platformSetup.turnOff")}</button>}
      <button className="ad-button" disabled={busy} onClick={() => { setError(""); setRemoving(true); }}>{t("identity.platformSetup.remove")}</button></div>
    {error && !removing && <p role="alert" className="ad-error">{t(error)}</p>}
    {removing && <Dialog title={t("identity.platformSetup.removeNamed", { name: row.installation })} className="id-dialog" onClose={() => { if (!busy) setRemoving(false); }}>
      <p>{t("identity.platformSetup.removeNote")}</p>{error && <p role="alert" className="ad-error">{t(error)}</p>}
      <div className="ad-actions"><button className="ad-button" disabled={busy} onClick={() => setRemoving(false)}>{t("identity.platformSetup.cancel")}</button>
        <button className="ad-button primary" disabled={busy} onClick={remove}>{t("identity.platformSetup.remove")}</button></div>
    </Dialog>}
  </>;
}
