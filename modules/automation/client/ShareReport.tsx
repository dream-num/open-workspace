import { useRef, useState } from "react";
import type { FlowView } from "@open-workspace/automation-contracts";
import { appById } from "@open-workspace/client-core/apps";
import { firstFace } from "@open-workspace/core/agent-face";
import { CapabilityRefusal, callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { isTrashed } from "@open-workspace/client-core/model";
import { sha256Of } from "@open-workspace/client-core/sha256";
import { errorText, Modal } from "@open-workspace/client-core/shell";
import { filesChanged, listFiles } from "@open-workspace/client-core/storage";
import { UserText } from "@open-workspace/client-core/text";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { api, useLoaded } from "./api";

type ReviewedReport = { file: string; digest: string };

export function ReportDeliveryPage({ report }: { report: ReviewedReport }) {
  const t = useT();
  const flows = useLoaded(async () => {
    try { return await api.flows(); }
    catch (cause) {
      if (cause instanceof CapabilityRefusal && (cause.code === "not_found" || cause.code === "not_enabled")) return [];
      throw cause;
    }
  }, []);
  const choices = (flows.value ?? []).filter(flow => flow.reportDelivery && flow.service);
  const [chosen, setChosen] = useState("");
  const flow = choices.find(item => item.id === chosen) ?? (choices.length === 1 ? choices[0] : undefined);
  return <main className="fl-main"><h1>{t("flows.report.propose")}</h1>
    {flows.error ? <p role="alert">{errorText(flows.error)}</p> : !flows.value ? <LoadingBar label={t("flows.loading")}/>
      : !choices.length ? <p>{t("flows.report.noFlow")}</p> : choices.length > 1 && <label className="fl-conn-field">{t("flows.report.deliveryFlow")}
        <SelectControl value={chosen} onChange={event => setChosen(event.target.value)}><option value="">{t("flows.report.chooseFlow")}</option>
          {choices.map(choice => <option key={choice.id} value={choice.id}>{choice.name} · {choice.service!.name}</option>)}</SelectControl></label>}
    {flow?.service && <ShareReport key={flow.id} flow={flow} service={flow.service} accepted={report} onClose={() => { location.hash = "/flows/mine"; }}/>}
  </main>;
}

export function ShareReport({ flow, service, accepted, onClose }: { flow: FlowView; service: NonNullable<FlowView["service"]>; accepted?: ReviewedReport; onClose(): void }) {
  const t = useT();
  const files = useLoaded(listFiles, []);
  const catalog = files.value ?? [];
  const documents = catalog.filter(file => (file.kind === "doc" || file.kind === "smartdoc") && file.capabilities?.canShare && !isTrashed(catalog, file));
  const [id, setId] = useState(accepted?.file ?? "");
  const [busy, setBusy] = useState(false);
  const [link, setLink] = useState("");
  const [error, setError] = useState("");
  const senders = flow.reportDelivery?.senders ?? [];
  const [sender, setSender] = useState(senders.length === 1 ? senders[0] : "");
  const [recipient, setRecipient] = useState("");
  const [subject, setSubject] = useState("");
  const submission = useRef<{ values: string; key: string } | undefined>(undefined);
  const preview = useLoaded(async () => {
    if (!id) return;
    const text = await callCapability<string>("office.doc.read", { id, ...(accepted && { expectedDigest: accepted.digest }) });
    return { id, text, digest: await sha256Of(new Blob([text])) };
  }, [id, accepted?.digest]);
  const selected = !preview.error && preview.value?.id === id ? preview.value : undefined;
  async function share() {
    if (!selected || busy) return;
    setBusy(true);
    setError("");
    try {
      const live = await api.flow(flow.id);
      if (!live.reportDelivery || live.service?.id !== service.id || live.service.name !== service.name || live.activeRevision !== flow.activeRevision) {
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
  async function propose() {
    if (busy || !link || !flow.activeRevision || !sender || !recipient.trim() || !subject.trim()) return;
    setBusy(true);
    setError("");
    const input = { report: link, sender, recipient: recipient.trim(), subject: subject.trim() };
    const values = JSON.stringify(input);
    if (submission.current?.values !== values) submission.current = { values, key: crypto.randomUUID() };
    try {
      const { run } = await callCapability<{ run: string }>("automation.flow.run", { id: flow.id, mode: "live",
        reportProposal: { service: service.id, revision: flow.activeRevision }, input }, { idempotencyKey: submission.current.key });
      location.hash = "/flows/r/" + encodeURIComponent(run);
    } catch (cause) { setError(errorText(cause)); }
    finally { setBusy(false); }
  }
  const title = t("flows.report.share", { name: service.name });
  const Face = appById("copilot")?.AgentFace;
  return <Modal className="file-dialog fl-conn-dialog fl-report-dialog" labelledBy="fl-share-report" onClose={() => { if (!busy) onClose(); }}>
    <header className="fl-report-heading">{Face && <span aria-hidden><Face face={service.face ?? firstFace(service.id)} seed={service.id}
      label={service.name} size={40} state={busy ? "working" : "waiting"}/></span>}
      <h2 id="fl-share-report">{link ? t("flows.report.deliveryOf", { name: documents.find(file => file.id === id)?.name ?? service.name }) : title}</h2></header>
    {link ? <><p role="status">{t("flows.report.shared", { name: service.name })}</p>
      <form id="fl-propose-report" onSubmit={event => { event.preventDefault(); void propose(); }}>
        <label className="fl-conn-field">{t("flows.report.from")}<SelectControl aria-label={t("flows.report.from")} value={sender} required disabled={busy} onChange={event => setSender(event.target.value)}>
          {senders.length !== 1 && <option value="">{t("flows.report.chooseSender")}</option>}
          {senders.map(address => <option key={address}>{address}</option>)}</SelectControl></label>
        {!senders.length && <p>{t("flows.report.noSender")}</p>}
        <label className="fl-conn-field">{t("flows.report.to")}<input type="email" required value={recipient} disabled={busy} onChange={event => setRecipient(event.target.value)}/></label>
        <label className="fl-conn-field">{t("flows.report.subject")}<input required value={subject} disabled={busy} onChange={event => setSubject(event.target.value)}/></label>
        <p>{flow.reportDelivery?.reviewer ? t("flows.report.reviewer", { name: flow.reportDelivery.reviewer.name }) : t("flows.report.fallback")}</p>
      </form>
      <details><summary>{t("flows.report.versionLink")}</summary>
        <input aria-label={t("flows.report.versionLink")} value={link} readOnly onFocus={event => event.currentTarget.select()}/></details></> : <>
      <label className="fl-conn-field">{t("flows.report.document")}
        <SelectControl value={id} disabled={busy || !!accepted} onChange={event => setId(event.target.value)}>
          <option value="">{t("flows.report.choose")}</option>
          {documents.map(file => <option key={file.id} value={file.id}>{file.name}</option>)}
        </SelectControl>
      </label>
      {selected && <section><h3>{t("flows.report.reviewText")}</h3>
        <div className="fl-report-preview"><UserText>{selected.text}</UserText></div></section>}
      {files.error && <p role="alert">{errorText(files.error)}</p>}
      {preview.error && <p role="alert">{errorText(preview.error)}</p>}
      {id && (error || preview.error) && <button type="button" className="text-button" disabled={busy} onClick={() => { setError(""); void preview.reload(); }}>{t("flows.report.reload")}</button>}
    </>}
    {error && <p role="alert">{error}</p>}
    <div className="dialog-actions">
      <button className="text-button" type="button" disabled={busy} onClick={onClose}>{t(link ? "flows.report.done" : "flows.cancel")}</button>
      {link ? <button className="fl-button primary" type="submit" form="fl-propose-report" disabled={busy || !sender || !recipient.trim() || !subject.trim()}>{t("flows.report.propose")}</button>
        : <button className="fl-button primary" type="button" disabled={!selected || !documents.some(file => file.id === id) || busy} onClick={() => void share()}>{t("flows.report.giveView")}</button>}
    </div>
  </Modal>;
}
