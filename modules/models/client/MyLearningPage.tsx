import { useCallback, useEffect, useState, type FormEvent } from "react";
import type { AppPageProps } from "@open-workspace/client-core/apps";
import { callCapability as capability } from "@open-workspace/client-core/capabilities";
import { ProductBar } from "@open-workspace/client-core/home/bar";
import { useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import type { LearningProposalRecord } from "@open-workspace/core/process-ops";
import "./models.css";

interface MineResponse {
  notice: string;
  departmentId?: string;
  departmentName?: string;
  structureCaptureEnabled: boolean;
  contentCaptureEnabled: boolean;
  contentEnabledApps: string[];
  optOut: { structureOptOut: boolean; contentOptOut: boolean; reason?: string };
  erased: boolean;
  ownSummary: {
    totalCaptures: number;
    structureOnlyCaptures: number;
    contentCaptures: number;
    byApp: Record<string, number>;
    byOutcome: Record<string, number>;
  };
  pendingProposals: LearningProposalRecord[];
}

interface DecideResponse {
  draftedSkill?: Record<string, unknown>;
  draftedFlow?: Record<string, unknown>;
}

export default function MyLearningPage({ app }: AppPageProps) {
  const t = useT();
  const [data, setData] = useState<MineResponse>();
  const [structureOptOut, setStructureOptOut] = useState(false);
  const [contentOptOut, setContentOptOut] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");
  const [statusNote, setStatusNote] = useState("");
  const [draftPreview, setDraftPreview] = useState<Record<string, unknown> | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await capability<MineResponse>("models.learning.mine", {});
      setData(res);
      setStructureOptOut(Boolean(res.optOut?.structureOptOut));
      setContentOptOut(Boolean(res.optOut?.contentOptOut));
      setFailure("");
    } catch (err) {
      setFailure(errorText(err));
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  async function saveOptOut(event: FormEvent) {
    event.preventDefault();
    setBusy(true); setFailure(""); setStatusNote("");
    try {
      await capability("models.learning.optout.set", { structureOptOut, contentOptOut });
      setStatusNote(t("models.mine.optOutSaved"));
      await load();
    } catch (err) { setFailure(errorText(err)); }
    finally { setBusy(false); }
  }

  async function scanMine() {
    setBusy(true); setFailure(""); setStatusNote("");
    try {
      const res = await capability<{ created: LearningProposalRecord[] }>("models.learning.proposals.scan", { targetScope: "personal" });
      setStatusNote(t("models.learning.proposalsScanned", { count: res.created.length }));
      await load();
    } catch (err) { setFailure(errorText(err)); }
    finally { setBusy(false); }
  }

  async function decide(id: string, decision: "accept" | "decline") {
    setBusy(true); setFailure(""); setStatusNote("");
    try {
      const res = await capability<DecideResponse>("models.learning.proposals.decide", { id, decision });
      setDraftPreview(res.draftedFlow ?? res.draftedSkill ?? null);
      setStatusNote(decision === "accept" ? t("models.learning.proposalAccepted") : t("models.learning.proposalDeclined"));
      await load();
    } catch (err) { setFailure(errorText(err)); }
    finally { setBusy(false); }
  }

  return <>
    <ProductBar app={app}/>
    <main className="md-mine-page" aria-label={t("models.mine.title")}>
      <h1>{t("models.mine.title")}</h1>
      <p className="ad-lead">{t("models.mine.lead")}</p>
      {failure && <p className="ad-error" role="alert">{failure}</p>}
      {statusNote && <p className="md-notice" role="status">{statusNote}</p>}

      {data && <>
        <section className="ad-card md-learning-card" aria-label={t("models.mine.switchesTitle")}>
          <h2>{t("models.mine.switchesTitle")}</h2>
          <p className="md-hint">{data.notice}</p>
          {data.departmentName && <p><strong>{t("models.mine.department", { name: data.departmentName })}</strong></p>}
          <div className="md-chips">
            <span className="md-chip">{t("models.mine.structureState", { state: data.structureCaptureEnabled ? t("models.learning.on") : t("models.learning.off") })}</span>
            <span className="md-chip">{t("models.mine.contentState", { state: data.contentCaptureEnabled ? t("models.learning.on") : t("models.learning.off") })}</span>
          </div>
        </section>

        <section className="ad-card md-learning-card" aria-label={t("models.mine.optOutTitle")}>
          <h2>{t("models.mine.optOutTitle")}</h2>
          <form className="md-learning-form" onSubmit={(e) => void saveOptOut(e)}>
            <label className="md-check">
              <input type="checkbox" checked={structureOptOut} onChange={(e) => setStructureOptOut(e.target.checked)}/>
              <span>{t("models.mine.optOutStructure")}</span>
            </label>
            <label className="md-check">
              <input type="checkbox" checked={contentOptOut} onChange={(e) => setContentOptOut(e.target.checked)}/>
              <span>{t("models.mine.optOutContent")}</span>
            </label>
            <div className="ad-actions">
              <button type="submit" className="ad-button primary" disabled={busy}>{t("models.mine.saveOptOut")}</button>
            </div>
          </form>
        </section>

        <section className="ad-card md-learning-card" aria-label={t("models.mine.summaryTitle")}>
          <h2>{t("models.mine.summaryTitle")}</h2>
          <p>{t("models.mine.summaryCounts", {
            total: data.ownSummary.totalCaptures,
            structure: data.ownSummary.structureOnlyCaptures,
            content: data.ownSummary.contentCaptures,
          })}</p>
          <div className="md-chips">
            {Object.entries(data.ownSummary.byApp).map(([app, count]) => (
              <span key={app} className="md-chip">{app}: {count}</span>
            ))}
          </div>
        </section>

        <section className="ad-card md-learning-card" aria-label={t("models.mine.proposalsTitle")}>
          <div className="md-heading">
            <h2>{t("models.mine.proposalsTitle")}</h2>
            <button type="button" className="ad-button" disabled={busy} onClick={() => void scanMine()}>{t("models.mine.scanMine")}</button>
          </div>
          {data.pendingProposals.length === 0 ? <p className="ad-message">{t("models.mine.noProposals")}</p> : (
            <ul className="md-sample-list">{data.pendingProposals.map((prop) => (
              <li key={prop.id} className="ad-card">
                <div className="md-heading">
                  <div>
                    <strong>{prop.title}</strong>
                    <span className="md-sub">{prop.description}</span>
                  </div>
                  <div className="ad-actions">
                    <button type="button" className="ad-button primary" disabled={busy} onClick={() => void decide(prop.id, "accept")}>{t("models.learning.proposalAccept")}</button>
                    <button type="button" className="ad-button" disabled={busy} onClick={() => void decide(prop.id, "decline")}>{t("models.learning.proposalDecline")}</button>
                  </div>
                </div>
              </li>
            ))}</ul>
          )}
          {draftPreview && <pre className="md-sample-pre">{JSON.stringify(draftPreview, null, 2)}</pre>}
        </section>
      </>}
    </main>
  </>;
}
