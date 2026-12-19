import { useState } from "react";
import { useT } from "@open-workspace/client-core/i18n";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { Check, Copy } from "@open-workspace/client-core/ui/icons";
import { adminPrivilegeIds } from "@open-workspace/core/admin-privileges";
import type { OrganizationDomain } from "@open-workspace/core/organization";
import { capability, Failure, FormDialog, Heading, useAnswer, useDate, useReader, useRefusal } from "./shared";

type Listed = OrganizationDomain & { record: string };

/**
 * Account › Domains: the domains the organization holds. A domain is verified by a TXT record in its DNS, or by the
 * deployment's administrators; once verified, people with a verified address there join when Account settings let
 * them. One domain belongs to one organization of the deployment.
 */
export default function Domains() {
  const t = useT();
  const date = useDate();
  const reader = useReader(adminPrivilegeIds.organizationDirectoryManage);
  const refusal = useRefusal();
  const domains = useAnswer<Listed[]>(reader.administers ? "organization.domain.list" : undefined);
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<Listed>();
  const [failure, setFailure] = useState("");
  const [copied, setCopied] = useState("");
  const verify = (domain: Listed) => {
    setFailure("");
    capability<Listed>("organization.domain.verify", { domain: domain.domain }).then(domains.reload).catch((error: unknown) => setFailure(refusal(error)));
  };
  const copy = (domain: Listed) => void navigator.clipboard?.writeText(domain.record).then(() => setCopied(domain.domain), () => undefined);

  if (!reader.administers) return <><Heading title={t("organization.domains.title")}/><p className="ad-message">{t("organization.notAllowed")}</p></>;
  return <>
    <Heading title={t("organization.domains.title")} lead={t("organization.domains.lead")}>
      <button type="button" className="ad-button primary" onClick={() => setAdding(true)}>{t("organization.domains.add")}</button>
    </Heading>
    <Failure text={domains.failure || failure}/>
    {!domains.answer && !domains.failure && <LoadingBar/>}
    {domains.answer && (domains.answer.length === 0 ? <p className="ad-message">{t("organization.domains.none")}</p>
      : <table className="ad-table og-table" aria-label={t("organization.domains.title")}>
        <thead><tr><th>{t("organization.domains.domain")}</th><th>{t("organization.status")}</th><th>{t("organization.domains.record")}</th>
          <th><span className="og-hidden">{t("organization.actions")}</span></th></tr></thead>
        <tbody>{domains.answer.map((domain) => <tr key={domain.domain}>
          <td>{domain.domain}</td>
          <td>{domain.verifiedAt
            ? <span className="ad-status">{t("organization.domains.verifiedOn", { date: date(domain.verifiedAt) })}</span>
            : <span className="ad-status planned">{t("organization.domains.unverified")}</span>}</td>
          <td><span className="og-record"><code>{domain.record}</code>
            <button type="button" className="ad-button og-icon" aria-label={t("organization.domains.copy")} title={t("organization.domains.copy")} onClick={() => copy(domain)}>
              {copied === domain.domain ? <Check size={16}/> : <Copy size={16}/>}</button></span></td>
          <td className="og-row-actions">
            {!domain.verifiedAt && <button type="button" className="ad-button" onClick={() => verify(domain)}>{t("organization.domains.verify")}</button>}
            <button type="button" className="ad-button" onClick={() => setRemoving(domain)}>{t("organization.domains.remove")}</button>
          </td>
        </tr>)}</tbody>
      </table>)}
    {adding && <AddDomain onClose={() => setAdding(false)} onDone={domains.reload}/>}
    {removing && <FormDialog title={t("organization.domains.removeTitle", { domain: removing.domain })} action={t("organization.domains.remove")} destructive
      onClose={() => setRemoving(undefined)} onSubmit={() => capability("organization.domain.remove", { domain: removing.domain }).then(domains.reload)}>
      <p>{t("organization.domains.removeLead")}</p>
    </FormDialog>}
  </>;
}

function AddDomain({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const t = useT();
  const [domain, setDomain] = useState("");
  return <FormDialog title={t("organization.domains.add")} action={t("organization.domains.add")} disabled={!domain.trim()} onClose={onClose}
    onSubmit={() => capability("organization.domain.add", { domain: domain.trim() }).then(onDone)}>
    <p>{t("organization.domains.addLead")}</p>
    <label className="og-field">{t("organization.domains.domain")}<input value={domain} onChange={(event) => setDomain(event.target.value)} autoFocus required/></label>
  </FormDialog>;
}
