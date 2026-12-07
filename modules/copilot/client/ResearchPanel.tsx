import { useCallback, useEffect, useState } from "react";
import { AiFeedbackControls } from "@open-workspace/client-core/AiFeedbackControls";
import { AiFeedbackRequestBar } from "@open-workspace/client-core/AiFeedbackRequestBar";
import { recordImplicitFeedbackSignal } from "@open-workspace/client-core/ai-feedback";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import type { ResearchReportView } from "@open-workspace/core/outside-connections";
import { capability, useOffered } from "./availability";

const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

export function ResearchPanel() {
  const t = useT();
  const offered = useOffered(capability("copilot.research.create"));
  const [reports, setReports] = useState<ResearchReportView[]>([]);
  const [active, setActive] = useState<ResearchReportView>();
  const [query, setQuery] = useState("");
  const [includeConnectors, setIncludeConnectors] = useState(true);
  const [exportToDoc, setExportToDoc] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  const load = useCallback(async () => {
    try {
      const res = await callCapability<{ reports: ResearchReportView[] }>(capability("copilot.research.list"), { limit: 20 });
      setReports(res.reports);
      setActive((prev) => prev ?? res.reports[0]);
    } catch (failure) {
      setError(errorText(failure));
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  async function runResearch() {
    if (!query.trim()) return;
    setBusy(true);
    setError(undefined);
    try {
      const res = await callCapability<{ report: ResearchReportView }>(capability("copilot.research.create"), {
        query: query.trim(),
        includeConnectors,
        exportToDoc,
      });
      setActive(res.report);
      if (res.report.exportedFileId) {
        void recordImplicitFeedbackSignal(res.report.id, "inserted", "research_report");
      }
      setQuery("");
      await load();
    } catch (failure) {
      setError(errorText(failure));
    }
    setBusy(false);
  }

  return <section className="cp-bp-panel" aria-label={t("copilot.bp29.research.title")}>
    <header className="cp-bp-head">
      <div>
        <h2>{t("copilot.bp29.research.title")}</h2>
        <p className="cp-note">{t("copilot.bp29.research.subtitle")}</p>
      </div>
    </header>

    {typeof offered === "string" && <p className="cp-unavailable" role="status">{offered || t("copilot.bp29.common.modelUnavailable")}</p>}
    {error && <p role="alert" className="cp-plan-error">{error}</p>}

    <div className="cp-bp-card">
      <label className="cp-plan-field">
        <span>{t("copilot.bp29.research.query")}</span>
        <textarea rows={3} value={query} disabled={busy || offered !== true} placeholder={t("copilot.bp29.research.queryPlaceholder")} onChange={(e) => setQuery(e.target.value)}/>
      </label>
      <label className="cp-plan-check">
        <input type="checkbox" checked={includeConnectors} disabled={busy} onChange={(e) => setIncludeConnectors(e.target.checked)}/>
        <span>{t("copilot.bp29.research.includeConnectors")}</span>
      </label>
      <label className="cp-plan-check">
        <input type="checkbox" checked={exportToDoc} disabled={busy} onChange={(e) => setExportToDoc(e.target.checked)}/>
        <span>{t("copilot.bp29.research.exportToDoc")}</span>
      </label>
      <div className="cp-plan-actions">
        <button type="button" className="cp-chip cp-plan-approve" disabled={busy || offered !== true || !query.trim()} onClick={() => void runResearch()}>
          {t(busy ? "copilot.bp29.research.running" : "copilot.bp29.research.run")}
        </button>
      </div>
    </div>

    {active && <article className="cp-bp-card" aria-label={active.title}>
      <div className="cp-bp-card-head">
        <h3>{active.title}</h3>
        <div className="cp-plan-actions">
          <button
            type="button"
            className="cp-chip"
            onClick={() => {
              const body = [active.title, active.summary, ...active.sections.map((sec) => `${sec.heading}\n${sec.body}`)].join("\n\n");
              void navigator.clipboard?.writeText(body).catch(() => undefined);
              void recordImplicitFeedbackSignal(active.id, "copied", "research_report");
            }}
          >
            {t("copilot.answer.copy")}
          </button>
          {active.exportedFileId && <a className="cp-link" href={`#/d/${active.exportedFileId}`} onClick={() => void recordImplicitFeedbackSignal(active.id, "inserted", "research_report")}>{t("copilot.bp29.research.openDoc")}</a>}
        </div>
      </div>
      <p>{active.summary}</p>
      {active.sections.map((sec, idx) => <div key={idx} className="cp-bp-section">
        <h4>{sec.heading}</h4>
        <p>{sec.body}</p>
      </div>)}
      {active.citations.length > 0 && <div className="cp-bp-section">
        <h4>{t("copilot.bp29.research.citations")}</h4>
        <ul className="cp-bp-citations">
          {active.citations.map((cite) => <li key={cite.id}>
            <strong>[{cite.id}] {cite.title}</strong> ({cite.source}): {cite.excerpt}
            {cite.connectionName && <small> — {cite.connectionName} · {cite.operation ?? "read"}{cite.sentArguments ? ` (${t("copilot.bp29.research.sentArgs", { args: JSON.stringify(cite.sentArguments) })})` : ""}</small>}
            {cite.injectionFlagged && <span className="cp-bp-badge">{t("copilot.bp29.research.flaggedExternal")}</span>}
          </li>)}
        </ul>
      </div>}
      <AiFeedbackControls outputId={active.id} outputKind="research_report"/>
      <AiFeedbackRequestBar outputId={active.id} outputKind="research_report" featureId="copilot"/>
    </article>}

    {reports.length > 1 && <div className="cp-bp-card">
      <h4>{t("copilot.bp29.research.history")}</h4>
      <ul className="cp-bp-list">
        {reports.map((rep) => <li key={rep.id} className={rep.id === active?.id ? "cp-bp-item active" : "cp-bp-item"}>
          <button type="button" className="cp-bp-select" onClick={() => setActive(rep)}>
            <strong>{rep.title}</strong>
            <small>{rep.query}</small>
          </button>
        </li>)}
      </ul>
    </div>}
  </section>;
}
