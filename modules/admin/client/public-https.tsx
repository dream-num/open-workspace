import { displayDate, displayDateTime } from "@open-workspace/client-core/model";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { getLocale, useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import "./public-https.css";

type Provider = "cloudflare" | "alidns";
type TrustFormat = "cer" | "crt" | "mobileconfig" | "ps1" | "sh" | "command";
interface Settings {
  supported: boolean; version: number; configured: boolean; busy: string; startupFailure: boolean;
  domain?: string; email?: string; account?: string; port?: number; provider?: Provider; credentialSet?: boolean;
  serving?: { domain: string; port: number; fingerprint: string; expiresAt: string; restartNeeded: boolean };
  lan?: { ip: string; fingerprint: string };
  report?: { at: string; operation: string; result: string };
}

interface DeviceLink { url: string; fingerprint: string; expiresAt: string }
interface TrustArtifact { ip: string; format: TrustFormat; filename: string; contentType: string; encoding: "utf8" | "base64"; content: string; fingerprint: string }

function triggerDownload(artifact: TrustArtifact) {
  let blob: Blob;
  if (artifact.encoding === "base64") {
    const raw = atob(artifact.content);
    const bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
    blob = new Blob([bytes], { type: artifact.contentType });
  } else {
    blob = new Blob([artifact.content], { type: artifact.contentType });
  }
  const href = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = href;
  link.download = artifact.filename;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(href), 1000);
}

const TRUST_DOWNLOADS: readonly { format: TrustFormat; labelKey: string }[] = [
  { format: "mobileconfig", labelKey: "admin.https.downloadMacProfile" },
  { format: "command", labelKey: "admin.https.downloadMacScript" },
  { format: "ps1", labelKey: "admin.https.downloadWinScript" },
  { format: "cer", labelKey: "admin.https.downloadWinCert" },
  { format: "sh", labelKey: "admin.https.downloadLinuxScript" },
  { format: "crt", labelKey: "admin.https.downloadLinuxCert" },
];

function DeviceTrust({ lan }: { lan?: { ip: string; fingerprint: string } }) {
  const t = useT(), [format, setFormat] = useState("cer"), [ticket, setTicket] = useState<DeviceLink & { image: string }>();
  const [error, setError] = useState(""), [busy, setBusy] = useState(false);
  const [downloading, setDownloading] = useState<TrustFormat | "">("");
  const [downloaded, setDownloaded] = useState<{ filename: string; fingerprint: string }>();
  async function create() {
    setBusy(true); setError(""); setTicket(undefined);
    try {
      const { renderSVG } = await import("uqr");
      const issued = await callCapability<DeviceLink>("workspace.https.enroll", { format });
      setTicket({ ...issued, image: "data:image/svg+xml;charset=utf-8," + encodeURIComponent(renderSVG(issued.url, { border: 4 })) });
    } catch (e) { setError(errorText(e)); }
    finally { setBusy(false); }
  }
  async function download(selected: TrustFormat) {
    setDownloading(selected); setError("");
    try {
      const artifact = await callCapability<TrustArtifact>("workspace.https.trust", { format: selected });
      triggerDownload(artifact);
      setDownloaded({ filename: artifact.filename, fingerprint: artifact.fingerprint });
    } catch (e) { setError(errorText(e)); }
    finally { setDownloading(""); }
  }
  useEffect(() => {
    if (!ticket) return;
    const timer = setTimeout(() => setTicket(undefined), Math.max(0, Date.parse(ticket.expiresAt) - Date.now()));
    return () => clearTimeout(timer);
  }, [ticket]);
  return <section aria-labelledby="https-devices"><h3 id="https-devices">{t("admin.https.devices")}</h3>
    <p className="ad-hint">{t("admin.https.deviceHint")}</p>
    {lan ? <div className="ad-https-lan">
      <p>{t("admin.https.lanEnrolled", { ip: lan.ip })}</p>
      <p>SHA-256 <code>{lan.fingerprint}</code></p>
      <h4>{t("admin.https.desktopTrust")}</h4>
      <p className="ad-hint">{t("admin.https.desktopTrustHint")}</p>
      <div className="ad-https-downloads">
        {TRUST_DOWNLOADS.map(item => (
          <button key={item.format} type="button" className="ad-button" disabled={Boolean(downloading)}
            onClick={() => void download(item.format)}>{t(item.labelKey)}</button>
        ))}
      </div>
      {downloaded && <p role="status">{t("admin.https.downloaded", { filename: downloaded.filename })}</p>}
    </div> : <p className="ad-hint">{t("admin.https.lanNotEnrolled")}</p>}
    <h4>{t("admin.https.phoneQr")}</h4>
    <label className="ad-field">{t("admin.https.format")}<SelectControl className="ad-input" value={format} onChange={e => { setFormat(e.target.value); setTicket(undefined); }}>
      <option value="cer">{t("admin.https.cer")}</option><option value="mobileconfig">{t("admin.https.apple")}</option></SelectControl></label>
    <button type="button" className="ad-button" disabled={busy} onClick={() => void create()}>{t("admin.https.createQr")}</button>
    {error && <p className="ad-error" role="alert">{error}</p>}
    {ticket && <div className="ad-https-qr"><img width={176} height={176} src={ticket.image} alt={t("admin.https.qrAlt")}/>
      <p>{t("admin.https.qrUntil", { when: displayDate(ticket.expiresAt, getLocale(), { timeStyle: "medium" }) })}</p>
      <p><code>{ticket.url}</code></p>
      <p>SHA-256 <code>{ticket.fingerprint}</code></p></div>}
  </section>;
}

export default function PublicHttps() {
  const t = useT(), [state, setState] = useState<Settings>(), [error, setError] = useState(""), [pending, setPending] = useState(false);
  const [domain, setDomain] = useState(""), [email, setEmail] = useState(""), [port, setPort] = useState("8443");
  const [provider, setProvider] = useState<Provider>("cloudflare"), [account, setAccount] = useState(""), [credential, setCredential] = useState("");
  const [confirm, setConfirm] = useState<"production" | "disable">();
  const adopt = (value: Settings) => {
    setState(value); setDomain(value.domain ?? ""); setEmail(value.email ?? ""); setPort(String(value.port ?? 8443));
    setProvider(value.provider ?? "cloudflare"); setAccount(value.account ?? ""); setCredential(""); setConfirm(undefined);
  };
  const load = useCallback(() => callCapability<Settings>("workspace.https.get"), []);
  useEffect(() => { let current = true; void load().then(s => { if (current) adopt(s); }, e => { if (current) setError(errorText(e)); });
    return () => { current = false; }; }, [load]);
  useEffect(() => {
    if (!state?.busy) return;
    let current = true, timeout: ReturnType<typeof setTimeout>;
    async function poll() {
      try { const next = await load(); if (current) { setState(next); setError(""); if (next.busy) timeout = setTimeout(poll, 2000); } }
      catch (e) { if (current) { setError(errorText(e)); timeout = setTimeout(poll, 5000); } }
    }
    timeout = setTimeout(poll, 2000);
    return () => { current = false; clearTimeout(timeout); };
  }, [state?.busy, load]);
  async function change(id: string, input: Record<string, unknown>) {
    if (!state || pending) return;
    setPending(true); setError("");
    try { adopt(await callCapability<Settings>("workspace.https." + id, { version: state.version, ...input })); }
    catch (e) { setError(errorText(e)); }
    finally { setPending(false); }
  }
  function save(event: FormEvent) {
    event.preventDefault();
    void change("configure", { domain, email, provider, account: provider === "alidns" ? account : "", port: Number(port), ...(credential && { credential }) });
  }
  const changed = Boolean(state && (domain !== (state.domain ?? "") || email !== (state.email ?? "") || Number(port) !== (state.port ?? 8443) ||
    provider !== (state.provider ?? "cloudflare") || provider === "alidns" && account !== (state.account ?? "") || credential));
  const busy = pending || Boolean(state?.busy);
  return <div className="ad-https">
    <h1 id="https-title">{t("admin.admin.console.https.name")}</h1>
    {error && <p className="ad-error" role="alert">{error}</p>}
    {!state && !error && <LoadingBar label={t("admin.loading")}/>}
    {state && !state.supported && <p className="ad-lead">{t("admin.https.unsupported")}</p>}
    {state?.supported && <>
      {state.startupFailure && <p role="alert" className="ad-error">{t("admin.https.startup")}</p>}
      <form onSubmit={save}><fieldset disabled={busy} className="ad-https-fields">
        <legend>{t("admin.https.source")}</legend>
        <label className="ad-field">{t("admin.https.domain")}<input className="ad-input" required maxLength={253} value={domain} onChange={e => setDomain(e.target.value)}/></label>
        <label className="ad-field">{t("admin.https.email")}<input className="ad-input" required type="email" value={email} onChange={e => setEmail(e.target.value)}/></label>
        <label className="ad-field">{t("admin.https.provider")}<SelectControl className="ad-input" value={provider} onChange={e => { setProvider(e.target.value as Provider); setCredential(""); }}>
          <option value="cloudflare">{t("admin.https.cloudflare")}</option><option value="alidns">{t("admin.https.alidns")}</option></SelectControl></label>
        {provider === "alidns" && <label className="ad-field">{t("admin.https.account")}<input className="ad-input" required value={account} onChange={e => setAccount(e.target.value)}/></label>}
        <label className="ad-field">{t(provider === "alidns" ? "admin.https.secret" : "admin.https.token")}
          <input className="ad-input" type="password" autoComplete="new-password" value={credential} onChange={e => setCredential(e.target.value)}/></label>
        <p className="ad-hint">{t(state.credentialSet ? "admin.https.savedKey" : "admin.https.scope")}</p>
        <label className="ad-field">{t("admin.https.port")}<input className="ad-input" type="number" min={1} max={65535} required value={port} onChange={e => setPort(e.target.value)}/></label>
        <button type="submit" className="ad-button primary" disabled={!changed}>{t("admin.https.save")}</button>
      </fieldset></form>
      {state.configured && <section aria-label={t("admin.https.validation")}>
        <h3>{t("admin.https.validation")}</h3>
        <p className="ad-hint">{t("admin.https.external")}</p>
        <button className="ad-button" disabled={busy || changed} onClick={() => void change("issue", { action: "staging" })}>{t("admin.https.test")}</button>{" "}
        <button className="ad-button" disabled={busy || changed} onClick={() => setConfirm("production")}>{t("admin.https.issue")}</button>{" "}
        <button className="ad-button" disabled={busy || changed} onClick={() => setConfirm("disable")}>{t("admin.https.disable")}</button>
        {confirm && <div><p>{t(confirm === "disable" ? "admin.https.disableConfirm" : "admin.https.publishConfirm", { domain: state.domain ?? "", port: state.port ?? 8443 })}</p>
          <button className="ad-button" disabled={busy || changed} onClick={() => void (confirm === "disable" ? change("disable", {}) : change("issue", { action: "production" }))}>{t("admin.https.confirm")}</button>{" "}
          <button className="ad-button" onClick={() => setConfirm(undefined)}>{t("admin.https.cancel")}</button></div>}
        {state.busy && <p role="status">{t("admin.https.working")}</p>}
        {state.report && <p role="status">{t(state.report.operation === "staging" ? "admin.https.staging" : "admin.https.production")} · {displayDateTime(state.report.at)} · {t(`admin.https.result.${state.report.result}`)}</p>}
      </section>}
      {state.configured && <p><a href="#/admin/p/rtc.settings">{t("admin.https.mediaPorts")}</a></p>}
      {state.serving && <section><h3>{t("admin.https.live")}</h3>
        <p><code>https://{state.serving.domain}:{state.serving.port}</code></p>
        <p>{t("admin.https.expires", { when: displayDateTime(state.serving.expiresAt) })}</p>
        <p>SHA-256 <code>{state.serving.fingerprint}</code></p>
        {state.serving.restartNeeded && <p role="status">{t("admin.https.restart")}</p>}</section>}
      <DeviceTrust lan={state.lan}/>
    </>}
  </div>;
}
