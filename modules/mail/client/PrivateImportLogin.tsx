import { useState } from "react";
import { importImapProviders, mailImportOAuthStart, mailImportPrivateSourceRoute, mailPersonalImportPrivateSourceRoute, type MailImportView } from "@open-workspace/core/mail-import";
import { useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { MailProviderMark } from "./ProviderMark";

/** Entered directly by the person. Mailbox credentials never travel through an action request, the agent or a saved draft. */
export function PrivateImportLogin({ item, personal, onReady }: { personal?: boolean; item: MailImportView; onReady(item: MailImportView): void }) {
  const t = useT(), [busy, setBusy] = useState(false), [error, setError] = useState("");
  const provider = item.imapProvider && importImapProviders[item.imapProvider];
  async function authorize() {
    setBusy(true); setError("");
    try {
      const response = await fetch(mailImportOAuthStart, { method: "POST", cache: "no-store", headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: item.id, revision: item.revision, personal: Boolean(personal) }) });
      const result = await response.json();
      if (!response.ok) throw new Error(result.message ?? t("mail.import.signInFailed"));
      location.assign(result.authorizationUrl);
    } catch (failure) { setError(errorText(failure)); setBusy(false); }
  }
  const manual = <form className="ad-form" onSubmit={async event => {
    event.preventDefault();
    const form = event.currentTarget, fields = new FormData(form);
    setBusy(true); setError("");
    try {
      const response = await fetch(personal ? mailPersonalImportPrivateSourceRoute : mailImportPrivateSourceRoute, { method: "POST", cache: "no-store",
        headers: { "content-type": "application/json" }, body: JSON.stringify({ id: item.id, revision: item.revision,
          login: fields.get("login"), authentication: provider ? "oauth" : fields.get("authentication"), credential: fields.get("credential") }) });
      const result = await response.json();
      if (!response.ok) throw new Error(result.message ?? t("mail.import.signInFailed"));
      form.reset();
      onReady(result);
    } catch (failure) { setError(errorText(failure)); } finally { setBusy(false); }
  }}>
    <label className="ad-field">{t("mail.import.login")}<input required name="login" autoComplete="off" defaultValue={item.source}/></label>
    {!provider && <label className="ad-field">{t("mail.import.authentication")}<SelectControl name="authentication">
      <option value="password">{t("mail.import.password")}</option><option value="oauth">{t("mail.import.oauth")}</option>
    </SelectControl></label>}
    <label className="ad-field">{t(provider ? "mail.import.oauth" : "mail.import.credential")}<input required type="password" name="credential" autoComplete="new-password"/></label>
    <button className="ad-button" disabled={busy}>{t("mail.import.test")}</button>
  </form>;
  return <>
    {provider ? <>
      <p className="ad-hint">{t("mail.import.providerToken", { host: provider.host, scope: provider.scope })}{" "}
        <a href={provider.guide} target="_blank" rel="noreferrer">{t("mail.import.imapGuide")}</a></p>
      <button type="button" className="ad-button" disabled={busy} onClick={() => void authorize()}>
        <MailProviderMark brand={item.imapProvider === "gmail" ? "gmail" : "microsoft"} size={16}/>{" "}
        {t("mail.import.authorize", { service: t(item.imapProvider === "gmail" ? "mail.add.gmail" : "mail.add.microsoft") })}
      </button>
      <details className="mail-import-cutover"><summary>{t("mail.import.manualToken")}</summary>{manual}</details>
    </> : manual}
    {error && <p role="alert" className="ad-error">{error}</p>}
  </>;
}
