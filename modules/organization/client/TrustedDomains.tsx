import { useCallback, useEffect, useId, useState } from "react";
import { useT } from "@open-workspace/client-core/i18n";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { CapabilityRefusal } from "@open-workspace/client-core/capabilities";
import { adminPrivilegeIds } from "@open-workspace/core/admin-privileges";
import { trustedDomainCapabilities, trustedDomainSettingKeys, type TrustedDomain, type TrustedDomainsView } from "@open-workspace/core/trusted-domains";
import { capability, Failure, FormDialog, Heading, useDate, useReader, useRefusal } from "./shared";

/*
 * Security › Trusted domains (BP18; ADP-040): manages the organization's allowlist of external partner domains and the
 * policy switch limiting external file sharing, guest invitations and outside messaging to that list and the
 * organization's own verified domains.
 */

interface Setting { key: string; effective: { value?: unknown; locked?: { by: string; reason: string } }; own?: { version: number } }

export default function TrustedDomains() {
  const t = useT();
  const id = useId();
  const date = useDate();
  const reader = useReader(adminPrivilegeIds.organizationTrustedDomainsManage);
  const refusal = useRefusal();
  const [setting, setSetting] = useState<Setting>();
  const [view, setView] = useState<TrustedDomainsView>();
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<TrustedDomain>();
  const [failure, setFailure] = useState("");
  const [saved, setSaved] = useState("");

  const load = useCallback(async () => {
    if (!reader.administers) return;
    const [listed, domains] = await Promise.all([
      // A role may reach this page and no settings: what the list says of the policy is shown then.
      capability<Setting[]>("admin.setting.list", { scope: "organization" }).catch((error: unknown) => {
        if (error instanceof CapabilityRefusal && error.code === "forbidden") return [];
        throw error;
      }),
      capability<TrustedDomainsView>(trustedDomainCapabilities.list.id, {}),
    ]);
    setSetting(listed.find((entry) => entry.key === trustedDomainSettingKeys.only));
    setView(domains);
  }, [reader.administers]);
  useEffect(() => { load().catch((error: unknown) => setFailure(refusal(error))); }, [load, refusal]);

  async function toggleOnly(only: boolean) {
    setFailure("");
    setSaved("");
    setSetting((current) => current ? { ...current, effective: { ...current.effective, value: only } } : current);
    try {
      await capability("admin.setting.change", {
        key: trustedDomainSettingKeys.only,
        value: only,
        expectedVersion: setting?.own?.version ?? 0,
      });
      setSaved(t("organization.trustedDomains.saved"));
    } catch (error) {
      setFailure(refusal(error));
    }
    await load().catch(() => undefined);
  }

  if (!reader.administers) return <><Heading title={t("organization.trustedDomains.title")}/><p className="ad-message">{t("organization.notAllowed")}</p></>;

  const lock = setting?.effective.locked;
  const lockedAbove = lock && lock.by !== "organization" ? lock : undefined;
  const only = setting ? setting.effective.value === true : view?.only === true;

  return <>
    <Heading title={t("organization.trustedDomains.title")} lead={t("organization.trustedDomains.lead")}>
      <button type="button" className="ad-button primary" onClick={() => setAdding(true)}>{t("organization.trustedDomains.add")}</button>
    </Heading>
    <Failure text={failure}/>
    {!view && !failure && <LoadingBar/>}
    {saved && !failure && <p className="ad-message" role="status">{saved}</p>}
    <section className="ad-section" aria-labelledby={`${id}-policy`}>
      <h2 id={`${id}-policy`}>{t("organization.trustedDomains.policy")}</h2>
      <div className="ad-card">
        <p className="ad-lead">{t("organization.trustedDomains.policyLead")}</p>
        <label className="og-check">
          <input type="checkbox" disabled={!setting || Boolean(lockedAbove)} checked={only}
            onChange={(event) => void toggleOnly(event.target.checked)}/>
          <span>{t("organization.trustedDomains.only")}</span>
        </label>
        <p className="ad-hint og-trusted-hint">{t("organization.trustedDomains.onlyNote")}</p>
        {lock && <p className="ad-hint og-trusted-hint">{t("admin.lockedBy", { layer: t(`admin.layer.${lock.by}`), reason: lock.reason })}</p>}
      </div>
    </section>
    <section className="ad-section" aria-labelledby={`${id}-list`}>
      <h2 id={`${id}-list`}>{t("organization.trustedDomains.list")}</h2>
      {view && (view.domains.length === 0 ? <div className="ad-card"><p className="ad-message">{t("organization.trustedDomains.none")}</p></div>
        : <div className="og-table-wrap"><table className="ad-table og-table" aria-label={t("organization.trustedDomains.list")}>
          <thead><tr>
            <th>{t("organization.trustedDomains.domain")}</th>
            <th>{t("organization.trustedDomains.note")}</th>
            <th>{t("organization.trustedDomains.added")}</th>
            <th><span className="og-hidden">{t("organization.actions")}</span></th>
          </tr></thead>
          <tbody>{view.domains.map((entry) => <tr key={entry.domain}>
            <td>{entry.domain}</td>
            <td>{entry.note ?? "—"}</td>
            <td>{date(entry.addedAt)}</td>
            <td className="og-row-actions">
              <button type="button" className="ad-button" onClick={() => setRemoving(entry)}>{t("organization.trustedDomains.remove")}</button>
            </td>
          </tr>)}</tbody>
        </table></div>)}
    </section>
    {adding && <AddTrustedDomain onClose={() => setAdding(false)} onDone={() => { setSaved(""); void load(); }}/>}
    {removing && <FormDialog title={t("organization.trustedDomains.removeTitle", { domain: removing.domain })} action={t("organization.trustedDomains.remove")} destructive
      onClose={() => setRemoving(undefined)} onSubmit={() => capability(trustedDomainCapabilities.remove.id, { domain: removing.domain }).then(() => load())}>
      <p>{t("organization.trustedDomains.removeLead")}</p>
    </FormDialog>}
  </>;
}

function AddTrustedDomain({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const t = useT();
  const [domain, setDomain] = useState("");
  const [note, setNote] = useState("");
  return <FormDialog title={t("organization.trustedDomains.add")} action={t("organization.trustedDomains.add")} disabled={!domain.trim()} onClose={onClose}
    onSubmit={() => capability(trustedDomainCapabilities.add.id, { domain: domain.trim(), ...(note.trim() ? { note: note.trim() } : {}) }).then(onDone)}>
    <p>{t("organization.trustedDomains.addLead")}</p>
    <label className="og-field">{t("organization.trustedDomains.domain")}<input value={domain} onChange={(event) => setDomain(event.target.value)} placeholder={t("organization.trustedDomains.placeholder")} autoFocus required/></label>
    <label className="og-field">{t("organization.trustedDomains.note")}<input value={note} onChange={(event) => setNote(event.target.value)} maxLength={200}/></label>
  </FormDialog>;
}
