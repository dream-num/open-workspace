import { useCallback, useEffect, useId, useState, type FormEvent } from "react";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { Dialog } from "@open-workspace/client-core/home/dialogs";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { displayFormats } from "@open-workspace/client-core/localization";
import { errorText } from "@open-workspace/client-core/shell";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { signInServiceRoutes, ssoAppCapabilities as ops, ssoClaims, type SsoApp, type SsoAppIssue, type SsoClaim } from "@open-workspace/core/sign-in-service";
import { ssoAppTemplates } from "@open-workspace/core/sso";
import "./apps.css";

/*
 * Apps › Web and mobile apps (K8, ACC-009) and the relying-party section of Security › Single sign-on (BP18, ADP-060):
 * the company's tools that sign the organization's members in with their workspace account over OpenID Connect.
 * An administrator adds a tool (optionally starting from a standard OIDC catalog template) with its name, redirect/logout
 * addresses, and allowed claims; the client secret is shown once in the dialog after creation or rotation and never again.
 */

type Draft = { name: string; uri: string; redirectUris: string; logoutUris: string; claims: SsoClaim[]; kind: "confidential" | "public" };
const claimMessage: Record<SsoClaim, string> = { profile: "identity.sso.claimProfile", email: "identity.sso.claimEmail", groups: "identity.sso.claimGroups" };
/** One address per line, as the administrator typed them. */
const lines = (text: string) => text.split(/\s+/).map((line) => line.trim()).filter(Boolean);

export function SignInAppsSection() {
  const t = useT();
  const locale = useLocale();
  const when = (time: number) => displayFormats()?.dateTime(time, { dateStyle: "medium", timeStyle: "short" })
    ?? new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(time);
  const [apps, setApps] = useState<SsoApp[]>();
  const [issuer, setIssuer] = useState("");
  const [copiedDiscovery, setCopiedDiscovery] = useState(false);
  const [failure, setFailure] = useState("");
  const [editing, setEditing] = useState<SsoApp | "new">();
  const [removing, setRemoving] = useState<SsoApp>();
  const [rotating, setRotating] = useState<SsoApp>();
  const [issued, setIssued] = useState<SsoAppIssue>();

  const load = useCallback(() => {
    callCapability<{ apps: SsoApp[]; issuer: string }>(ops.list.id, {}).then((answer) => { setApps(answer.apps); setIssuer(answer.issuer); }, (error: unknown) => setFailure(errorText(error)));
  }, []);
  useEffect(load, [load]);

  async function toggle(app: SsoApp) {
    setFailure("");
    try {
      await callCapability(ops.update.id, { id: app.id, expectedVersion: app.version, state: app.state === "active" ? "disabled" : "active" });
      load();
    } catch (error) { setFailure(errorText(error)); }
  }
  const details = (app: SsoApp) => app.claims.map((claim) => t(claimMessage[claim])).join(" · ");
  const discoveryUrl = issuer ? `${issuer}${signInServiceRoutes.discovery}` : "";

  return <section className="ad-section id-accounts" aria-labelledby="id-sso-title">
    <div className="id-heading">
      <div>
        <h2 id="id-sso-title">{t("identity.sso.heading")}</h2>
        <p className="ad-lead">{t("identity.sso.lead")}</p>
      </div>
      <button type="button" className="ad-button primary" onClick={() => setEditing("new")}>{t("identity.sso.add")}</button>
    </div>
    {issuer && <div className="id-copy">
      <span>{t("identity.sso.discoveryUrl")}</span>
      <code aria-label={t("identity.sso.discoveryUrl")}>{discoveryUrl}</code>
      <button type="button" className="ad-button" onClick={() => {
        void navigator.clipboard?.writeText(discoveryUrl).catch(() => undefined);
        setCopiedDiscovery(true);
      }}>{t(copiedDiscovery ? "identity.sa.copied" : "identity.sa.copy")}</button>
    </div>}
    {issuer && <p className="id-note">{t("identity.sso.issuer", { issuer })}</p>}
    {failure && <p className="ad-error" role="alert">{t(failure)}</p>}
    {!apps && !failure && <LoadingBar label={t("identity.sa.loading")}/>}
    {apps && !apps.length && <p className="ad-message">{t("identity.sso.none")}</p>}
    {apps && apps.length > 0 && <div className="id-scroll"><table className="ad-table" aria-label={t("identity.sso.heading")}>
      <thead><tr>
        <th>{t("identity.sso.name")}</th><th>{t("identity.sso.receives")}</th><th>{t("identity.sso.people")}</th>
        <th>{t("identity.sso.lastSignIn")}</th><th>{t("identity.sa.state")}</th><th>{t("identity.sa.actions")}</th>
      </tr></thead>
      <tbody>{apps.map((app) => <tr key={app.id}>
        <td><strong>{app.name}</strong><br/><code className="id-code">{app.id}</code>
          {app.redirectUris.map((uri) => <span key={uri}><br/><span className="id-note">{uri}</span></span>)}</td>
        <td>{details(app) || t("identity.sso.onlyWho")}<br/><span className="id-note">{t(app.kind === "public" ? "identity.sso.public" : "identity.sso.confidential")}</span></td>
        <td>{app.people}</td>
        <td>{app.usedAt === undefined ? t("identity.sa.never") : when(app.usedAt)}</td>
        <td><span className={`ad-status${app.state === "disabled" ? " not_loaded" : ""}`}>{t(app.state === "disabled" ? "identity.sso.off" : "identity.sso.on")}</span></td>
        <td><div className="id-actions">
          <button type="button" className="ad-button" aria-label={t("identity.sa.editOf", { name: app.name })} onClick={() => setEditing(app)}>{t("identity.sa.edit")}</button>
          {app.kind === "confidential" && <button type="button" className="ad-button" aria-label={t("identity.sso.rotateOf", { name: app.name })} onClick={() => setRotating(app)}>{t("identity.sso.rotate")}</button>}
          <button type="button" className="ad-button" aria-label={t(app.state === "active" ? "identity.sso.turnOffOf" : "identity.sso.turnOnOf", { name: app.name })} onClick={() => void toggle(app)}>
            {t(app.state === "active" ? "identity.sso.turnOff" : "identity.sso.turnOn")}</button>
          <button type="button" className="ad-button" aria-label={t("identity.sso.removeOf", { name: app.name })} onClick={() => setRemoving(app)}>{t("identity.sso.remove")}</button>
        </div></td>
      </tr>)}</tbody>
    </table></div>}
    {editing && <Details app={editing === "new" ? undefined : editing} onClose={() => setEditing(undefined)}
      onDone={(issue) => { setEditing(undefined); if (issue) setIssued(issue); load(); }}/>}
    {rotating && <Confirm title={t("identity.sso.rotateTitle", { name: rotating.name })} notice={t("identity.sso.rotateNotice", { name: rotating.name })} action={t("identity.sso.rotate")}
      run={async () => { setIssued(await callCapability<SsoAppIssue>(ops.rotate.id, { id: rotating.id })); }} onClose={() => setRotating(undefined)} onDone={() => { setRotating(undefined); load(); }}/>}
    {removing && <Confirm title={t("identity.sso.removeTitle", { name: removing.name })} notice={t("identity.sso.removeNotice", { name: removing.name })} action={t("identity.sso.remove")}
      run={async () => { await callCapability(ops.remove.id, { id: removing.id }); }} onClose={() => setRemoving(undefined)} onDone={() => { setRemoving(undefined); load(); }}/>}
    {issued && <Issued issue={issued} onClose={() => setIssued(undefined)}/>}
  </section>;
}

export default function SignInApps() {
  const t = useT();
  return <>
    <h1>{t("identity.sso.title")}</h1>
    <SignInAppsSection/>
  </>;
}

/** Adding an app, or changing one: its name, addresses and what it receives. A public app is chosen only when adding. */
function Details({ app, onClose, onDone }: { app?: SsoApp; onClose(): void; onDone(issue?: SsoAppIssue): void }) {
  const t = useT();
  const id = useId();
  const [templateId, setTemplateId] = useState("");
  const [draft, setDraft] = useState<Draft>({
    name: app?.name ?? "", uri: app?.uri ?? "", redirectUris: app?.redirectUris.join("\n") ?? "", logoutUris: app?.logoutUris.join("\n") ?? "",
    claims: app?.claims ?? ["profile", "email"], kind: app?.kind ?? "confidential",
  });
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");
  const set = (change: Partial<Draft>) => setDraft((current) => ({ ...current, ...change }));
  const selectedTemplate = ssoAppTemplates.find((entry) => entry.id === templateId);
  const ready = draft.name.trim() && lines(draft.redirectUris).length > 0;

  function applyTemplate(nextId: string) {
    setTemplateId(nextId);
    const preset = ssoAppTemplates.find((entry) => entry.id === nextId);
    if (!preset) return;
    set({ name: preset.name, claims: [...preset.claims], kind: preset.kind });
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!ready) return;
    setBusy(true);
    setFailure("");
    try {
      const shared = {
        name: draft.name.trim(), uri: draft.uri.trim(), redirectUris: lines(draft.redirectUris), logoutUris: lines(draft.logoutUris),
        claims: ssoClaims.filter((claim) => draft.claims.includes(claim)),
      };
      if (app) {
        await callCapability(ops.update.id, { id: app.id, expectedVersion: app.version, ...shared });
        onDone();
      } else onDone(await callCapability<SsoAppIssue>(ops.create.id, { ...shared, kind: draft.kind }));
    } catch (error) {
      setFailure(errorText(error));
      setBusy(false);
    }
  }
  return <Dialog title={app ? t("identity.sa.editTitle", { name: app.name }) : t("identity.sso.add")} className="id-dialog" onClose={() => { if (!busy) onClose(); }}>
    <form className="id-form" onSubmit={(event) => void save(event)}>
      {!app && <>
        <label htmlFor={`${id}-template`}>{t("identity.sso.template")}</label>
        <SelectControl id={`${id}-template`} value={templateId} onChange={(event) => applyTemplate(event.target.value)}>
          <option value="">{t("identity.sso.templateCustom")}</option>
          {ssoAppTemplates.map((preset) => <option key={preset.id} value={preset.id}>{preset.name}</option>)}
        </SelectControl>
      </>}
      <label htmlFor={`${id}-name`}>{t("identity.sso.name")}</label>
      <input id={`${id}-name`} value={draft.name} maxLength={100} autoFocus required onChange={(event) => set({ name: event.target.value })}/>
      <label htmlFor={`${id}-uri`}>{t("identity.sso.homePage")}</label>
      <input id={`${id}-uri`} value={draft.uri} inputMode="url" onChange={(event) => set({ uri: event.target.value })}/>
      <label htmlFor={`${id}-redirect`}>{t("identity.sso.redirectUris")}</label>
      <textarea id={`${id}-redirect`} className="id-key" value={draft.redirectUris} rows={2} required spellCheck={false}
        placeholder={selectedTemplate?.redirectPlaceholder} onChange={(event) => set({ redirectUris: event.target.value })}/>
      <p className="id-note">{t("identity.sso.addressesNote")}</p>
      <label htmlFor={`${id}-logout`}>{t("identity.sso.logoutUris")}</label>
      <textarea id={`${id}-logout`} className="id-key" value={draft.logoutUris} rows={2} spellCheck={false} onChange={(event) => set({ logoutUris: event.target.value })}/>
      <fieldset>
        <legend>{t("identity.sso.receives")}</legend>
        <p className="id-note">{t("identity.sso.receivesNote")}</p>
        {ssoClaims.map((claim) => <label key={claim} className="id-check">
          <input type="checkbox" checked={draft.claims.includes(claim)}
            onChange={(event) => set({ claims: event.target.checked ? [...draft.claims, claim] : draft.claims.filter((entry) => entry !== claim) })}/>
          <span>{t(claimMessage[claim])}</span>
        </label>)}
      </fieldset>
      {!app && <fieldset>
        <legend>{t("identity.sso.kind")}</legend>
        <label className="id-check"><input type="radio" name={`${id}-kind`} checked={draft.kind === "confidential"} onChange={() => set({ kind: "confidential" })}/>
          <span>{t("identity.sso.confidential")}<small>{t("identity.sso.confidentialNote")}</small></span></label>
        <label className="id-check"><input type="radio" name={`${id}-kind`} checked={draft.kind === "public"} onChange={() => set({ kind: "public" })}/>
          <span>{t("identity.sso.public")}<small>{t("identity.sso.publicNote")}</small></span></label>
      </fieldset>}
      {failure && <p role="alert" className="ad-error">{t(failure)}</p>}
      <div className="ad-actions">
        <button type="button" className="ad-button" disabled={busy} onClick={onClose}>{t("identity.sa.cancel")}</button>
        <button type="submit" className="ad-button primary" disabled={busy || !ready}>{t(app ? "identity.sa.save" : "identity.sso.add")}</button>
      </div>
    </form>
  </Dialog>;
}

/** A change that cannot be taken back, said before it is done. */
function Confirm({ title, notice, action, run, onClose, onDone }: { title: string; notice: string; action: string; run(): Promise<void>; onClose(): void; onDone(): void }) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");
  async function go() {
    setBusy(true);
    setFailure("");
    try {
      await run();
      onDone();
    } catch (error) {
      setFailure(errorText(error));
      setBusy(false);
    }
  }
  return <Dialog title={title} className="id-dialog" onClose={() => { if (!busy) onClose(); }}>
    <p>{notice}</p>
    {failure && <p role="alert" className="ad-error">{t(failure)}</p>}
    <div className="ad-actions">
      <button type="button" className="ad-button" disabled={busy} onClick={onClose}>{t("identity.sa.cancel")}</button>
      <button type="button" className="ad-button primary" disabled={busy} onClick={() => void go()}>{action}</button>
    </div>
  </Dialog>;
}

/** The one time a client secret is on the screen, with what to put into the tool. */
function Issued({ issue, onClose }: { issue: SsoAppIssue; onClose(): void }) {
  const t = useT();
  const [copied, setCopied] = useState("");
  const copy = async (what: string, value: string) => {
    await navigator.clipboard?.writeText(value).catch(() => undefined);
    setCopied(what);
  };
  const row = (what: string, label: string, value: string) => <div className="id-copy">
    <span>{label}</span><code aria-label={label}>{value}</code>
    <button type="button" className="ad-button" aria-label={t("identity.sa.copyOf", { what: label })} onClick={() => void copy(what, value)}>{t(copied === what ? "identity.sa.copied" : "identity.sa.copy")}</button>
  </div>;
  return <Dialog title={t("identity.sso.issuedTitle", { name: issue.app.name })} className="id-dialog" onClose={onClose}>
    {issue.secret !== undefined ? <p role="alert" className="id-once">{t("identity.sso.secretOnce")}</p> : <p>{t("identity.sso.publicIssued")}</p>}
    {row("id", t("identity.sa.clientId"), issue.app.id)}
    {issue.secret !== undefined && row("secret", t("identity.sa.clientSecret"), issue.secret)}
    {row("issuer", t("identity.sso.issuerLabel"), issue.issuer)}
    {row("discovery", t("identity.sso.discoveryUrl"), issue.discovery)}
    <p className="id-note">{t("identity.sso.howToConfigure")}</p>
    <div className="ad-actions"><button type="button" className="ad-button primary" onClick={onClose}>{t("identity.sa.done")}</button></div>
  </Dialog>;
}
