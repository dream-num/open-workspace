import { useEffect, useState } from "react";
import { useT } from "@open-workspace/client-core/i18n";
import {
  ChartColumn,
  Check,
  ExternalLink,
  FileSpreadsheet,
  Lock,
  Sparkles,
  Table,
  Trash2,
} from "@open-workspace/client-core/ui/icons";
import type { FormDefinition, FormResponseSummary, FormResponseView } from "@open-workspace/forms-contracts";
import { formsApi } from "./api";

interface ResponsesTabProps {
  form: FormDefinition;
  canEdit: boolean;
  onFormUpdated: (form: FormDefinition) => void;
}

export function ResponsesTab({ form, canEdit, onFormUpdated }: ResponsesTabProps) {
  const t = useT();
  const [view, setView] = useState<"summary" | "individual">("summary");
  const [summary, setSummary] = useState<FormResponseSummary | null>(null);
  const [responses, setResponses] = useState<FormResponseView[]>([]);
  const [selectedIdx, setSelectedIdx] = useState(0);
  const [gradeDrafts, setGradeDrafts] = useState<Record<string, { points: number; feedback: string }>>({});
  const [aiResult, setAiResult] = useState<{ overview: string; themes: { theme: string; count: number; examples: string[] }[] } | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const loadData = async () => {
    setError(null);
    try {
      const [sumRes, listRes] = await Promise.all([
        formsApi.summary(form.id),
        formsApi.listResponses(form.id),
      ]);
      setSummary(sumRes);
      setResponses(listRes.responses);
      if (selectedIdx >= listRes.responses.length) setSelectedIdx(0);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  useEffect(() => {
    void loadData();
  }, [form.id]);

  const current = responses[selectedIdx];

  useEffect(() => {
    if (!current) {
      setGradeDrafts({});
      return;
    }
    const next: Record<string, { points: number; feedback: string }> = {};
    for (const q of form.questions) {
      const manual = current.manualGrades?.[q.id];
      const existing = current.questionGrades?.find((g) => g.questionId === q.id);
      next[q.id] = {
        points: manual?.points ?? existing?.pointsEarned ?? 0,
        feedback: manual?.feedback ?? existing?.feedback ?? "",
      };
    }
    setGradeDrafts(next);
  }, [current?.id, form.questions]);

  const handleToggleAccepting = async () => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const updated = await formsApi.update({
        id: form.id,
        expectedVersion: form.version,
        publishing: { acceptingResponses: !form.publishing.acceptingResponses },
      });
      onFormUpdated(updated);
      setNotice(updated.publishing.acceptingResponses ? t("forms.responses.acceptingOn") : t("forms.responses.acceptingOff"));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleLinkSheet = async () => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await formsApi.linkSheet({ id: form.id });
      onFormUpdated(res.form);
      setNotice(t("forms.responses.sheetLinked", { count: String(res.syncedCount) }));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleAiSummarize = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await formsApi.aiSummarize(form.id);
      setAiResult({ overview: res.overview, themes: res.themes });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleSaveGrades = async (releaseNow: boolean) => {
    if (!current) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const grades: Record<string, { points: number; feedback?: string }> = {};
      for (const q of form.questions) {
        if (q.type === "paragraph" || q.type === "short_answer" || (q.quiz && q.quiz.points > 0)) {
          const d = gradeDrafts[q.id];
          if (d) {
            grades[q.id] = {
              points: Number(d.points) || 0,
              ...(d.feedback.trim() ? { feedback: d.feedback.trim() } : {}),
            };
          }
        }
      }
      await formsApi.gradeQuiz({ responseId: current.id, grades, releaseNow });
      await loadData();
      setNotice(releaseNow ? t("forms.quiz.releasedNotice") : t("forms.quiz.gradedNotice"));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleReleaseAll = async () => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await formsApi.releaseQuiz({ formId: form.id });
      await loadData();
      setNotice(t("forms.quiz.releasedCount", { count: String(res.releasedCount) }));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteResponse = async (id: string) => {
    setBusy(true);
    setError(null);
    try {
      await formsApi.deleteResponse(id);
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fm-canvas">
      <div className="fm-card fm-col">
        <div className="fm-row" style={{ justifyContent: "space-between" }}>
          <div className="fm-row">
            <h2 style={{ margin: 0, fontSize: 20 }}>
              {t("forms.responses.countHeading", { count: String(summary?.totalResponses ?? responses.length) })}
            </h2>
            {form.quizConfig.enabled && summary?.quizSummary && (
              <span className="fm-badge">
                {t("forms.responses.avgScore", { score: String(summary.quizSummary.averageScore) })}
              </span>
            )}
          </div>
          <div className="fm-row">
            <a className="fm-btn fm-btn-sm" href={`#/file/${encodeURIComponent(form.baseFileId)}`}>
              <Table size={14} /> {t("forms.responses.openSmartTable")}
            </a>
            {form.linkedSheetFileId ? (
              <a className="fm-btn fm-btn-sm" href={`#/file/${encodeURIComponent(form.linkedSheetFileId)}`}>
                <ExternalLink size={14} /> {t("forms.responses.openSheet")}
              </a>
            ) : canEdit ? (
              <button type="button" className="fm-btn fm-btn-sm" disabled={busy} onClick={() => void handleLinkSheet()}>
                <FileSpreadsheet size={14} /> {t("forms.responses.linkSheet")}
              </button>
            ) : null}
            <button type="button" className="fm-btn fm-btn-sm" disabled={busy} onClick={() => void handleAiSummarize()}>
              <Sparkles size={14} /> {t("forms.responses.aiSummarize")}
            </button>
          </div>
        </div>

        <div className="fm-row" style={{ justifyContent: "space-between" }}>
          <div className="fm-row" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={view === "summary"}
              className={`fm-btn fm-btn-sm${view === "summary" ? " fm-btn-primary" : ""}`}
              onClick={() => setView("summary")}
            >
              <ChartColumn size={14} /> {t("forms.responses.tabSummary")}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={view === "individual"}
              className={`fm-btn fm-btn-sm${view === "individual" ? " fm-btn-primary" : ""}`}
              onClick={() => setView("individual")}
            >
              {t("forms.responses.tabIndividual")}
            </button>
          </div>

          <div className="fm-row">
            {canEdit && form.quizConfig.enabled && responses.length > 0 && (
              <button type="button" className="fm-btn fm-btn-sm" disabled={busy} onClick={() => void handleReleaseAll()}>
                <Check size={14} /> {t("forms.quiz.releaseAll")}
              </button>
            )}
            {canEdit && (
              <label className="fm-toggle">
                <input
                  type="checkbox"
                  checked={form.publishing.acceptingResponses}
                  disabled={busy}
                  onChange={() => void handleToggleAccepting()}
                />
                <span>{t("forms.responses.acceptingLabel")}</span>
              </label>
            )}
          </div>
        </div>

        {notice && <div className="fm-banner fm-banner-success" role="status">{notice}</div>}
        {error && <div className="fm-banner fm-banner-error" role="alert">{error}</div>}
      </div>

      {aiResult && (
        <div className="fm-card fm-col">
          <h3 style={{ margin: 0, fontSize: 16 }}>
            <Sparkles size={15} /> {t("forms.responses.aiSummaryHeading")}
          </h3>
          <p style={{ margin: 0, fontSize: 14 }}>{aiResult.overview}</p>
          {aiResult.themes.map((th, i) => (
            <div key={i} className="fm-bar-row">
              <span className="fm-bar-label">{th.theme}</span>
              <span className="fm-badge">{th.count}</span>
            </div>
          ))}
        </div>
      )}

      {view === "summary" && summary && (
        summary.totalResponses === 0 ? (
          <div className="fm-card">
            <p className="fm-q-desc" style={{ margin: 0 }}>{t("forms.responses.empty")}</p>
          </div>
        ) : (
          summary.questions.map((qs) => (
            <div key={qs.questionId} className="fm-card fm-col">
              <div className="fm-row" style={{ justifyContent: "space-between" }}>
                <strong>{qs.title}</strong>
                <span className="fm-badge">{t("forms.responses.answeredCount", { count: String(qs.answeredCount) })}</span>
              </div>
              {qs.distribution && qs.distribution.length > 0 && (
                <div>
                  {qs.distribution.map((item) => (
                    <div key={item.label} className="fm-bar-row">
                      <span className="fm-bar-label" title={item.label}>{item.label}</span>
                      <div className="fm-bar-track">
                        <div className="fm-bar-fill" style={{ width: `${Math.min(100, item.percent)}%` }} />
                      </div>
                      <span className="fm-bar-val">{item.count} ({item.percent}%)</span>
                    </div>
                  ))}
                </div>
              )}
              {qs.numeric && (
                <div className="fm-row">
                  <span className="fm-badge">{t("forms.responses.statMin", { value: String(qs.numeric.min) })}</span>
                  <span className="fm-badge">{t("forms.responses.statAvg", { value: String(qs.numeric.average) })}</span>
                  <span className="fm-badge">{t("forms.responses.statMax", { value: String(qs.numeric.max) })}</span>
                </div>
              )}
              {qs.recentText && qs.recentText.length > 0 && (
                <div className="fm-col" style={{ gap: 6 }}>
                  {qs.recentText.map((txt, idx) => (
                    <div key={idx} style={{ padding: "8px 10px", background: "var(--ow-color-surface-tonal)", borderRadius: 6, fontSize: 13 }}>
                      {txt}
                    </div>
                  ))}
                </div>
              )}
            </div>
          ))
        )
      )}

      {view === "individual" && (
        responses.length === 0 ? (
          <div className="fm-card">
            <p className="fm-q-desc" style={{ margin: 0 }}>{t("forms.responses.empty")}</p>
          </div>
        ) : current ? (
          <div className="fm-col">
            <div className="fm-card fm-row" style={{ justifyContent: "space-between" }}>
              <div className="fm-row">
                <button
                  type="button"
                  className="fm-btn fm-btn-sm"
                  disabled={selectedIdx <= 0}
                  onClick={() => setSelectedIdx((i) => Math.max(0, i - 1))}
                >
                  {t("forms.responses.prev")}
                </button>
                <span style={{ fontSize: 13 }}>
                  {t("forms.responses.indexOf", { current: String(selectedIdx + 1), total: String(responses.length) })}
                </span>
                <button
                  type="button"
                  className="fm-btn fm-btn-sm"
                  disabled={selectedIdx >= responses.length - 1}
                  onClick={() => setSelectedIdx((i) => Math.min(responses.length - 1, i + 1))}
                >
                  {t("forms.responses.next")}
                </button>
                {current.recordLocked && (
                  <span className="fm-badge">
                    <Lock size={12} /> {t("forms.responses.recordLocked")}
                  </span>
                )}
              </div>
              <div className="fm-row">
                <span className="fm-q-desc" style={{ margin: 0 }}>
                  {current.respondentUserId ?? current.respondentInputEmail ?? t("forms.responses.anonymousRespondent")}
                </span>
                {canEdit && (
                  <button
                    type="button"
                    className="fm-btn fm-btn-sm fm-btn-danger"
                    disabled={busy}
                    onClick={() => void handleDeleteResponse(current.id)}
                  >
                    <Trash2 size={13} /> {t("forms.action.delete")}
                  </button>
                )}
              </div>
            </div>

            {form.questions.map((q) => {
              const raw = current.answers[q.id];
              const display = raw === undefined || raw === null
                ? "—"
                : typeof raw === "string" || typeof raw === "number" || typeof raw === "boolean"
                  ? String(raw)
                  : JSON.stringify(raw);
              const draft = gradeDrafts[q.id];
              const gradable = canEdit && form.quizConfig.enabled && (q.type === "paragraph" || q.type === "short_answer" || (q.quiz && q.quiz.points > 0));
              return (
                <div key={q.id} className="fm-card fm-col">
                  <strong>{q.title}</strong>
                  <div style={{ fontSize: 14, whiteSpace: "pre-wrap" }}>{display}</div>
                  {gradable && draft && (
                    <div className="fm-row" style={{ borderBlockStart: "1px solid var(--ow-color-divider-soft)", paddingBlockStart: 10 }}>
                      <div className="fm-field" style={{ maxWidth: 140 }}>
                        <label htmlFor={`fm-grade-pts-${q.id}`}>{t("forms.quiz.pointsAwarded")}</label>
                        <input
                          id={`fm-grade-pts-${q.id}`}
                          type="number"
                          min={0}
                          max={q.quiz?.points ?? 100}
                          className="fm-input"
                          value={draft.points}
                          onChange={(e) =>
                            setGradeDrafts((prev) => ({
                              ...prev,
                              [q.id]: { ...draft, points: Number(e.target.value) },
                            }))
                          }
                        />
                      </div>
                      <div className="fm-field">
                        <label htmlFor={`fm-grade-fb-${q.id}`}>{t("forms.quiz.feedbackLabel")}</label>
                        <input
                          id={`fm-grade-fb-${q.id}`}
                          type="text"
                          className="fm-input"
                          value={draft.feedback}
                          onChange={(e) =>
                            setGradeDrafts((prev) => ({
                              ...prev,
                              [q.id]: { ...draft, feedback: e.target.value },
                            }))
                          }
                        />
                      </div>
                    </div>
                  )}
                </div>
              );
            })}

            {canEdit && form.quizConfig.enabled && (
              <div className="fm-card fm-row" style={{ justifyContent: "flex-end" }}>
                <button type="button" className="fm-btn" disabled={busy} onClick={() => void handleSaveGrades(false)}>
                  {t("forms.quiz.saveGrades")}
                </button>
                <button type="button" className="fm-btn fm-btn-primary" disabled={busy} onClick={() => void handleSaveGrades(true)}>
                  <Check size={14} /> {t("forms.quiz.gradeAndRelease")}
                </button>
              </div>
            )}
          </div>
        ) : null
      )}
    </div>
  );
}
