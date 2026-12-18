import { useState } from "react";
import { useT } from "@open-workspace/client-core/i18n";
import type { Group } from "@open-workspace/core/organization";
import { capability, Failure, FormDialog, useRefusal } from "./shared";

export function DepartmentMail({ group, saved }: { group: Group; saved: () => void }) {
  const t = useT();
  const [address, setAddress] = useState(group.email ?? "");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const refusal = useRefusal();
  const email = address.trim().toLowerCase();
  const changed = email !== (group.email ?? "");
  async function save() {
    if (busy || !changed) return;
    setBusy(true);
    setError("");
    try {
      await capability("organization.group.settings.update", { id: group.id, email: email || null });
      setAddress(email);
      setDone(true);
      saved();
    } finally {
      setBusy(false);
    }
  }
  return <>
    <form className="og-department-mail" onSubmit={event => {
      event.preventDefault();
      if (!email && group.email) setConfirm(true);
      else void save().catch(cause => setError(refusal(cause)));
    }}>
      <label className="og-field">{t("organization.groups.departmentMail")}
        <input className="ad-input" type="email" disabled={busy} value={address} onChange={event => {
          setDone(false);
          setError("");
          setAddress(event.target.value);
        }}/>
      </label>
      <button className="ad-button" disabled={busy || !changed || done}>{t("organization.save")}</button>
      <p className="og-hint">{t("organization.groups.departmentHelp")}</p>
      {done && <span role="status">{t("organization.groups.mailSaved")}</span>}
      <Failure text={error}/>
    </form>
    {confirm && <FormDialog title={t("organization.groups.disableMail")} action={t("organization.save")}
      destructive onClose={() => setConfirm(false)} onSubmit={save}>
      <p>{t("organization.groups.disableMailDetail", { address: group.email ?? "" })}</p>
    </FormDialog>}
  </>;
}
