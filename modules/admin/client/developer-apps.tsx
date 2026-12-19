import { PersonChip } from "@open-workspace/client-core/people/PersonCard";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { useEffect, useState } from "react";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { Dialog } from "@open-workspace/client-core/home/dialogs";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { displayFormats } from "@open-workspace/client-core/localization";
import { errorText } from "@open-workspace/client-core/shell";
import { developerCapabilities, type OrganizationAppGrant, type OrganizationGrantPage } from "@open-workspace/core/developer";

interface Client { id: string; name: string; people: number; policy?: "trusted" | "blocked" }

function AppGrants({ client, workspace, refresh }: { client: Client; workspace: string; refresh(): void }) {
  const t = useT();
  const locale = useLocale();
  const when = (time: number) => displayFormats()?.dateTime(time, { dateStyle: "medium", timeStyle: "short" })
    ?? new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(time);
  const [page, setPage] = useState<{ after?: string }>({});
  const [rows, setRows] = useState<OrganizationAppGrant[]>();
  const [more, setMore] = useState<string>();
  const [busy, setBusy] = useState(true);
  const [failure, setFailure] = useState<string>();
  const [confirm, setConfirm] = useState<OrganizationAppGrant>();
  useEffect(() => {
    let current = true;
    setBusy(true);
    setFailure(undefined);
    void callCapability<OrganizationGrantPage>(developerCapabilities.grants.id, { app: client.id, after: page.after }).then(answer => {
      if (!current) return;
      setRows(shown => page.after ? [...shown ?? [], ...answer.grants] : answer.grants);
      setMore(answer.nextCursor);
    }).catch(error => { if (current) setFailure(errorText(error)); }).finally(() => { if (current) setBusy(false); });
    return () => { current = false; };
  }, [client.id, page]);
  async function revoke(grant: OrganizationAppGrant) {
    setBusy(true);
    setFailure(undefined);
    try {
      await callCapability(developerCapabilities.revoke.id, { grant: grant.id, expectedWorkspace: workspace, expectedGrantedAt: grant.grantedAt });
      setConfirm(undefined);
      setPage({});
      refresh();
    } catch (error) {
      setFailure(errorText(error));
      setBusy(false);
    }
  }
  return <>
    {failure && !confirm && <p role="alert" className="ad-error">{failure}</p>}
    {!rows && busy && <LoadingBar label={t("admin.loading")}/>}
    {rows && (rows.length ? <div className="ad-developer-scroll">
      <table className="ad-table" aria-label={t("admin.developer.grantsFor", { app: client.name })}>
        <thead><tr><th>{t("admin.developer.grantee")}</th><th>{t("admin.developer.scopes")}</th><th>{t("admin.developer.grantedAt")}</th><th>{t("admin.developer.lastUsed")}</th><th>{t("admin.developer.access")}</th></tr></thead>
        <tbody>{rows.map(grant => <tr key={grant.id}>
          <td><PersonChip id={grant.user.id} name={grant.user.name} size={22}/></td><td>{grant.scopes.join(", ")}</td><td>{when(grant.grantedAt)}</td><td>{grant.usedAt === undefined ? "—" : when(grant.usedAt)}</td>
          <td><button type="button" className="ad-button" disabled={busy} onClick={() => { setFailure(undefined); setConfirm(grant); }}>{t("admin.developer.revoke")}</button></td>
        </tr>)}</tbody>
      </table>
    </div> : <p className="ad-message">{t("admin.developer.noGrants")}</p>)}
    {more && <button type="button" className="ad-button" disabled={busy} onClick={() => setPage({ after: more })}>{t("admin.more")}</button>}
    {confirm && <Dialog title={t("admin.developer.revoke")} onClose={() => { if (!busy) setConfirm(undefined); }}>
      <p>{t("admin.developer.revokeNotice", { app: client.name, user: confirm.user.name })}</p>
      {failure && <p role="alert" className="ad-error">{failure}</p>}
      <div className="ad-actions">
        <button type="button" className="ad-button" disabled={busy} onClick={() => setConfirm(undefined)}>{t("admin.cancel")}</button>
        <button type="button" className="ad-button primary" disabled={busy} onClick={() => void revoke(confirm)}>{t("admin.developer.revoke")}</button>
      </div>
    </Dialog>}
  </>;
}

export function DeveloperApps({ workspace, accounts, root, selected }: { workspace: string; accounts: boolean; root: string; selected?: string }) {
  const t = useT();
  const [clients, setClients] = useState<Client[]>();
  const [failure, setFailure] = useState<string>();
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    if (!accounts) return;
    let current = true;
    void callCapability<Client[]>("identity.client.list", {}).then(result => { if (current) setClients(result); })
      .catch(error => { if (current) setFailure(errorText(error)); });
    return () => { current = false; };
  }, [accounts, revision]);
  return <section className="ad-section">
    <h2>{t("admin.developer.apps")}</h2>
    {!accounts ? <p className="ad-message">{t("admin.developer.noAccounts")}</p> : <>
      {failure && <p role="alert" className="ad-error">{failure}</p>}
      {!clients && !failure && <LoadingBar label={t("admin.loading")}/>}
      {clients && (clients.length ? <ul className="ad-developer-apps">{clients.map(client => <li key={client.id}>
        <a href={selected === client.id ? root : `${root}/${encodeURIComponent(client.id)}`} aria-expanded={selected === client.id}>{client.name}</a>
        <span className="ad-hint">{t("admin.developer.activeGrants", { count: client.people })}</span>
        {client.policy && <span className="ad-status">{t(`admin.developer.policy.${client.policy}`)}</span>}
        {selected === client.id && <AppGrants key={client.id} client={client} workspace={workspace} refresh={() => setRevision(n => n + 1)}/>}
      </li>)}</ul> : <p className="ad-message">{t("admin.developer.noApps")}</p>)}
    </>}
  </section>;
}
