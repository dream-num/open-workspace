import { useCallback, useEffect, useId, useState, type FormEvent } from "react";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { Dialog } from "@open-workspace/client-core/home/dialogs";
import { useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { ssoProviderCapabilities as ops, type SsoProtocol, type SsoProvider } from "@open-workspace/core/sso";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { SignInAppsSection } from "./SignInApps";
import "./apps.css";

/*
 * Security › Single sign-on (BP18, ADP-060): manages single sign-on in both directions for an organization:
 *  1. Company identity providers (OIDC and SAML 2.0 Service Provider) so members sign in through the company IdP.
 *  2. Workspace as identity provider (OIDC SSO apps) so company tools sign members in with their workspace account.
 *
 * OIDC client secrets are submitted on create/update, sealed in the secret store, and never returned to this page.
 */

const splitItems = (text: string) => text.split(/[\s,]+/).map((item) => item.trim()).filter(Boolean);

interface ProviderDraft {
  protocol: SsoProtocol;
  name: string;
  domains: string;
  enabled: boolean;
  issuer: string;
  clientId: string;
  clientSecret: string;
  clearClientSecret: boolean;
  scopes: string;
  idpEntityId: string;
  ssoUrl: string;
  certificate: string;
}

export default function SingleSignOn() {
  const t = useT();
  const [providers, setProviders] = useState<SsoProvider[]>();
  const [failure, setFailure] = useState("");
  const [editing, setEditing] = useState<SsoProvider | "new">();
  const [inspecting, setInspecting] = useState<SsoProvider>();
  const [removing, setRemoving] = useState<SsoProvider>();

  const load = useCallback(() => {
    callCapability<{ providers: SsoProvider[] }>(ops.list.id, {})
      .then((answer) => { setProviders(answer.providers); setFailure(""); })
      .catch((error: unknown) => setFailure(errorText(error)));
  }, []);
  useEffect(load, [load]);

  async function toggle(provider: SsoProvider) {
    setFailure("");
    try {
      await callCapability(ops.update.id, {
        id: provider.id, expectedVersion: provider.version, enabled: !provider.enabled,
      });
      load();
    } catch (error) {
      setFailure(errorText(error));
    }
  }

  return <>
    <h1>{t("identity.ssoPage.title")}</h1>
    <p className="ad-lead">{t("identity.ssoPage.lead")}</p>

    <section className="ad-section id-accounts" aria-labelledby="id-sso-providers-title">
      <div className="id-heading">
        <div>
          <h2 id="id-sso-providers-title">{t("identity.ssoPage.providersHeading")}</h2>
          <p className="ad-lead">{t("identity.ssoPage.providersLead")}</p>
        </div>
        <button type="button" className="ad-button primary" onClick={() => setEditing("new")}>{t("identity.ssoPage.addProvider")}</button>
      </div>
      {failure && <p className="ad-error" role="alert">{t(failure)}</p>}
      {!providers && !failure && <LoadingBar label={t("identity.sa.loading")}/>}
      {providers && providers.length === 0 && <p className="ad-message">{t("identity.ssoPage.noneProviders")}</p>}
      {providers && providers.length > 0 && <div className="id-scroll"><table className="ad-table" aria-label={t("identity.ssoPage.providersHeading")}>
        <thead><tr>
          <th>{t("identity.sso.name")}</th>
          <th>{t("identity.ssoPage.protocol")}</th>
          <th>{t("identity.ssoPage.domains")}</th>
          <th>{t("identity.ssoPage.configuration")}</th>
          <th>{t("identity.sa.state")}</th>
          <th>{t("identity.sa.actions")}</th>
        </tr></thead>
        <tbody>{providers.map((provider) => <tr key={provider.id}>
          <td><strong>{provider.name}</strong></td>
          <td><span className="ad-status">{t(provider.protocol === "saml" ? "identity.ssoPage.protocolSaml" : "identity.ssoPage.protocolOidc")}</span></td>
          <td>{provider.domains.join(", ")}</td>
          <td>
            {provider.protocol === "oidc" ? <>
              <code className="id-code">{provider.issuer}</code>
              <br/><span className="id-note">{t("identity.sa.clientId")}: {provider.clientId} · {t(provider.hasClientSecret ? "identity.ssoPage.secretSet" : "identity.ssoPage.publicClient")}</span>
            </> : <>
              <code className="id-code">{provider.idpEntityId}</code>
              {provider.certificateFingerprint && <><br/><span className="id-note">{t("identity.ssoPage.certFingerprint", { fingerprint: provider.certificateFingerprint.slice(0, 23) })}</span></>}
            </>}
          </td>
          <td><span className={`ad-status${provider.enabled ? "" : " not_loaded"}`}>{t(provider.enabled ? "identity.sso.on" : "identity.sso.off")}</span></td>
          <td><div className="id-actions">
            <button type="button" className="ad-button" aria-label={t("identity.ssoPage.setupOf", { name: provider.name })} onClick={() => setInspecting(provider)}>{t("identity.ssoPage.setup")}</button>
            <button type="button" className="ad-button" aria-label={t("identity.sa.editOf", { name: provider.name })} onClick={() => setEditing(provider)}>{t("identity.sa.edit")}</button>
            <button type="button" className="ad-button" aria-label={t(provider.enabled ? "identity.sso.turnOffOf" : "identity.sso.turnOnOf", { name: provider.name })} onClick={() => void toggle(provider)}>
              {t(provider.enabled ? "identity.sso.turnOff" : "identity.sso.turnOn")}</button>
            <button type="button" className="ad-button" aria-label={t("identity.sso.removeOf", { name: provider.name })} onClick={() => setRemoving(provider)}>{t("identity.sso.remove")}</button>
          </div></td>
        </tr>)}</tbody>
      </table></div>}

      {editing && <ProviderDialog provider={editing === "new" ? undefined : editing} onClose={() => setEditing(undefined)}
        onDone={(created) => { setEditing(undefined); if (created) setInspecting(created); load(); }}/>}
      {inspecting && <SetupDialog provider={inspecting} onClose={() => setInspecting(undefined)}/>}
      {removing && <RemoveProviderDialog provider={removing} onClose={() => setRemoving(undefined)} onDone={() => { setRemoving(undefined); load(); }}/>}
    </section>

    <SignInAppsSection/>
  </>;
}

function ProviderDialog({ provider, onClose, onDone }: { provider?: SsoProvider; onClose(): void; onDone(created?: SsoProvider): void }) {
  const t = useT();
  const id = useId();
  const [draft, setDraft] = useState<ProviderDraft>({
    protocol: provider?.protocol ?? "saml",
    name: provider?.name ?? "",
    domains: provider?.domains.join(", ") ?? "",
    enabled: provider?.enabled ?? true,
    issuer: provider?.issuer ?? "",
    clientId: provider?.clientId ?? "",
    clientSecret: "",
    clearClientSecret: false,
    scopes: (provider?.scopes ?? ["openid", "profile", "email"]).join(" "),
    idpEntityId: provider?.idpEntityId ?? "",
    ssoUrl: provider?.ssoUrl ?? "",
    certificate: "",
  });
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");
  const set = (change: Partial<ProviderDraft>) => setDraft((current) => ({ ...current, ...change }));

  const domains = splitItems(draft.domains);
  const ready = Boolean(
    draft.name.trim() && domains.length > 0 && (
      draft.protocol === "oidc"
        ? draft.issuer.trim() && draft.clientId.trim()
        : draft.idpEntityId.trim() && draft.ssoUrl.trim() && (provider || draft.certificate.trim())
    ),
  );

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!ready) return;
    setBusy(true);
    setFailure("");
    try {
      if (provider) {
        await callCapability<SsoProvider>(ops.update.id, {
          id: provider.id,
          expectedVersion: provider.version,
          name: draft.name.trim(),
          domains,
          enabled: draft.enabled,
          ...(provider.protocol === "oidc" ? {
            issuer: draft.issuer.trim(),
            clientId: draft.clientId.trim(),
            scopes: splitItems(draft.scopes),
            ...(draft.clearClientSecret ? { clearClientSecret: true } : draft.clientSecret ? { clientSecret: draft.clientSecret } : {}),
          } : {
            idpEntityId: draft.idpEntityId.trim(),
            ssoUrl: draft.ssoUrl.trim(),
            ...(draft.certificate.trim() ? { certificate: draft.certificate.trim() } : {}),
          }),
        });
        onDone();
      } else {
        const created = await callCapability<SsoProvider>(ops.create.id, {
          protocol: draft.protocol,
          name: draft.name.trim(),
          domains,
          enabled: draft.enabled,
          ...(draft.protocol === "oidc" ? {
            issuer: draft.issuer.trim(),
            clientId: draft.clientId.trim(),
            scopes: splitItems(draft.scopes),
            ...(draft.clientSecret ? { clientSecret: draft.clientSecret } : {}),
          } : {
            idpEntityId: draft.idpEntityId.trim(),
            ssoUrl: draft.ssoUrl.trim(),
            certificate: draft.certificate.trim(),
          }),
        });
        onDone(created);
      }
    } catch (error) {
      setFailure(errorText(error));
      setBusy(false);
    }
  }

  return <Dialog title={provider ? t("identity.sa.editTitle", { name: provider.name }) : t("identity.ssoPage.addProvider")} className="id-dialog" onClose={() => { if (!busy) onClose(); }}>
    <form className="id-form" onSubmit={(event) => void save(event)}>
      {!provider && <fieldset>
        <legend>{t("identity.ssoPage.protocol")}</legend>
        <label className="id-check">
          <input type="radio" name={`${id}-protocol`} checked={draft.protocol === "saml"} onChange={() => set({ protocol: "saml" })}/>
          <span>{t("identity.ssoPage.protocolSaml")}<small>{t("identity.ssoPage.protocolSamlNote")}</small></span>
        </label>
        <label className="id-check">
          <input type="radio" name={`${id}-protocol`} checked={draft.protocol === "oidc"} onChange={() => set({ protocol: "oidc" })}/>
          <span>{t("identity.ssoPage.protocolOidc")}<small>{t("identity.ssoPage.protocolOidcNote")}</small></span>
        </label>
      </fieldset>}

      <label htmlFor={`${id}-name`}>{t("identity.sso.name")}</label>
      <input id={`${id}-name`} value={draft.name} maxLength={100} required autoFocus onChange={(event) => set({ name: event.target.value })}/>

      <label htmlFor={`${id}-domains`}>{t("identity.ssoPage.domains")}</label>
      <input id={`${id}-domains`} value={draft.domains} required placeholder={t("identity.ssoPage.domainsPlaceholder")} onChange={(event) => set({ domains: event.target.value })}/>
      <p className="id-note">{t("identity.ssoPage.domainsNote")}</p>

      {draft.protocol === "oidc" ? <>
        <label htmlFor={`${id}-issuer`}>{t("identity.sso.issuerLabel")}</label>
        <input id={`${id}-issuer`} value={draft.issuer} inputMode="url" required placeholder={t("identity.ssoPage.issuerPlaceholder")} onChange={(event) => set({ issuer: event.target.value })}/>
        <label htmlFor={`${id}-clientId`}>{t("identity.sa.clientId")}</label>
        <input id={`${id}-clientId`} value={draft.clientId} required onChange={(event) => set({ clientId: event.target.value })}/>
        <label htmlFor={`${id}-secret`}>{t("identity.ssoPage.clientSecretOptional")}</label>
        <input id={`${id}-secret`} type="password" autoComplete="new-password" value={draft.clientSecret}
          placeholder={provider?.hasClientSecret ? t("identity.ssoPage.secretKeepHint") : ""}
          onChange={(event) => set({ clientSecret: event.target.value, clearClientSecret: false })}/>
        {provider?.hasClientSecret && <label className="id-check">
          <input type="checkbox" checked={draft.clearClientSecret} onChange={(event) => set({ clearClientSecret: event.target.checked, clientSecret: "" })}/>
          <span>{t("identity.ssoPage.clearSecret")}</span>
        </label>}
        <label htmlFor={`${id}-scopes`}>{t("identity.ssoPage.scopes")}</label>
        <input id={`${id}-scopes`} value={draft.scopes} onChange={(event) => set({ scopes: event.target.value })}/>
      </> : <>
        <label htmlFor={`${id}-entity`}>{t("identity.ssoPage.idpEntityId")}</label>
        <input id={`${id}-entity`} value={draft.idpEntityId} required placeholder={t("identity.ssoPage.idpEntityPlaceholder")} onChange={(event) => set({ idpEntityId: event.target.value })}/>
        <label htmlFor={`${id}-ssoUrl`}>{t("identity.ssoPage.ssoUrl")}</label>
        <input id={`${id}-ssoUrl`} value={draft.ssoUrl} inputMode="url" required placeholder={t("identity.ssoPage.ssoUrlPlaceholder")} onChange={(event) => set({ ssoUrl: event.target.value })}/>
        <label htmlFor={`${id}-cert`}>{t("identity.ssoPage.certificate")}</label>
        <textarea id={`${id}-cert`} className="id-key" rows={5} required={!provider} spellCheck={false}
          placeholder={provider ? t("identity.ssoPage.certKeepHint") : "-----BEGIN CERTIFICATE-----\n...\n-----END CERTIFICATE-----"}
          value={draft.certificate} onChange={(event) => set({ certificate: event.target.value })}/>
      </>}

      <label className="id-check">
        <input type="checkbox" checked={draft.enabled} onChange={(event) => set({ enabled: event.target.checked })}/>
        <span>{t("identity.ssoPage.enableNow")}</span>
      </label>

      {failure && <p role="alert" className="ad-error">{t(failure)}</p>}
      <div className="ad-actions">
        <button type="button" className="ad-button" disabled={busy} onClick={onClose}>{t("identity.sa.cancel")}</button>
        <button type="submit" className="ad-button primary" disabled={busy || !ready}>{t(provider ? "identity.sa.save" : "identity.ssoPage.addProvider")}</button>
      </div>
    </form>
  </Dialog>;
}

function SetupDialog({ provider, onClose }: { provider: SsoProvider; onClose(): void }) {
  const t = useT();
  const [copied, setCopied] = useState("");
  const copy = (what: string, value: string) => {
    void navigator.clipboard?.writeText(value).catch(() => undefined);
    setCopied(what);
  };
  const row = (what: string, label: string, value: string) => <div className="id-copy">
    <span>{label}</span>
    <code aria-label={label}>{value}</code>
    <button type="button" className="ad-button" aria-label={t("identity.sa.copyOf", { what: label })} onClick={() => copy(what, value)}>
      {t(copied === what ? "identity.sa.copied" : "identity.sa.copy")}
    </button>
  </div>;

  return <Dialog title={t("identity.ssoPage.setupTitle", { name: provider.name })} className="id-dialog" onClose={onClose}>
    <p className="id-note">{t(provider.protocol === "saml" ? "identity.ssoPage.samlSetupLead" : "identity.ssoPage.oidcSetupLead")}</p>
    {provider.protocol === "saml" ? <>
      {provider.spEntityId && row("entity", t("identity.ssoPage.spEntityId"), provider.spEntityId)}
      {provider.acsUrl && row("acs", t("identity.ssoPage.acsUrl"), provider.acsUrl)}
      {provider.metadataUrl && row("metadata", t("identity.ssoPage.metadataUrl"), provider.metadataUrl)}
    </> : <>
      {provider.callbackUrl && row("callback", t("identity.ssoPage.callbackUrl"), provider.callbackUrl)}
    </>}
    <div className="ad-actions">
      {provider.metadataUrl && <a className="ad-button" href={provider.metadataUrl} target="_blank" rel="noreferrer">{t("identity.ssoPage.downloadMetadata")}</a>}
      <button type="button" className="ad-button primary" onClick={onClose}>{t("identity.sa.done")}</button>
    </div>
  </Dialog>;
}

function RemoveProviderDialog({ provider, onClose, onDone }: { provider: SsoProvider; onClose(): void; onDone(): void }) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");
  async function go() {
    setBusy(true);
    setFailure("");
    try {
      await callCapability(ops.remove.id, { id: provider.id });
      onDone();
    } catch (error) {
      setFailure(errorText(error));
      setBusy(false);
    }
  }
  return <Dialog title={t("identity.sso.removeTitle", { name: provider.name })} className="id-dialog" onClose={() => { if (!busy) onClose(); }}>
    <p>{t("identity.ssoPage.removeProviderNotice", { name: provider.name })}</p>
    {failure && <p role="alert" className="ad-error">{t(failure)}</p>}
    <div className="ad-actions">
      <button type="button" className="ad-button" disabled={busy} onClick={onClose}>{t("identity.sa.cancel")}</button>
      <button type="button" className="ad-button primary" disabled={busy} onClick={() => void go()}>{t("identity.sso.remove")}</button>
    </div>
  </Dialog>;
}
