import { useState } from "react";
import type { FlowView } from "@open-workspace/automation-contracts";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { isTrashed } from "@open-workspace/client-core/model";
import { sha256Of } from "@open-workspace/client-core/sha256";
import { errorText, Modal } from "@open-workspace/client-core/shell";
import { filesChanged, listFiles } from "@open-workspace/client-core/storage";
import { UserText } from "@open-workspace/client-core/text";
import { api, useLoaded } from "./api";

export function ShareReport({ flow, service, onClose }: { flow: FlowView; service: NonNullable<FlowView["service"]>; onClose(): void }) {
  const t = useT();
  const files = useLoaded(listFiles, []);
  const catalog = files.value ?? [];
  const documents = catalog.filter(file => (file.kind === "doc" || file.kind === "smartdoc") && !isTrashed(catalog, file));
  const [id, setId] = useState("");
  const [busy, setBusy] = useState(false);
  const [link, setLink] = useState("");
  const [error, setError] = useState("");
  const preview = useLoaded(async () => {
    if (!id) return;
    const text = await callCapability<string>("office.doc.read", { id });
    return { id, text, digest: await sha256Of(new Blob([text])) };
  }, [id]);
  const selected = preview.value?.id === id ? preview.value : undefined;
  async function share() {
    if (!selected || busy) return;
    setBusy(true);
    setError("");
    try {
      const live = await api.flow(flow.id);
      if (!live.enabled || live.service?.id !== service.id || live.service.name !== service.name || live.definition.document.metadata?.meetingReportDelivery !== true) {
        setError(t("flows.report.changed"));
        return;
      }
      await callCapability("office.doc.read", { id, expectedDigest: selected.digest });
      const access = await callCapability<{ grants: { subject: { kind: string; id?: string } }[] }>("drive.access.get", { id });
      if (!access.grants.some(grant => grant.subject.kind === "user" && grant.subject.id === service.id)) {
        await callCapability("drive.access.grant", { id, subject: { kind: "user", id: service.id }, role: "viewer" });
        filesChanged();
      }
      setLink(`${window.location.origin}/d/${encodeURIComponent(id)}?review=${selected.digest}`);
    } catch (cause) { setError(errorText(cause)); }
    finally { setBusy(false); }
  }
  const title = t("flows.report.share", { name: service.name });
  return <Modal className="file-dialog fl-conn-dialog" labelledBy="fl-share-report" onClose={() => { if (!busy) onClose(); }}>
    <h2 id="fl-share-report">{title}</h2>
    {link ? <><p role="status">{t("flows.report.shared", { name: service.name })}</p>
      <label className="fl-conn-field">{t("flows.report.versionLink")}
        <input value={link} readOnly onFocus={event => event.currentTarget.select()}/></label></> : <>
      <label className="fl-conn-field">{t("flows.report.document")}
        <select value={id} disabled={busy} onChange={event => setId(event.target.value)}>
          <option value="">{t("flows.report.choose")}</option>
          {documents.map(file => <option key={file.id} value={file.id}>{file.name}</option>)}
        </select>
      </label>
      {selected && <section><h3>{t("flows.report.reviewText")}</h3>
        <div style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere", maxHeight: "34vh", overflowY: "auto" }}><UserText>{selected.text}</UserText></div></section>}
      {files.error && <p role="alert">{errorText(files.error)}</p>}
      {preview.error && <p role="alert">{errorText(preview.error)}</p>}
      {error && <p role="alert">{error}</p>}
      {id && (error || preview.error) && <button type="button" className="text-button" disabled={busy} onClick={() => { setError(""); void preview.reload(); }}>{t("flows.report.reload")}</button>}
    </>}
    <div className="dialog-actions">
      <button className="text-button" type="button" disabled={busy} onClick={onClose}>{t(link ? "flows.report.done" : "flows.cancel")}</button>
      {!link && <button className="text-button" type="button" disabled={!selected || busy} onClick={() => void share()}>{t("flows.report.giveView")}</button>}
    </div>
  </Modal>;
}
