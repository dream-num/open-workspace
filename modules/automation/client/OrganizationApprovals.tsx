import { useState } from "react";
import type { FlowView } from "@open-workspace/automation-contracts";
import { CapabilityRefusal, callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { PeoplePicker } from "@open-workspace/client-core/people/PeoplePicker";
import { errorText, Modal } from "@open-workspace/client-core/shell";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import type { Member } from "@open-workspace/core/organization";
import { serviceAccountCapabilities, type ServiceAccount } from "@open-workspace/core/service-account";
import { api, useLoaded } from "./api";

export function OrganizationApprovals({ flow, revision, onChange, onClose }: {
  flow: FlowView; revision: number; onChange(flow: FlowView): void; onClose(): void;
}) {
  const t = useT();
  const [active] = useState(flow.enabled ? flow.service : undefined);
  const directory = useLoaded(() => Promise.all([
    callCapability<{ accounts: ServiceAccount[] }>(serviceAccountCapabilities.list.id),
    callCapability<Member[]>("organization.member.list"),
  ]), [flow.id]);
  const [account, setAccount] = useState(flow.service?.id ?? "");
  const [owner, setOwner] = useState(flow.service?.taskOwner ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [conflict, setConflict] = useState(false);
  const members = directory.value?.[1] ?? [];
  const person = members.find(member => member.userId === owner);
  const missingOwner = owner && (!person || person.role === "guest" || person.state !== "active");
  const ineligible = members.filter(member => member.role === "guest" || member.state !== "active");
  const accounts = directory.value?.[0].accounts.filter(item => item.state === "active") ?? [];
  const available = accounts.some(item => item.id === account);
  async function save() {
    if (busy || conflict || !available) return;
    setBusy(true);
    try {
      const updated = active
        ? await api.taskOwner(flow.id, account, owner || null, active.taskOwnerVersion)
        : await api.turnOn(flow.id, revision, { serviceAccount: account, taskOwner: owner || null });
      onChange(updated);
      onClose();
    } catch (cause) {
      setError(errorText(cause));
      setConflict(cause instanceof CapabilityRefusal && cause.code === "conflict");
    } finally { setBusy(false); }
  }
  async function reload() {
    setBusy(true);
    try { onChange(await api.flow(flow.id)); onClose(); }
    catch (cause) { setError(errorText(cause)); }
    finally { setBusy(false); }
  }
  return <Modal className="file-dialog fl-conn-dialog" labelledBy="fl-approval-heading" onClose={() => { if (!busy) onClose(); }}>
    <h2 id="fl-approval-heading">{t("flows.orgApprovals.title")}</h2>
    {directory.error ? <p role="alert">{errorText(directory.error)}</p> : !directory.value ? <LoadingBar label={t("flows.loading")}/> : <>
      <label className="fl-conn-field">{t("flows.orgApprovals.account")}
        <SelectControl value={account} disabled={Boolean(active) || busy} onChange={event => setAccount(event.target.value)}>
          <option value="">{t("flows.orgApprovals.chooseAccount")}</option>
          {accounts.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
          {active && !available && <option value={active.id}>{active.name}</option>}
        </SelectControl>
      </label>
      {!accounts.length && <p className="fl-field-hint">{t("flows.orgApprovals.noAccounts")}</p>}
      <p>{t("flows.orgApprovals.routing")}</p>
      {active?.taskOwnerVersion === 0 && <p role="note">{t("flows.orgApprovals.optIn")}</p>}
      <strong>{t("flows.orgApprovals.owner")}</strong>
      <p>{owner ? (person?.name ?? t("flows.orgApprovals.former")) : t("flows.orgApprovals.admins")}</p>
      {missingOwner && <p role="note">{t("flows.orgApprovals.unavailable")}</p>}
      <PeoplePicker kinds={["person"]} label={t("flows.orgApprovals.chooseOwner")} placeholder={t("flows.orgApprovals.chooseOwner")}
        exclude={ineligible.map(member => member.userId)} disabled={busy} onPick={entry => {
          if (members.some(member => member.userId === entry.id && member.state === "active" && member.role !== "guest")) setOwner(entry.id);
        }}/>
      {owner && <button type="button" className="fl-text-button" disabled={busy} onClick={() => setOwner("")}>{t("flows.orgApprovals.clear")}</button>}
    </>}
    {error && <p className="error" role="alert">{error}</p>}
    <div className="dialog-actions">
      <button type="button" className="text-button" disabled={busy} onClick={onClose}>{t("flows.cancel")}</button>
      {conflict ? <button type="button" className="text-button" disabled={busy} onClick={() => void reload()}>{t("flows.orgApprovals.reload")}</button>
        : <button type="button" className="text-button" disabled={busy || !available || Boolean(missingOwner) || Boolean(active && active.taskOwnerVersion > 0 && (active.taskOwner ?? "") === owner)} onClick={() => void save()}>{t(active ? "flows.orgApprovals.save" : "flows.orgApprovals.enable")}</button>}
    </div>
  </Modal>;
}
