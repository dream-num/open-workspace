import { pictureUrl } from "./FormPicture";
import { displayMoney, displayNumber } from "@open-workspace/client-core/localization";
import { useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { useT } from "@open-workspace/client-core/i18n";
import { PeoplePicker } from "@open-workspace/client-core/people/PeoplePicker";
import { Check, ChevronLeft, ChevronRight, Heart, Plus, Send, Star, ThumbUp, Trash2, Upload, X } from "@open-workspace/client-core/ui/icons";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import {
  isEmptyAnswer,
  isSafeHttpUrl,
  nextSectionFrom,
  orderedSectionsOf,
  parsePrefillQuery,
  validateQuestionAnswer,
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
import { formsApi, type FormDepartmentOption, type SubmitResult } from "./api";
import "./forms.css";

/** Stable deterministic Fisher-Yates shuffle keyed by a string seed (FNV-1a + Mulberry32). */
function deterministicShuffle<T>(items: readonly T[], seedKey: string): T[] {
  const out = [...items];
  if (out.length <= 1) return out;
  let hash = 2166136261 >>> 0;
  for (let i = 0; i < seedKey.length; i++) {
    hash ^= seedKey.charCodeAt(i);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  let state = hash || 1;
  const nextRand = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let x = state;
    x = Math.imul(x ^ (x >>> 15), x | 1);
    x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(nextRand() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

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
  const [resetCount, setResetCount] = useState(0);
  const [showErrors, setShowErrors] = useState(false);
  const [respondentEmail, setRespondentEmail] = useState("");
  const [sectionStack, setSectionStack] = useState<number[]>([0]);
  const [activeResponseId, setActiveResponseId] = useState<string | undefined>(existingResponseId);
  const [shuffleSeed, setShuffleSeed] = useState<number>(() => Math.floor(Math.random() * 1_000_000_000));
  const [departments, setDepartments] = useState<FormDepartmentOption[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [uploadingQ, setUploadingQ] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [challenge, setChallenge] = useState<PublicChallengePayload | undefined>(form.challenge);
  const [challengeAnswer, setChallengeAnswer] = useState("");
  const [submitted, setSubmitted] = useState<SubmitResult | null>(null);

  useEffect(() => {
    setChallenge(form.challenge);
  }, [form.challenge]);

  useEffect(() => {
    setActiveResponseId(existingResponseId);
  }, [existingResponseId]);

  useEffect(() => {
    if (publicToken) return;
    const needsDepts = (form.questions as unknown as FormQuestion[]).some((q) => q.type === "department");
    if (!needsDepts) return;
    let alive = true;
    void formsApi.listDepartments().then((list) => {
      if (alive) setDepartments(list);
    });
    return () => { alive = false; };
  }, [form.questions, publicToken]);

  const currentIdx = sectionStack[sectionStack.length - 1] ?? 0;
  const currentSection = sections[currentIdx];
  const sectionQuestions = useMemo(() => {
    const ordered = (form.questions as unknown as FormQuestion[])
      .filter((q) => q.sectionId === currentSection?.id)
      .sort((a, b) => a.order - b.order);
    if (!form.shuffleQuestions || !currentSection) return ordered;
    return deterministicShuffle(ordered, `${form.id}:${currentSection.id}:${shuffleSeed}`);
  }, [form.id, form.questions, form.shuffleQuestions, currentSection, shuffleSeed]);

  const stepDecision = useMemo(() => {
    if (!currentSection) return { action: "submit" as const };
    return nextSectionFrom(sections, currentIdx, sectionQuestions, answers);
  }, [sections, currentIdx, sectionQuestions, answers]);

  const setAnswer = (qid: string, val: FormAnswerValue) => {
    setAnswers((prev) => ({ ...prev, [qid]: val }));
    setError(null);
  };

  const validateSection = () => {
    const invalid = sectionQuestions.find((q) => validateQuestionAnswer(q, answers[q.id]).issues.length > 0);
    setShowErrors(Boolean(invalid));
    if (!invalid) return true;
    const card = document.getElementById(`fm-card-${invalid.id}`);
    card?.focus({ preventScroll: true });
    card?.scrollIntoView({ block: "center" });
    return false;
  };

  const handleNext = () => {
    if (!validateSection()) return;
    setError(null);
    if (stepDecision.action === "next" && stepDecision.nextIndex !== undefined) {
      setSectionStack((prev) => [...prev, stepDecision.nextIndex!]);
    }
  };

  const handlePrev = () => {
    setShowErrors(false);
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
    if (!validateSection()) return;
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
      } else if (activeResponseId) {
        const updated = await formsApi.updateResponse({
          id: activeResponseId,
          answers,
          ...(respondentEmail.trim() ? { respondentInputEmail: respondentEmail.trim() } : {}),
        });
        setActiveResponseId(updated.id);
        setSubmitted({
          response: updated,
          confirmationMessage: form.postSubmit.confirmationMessage,
          showSubmitAnother: form.postSubmit.showSubmitAnother && !form.limitOneResponse,
          allowEditAfterSubmit: form.allowEditAfterSubmit && !updated.recordLocked,
        });
      } else {
        const res = await formsApi.submitResponse({
          formId: form.id,
          answers,
          ...(respondentEmail.trim() ? { respondentInputEmail: respondentEmail.trim() } : {}),
        });
        setActiveResponseId(res.response.id);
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
        <div className="fm-canvas fm-respondent">
          <div className="fm-card fm-card-header fm-col">
            <h1 style={{ margin: 0, fontSize: 24 }}>{form.title}</h1>
            <div className="fm-banner fm-banner-success" role="status">
              <Check size={16} /> {submitted.confirmationMessage}
            </div>
            {showGrade && (
              <div className="fm-card" style={{ background: "var(--ow-color-surface-tonal)" }}>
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
                    setActiveResponseId(undefined);
                    setSubmitted(null);
                    setAnswers({});
                    setSectionStack([0]);
                    setChallengeAnswer("");
                    setShuffleSeed((s) => s + 1);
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

  const fontClass = form.theme.fontStyle === "formal"
    ? " fm-font-formal"
    : form.theme.fontStyle === "playful"
      ? " fm-font-playful"
      : "";
  const hasRequiredQuestions = (form.questions as unknown as FormQuestion[]).some((q) => q.required)
    || (form.collectIdentity === "respondent_input" && !form.anonymousInternal);

  return (
    <div className={`fm-shell${fontClass}`} style={style}>
      <div className="fm-canvas fm-respondent">
        <div className="fm-card fm-card-header fm-col">
          {form.theme.headerImagePart ? <img className="fm-header-img" src={pictureUrl(form.id, form.theme.headerImagePart, publicToken)} alt="" /> : form.theme.headerImageUrl && isSafeHttpUrl(form.theme.headerImageUrl) && (
            <img className="fm-header-img" src={form.theme.headerImageUrl} alt="" />
          )}
          <div className="fm-row" style={{ justifyContent: "space-between" }}>
            <h1 style={{ margin: 0, fontSize: 28, fontWeight: 500 }}>{form.title}</h1>
            {onBack && (
              <button type="button" className="fm-btn fm-btn-sm fm-btn-ghost" onClick={onBack}>
                <ChevronLeft size={14} /> {t("forms.action.back")}
              </button>
            )}
          </div>
          {form.description && <p className="fm-q-desc" style={{ marginBottom: 4 }}>{form.description}</p>}
          {hasRequiredQuestions && <p className="fm-required-legend">{t("forms.runner.requiredLegend")}</p>}
          {form.aiDisclosure?.containsAiGenerated && <div className="fm-banner fm-ai-banner" data-testid="published-ai-disclosure-banner" role="note">{t("forms.aiDisclosure.banner")}</div>}
          {form.anonymousInternal && <div className="fm-banner">{t("forms.runner.anonymousBanner")}</div>}
          {!form.acceptingResponses && <div className="fm-banner fm-banner-error">{t("forms.runner.closedBanner")}</div>}
        </div>

        {form.collectIdentity === "respondent_input" && !form.anonymousInternal && currentIdx === 0 && (
          <div className="fm-card fm-card-question">
            <label className="fm-q-title" htmlFor="fm-resp-email">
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
        )}

        {currentSection && sections.length > 1 && (
          <div className="fm-section-wrap">
            <div className="fm-section-tab">
              {t("forms.builder.sectionIndex", { current: String(currentIdx + 1), total: String(sections.length) })}
            </div>
            <div className="fm-card fm-card-section">
              <h2 style={{ margin: "0 0 4px", fontSize: 19, fontWeight: 500 }}>{currentSection.title}</h2>
              {currentSection.description && <p className="fm-q-desc" style={{ marginBottom: 0 }}>{currentSection.description}</p>}
            </div>
          </div>
        )}

        {currentSection?.layoutBlocks?.map((blk) => (
          <div key={blk.id} className="fm-card">
            {blk.title && <h3 style={{ margin: "0 0 4px" }}>{blk.title}</h3>}
            {blk.description && <p className="fm-q-desc">{blk.description}</p>}
            {blk.kind === "image" && blk.imagePart ? <img className="fm-content-picture" src={pictureUrl(form.id, blk.imagePart, publicToken)} alt={blk.alt ?? ""} /> : blk.kind === "image" && blk.url && isSafeHttpUrl(blk.url) && (
              <img src={blk.url} alt="" style={{ maxWidth: "100%", borderRadius: 8 }} />
            )}
            {blk.kind === "video" && blk.url && isSafeHttpUrl(blk.url) && (
              <a href={blk.url} target="_blank" rel="noreferrer">{blk.caption || blk.url}</a>
            )}
          </div>
        ))}

        {sectionQuestions.map((q) => (
          <QuestionInputCard
            key={`${resetCount}-${q.id}`}
            showError={showErrors}
            formId={form.id}
            question={q}
            value={answers[q.id]}
            onChange={(v) => setAnswer(q.id, v)}
            uploading={uploadingQ === q.id}
            onUpload={(files) => void handleUpload(q, files)}
            showPoints={form.showPointValues}
            shuffleSeed={shuffleSeed}
            publicToken={publicToken}
            departments={departments}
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

          {sections.length > 1 && (
            <div className="fm-progress-wrap">
              <div className="fm-progress-track">
                <div
                  className="fm-progress-fill"
                  style={{ width: `${Math.round(((currentIdx + 1) / sections.length) * 100)}%` }}
                />
              </div>
              <span>{t("forms.runner.pageProgress", { current: String(currentIdx + 1), total: String(sections.length) })}</span>
            </div>
          )}

          <button
            type="button"
            className="fm-btn fm-btn-sm fm-btn-ghost"
            onClick={() => {
              setAnswers({});
              setResetCount((count) => count + 1);
              setShowErrors(false);
              setRespondentEmail("");
              setSectionStack([0]);
              setError(null);
            }}
          >
            {t("forms.runner.clearForm")}
          </button>
        </div>
      </div>
    </div>
  );
}

function QuestionInputCard({
  showError,
  formId,
  question: q,
  value,
  onChange,
  uploading,
  onUpload,
  showPoints,
  shuffleSeed,
  publicToken,
  departments,
}: {
  showError: boolean;
  formId: string;
  question: FormQuestion;
  value: FormAnswerValue | undefined;
  onChange: (val: FormAnswerValue) => void;
  uploading: boolean;
  onUpload: (files: FileList | null) => void;
  showPoints: boolean;
  shuffleSeed: number;
  publicToken?: string;
  departments: FormDepartmentOption[];
}) {
  const t = useT();
  const inputId = `fm-q-${q.id}`;
  const fileInput = useRef<HTMLInputElement>(null);
  const [touched, setTouched] = useState(false);
  const [otherText, setOtherText] = useState("");
  const [otherSelected, setOtherSelected] = useState(false);
  const [personLabel, setPersonLabel] = useState("");

  const displayOptions = useMemo(() => {
    const opts = q.options ?? [];
    if (!q.shuffleOptions || opts.length <= 1) return opts;
    return deterministicShuffle(opts, `${formId}:${q.id}:opts:${shuffleSeed}`);
  }, [formId, q.id, q.options, q.shuffleOptions, shuffleSeed]);

  const optionLabels = useMemo(() => new Set(displayOptions.map((o) => o.label)), [displayOptions]);
  const isCustomSingle = typeof value === "string" && value.length > 0 && !optionLabels.has(value);
  const effectiveOtherSingleText = otherText || (isCustomSingle ? (value as string) : "");

  const invalid = (showError || touched) && validateQuestionAnswer(q, value).issues.length > 0;
  const canClear = !q.required && (q.type === "multiple_choice" || q.type === "linear_scale" || q.type === "rating" || q.type === "multiple_choice_grid");
  return (
    <div
      id={`fm-card-${q.id}`}
      className="fm-card fm-card-question"
      data-question-id={q.id}
      role="group"
      aria-invalid={invalid}
      aria-describedby={invalid ? `${inputId}-error` : undefined}
      tabIndex={-1}
      onBlur={(e) => {
        if (e.target !== e.currentTarget && !e.currentTarget.contains(e.relatedTarget)) setTouched(true);
      }}
    >
      <div className="fm-row" style={{ justifyContent: "space-between", marginBottom: 4 }}>
        <label className="fm-q-title" htmlFor={inputId}>
          {q.title}
          {q.required && <span className="fm-required">*</span>}
        </label>
        {showPoints && q.quiz && q.quiz.points > 0 && (
          <span className="fm-badge">{t("forms.quiz.pointsBadge", { points: String(q.quiz.points) })}</span>
        )}
      </div>
      {q.imagePart && <img className="fm-content-picture" src={pictureUrl(formId, q.imagePart, publicToken)} alt="" />}
      {q.description && <p className="fm-q-desc">{q.description}</p>}

      {q.type === "short_answer" && (
        <input
          id={inputId}
          type="text"
          className="fm-answer fm-answer-short"
          placeholder={t("forms.runner.answerPlaceholder")}
          value={typeof value === "string" ? value : ""}
          onChange={(e) => onChange(e.target.value)}
        />
      )}

      {q.type === "person" && (
        !publicToken ? (
          <div className="fm-col" style={{ gap: 6 }}>
            <PeoplePicker
              inputId={inputId}
              label={q.title}
              placeholder={t("forms.runner.pickPersonPlaceholder")}
              kinds={["person"]}
              exclude={typeof value === "string" && value ? [value] : []}
              onPick={(entry) => {
                setPersonLabel(entry.name);
                onChange(entry.id);
              }}
            />
            {typeof value === "string" && value && (
              <div className="fm-row">
                <span className="fm-badge" style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                  {personLabel || value}
                  <button
                    type="button"
                    aria-label={t("forms.builder.removeOption")}
                    className="fm-btn fm-btn-icon"
                    onClick={() => {
                      setPersonLabel("");
                      onChange(null);
                    }}
                  >
                    <X size={12} />
                  </button>
                </span>
              </div>
            )}
          </div>
        ) : (
          <input
            id={inputId}
            type="text"
            className="fm-input"
            value={typeof value === "string" ? value : ""}
            onChange={(e) => onChange(e.target.value)}
          />
        )
      )}

      {q.type === "department" && (
        !publicToken && departments.length > 0 ? (
          <SelectControl
            id={inputId}
            className="fm-select"
            value={typeof value === "string" ? value : ""}
            onChange={(e) => onChange(e.target.value || null)}
          >
            <option value="">{t("forms.runner.selectDepartment")}</option>
            {departments.map((d) => (
              <option key={d.id} value={d.id}>{d.name}</option>
            ))}
          </SelectControl>
        ) : (
          <input
            id={inputId}
            type="text"
            className="fm-input"
            value={typeof value === "string" ? value : ""}
            onChange={(e) => onChange(e.target.value)}
          />
        )
      )}

      {q.type === "paragraph" && (
        <textarea
          id={inputId}
          rows={1}
          className="fm-answer"
          placeholder={t("forms.runner.answerPlaceholder")}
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
          {displayOptions.map((opt) => (
            <label key={opt.id} className="fm-choice-item">
              <input
                type="radio"
                name={inputId}
                checked={!otherSelected && value === opt.label}
                onChange={() => {
                  setOtherSelected(false);
                  onChange(opt.label);
                }}
              />
              {opt.imagePart && <img className="fm-choice-picture" src={pictureUrl(formId, opt.imagePart, publicToken)} alt="" />}
              <span>{opt.label}</span>
            </label>
          ))}
          {q.allowOther && (
            <div className="fm-row" style={{ gap: 8 }}>
              <label className="fm-choice-item" style={{ margin: 0 }}>
                <input
                  type="radio"
                  name={inputId}
                  checked={otherSelected || isCustomSingle}
                  onChange={() => {
                    setOtherSelected(true);
                    onChange(effectiveOtherSingleText);
                  }}
                />
                <span>{t("forms.runner.otherOption")}</span>
              </label>
              <input
                type="text"
                className="fm-input"
                style={{ flex: 1 }}
                aria-label={t("forms.runner.otherOption")}
                placeholder={t("forms.runner.otherPlaceholder")}
                value={effectiveOtherSingleText}
                onChange={(e) => {
                  setOtherSelected(true);
                  setOtherText(e.target.value);
                  onChange(e.target.value);
                }}
              />
            </div>
          )}
        </div>
      )}

      {q.type === "dropdown" && (
        <div className="fm-col" style={{ gap: 8 }}>
          <SelectControl
            id={inputId}
            className="fm-select"
            value={otherSelected || isCustomSingle ? "__other__" : (typeof value === "string" ? value : "")}
            onChange={(e) => {
              if (e.target.value === "__other__") {
                setOtherSelected(true);
                onChange(effectiveOtherSingleText);
              } else {
                setOtherSelected(false);
                onChange(e.target.value || null);
              }
            }}
          >
            <option value="">{t("forms.runner.chooseOption")}</option>
            {displayOptions.map((opt) => (
              <option key={opt.id} value={opt.label}>{opt.label}</option>
            ))}
            {q.allowOther && <option value="__other__">{t("forms.runner.otherOption")}</option>}
          </SelectControl>
          {q.allowOther && (otherSelected || isCustomSingle) && (
            <input
              type="text"
              className="fm-input"
              aria-label={t("forms.runner.otherOption")}
              placeholder={t("forms.runner.otherPlaceholder")}
              value={effectiveOtherSingleText}
              onChange={(e) => {
                setOtherSelected(true);
                setOtherText(e.target.value);
                onChange(e.target.value);
              }}
            />
          )}
        </div>
      )}

      {q.type === "checkboxes" && (() => {
        const current = Array.isArray(value) ? (value as string[]) : [];
        const customEntry = current.find((x) => !optionLabels.has(x)) ?? "";
        const customChecked = otherSelected || Boolean(customEntry);
        const boxOtherText = otherText || customEntry;
        return (
          <div className="fm-choice-list">
            {displayOptions.map((opt) => {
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
                  {opt.imagePart && <img className="fm-choice-picture" src={pictureUrl(formId, opt.imagePart, publicToken)} alt="" />}
                  <span>{opt.label}</span>
                </label>
              );
            })}
            {q.allowOther && (
              <div className="fm-row" style={{ gap: 8 }}>
                <label className="fm-choice-item" style={{ margin: 0 }}>
                  <input
                    type="checkbox"
                    checked={customChecked}
                    onChange={(e) => {
                      const withoutCustom = current.filter((x) => optionLabels.has(x));
                      if (e.target.checked) {
                        setOtherSelected(true);
                        onChange(boxOtherText.trim() ? [...withoutCustom, boxOtherText.trim()] : withoutCustom);
                      } else {
                        setOtherSelected(false);
                        setOtherText("");
                        onChange(withoutCustom);
                      }
                    }}
                  />
                  <span>{t("forms.runner.otherOption")}</span>
                </label>
                <input
                  type="text"
                  className="fm-input"
                  style={{ flex: 1 }}
                  aria-label={t("forms.runner.otherOption")}
                  placeholder={t("forms.runner.otherPlaceholder")}
                  value={boxOtherText}
                  onChange={(e) => {
                    const nextText = e.target.value;
                    setOtherSelected(true);
                    setOtherText(nextText);
                    const withoutCustom = current.filter((x) => optionLabels.has(x));
                    onChange(nextText.trim() ? [...withoutCustom, nextText.trim()] : withoutCustom);
                  }}
                />
              </div>
            )}
          </div>
        );
      })()}

      {q.type === "linear_scale" && (
        <div className="fm-scale-row">
          {q.scaleMinLabel && <span className="fm-q-desc" style={{ margin: 0 }}>{q.scaleMinLabel}</span>}
          {Array.from({ length: (q.scaleMax ?? 5) - (q.scaleMin ?? 1) + 1 }, (_, i) => (q.scaleMin ?? 1) + i).map((n) => (
            <label className="fm-scale-option" key={n}>
              {n}
              <input type="radio" name={inputId} checked={value === n} onChange={() => onChange(n)} />
            </label>
          ))}
          {q.scaleMaxLabel && <span className="fm-q-desc" style={{ margin: 0 }}>{q.scaleMaxLabel}</span>}
        </div>
      )}

      {q.type === "rating" && (
        <div className="fm-rating-row">
          {Array.from({ length: q.ratingMax ?? 5 }, (_, i) => i + 1).map((n) => {
            const active = typeof value === "number" && value >= n;
            return (
              <div key={n} className="fm-rating-item">
                <span className="fm-rating-num">{n}</span>
                <button
                  type="button"
                  className={`fm-rating-btn${active ? " active" : ""}`}
                  aria-pressed={value === n}
                  aria-label={t("forms.runner.rateValue", { value: String(n) })}
                  onClick={() => onChange(n)}
                >
                  {q.ratingIcon === "thumb" ? (
                    <ThumbUp size={24} filled={active} />
                  ) : q.ratingIcon === "heart" ? (
                    <Heart size={24} filled={active} />
                  ) : (
                    <Star size={24} filled={active} />
                  )}
                </button>
              </div>
            );
          })}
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
                        aria-label={`${r.label}, ${c.label}`}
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
                          aria-label={`${r.label}, ${c.label}`}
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
          <button type="button" className="fm-btn" style={{ width: "fit-content" }} disabled={uploading} onClick={() => fileInput.current?.click()}>
            <Upload size={16} /> {uploading ? t("forms.runner.uploading") : t("forms.runner.uploadFile")}
          </button>
          <input
            ref={fileInput}
            type="file"
            hidden
            disabled={uploading}
            onChange={(e) => {
              onUpload(e.target.files);
              e.target.value = "";
            }}
          />
          {Array.isArray(value) && (value as FileUploadAnswerItem[]).map((item) => (
            <div key={item.uploadId} className="fm-row" style={{ fontSize: 13 }}>
              <span>{item.fileName}</span>
              <button
                type="button"
                aria-label={t("forms.action.delete")}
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
      {canClear && (!isEmptyAnswer(value) || otherSelected) && (
        <button
          type="button"
          className="fm-btn fm-btn-ghost fm-clear-choice"
          onClick={() => {
            setOtherSelected(false);
            setOtherText("");
            onChange(null);
          }}
        >
          {t("forms.runner.clearSelection")}
        </button>
      )}
      {invalid && (
        <div className="fm-answer-error" id={`${inputId}-error`} role="alert">
          {isEmptyAnswer(value) ? t("forms.runner.required") : t("forms.runner.invalid")}
        </div>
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
            {cols.filter((c) => c.id !== amountCol).map((c) => (
              <th key={c.id} style={c.type === "text" ? { width: "44%" } : { width: "18%" }}>{c.label}</th>
            ))}
            <th style={{ width: "14%", textAlign: "end" }}>{t("forms.lineItems.amount")}</th>
            <th style={{ width: "40px" }} />
          </tr>
        </thead>
        <tbody>
          {rows.map((row, idx) => (
            <tr key={idx}>
              {cols.filter((c) => c.id !== amountCol).map((c) => (
                <td key={c.id}>
                  <input
                    className="fm-input"
                    aria-label={`${c.label} ${idx + 1}`}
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
              <td style={{ textAlign: "end", fontVariantNumeric: "tabular-nums" }}>{row[amountCol] ?? 0}</td>
              <td>
                <button
                  type="button"
                  className="fm-btn fm-btn-icon danger"
                  aria-label={t("forms.builder.removeGridRow")}
                  onClick={() => updateRows(rows.filter((_, i) => i !== idx))}
                >
                  <Trash2 size={14} />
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
          {t("forms.lineItems.total", { total: q.lineItemCurrency ? displayMoney(value?.total ?? 0, q.lineItemCurrency) : displayNumber(value?.total ?? 0) })}
        </strong>
      </div>
    </div>
  );
}
