import { useState } from "react";
import type { FlowView } from "@open-workspace/automation-contracts";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { isTrashed } from "@open-workspace/client-core/model";
import { errorText, Modal } from "@open-workspace/client-core/shell";
import { filesChanged, listFiles } from "@open-workspace/client-core/storage";
import { api, useLoaded } from "./api";

export function ShareReport({ flow, service, onClose }: { flow: FlowView; service: NonNullable<FlowView["service"]>; onClose(): void }) {
  const t = useT();
  const files = useLoaded(listFiles, []);
  const catalog = files.value ?? [];
  const documents = catalog.filter(file => (file.kind === "doc" || file.kind === "smartdoc") && !isTrashed(catalog, file));
  const [id, setId] = useState("");
  const [busy, setBusy] = useState(false);
  const [shared, setShared] = useState(false);
  const [error, setError] = useState("");
  async function share() {
    if (!id || busy) return;
    setBusy(true);
    setError("");
    try {
      const live = await api.flow(flow.id);
      if (!live.enabled || live.service?.id !== service.id || live.service.name !== service.name || live.definition.document.metadata?.meetingReportDelivery !== true) {
        setError(t("flows.report.changed"));
        return;
      }
      const access = await callCapability<{ grants: { subject: { kind: string; id?: string } }[] }>("drive.access.get", { id });
      if (!access.grants.some(grant => grant.subject.kind === "user" && grant.subject.id === service.id)) {
        await callCapability("drive.access.grant", { id, subject: { kind: "user", id: service.id }, role: "viewer" });
        filesChanged();
      }
      setShared(true);
    } catch (cause) { setError(errorText(cause)); }
    finally { setBusy(false); }
  }
  const title = t("flows.report.share", { name: service.name });
  return <Modal className="file-dialog fl-conn-dialog" labelledBy="fl-share-report" onClose={() => { if (!busy) onClose(); }}>
    <h2 id="fl-share-report">{title}</h2>
    {shared ? <p role="status">{t("flows.report.shared", { name: service.name })}</p> : <>
      <label className="fl-conn-field">{t("flows.report.document")}
        <select value={id} disabled={busy} onChange={event => setId(event.target.value)}>
          <option value="">{t("flows.report.choose")}</option>
          {documents.map(file => <option key={file.id} value={file.id}>{file.name}</option>)}
        </select>
      </label>
      {files.error && <p role="alert">{errorText(files.error)}</p>}
      {error && <p role="alert">{error}</p>}
    </>}
    <div className="dialog-actions">
      <button className="text-button" type="button" disabled={busy} onClick={onClose}>{t(shared ? "flows.report.done" : "flows.cancel")}</button>
      {!shared && <button className="text-button" type="button" disabled={!id || busy} onClick={() => void share()}>{t("flows.report.giveView")}</button>}
    </div>
  </Modal>;
}
