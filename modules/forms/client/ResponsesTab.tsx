import { AgentEntryMark } from "@open-workspace/client-core/AgentEntryMark";
import { displayMoney, displayNumber } from "@open-workspace/client-core/localization";
import { useEffect, useState } from "react";
import { readCard } from "@open-workspace/client-core/people/directory";
import { Menu } from "@open-workspace/client-core/ui/Menu";
import { useT } from "@open-workspace/client-core/i18n";
import {
  ChartColumn,
  Check,
  EllipsisVertical,
  ExternalLink,
  FileSpreadsheet,
  Info,
  Lock,
  Paperclip,
  Star,
  Table,
  Trash2,
} from "@open-workspace/client-core/ui/icons";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import type {
  CurrencyAnswer,
  FileUploadAnswerItem,
  FormAnswerValue,
  FormDefinition,
  FormQuestion,
  FormResponseSummary,
  FormResponseView,
  LineItemsAnswer,
} from "@open-workspace/forms-contracts";
import { formsApi } from "./api";

interface ResponsesTabProps {
  form: FormDefinition;
  canEdit: boolean;
  onFormUpdated: (form: FormDefinition) => void;
  onCountChange?: (count: number) => void;
}

function formatBytes(bytes?: number): string {
  if (!bytes || !Number.isFinite(bytes)) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatCurrency(val: CurrencyAnswer): string {
  return displayMoney(val.amount, val.currency || "USD");
}

function parseFileItems(raw: unknown): FileUploadAnswerItem[] {
  if (Array.isArray(raw)) {
    return raw.filter((item): item is FileUploadAnswerItem =>
      Boolean(item && typeof item === "object" && "fileName" in item),
    );
  }
  if (typeof raw === "string" && raw.trim().startsWith("[")) {
    try {
      const parsed = JSON.parse(raw);
      return parseFileItems(parsed);
    } catch {
      return [];
    }
  }
  return [];
}

function FormattedAnswer({
  question: q,
  value,
  openFileLabel,
  lineAmountLabel,
  lineTotalFormat,
  gridRowHeader,
}: {
  question: FormQuestion;
  value: FormAnswerValue | undefined;
  openFileLabel: string;
  lineAmountLabel: string;
  lineTotalFormat: (total: string) => string;
  gridRowHeader: string;
}) {
  if (value === undefined || value === null || value === "") {
    return <span style={{ color: "var(--ow-color-on-surface-variant)" }}>—</span>;
  }

  if (q.type === "checkboxes" && Array.isArray(value)) {
    const items = value.map(String).filter(Boolean);
    if (!items.length) return <span style={{ color: "var(--ow-color-on-surface-variant)" }}>—</span>;
    return (
      <div className="fm-chip-list">
        {items.map((item, idx) => (
          <span key={`${item}-${idx}`} className="fm-chip">{item}</span>
        ))}
      </div>
    );
  }

  if (q.type === "multiple_choice" || q.type === "dropdown") {
    return <span className="fm-chip">{String(value)}</span>;
  }

  if (q.type === "rating" && typeof value === "number") {
    const max = q.ratingMax ?? 5;
    return (
      <div className="fm-row" style={{ gap: 4 }}>
        {Array.from({ length: max }, (_, i) => i + 1).map((n) => (
          <Star key={n} size={16} filled={n <= value} style={{ color: n <= value ? "#f59e0b" : "var(--ow-color-outline-variant)" }} />
        ))}
        <span style={{ fontSize: 13, color: "var(--ow-color-on-surface-variant)", marginInlineStart: 4 }}>
          {value} / {max}
        </span>
      </div>
    );
  }

  if (q.type === "linear_scale" && typeof value === "number") {
    return (
      <span className="fm-chip">
        {value} / {q.scaleMax ?? 5}
      </span>
    );
  }

  if (q.type === "currency" && typeof value === "object" && "amount" in value) {
    return <strong style={{ fontSize: 15 }}>{formatCurrency(value as CurrencyAnswer)}</strong>;
  }

  if (q.type === "file_upload") {
    const files = parseFileItems(value);
    if (!files.length) return <span style={{ color: "var(--ow-color-on-surface-variant)" }}>—</span>;
    return (
      <div className="fm-chip-list">
        {files.map((item) => (
          <a
            key={item.uploadId || item.driveFileId || item.fileName}
            className="fm-file-chip"
            href={item.driveFileId ? `#/file/${encodeURIComponent(item.driveFileId)}` : undefined}
            title={openFileLabel}
          >
            <Paperclip size={14} />
            <span>{item.fileName}</span>
            {item.sizeBytes ? (
              <span style={{ fontSize: 11, color: "var(--ow-color-on-surface-variant)" }}>{formatBytes(item.sizeBytes)}</span>
            ) : null}
            {item.driveFileId && <ExternalLink size={12} />}
          </a>
        ))}
      </div>
    );
  }

  if ((q.type === "multiple_choice_grid" || q.type === "checkbox_grid") && typeof value === "object" && !Array.isArray(value)) {
    const entries = Object.entries(value as Record<string, string | string[]>);
    if (!entries.length) return <span style={{ color: "var(--ow-color-on-surface-variant)" }}>—</span>;
    return (
      <table className="fm-line-table">
        <thead>
          <tr>
            <th>{gridRowHeader}</th>
            <th>{q.title}</th>
          </tr>
        </thead>
        <tbody>
          {entries.map(([rowLabel, chosen]) => (
            <tr key={rowLabel}>
              <td style={{ fontWeight: 500 }}>{rowLabel}</td>
              <td>
                {Array.isArray(chosen) ? (
                  <div className="fm-chip-list">
                    {chosen.map((c) => <span key={c} className="fm-chip">{c}</span>)}
                  </div>
                ) : (
                  <span className="fm-chip">{String(chosen)}</span>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    );
  }

  if (q.type === "line_items" && typeof value === "object" && "rows" in value) {
    const data = value as LineItemsAnswer;
    const cols = q.lineItemColumns?.length
      ? q.lineItemColumns
      : [
          { id: "description", label: "Description", type: "text" as const },
          { id: "quantity", label: "Qty", type: "number" as const },
          { id: "unitPrice", label: "Unit price", type: "currency" as const },
        ];
    const amountCol = q.lineItemAmountColumn ?? "amount";
    const visibleCols = cols.filter((c) => c.id !== amountCol);
    return (
      <div className="fm-col" style={{ gap: 8 }}>
        <table className="fm-line-table">
          <thead>
            <tr>
              {visibleCols.map((c) => <th key={c.id}>{c.label}</th>)}
              <th style={{ textAlign: "end" }}>{lineAmountLabel}</th>
            </tr>
          </thead>
          <tbody>
            {(data.rows ?? []).map((row, idx) => (
              <tr key={idx}>
                {visibleCols.map((c) => <td key={c.id}>{row[c.id] ?? "—"}</td>)}
                <td style={{ textAlign: "end", fontVariantNumeric: "tabular-nums" }}>{row[amountCol] ?? 0}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <div style={{ textAlign: "end", fontSize: 13 }}>
          <strong>{lineTotalFormat(data.currency ? displayMoney(data.total ?? 0, data.currency) : displayNumber(data.total ?? 0))}</strong>
        </div>
      </div>
    );
  }

  return <div style={{ fontSize: 14, whiteSpace: "pre-wrap" }}>{String(value)}</div>;
}

const PIE_COLORS = [
  "#4285f4",
  "#ea4335",
  "#fbbc04",
  "#34a853",
  "#ab47bc",
  "#00acc1",
  "#ff7043",
  "#9e9d24",
  "#5c6bc0",
  "#f06292",
];

function SummaryPieChart({ items, ariaLabel }: { items: { label: string; count: number; percent: number }[]; ariaLabel: string }) {
  const [hovered, setHovered] = useState<number | null>(null);
  const [focused, setFocused] = useState<number | null>(null);
  const [selected, setSelected] = useState<number | null>(null);
  const highlighted = hovered ?? focused ?? selected;
  const nonZero = items
    .map((item, idx) => ({ ...item, color: PIE_COLORS[idx % PIE_COLORS.length], origIdx: idx }))
    .filter((item) => item.count > 0);
  const total = nonZero.reduce((sum, item) => sum + item.count, 0);
  const cx = 92;
  const cy = 92;
  const r = 82;

  let accAngle = -Math.PI / 2;
  const slices = nonZero.map((item) => {
    const frac = total > 0 ? item.count / total : 0;
    const startAngle = accAngle;
    const sweep = frac * Math.PI * 2;
    const endAngle = startAngle + sweep;
    accAngle = endAngle;
    const midAngle = startAngle + sweep / 2;
    const x1 = cx + r * Math.cos(startAngle);
    const y1 = cy + r * Math.sin(startAngle);
    const x2 = cx + r * Math.cos(endAngle);
    const y2 = cy + r * Math.sin(endAngle);
    const largeArc = sweep > Math.PI ? 1 : 0;
    const d = `M ${cx} ${cy} L ${x1.toFixed(2)} ${y1.toFixed(2)} A ${r} ${r} 0 ${largeArc} 1 ${x2.toFixed(2)} ${y2.toFixed(2)} Z`;
    const lx = cx + r * 0.62 * Math.cos(midAngle);
    const ly = cy + r * 0.62 * Math.sin(midAngle);
    return { ...item, frac, d, lx, ly };
  });

  return (
    <div className="fm-pie-layout">
      <svg
        className="fm-pie-svg"
        viewBox="0 0 184 184"
        width={184}
        height={184}
        role="img"
        aria-label={ariaLabel}
      >
        {slices.length === 1 ? (
          <g
            onMouseEnter={() => setHovered(slices[0].origIdx)}
            onMouseLeave={() => setHovered(null)}
          >
            <circle cx={cx} cy={cy} r={r} fill={slices[0].color} />
            <text x={cx} y={cy + 4} textAnchor="middle" fill="#ffffff" fontSize="13" fontWeight="600">
              100%
            </text>
          </g>
        ) : (
          slices.map((s) => (
            <g
              key={s.label}
              style={{
                opacity: highlighted !== null && highlighted !== s.origIdx ? 0.55 : 1,
                transition: "opacity 140ms ease",
                cursor: "default",
              }}
              onMouseEnter={() => setHovered(s.origIdx)}
              onMouseLeave={() => setHovered(null)}
            >
              <path d={s.d} fill={s.color} stroke="var(--ow-color-surface)" strokeWidth="1.5">
                <title>{`${s.label}: ${s.count} (${s.percent}%)`}</title>
              </path>
              {s.percent >= 8 && (
                <text
                  x={s.lx.toFixed(1)}
                  y={(s.ly + 4).toFixed(1)}
                  textAnchor="middle"
                  fill="#ffffff"
                  fontSize="11"
                  fontWeight="600"
                  pointerEvents="none"
                >
                  {s.percent}%
                </text>
              )}
            </g>
          ))
        )}
      </svg>
      <div className="fm-pie-legend">
        {items.map((item, idx) => {
          const color = PIE_COLORS[idx % PIE_COLORS.length];
          return (
            <button
              type="button"
              key={item.label}
              className={`fm-pie-legend-row fm-bar-row${highlighted === idx ? " active" : ""}`}
              aria-pressed={selected === idx}
              onClick={() => setSelected(selected === idx ? null : idx)}
              onFocus={() => setFocused(idx)}
              onBlur={() => setFocused(null)}
              onMouseEnter={() => setHovered(idx)}
              onMouseLeave={() => setHovered(null)}
            >
              <span className="fm-pie-dot" style={{ background: color }} aria-hidden />
              <span className="fm-pie-label" title={item.label}>{item.label}</span>
              <span className="fm-bar-val">{item.count} ({item.percent}%)</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

export function ResponsesTab({ form, canEdit, onFormUpdated, onCountChange }: ResponsesTabProps) {
  const t = useT();
  const [view, setView] = useState<"summary" | "question" | "individual">("summary");
  const [summary, setSummary] = useState<FormResponseSummary | null>(null);
  const [responses, setResponses] = useState<FormResponseView[]>([]);
  const [selectedIdx, setSelectedIdx] = useState(0);
  const [selectedQIdx, setSelectedQIdx] = useState(0);
  const [gradeDrafts, setGradeDrafts] = useState<Record<string, { points: number; feedback: string }>>({});
  const [aiResult, setAiResult] = useState<{ overview: string; themes: { theme: string; count: number; examples: string[] }[] } | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [people, setPeople] = useState<Map<string, string>>();
  const [departments, setDepartments] = useState<Map<string, string>>();

  useEffect(() => {
    let active = true;
    if (summary?.questions.some(q => q.type === "department" && q.answeredCount)) {
      void formsApi.listDepartments().then(items => {
        if (active) setDepartments(new Map(items.map(item => [item.id, item.name])));
      });
    }
    const ids = new Set(summary?.questions.filter(q => q.type === "person").flatMap(q => q.distribution?.map(item => item.label) ?? []));
    if (ids.size) {
      void Promise.all([...ids].map(id => readCard(id))).then(cards => {
        if (active) setPeople(new Map(cards.flatMap(card => card ? [[card.id, card.name] as const] : [])));
      });
    }
    return () => { active = false; };
  }, [summary]);

  function answerLabel(type: string, value: string) {
    if (type === "person") return people?.get(value) ?? value;
    if (type === "department") return departments?.get(value) ?? value;
    return value;
  }

  function answerFor(response: FormResponseView, question: FormQuestion) {
    const value = response.answers[question.id];
    return typeof value === "string" ? answerLabel(question.type, value) : value;
  }

  const loadData = async () => {
    setError(null);
    try {
      const [sumRes, listRes] = await Promise.all([
        formsApi.summary(form.id),
        formsApi.listResponses(form.id),
      ]);
      setSummary(sumRes);
      setResponses(listRes.responses);
      if (!sumRes.totalResponses) setView("summary");
      onCountChange?.(sumRes.totalResponses);
      if (selectedIdx >= listRes.responses.length) setSelectedIdx(0);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  useEffect(() => {
    void loadData();
  }, [form.id]);

  const current = responses[selectedIdx];
  const currentQuestion = form.questions[selectedQIdx];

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

  const respondentLabel = (resp: FormResponseView): string => {
    if (resp.respondentName && resp.respondentEmail) return `${resp.respondentName} (${resp.respondentEmail})`;
    return resp.respondentName || resp.respondentEmail || resp.respondentInputEmail || resp.respondentUserId || t("forms.responses.anonymousRespondent");
  };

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

  const totalCount = summary?.totalResponses ?? responses.length;
  const empty = totalCount === 0;

  return (
    <div className="fm-canvas">
      <div className="fm-card fm-col">
        <div className="fm-row" style={{ justifyContent: "space-between" }}>
          <div className="fm-row">
            <h2 className="fm-responses-heading">
              {t("forms.responses.countHeading", { count: totalCount })}
            </h2>
            {form.quizConfig.enabled && summary?.quizSummary && (
              <span className="fm-badge">
                {t("forms.responses.avgScore", { score: String(summary.quizSummary.averageScore) })}
              </span>
            )}
          </div>
          <div className="fm-row fm-responses-actions">
            {!empty && <a className="fm-btn fm-btn-sm" href={`#/file/${encodeURIComponent(form.baseFileId)}`}>
              <Table size={14} /> {t("forms.responses.openSmartTable")}
            </a>}
            {form.linkedSheetFileId ? (
              <a className="fm-btn fm-btn-sm" href={`#/file/${encodeURIComponent(form.linkedSheetFileId)}`}>
                <ExternalLink size={14} /> {t("forms.responses.openSheet")}
              </a>
            ) : canEdit ? (
              <button type="button" className="fm-btn fm-btn-sm" disabled={busy} onClick={() => void handleLinkSheet()}>
                <FileSpreadsheet size={14} /> {t("forms.responses.linkSheet")}
              </button>
            ) : null}
            {empty ? (
              <Menu
                className="fm-action-menu"
                trigger={<EllipsisVertical size={24} />}
                triggerClassName="fm-btn fm-btn-icon"
                triggerLabel={t("forms.builder.more")}
                entries={[
                  {
                    id: "table",
                    label: t("forms.responses.openSmartTable"),
                    icon: Table,
                    onSelect: () => { window.location.hash = `#/file/${encodeURIComponent(form.baseFileId)}`; },
                  },
                  ...(canEdit ? [{
                    id: "accept",
                    label: t("forms.responses.acceptingLabel"),
                    icon: form.status === "published" && form.publishing.acceptingResponses ? Check : undefined,
                    disabled: busy || form.status !== "published",
                    onSelect: () => void handleToggleAccepting(),
                  }] : []),
                ]}
              />
            ) : (
              <button type="button" className="fm-btn fm-btn-sm" disabled={busy} onClick={() => void handleAiSummarize()}>
                <AgentEntryMark size={14} /> {t("forms.responses.aiSummarize")}
              </button>
            )}
          </div>
        </div>

        {!empty && (
          <>
            <div className="fm-row" style={{ justifyContent: "space-between", paddingBlockStart: 6, borderBlockStart: "1px solid var(--ow-color-divider-soft)" }}>
              <div className="fm-row" role="tablist">
                <button
                  type="button"
                  role="tab"
                  aria-selected={view === "summary"}
                  className={`fm-btn fm-btn-sm${view === "summary" ? " fm-btn-primary" : " fm-btn-ghost"}`}
                  onClick={() => setView("summary")}
                >
                  <ChartColumn size={14} /> {t("forms.responses.tabSummary")}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={view === "question"}
                  className={`fm-btn fm-btn-sm${view === "question" ? " fm-btn-primary" : " fm-btn-ghost"}`}
                  onClick={() => setView("question")}
                >
                  {t("forms.responses.tabQuestion")}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={view === "individual"}
                  className={`fm-btn fm-btn-sm${view === "individual" ? " fm-btn-primary" : " fm-btn-ghost"}`}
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
                  <label className="fm-switch">
                    <span>{t("forms.responses.acceptingLabel")}</span>
                    <input
                      type="checkbox"
                      role="switch"
                      className="fm-switch-input"
                      checked={form.status === "published" && form.publishing.acceptingResponses}
                      disabled={busy || form.status !== "published"}
                      onChange={() => void handleToggleAccepting()}
                    />
                  </label>
                )}
              </div>
            </div>

            <div className="fm-banner fm-banner-muted" style={{ paddingBlock: 8, paddingInline: 12, fontSize: 12 }}>
              <Info size={14} /> <span>{t("forms.responses.smartTableOneWayHint")}</span>
            </div>
          </>
        )}

        {notice && <div className="fm-banner fm-banner-success" role="status">{notice}</div>}
        {error && <div className="fm-banner fm-banner-error" role="alert">{error}</div>}
      </div>

      {aiResult && (
        <div className="fm-card fm-col">
          <h3 style={{ margin: 0, fontSize: 16, display: "inline-flex", alignItems: "center", gap: 6 }}>
            <AgentEntryMark size={16}/> {t("forms.responses.aiSummaryHeading")}
          </h3>
          <p style={{ margin: 0, fontSize: 14 }}>{aiResult.overview}</p>
          <div className="fm-ai-themes">
            {aiResult.themes.map((th, i) => (
              <div key={i} className="fm-ai-theme-item">
                <div className="fm-ai-theme-head">
                  <span className="fm-ai-theme-label">{th.theme}</span>
                  <span className="fm-badge">{th.count}</span>
                </div>
                {th.examples.length > 0 && (
                  <div className="fm-ai-theme-examples">
                    {th.examples.slice(0, 2).map((ex, j) => (
                      <span key={j} className="fm-ai-theme-quote">“{ex}”</span>
                    ))}
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      {view === "summary" && summary && (
        summary.totalResponses === 0 ? (
          <div className="fm-card fm-responses-empty">{t("forms.responses.empty")}</div>
        ) : (
          summary.questions.map((qs) => {
            const qDef = form.questions.find((q) => q.id === qs.questionId);
            const gridRows = qs.gridDistribution ? Object.entries(qs.gridDistribution) : [];
            const gridCols = gridRows.length
              ? [...new Set(gridRows.flatMap(([, cols]) => Object.keys(cols)))]
              : [];
            return (
              <div key={qs.questionId} className="fm-card fm-col">
                <div className="fm-row" style={{ justifyContent: "space-between" }}>
                  <strong style={{ fontSize: 15 }}>{qs.title}</strong>
                  <span className="fm-badge">{t("forms.responses.answeredCount", { count: String(qs.answeredCount) })}</span>
                </div>

                {qs.distribution && qs.distribution.length > 0 && (
                  (qs.type === "multiple_choice" || qs.type === "dropdown") ? (
                    <SummaryPieChart items={qs.distribution} ariaLabel={t("forms.responses.distributionChart")} />
                  ) : (
                    <div>
                      {qs.distribution.map((item) => (
                        <div key={item.label} className="fm-bar-row">
                          <span className="fm-bar-label" title={answerLabel(qs.type, item.label)}>{answerLabel(qs.type, item.label)}</span>
                          <div className="fm-bar-track">
                            <div className="fm-bar-fill" style={{ width: `${Math.min(100, item.percent)}%` }} />
                          </div>
                          <span className="fm-bar-val">{item.count} ({item.percent}%)</span>
                        </div>
                      ))}
                    </div>
                  )
                )}

                {gridRows.length > 0 && gridCols.length > 0 && (
                  <table className="fm-grid-table">
                    <thead>
                      <tr>
                        <th>{t("forms.responses.gridRowHeader")}</th>
                        {gridCols.map((col) => <th key={col}>{col}</th>)}
                      </tr>
                    </thead>
                    <tbody>
                      {gridRows.map(([rowLabel, counts]) => (
                        <tr key={rowLabel}>
                          <td style={{ fontWeight: 500 }}>{rowLabel}</td>
                          {gridCols.map((col) => (
                            <td key={col}>
                              {counts[col] ? <span className="fm-badge">{counts[col]}</span> : "0"}
                            </td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}

                {qs.numeric && (
                  <div className="fm-row">
                    <span className="fm-badge">{t("forms.responses.statMin", { value: String(qs.numeric.min) })}</span>
                    <span className="fm-badge">{t("forms.responses.statAvg", { value: String(qs.numeric.average) })}</span>
                    <span className="fm-badge">{t("forms.responses.statMax", { value: String(qs.numeric.max) })}</span>
                  </div>
                )}

                {qs.type === "file_upload" && qs.recentText && qs.recentText.length > 0 ? (
                  <div className="fm-chip-list">
                    {qs.recentText.flatMap((rawTxt) => parseFileItems(rawTxt)).map((item, idx) => (
                      <a
                        key={`${item.uploadId || item.fileName}-${idx}`}
                        className="fm-file-chip"
                        href={item.driveFileId ? `#/file/${encodeURIComponent(item.driveFileId)}` : undefined}
                      >
                        <Paperclip size={14} />
                        <span>{item.fileName}</span>
                        {item.sizeBytes ? (
                          <span style={{ fontSize: 11, color: "var(--ow-color-on-surface-variant)" }}>{formatBytes(item.sizeBytes)}</span>
                        ) : null}
                        {item.driveFileId && <ExternalLink size={12} />}
                      </a>
                    ))}
                  </div>
                ) : qs.recentText && qs.recentText.length > 0 ? (
                  <div className="fm-col" style={{ gap: 6 }}>
                    {qs.recentText.map((txt, idx) => (
                      <div key={idx} style={{ padding: "8px 12px", background: "var(--ow-color-surface-container-low)", borderRadius: 8, fontSize: 13 }}>
                        {qDef?.type === "line_items" ? txt : txt}
                      </div>
                    ))}
                  </div>
                ) : null}
              </div>
            );
          })
        )
      )}

      {view === "question" && (
        responses.length === 0 || !currentQuestion ? (
          <div className="fm-card">
            <p className="fm-q-desc" style={{ margin: 0 }}>{t("forms.responses.empty")}</p>
          </div>
        ) : (
          <div className="fm-col">
            <div className="fm-card fm-row" style={{ justifyContent: "space-between" }}>
              <SelectControl
                className="fm-select"
                style={{ maxWidth: 360 }}
                aria-label={t("forms.builder.questionTitleLabel")}
                value={selectedQIdx}
                onChange={(e) => setSelectedQIdx(Number(e.target.value))}
              >
                {form.questions.map((q, idx) => (
                  <option key={q.id} value={idx}>{idx + 1}. {q.title}</option>
                ))}
              </SelectControl>
              <div className="fm-row">
                <button
                  type="button"
                  className="fm-btn fm-btn-sm"
                  disabled={selectedQIdx <= 0}
                  onClick={() => setSelectedQIdx((i) => Math.max(0, i - 1))}
                >
                  {t("forms.responses.prev")}
                </button>
                <span style={{ fontSize: 13 }}>
                  {t("forms.responses.questionIndexOf", { current: String(selectedQIdx + 1), total: String(form.questions.length) })}
                </span>
                <button
                  type="button"
                  className="fm-btn fm-btn-sm"
                  disabled={selectedQIdx >= form.questions.length - 1}
                  onClick={() => setSelectedQIdx((i) => Math.min(form.questions.length - 1, i + 1))}
                >
                  {t("forms.responses.next")}
                </button>
              </div>
            </div>

            {responses.map((resp, idx) => (
              <div key={resp.id} className="fm-card fm-col">
                <div className="fm-row" style={{ justifyContent: "space-between" }}>
                  <span style={{ fontSize: 12, color: "var(--ow-color-on-surface-variant)" }}>
                    #{idx + 1} · {respondentLabel(resp)}
                  </span>
                  {resp.recordLocked && (
                    <span className="fm-badge">
                      <Lock size={12} /> {t("forms.responses.recordLocked")}
                    </span>
                  )}
                </div>
                <FormattedAnswer
                  question={currentQuestion}
                  value={answerFor(resp, currentQuestion)}
                  openFileLabel={t("forms.responses.openFile")}
                  lineAmountLabel={t("forms.lineItems.amount")}
                  lineTotalFormat={(total) => t("forms.lineItems.total", { total })}
                  gridRowHeader={t("forms.responses.gridRowHeader")}
                />
              </div>
            ))}
          </div>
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
                  {respondentLabel(current)}
                </span>
                {canEdit && (
                  <button
                    type="button"
                    className="fm-btn fm-btn-sm fm-btn-danger"
                    disabled={busy || current.recordLocked}
                    title={current.recordLocked ? t("forms.responses.recordLockedDeleteHint") : t("forms.action.delete")}
                    onClick={() => void handleDeleteResponse(current.id)}
                  >
                    <Trash2 size={14} /> {t("forms.action.delete")}
                  </button>
                )}
              </div>
            </div>

            {form.questions.map((q) => {
              const draft = gradeDrafts[q.id];
              const gradable = canEdit && form.quizConfig.enabled && (q.type === "paragraph" || q.type === "short_answer" || (q.quiz && q.quiz.points > 0));
              return (
                <div key={q.id} className="fm-card fm-col">
                  <strong style={{ fontSize: 15 }}>{q.title}</strong>
                  <FormattedAnswer
                    question={q}
                    value={answerFor(current, q)}
                    openFileLabel={t("forms.responses.openFile")}
                    lineAmountLabel={t("forms.lineItems.amount")}
                    lineTotalFormat={(total) => t("forms.lineItems.total", { total })}
                    gridRowHeader={t("forms.responses.gridRowHeader")}
                  />
                  {gradable && draft && (
                    <div className="fm-row" style={{ borderBlockStart: "1px solid var(--ow-color-divider-soft)", paddingBlockStart: 12 }}>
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
