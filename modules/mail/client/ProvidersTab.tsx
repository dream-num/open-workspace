import { useState } from "react";
import { useT } from "@open-workspace/client-core/i18n";
import type { ProviderSetting } from "@open-workspace/mail-contracts";
import { capability } from "./api";
import { Failure, FormDialog, useAnswer } from "./MailAdmin";

/*
 * Admin › Apps › Mail › Providers (MAIL-007, MAIL-010): the organization's application at Google and at Microsoft,
 * with its secret typed once and only ever said to be set, and the IMAP servers its people may bind. Each is off
 * until an administrator turns it on.
 */
export function ProvidersTab() {
  const t = useT();
  const providers = useAnswer<ProviderSetting[]>("mail.provider.list");
  const [editing, setEditing] = useState<ProviderSetting>();
  return <>
    <p className="ad-message">{t("mail.admin.providersText")}</p>
    <Failure text={providers.failure}/>
    {providers.answer && <table className="ad-table" aria-label={t("mail.admin.tab.providers")}>
      <thead><tr><th>{t("mail.admin.provider")}</th><th>{t("mail.admin.state")}</th><th>{t("mail.admin.settings")}</th><th/></tr></thead>
      <tbody>{providers.answer.map((entry) => <tr key={entry.provider}>
        <td><strong>{t(`mail.provider.${entry.provider}`)}</strong></td>
        <td><span className={`ad-status ${entry.enabled ? "on" : "off"}`}>{entry.enabled ? t("mail.admin.on") : t("mail.admin.off")}</span></td>
        <td>{entry.provider === "imap"
          ? <span className="ml-sub">{(entry.servers ?? []).join(", ") || t("mail.admin.noServers")}</span>
          : <><span className="ml-sub">{entry.clientId ? t("mail.admin.clientId", { id: entry.clientId }) : t("mail.admin.noApplication")}</span>
            <span className="ml-sub">{entry.secretSet ? t("mail.admin.secretSet") : t("mail.admin.secretNotSet")}</span>
            {entry.tenant && <span className="ml-sub">{t("mail.admin.tenant", { tenant: entry.tenant })}</span>}</>}</td>
        <td className="ml-row-actions"><button type="button" className="ml-text" onClick={() => setEditing(entry)} aria-label={t("mail.admin.setUpProvider", { provider: t(`mail.provider.${entry.provider}`) })}>{t("mail.admin.setUp")}</button></td>
      </tr>)}</tbody>
    </table>}
    {editing && <ProviderDialog entry={editing} onClose={() => setEditing(undefined)} onDone={providers.reload}/>}
  </>;
}

function ProviderDialog({ entry, onClose, onDone }: { entry: ProviderSetting; onClose: () => void; onDone: () => void }) {
  const t = useT();
  const [enabled, setEnabled] = useState(entry.enabled);
  const [clientId, setClientId] = useState(entry.clientId ?? "");
  const [clientSecret, setClientSecret] = useState("");
  const [tenant, setTenant] = useState(entry.tenant ?? "");
  const [servers, setServers] = useState((entry.servers ?? []).join(", "));
  const name = t(`mail.provider.${entry.provider}`);
  return <FormDialog title={t("mail.admin.setUpProvider", { provider: name })} action={t("mail.admin.save")} onClose={onClose} onSubmit={() => capability("mail.provider.set", {
    provider: entry.provider, enabled, expectedVersion: entry.version,
    ...(entry.provider === "imap" ? { servers: servers.split(/[,\s]+/).filter(Boolean) } : { clientId, ...(clientSecret ? { clientSecret } : {}), ...(entry.provider === "microsoft" && tenant ? { tenant } : {}) }),
  }).then(onDone)}>
    <label className="ml-check-row"><input type="checkbox" checked={enabled} onChange={(event) => setEnabled(event.target.checked)}/>{t("mail.admin.letBind", { provider: name })}</label>
    {entry.provider === "imap"
      ? <label className="ml-form-field">{t("mail.admin.servers")}<input value={servers} onChange={(event) => setServers(event.target.value)} placeholder={t("mail.admin.serversExample")}/></label>
      : <>
        <p className="ml-hint">{t(entry.provider === "gmail" ? "mail.admin.googleHelp" : "mail.admin.microsoftHelp", { callback: `${location.origin}/workspace-api/mail/oauth/${entry.provider}/callback` })}</p>
        <label className="ml-form-field">{t("mail.admin.clientIdField")}<input value={clientId} onChange={(event) => setClientId(event.target.value)}/></label>
        <label className="ml-form-field">{t("mail.admin.clientSecret")}<input type="password" value={clientSecret} onChange={(event) => setClientSecret(event.target.value)} autoComplete="new-password"
          placeholder={entry.secretSet ? t("mail.admin.secretKept") : ""}/></label>
        {entry.provider === "microsoft" && <label className="ml-form-field">{t("mail.admin.tenantField")}<input value={tenant} onChange={(event) => setTenant(event.target.value)}/></label>}
      </>}
  </FormDialog>;
}
