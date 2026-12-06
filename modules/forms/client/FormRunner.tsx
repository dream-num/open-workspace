import { useEffect, useMemo, useState, type CSSProperties } from "react";
import { useT } from "@open-workspace/client-core/i18n";
import { Check, ChevronLeft, ChevronRight, Plus, Send, Star, Trash2, Upload } from "@open-workspace/client-core/ui/icons";
import {
  isSafeHttpUrl,
  nextSectionFrom,
  orderedSectionsOf,
  parsePrefillQuery,
  type CurrencyAnswer,
  type FileUploadAnswerItem,
  type FormAnswers,
  type FormAnswerValue,
  type FormQuestion,
  type LineItemsAnswer,
  type PublicChallengePayload,
  type PublicChallengeSubmission,
  type RespondentFormView,
} from "@open-workspace/forms-contracts";
import { formsApi, type SubmitResult } from "./api";
import "./forms.css";

interface FormRunnerProps {
  form: RespondentFormView;
  publicToken?: string;
  initialQuery?: string;
  existingResponseId?: string;
  initialAnswers?: FormAnswers;
  onBack?: () => void;
}

export function FormRunner({
  form,
  publicToken,
  initialQuery = "",
  existingResponseId,
  initialAnswers,
  onBack,
}: FormRunnerProps) {
  const t = useT();
  const sections = useMemo(() => orderedSectionsOf(form.sections), [form.sections]);

  const [answers, setAnswers] = useState<FormAnswers>(() => {
    if (initialAnswers) return structuredClone(initialAnswers);
    if (!initialQuery) return {};
    return parsePrefillQuery(
      {
        questions: form.questions as unknown as FormQuestion[],
        publishing: {
          audience: { kind: "organization" },
          collectIdentity: form.collectIdentity,
          anonymousInternal: form.anonymousInternal,
          limitOneResponse: form.limitOneResponse,
          allowEditAfterSubmit: form.allowEditAfterSubmit,
          acceptingResponses: form.acceptingResponses,
          notifyOwners: false,
          ...(form.prefillableQuestionIds !== undefined
            ? { prefillableQuestionIds: form.prefillableQuestionIds }
            : {}),
        },
      },
      initialQuery,
    ).answers;
  });
  const [respondentEmail, setRespondentEmail] = useState("");
  const [sectionStack, setSectionStack] = useState<number[]>([0]);
  const [submitting, setSubmitting] = useState(false);
  const [uploadingQ, setUploadingQ] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [challenge, setChallenge] = useState<PublicChallengePayload | undefined>(form.challenge);
  const [challengeAnswer, setChallengeAnswer] = useState("");
  const [submitted, setSubmitted] = useState<SubmitResult | null>(null);

  useEffect(() => {
    setChallenge(form.challenge);
  }, [form.challenge]);

  const currentIdx = sectionStack[sectionStack.length - 1] ?? 0;
  const currentSection = sections[currentIdx];
  const sectionQuestions = useMemo(
    () =>
      (form.questions as unknown as FormQuestion[])
        .filter((q) => q.sectionId === currentSection?.id)
        .sort((a, b) => a.order - b.order),
    [form.questions, currentSection],
  );

  const stepDecision = useMemo(() => {
    if (!currentSection) return { action: "submit" as const };
    return nextSectionFrom(sections, currentIdx, sectionQuestions, answers);
  }, [sections, currentIdx, sectionQuestions, answers]);

  const setAnswer = (qid: string, val: FormAnswerValue) => {
    setAnswers((prev) => ({ ...prev, [qid]: val }));
    setError(null);
  };

  const handleNext = () => {
    setError(null);
    if (stepDecision.action === "next" && stepDecision.nextIndex !== undefined) {
      setSectionStack((prev) => [...prev, stepDecision.nextIndex!]);
    }
  };

  const handlePrev = () => {
    setError(null);
    if (sectionStack.length > 1) {
      setSectionStack((prev) => prev.slice(0, -1));
    }
  };

  const handleUpload = async (q: FormQuestion, fileList: FileList | null) => {
    if (!fileList?.length) return;
    setUploadingQ(q.id);
    setError(null);
    try {
      const existing = (answers[q.id] as FileUploadAnswerItem[] | undefined) ?? [];
      const uploaded: FileUploadAnswerItem[] = [...existing];
      for (const file of Array.from(fileList)) {
        const item = await formsApi.uploadFile(form.id, q.id, file);
        uploaded.push(item);
      }
      setAnswer(q.id, uploaded);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setUploadingQ(null);
    }
  };

  const handleSubmit = async () => {
    setSubmitting(true);
    setError(null);
    try {
      if (publicToken) {
        const challengePayload: PublicChallengeSubmission | undefined = challenge
          ? { nonce: challenge.nonce, token: challenge.token, answer: challengeAnswer.trim() }
          : undefined;
        const result = await formsApi.submitPublicResponse(publicToken, {
          answers,
          ...(respondentEmail.trim() ? { respondentInputEmail: respondentEmail.trim() } : {}),
          ...(challengePayload ? { challenge: challengePayload } : {}),
        });
        if (!result.ok) {
          if (result.error.detail?.challenge) {
            setChallenge(result.error.detail.challenge);
            setChallengeAnswer("");
          }
          setError(result.error.message);
          return;
        }
        setSubmitted(result.data);
      } else if (existingResponseId) {
        const updated = await formsApi.updateResponse({
          id: existingResponseId,
          answers,
          ...(respondentEmail.trim() ? { respondentInputEmail: respondentEmail.trim() } : {}),
        });
        setSubmitted({
          response: updated,
          confirmationMessage: form.postSubmit.confirmationMessage,
          showSubmitAnother: false,
          allowEditAfterSubmit: form.allowEditAfterSubmit && !updated.recordLocked,
        });
      } else {
        const res = await formsApi.submitResponse({
          formId: form.id,
          answers,
          ...(respondentEmail.trim() ? { respondentInputEmail: respondentEmail.trim() } : {}),
        });
        setSubmitted(res);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const style = {
    "--fm-accent": form.theme.accentColor || "#673ab7",
    "--fm-bg": form.theme.backgroundColor || "#f0ebf8",
  } as CSSProperties;

  if (submitted) {
    const resp = submitted.response;
    const showGrade = form.quizEnabled && resp.gradeStatus === "released" && typeof resp.scoreEarned === "number";
    return (
      <div className="fm-shell" style={style}>
        <div className="fm-canvas">
          <div className="fm-card fm-card-header fm-col">
            <h1 style={{ margin: 0, fontSize: 24 }}>{form.title}</h1>
            <div className="fm-banner fm-banner-success" role="status">
              <Check size={16} /> {submitted.confirmationMessage}
            </div>
            {showGrade && (
              <div className="fm-card" style={{ background: "#f8f9fa" }}>
                <strong>
                  {t("forms.runner.scoreSummary", {
                    earned: String(resp.scoreEarned),
                    possible: String(resp.scorePossible ?? 0),
                  })}
                </strong>
                {resp.questionGrades?.map((qg) => (
                  <div key={qg.questionId} style={{ marginTop: 8, fontSize: 13 }}>
                    <span>{qg.pointsEarned} / {qg.pointsPossible}</span>
                    {qg.feedback && <span> — {qg.feedback}</span>}
                  </div>
                ))}
              </div>
            )}
            {form.quizEnabled && resp.gradeStatus !== "released" && (
              <p className="fm-q-desc">{t("forms.runner.gradePending")}</p>
            )}
            <div className="fm-row">
              {submitted.showSubmitAnother && (
                <button
                  type="button"
                  className="fm-btn fm-btn-primary"
                  onClick={() => {
                    setSubmitted(null);
                    setAnswers({});
                    setSectionStack([0]);
                    setChallengeAnswer("");
                  }}
                >
                  {t("forms.runner.submitAnother")}
                </button>
              )}
              {submitted.allowEditAfterSubmit && !publicToken && (
                <button
                  type="button"
                  className="fm-btn"
                  onClick={() => {
                    setSubmitted(null);
                    setSectionStack([0]);
                  }}
                >
                  {t("forms.runner.editResponse")}
                </button>
              )}
              {onBack && (
                <button type="button" className="fm-btn" onClick={onBack}>
                  {t("forms.action.back")}
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="fm-shell" style={style}>
      <div className="fm-canvas">
        <div className="fm-card fm-card-header fm-col">
          {form.theme.headerImageUrl && isSafeHttpUrl(form.theme.headerImageUrl) && (
            <img className="fm-header-img" src={form.theme.headerImageUrl} alt="" />
          )}
          <div className="fm-row" style={{ justifyContent: "space-between" }}>
            <h1 style={{ margin: 0, fontSize: 26, fontWeight: 500 }}>{form.title}</h1>
            {onBack && (
              <button type="button" className="fm-btn fm-btn-sm" onClick={onBack}>
                <ChevronLeft size={14} /> {t("forms.action.back")}
              </button>
            )}
          </div>
          {form.description && <p className="fm-q-desc">{form.description}</p>}
          {form.anonymousInternal && <div className="fm-banner">{t("forms.runner.anonymousBanner")}</div>}
          {!form.acceptingResponses && <div className="fm-banner fm-banner-error">{t("forms.runner.closedBanner")}</div>}
        </div>

        {form.collectIdentity === "respondent_input" && !form.anonymousInternal && currentIdx === 0 && (
          <div className="fm-card">
            <div className="fm-field">
              <label htmlFor="fm-resp-email">
                {t("forms.runner.yourEmail")} <span className="fm-required">*</span>
              </label>
              <input
                id="fm-resp-email"
                type="email"
                className="fm-input"
                value={respondentEmail}
                onChange={(e) => setRespondentEmail(e.target.value)}
              />
            </div>
          </div>
        )}

        {currentSection && sections.length > 1 && (
          <div className="fm-card fm-card-section">
            <h2 style={{ margin: "0 0 4px", fontSize: 18 }}>{currentSection.title}</h2>
            {currentSection.description && <p className="fm-q-desc">{currentSection.description}</p>}
          </div>
        )}

        {currentSection?.layoutBlocks?.map((blk) => (
          <div key={blk.id} className="fm-card">
            {blk.title && <h3 style={{ margin: "0 0 4px" }}>{blk.title}</h3>}
            {blk.description && <p className="fm-q-desc">{blk.description}</p>}
            {blk.kind === "image" && blk.url && isSafeHttpUrl(blk.url) && (
              <img src={blk.url} alt="" style={{ maxWidth: "100%", borderRadius: 8 }} />
            )}
            {blk.kind === "video" && blk.url && isSafeHttpUrl(blk.url) && (
              <a href={blk.url} target="_blank" rel="noreferrer">{blk.caption || blk.url}</a>
            )}
          </div>
        ))}

        {sectionQuestions.map((q) => (
          <QuestionInputCard
            key={q.id}
            question={q}
            value={answers[q.id]}
            onChange={(v) => setAnswer(q.id, v)}
            uploading={uploadingQ === q.id}
            onUpload={(files) => void handleUpload(q, files)}
            showPoints={form.showPointValues}
          />
        ))}

        {challenge && stepDecision.action === "submit" && (
          <div className="fm-challenge-box" data-testid="forms-local-challenge">
            <strong>{t("forms.runner.challengeHeading")}</strong>
            <span>{challenge.prompt}</span>
            <input
              type="text"
              className="fm-input"
              aria-label={t("forms.runner.challengeAnswerLabel")}
              value={challengeAnswer}
              onChange={(e) => setChallengeAnswer(e.target.value)}
            />
          </div>
        )}

        {error && <div className="fm-banner fm-banner-error" role="alert">{error}</div>}

        <div className="fm-row" style={{ justifyContent: "space-between" }}>
          <div className="fm-row">
            {sectionStack.length > 1 && (
              <button type="button" className="fm-btn" onClick={handlePrev}>
                <ChevronLeft size={16} /> {t("forms.runner.previousSection")}
              </button>
            )}
          </div>
          <div className="fm-row">
            {stepDecision.action === "next" ? (
              <button type="button" className="fm-btn fm-btn-primary" onClick={handleNext}>
                {t("forms.runner.nextSection")} <ChevronRight size={16} />
              </button>
            ) : (
              <button
                type="button"
                className="fm-btn fm-btn-primary"
                disabled={submitting || !form.acceptingResponses}
                onClick={() => void handleSubmit()}
              >
                <Send size={15} /> {submitting ? t("forms.runner.submitting") : t("forms.runner.submit")}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

function QuestionInputCard({
  question: q,
  value,
  onChange,
  uploading,
  onUpload,
  showPoints,
}: {
  question: FormQuestion;
  value: FormAnswerValue | undefined;
  onChange: (val: FormAnswerValue) => void;
  uploading: boolean;
  onUpload: (files: FileList | null) => void;
  showPoints: boolean;
}) {
  const t = useT();
  const inputId = `fm-q-${q.id}`;

  return (
    <div className="fm-card fm-card-question" data-question-id={q.id}>
      <div className="fm-row" style={{ justifyContent: "space-between", marginBottom: 4 }}>
        <label className="fm-q-title" htmlFor={inputId}>
          {q.title}
          {q.required && <span className="fm-required">*</span>}
        </label>
        {showPoints && q.quiz && q.quiz.points > 0 && (
          <span className="fm-badge">{t("forms.quiz.pointsBadge", { points: String(q.quiz.points) })}</span>
        )}
      </div>
      {q.description && <p className="fm-q-desc">{q.description}</p>}

      {(q.type === "short_answer" || q.type === "person" || q.type === "department") && (
        <input
          id={inputId}
          type="text"
          className="fm-input"
          value={typeof value === "string" ? value : ""}
          onChange={(e) => onChange(e.target.value)}
        />
      )}

      {q.type === "paragraph" && (
        <textarea
          id={inputId}
          rows={4}
          className="fm-textarea"
          value={typeof value === "string" ? value : ""}
          onChange={(e) => onChange(e.target.value)}
        />
      )}

      {q.type === "email" && (
        <input
          id={inputId}
          type="email"
          className="fm-input"
          value={typeof value === "string" ? value : ""}
          onChange={(e) => onChange(e.target.value)}
        />
      )}

      {q.type === "phone" && (
        <input
          id={inputId}
          type="tel"
          className="fm-input"
          value={typeof value === "string" ? value : ""}
          onChange={(e) => onChange(e.target.value)}
        />
      )}

      {q.type === "number" && (
        <input
          id={inputId}
          type="number"
          className="fm-input"
          value={typeof value === "number" ? String(value) : ""}
          onChange={(e) => onChange(e.target.value === "" ? null : Number(e.target.value))}
        />
      )}

      {q.type === "currency" && (
        <div className="fm-row">
          <input
            id={inputId}
            type="number"
            step="0.01"
            className="fm-input"
            style={{ maxWidth: 200 }}
            value={typeof value === "object" && value !== null && "amount" in value ? String((value as CurrencyAnswer).amount) : ""}
            onChange={(e) =>
              onChange(
                e.target.value === ""
                  ? null
                  : { amount: Number(e.target.value), currency: (q.currencyCode || "USD").toUpperCase() },
              )
            }
          />
          <span className="fm-badge">{q.currencyCode || "USD"}</span>
        </div>
      )}

      {q.type === "date" && (
        <input
          id={inputId}
          type="date"
          className="fm-input"
          style={{ maxWidth: 220 }}
          value={typeof value === "string" ? value : ""}
          onChange={(e) => onChange(e.target.value)}
        />
      )}

      {q.type === "time" && (
        <input
          id={inputId}
          type="time"
          className="fm-input"
          style={{ maxWidth: 180 }}
          value={typeof value === "string" ? value : ""}
          onChange={(e) => onChange(e.target.value)}
        />
      )}

      {q.type === "multiple_choice" && (
        <div className="fm-choice-list" role="radiogroup" aria-label={q.title}>
          {(q.options ?? []).map((opt) => (
            <label key={opt.id} className="fm-choice-item">
              <input
                type="radio"
                name={inputId}
                checked={value === opt.label}
                onChange={() => onChange(opt.label)}
              />
              <span>{opt.label}</span>
            </label>
          ))}
        </div>
      )}

      {q.type === "dropdown" && (
        <select
          id={inputId}
          className="fm-select"
          value={typeof value === "string" ? value : ""}
          onChange={(e) => onChange(e.target.value || null)}
        >
          <option value="">{t("forms.runner.chooseOption")}</option>
          {(q.options ?? []).map((opt) => (
            <option key={opt.id} value={opt.label}>{opt.label}</option>
          ))}
        </select>
      )}

      {q.type === "checkboxes" && (
        <div className="fm-choice-list">
          {(q.options ?? []).map((opt) => {
            const current = Array.isArray(value) ? (value as string[]) : [];
            const checked = current.includes(opt.label);
            return (
              <label key={opt.id} className="fm-choice-item">
                <input
                  type="checkbox"
                  checked={checked}
                  onChange={() => {
                    const next = checked ? current.filter((x) => x !== opt.label) : [...current, opt.label];
                    onChange(next);
                  }}
                />
                <span>{opt.label}</span>
              </label>
            );
          })}
        </div>
      )}

      {q.type === "linear_scale" && (
        <div className="fm-scale-row">
          {q.scaleMinLabel && <span className="fm-q-desc" style={{ margin: 0 }}>{q.scaleMinLabel}</span>}
          {Array.from({ length: (q.scaleMax ?? 5) - (q.scaleMin ?? 1) + 1 }, (_, i) => (q.scaleMin ?? 1) + i).map((n) => (
            <button
              key={n}
              type="button"
              className={`fm-scale-btn${value === n ? " active" : ""}`}
              onClick={() => onChange(n)}
            >
              {n}
            </button>
          ))}
          {q.scaleMaxLabel && <span className="fm-q-desc" style={{ margin: 0 }}>{q.scaleMaxLabel}</span>}
        </div>
      )}

      {q.type === "rating" && (
        <div className="fm-scale-row">
          {Array.from({ length: q.ratingMax ?? 5 }, (_, i) => i + 1).map((n) => (
            <button
              key={n}
              type="button"
              className={`fm-scale-btn${typeof value === "number" && value >= n ? " active" : ""}`}
              aria-label={t("forms.runner.rateValue", { value: String(n) })}
              onClick={() => onChange(n)}
            >
              <Star size={16} />
            </button>
          ))}
        </div>
      )}

      {q.type === "multiple_choice_grid" && (
        <table className="fm-grid-table">
          <thead>
            <tr>
              <th />
              {(q.gridColumns ?? []).map((c) => <th key={c.id}>{c.label}</th>)}
            </tr>
          </thead>
          <tbody>
            {(q.gridRows ?? []).map((r) => {
              const map = (typeof value === "object" && value !== null && !Array.isArray(value) ? value : {}) as Record<string, string>;
              return (
                <tr key={r.id}>
                  <td>{r.label}</td>
                  {(q.gridColumns ?? []).map((c) => (
                    <td key={c.id} style={{ textAlign: "center" }}>
                      <input
                        type="radio"
                        name={`${inputId}-${r.id}`}
                        checked={map[r.label] === c.label}
                        onChange={() => onChange({ ...map, [r.label]: c.label })}
                      />
                    </td>
                  ))}
                </tr>
              );
            })}
          </tbody>
        </table>
      )}

      {q.type === "checkbox_grid" && (
        <table className="fm-grid-table">
          <thead>
            <tr>
              <th />
              {(q.gridColumns ?? []).map((c) => <th key={c.id}>{c.label}</th>)}
            </tr>
          </thead>
          <tbody>
            {(q.gridRows ?? []).map((r) => {
              const map = (typeof value === "object" && value !== null && !Array.isArray(value) ? value : {}) as Record<string, string[]>;
              const rowList = map[r.label] ?? [];
              return (
                <tr key={r.id}>
                  <td>{r.label}</td>
                  {(q.gridColumns ?? []).map((c) => {
                    const checked = rowList.includes(c.label);
                    return (
                      <td key={c.id} style={{ textAlign: "center" }}>
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => {
                            const nextRow = checked ? rowList.filter((x) => x !== c.label) : [...rowList, c.label];
                            onChange({ ...map, [r.label]: nextRow });
                          }}
                        />
                      </td>
                    );
                  })}
                </tr>
              );
            })}
          </tbody>
        </table>
      )}

      {q.type === "file_upload" && (
        <div className="fm-col">
          <label className="fm-btn" style={{ width: "fit-content" }}>
            <Upload size={15} /> {uploading ? t("forms.runner.uploading") : t("forms.runner.uploadFile")}
            <input type="file" hidden disabled={uploading} onChange={(e) => onUpload(e.target.files)} />
          </label>
          {Array.isArray(value) && (value as FileUploadAnswerItem[]).map((item) => (
            <div key={item.uploadId} className="fm-row" style={{ fontSize: 13 }}>
              <span>{item.fileName}</span>
              <button
                type="button"
                className="fm-btn fm-btn-sm fm-btn-danger"
                onClick={() => onChange((value as FileUploadAnswerItem[]).filter((x) => x.uploadId !== item.uploadId))}
              >
                <Trash2 size={12} />
              </button>
            </div>
          ))}
        </div>
      )}

      {q.type === "line_items" && (
        <LineItemsEditor question={q} value={value as LineItemsAnswer | undefined} onChange={onChange} />
      )}
    </div>
  );
}

function LineItemsEditor({
  question: q,
  value,
  onChange,
}: {
  question: FormQuestion;
  value: LineItemsAnswer | undefined;
  onChange: (val: LineItemsAnswer) => void;
}) {
  const t = useT();
  const cols = q.lineItemColumns?.length
    ? q.lineItemColumns
    : [
        { id: "description", label: t("forms.lineItems.description"), type: "text" as const, required: true },
        { id: "quantity", label: t("forms.lineItems.quantity"), type: "number" as const, required: true },
        { id: "unitPrice", label: t("forms.lineItems.unitPrice"), type: "currency" as const, required: true },
      ];
  const qtyCol = q.lineItemQuantityColumn ?? "quantity";
  const priceCol = q.lineItemUnitPriceColumn ?? "unitPrice";
  const amountCol = q.lineItemAmountColumn ?? "amount";
  const rows = value?.rows ?? [];

  const updateRows = (nextRows: Record<string, string | number>[]) => {
    let total = 0;
    const computed = nextRows.map((row) => {
      const qty = Number(row[qtyCol] ?? 0);
      const price = Number(row[priceCol] ?? 0);
      const amt = Number.isFinite(qty) && Number.isFinite(price) ? Math.round(qty * price * 100) / 100 : 0;
      total = Math.round((total + amt) * 100) / 100;
      return { ...row, [amountCol]: amt };
    });
    onChange({ rows: computed, total, ...(q.lineItemCurrency ? { currency: q.lineItemCurrency } : {}) });
  };

  return (
    <div className="fm-col">
      <table className="fm-line-table">
        <thead>
          <tr>
            {cols.filter((c) => c.id !== amountCol).map((c) => <th key={c.id}>{c.label}</th>)}
            <th>{t("forms.lineItems.amount")}</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {rows.map((row, idx) => (
            <tr key={idx}>
              {cols.filter((c) => c.id !== amountCol).map((c) => (
                <td key={c.id}>
                  <input
                    className="fm-input"
                    type={c.type === "text" ? "text" : "number"}
                    value={row[c.id] ?? ""}
                    onChange={(e) => {
                      const next = [...rows];
                      next[idx] = { ...row, [c.id]: c.type === "text" ? e.target.value : Number(e.target.value) };
                      updateRows(next);
                    }}
                  />
                </td>
              ))}
              <td>{row[amountCol] ?? 0}</td>
              <td>
                <button
                  type="button"
                  className="fm-btn fm-btn-sm fm-btn-danger"
                  onClick={() => updateRows(rows.filter((_, i) => i !== idx))}
                >
                  <Trash2 size={12} />
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="fm-row" style={{ justifyContent: "space-between" }}>
        <button
          type="button"
          className="fm-btn fm-btn-sm"
          onClick={() => updateRows([...rows, { description: "", [qtyCol]: 1, [priceCol]: 0 }])}
        >
          <Plus size={14} /> {t("forms.lineItems.addRow")}
        </button>
        <strong>
          {t("forms.lineItems.total", { total: `${value?.total ?? 0}${q.lineItemCurrency ? ` ${q.lineItemCurrency}` : ""}` })}
        </strong>
      </div>
    </div>
  );
}
