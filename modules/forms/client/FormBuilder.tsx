import { useState } from "react";
import { useT } from "@open-workspace/client-core/i18n";
import {
  ArrowDown,
  ArrowUp,
  Check,
  GitBranch,
  Layers,
  Palette,
  Plus,
  Sparkles,
  Trash2,
} from "@open-workspace/client-core/ui/icons";
import {
  isSafeHttpUrl,
  type FormBranchTarget,
  type FormDefinition,
  type FormQuestion,
  type FormQuestionType,
  type FormSection,
  type FormTheme,
} from "@open-workspace/forms-contracts";
import { formsApi } from "./api";

const ACCENT_SWATCHES: [string, string][] = [
  ["#673ab7", "#f0ebf8"],
  ["#1a73e8", "#e8f0fe"],
  ["#00897b", "#e0f2f1"],
  ["#d93025", "#fce8e6"],
  ["#e37400", "#fef7e0"],
  ["#188038", "#e6f4ea"],
];

const QUESTION_TYPES: FormQuestionType[] = [
  "short_answer",
  "paragraph",
  "multiple_choice",
  "checkboxes",
  "dropdown",
  "linear_scale",
  "rating",
  "multiple_choice_grid",
  "checkbox_grid",
  "date",
  "time",
  "file_upload",
  "person",
  "department",
  "number",
  "currency",
  "email",
  "phone",
  "line_items",
];

function nextId(prefix: string): string {
  return `${prefix}-${Math.random().toString(36).slice(2, 8)}`;
}

interface FormBuilderProps {
  form: FormDefinition;
  canEdit: boolean;
  onSaved: (form: FormDefinition) => void;
}

export function FormBuilder({ form, canEdit, onSaved }: FormBuilderProps) {
  const t = useT();
  const [title, setTitle] = useState(form.title);
  const [description, setDescription] = useState(form.description);
  const [theme, setTheme] = useState<FormTheme>(form.theme);
  const [sections, setSections] = useState<FormSection[]>(form.sections);
  const [questions, setQuestions] = useState<FormQuestion[]>(form.questions);
  const [showTheme, setShowTheme] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const orderedSections = [...sections].sort((a, b) => a.order - b.order);

  const handleSave = async () => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const normalizedSections = orderedSections.map((s, idx) => ({ ...s, order: idx }));
      const normalizedQuestions = questions.map((q, idx) => ({ ...q, order: idx }));
      const updated = await formsApi.update({
        id: form.id,
        expectedVersion: form.version,
        title: title.trim() || form.title,
        description,
        theme,
        sections: normalizedSections,
        questions: normalizedQuestions,
      });
      onSaved(updated);
      setTitle(updated.title);
      setDescription(updated.description);
      setTheme(updated.theme);
      setSections(updated.sections);
      setQuestions(updated.questions);
      setNotice(t("forms.builder.savedNotice"));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleAiSuggest = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await formsApi.aiSuggest({ formId: form.id });
      const targetSec = orderedSections[orderedSections.length - 1]?.id ?? "sec-1";
      const appended = res.questions.map((q, i) => ({
        ...q,
        id: nextId("q"),
        sectionId: targetSec,
        order: questions.length + i,
      }));
      setQuestions((prev) => [...prev, ...appended]);
      setNotice(t("forms.builder.suggestedNotice", { count: String(appended.length) }));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const addQuestion = (sectionId: string) => {
    const newQ: FormQuestion = {
      id: nextId("q"),
      sectionId,
      order: questions.length,
      type: "short_answer",
      title: t("forms.builder.defaultQuestionTitle"),
      required: false,
    };
    setQuestions((prev) => [...prev, newQ]);
  };

  const addSection = () => {
    const newSec: FormSection = {
      id: nextId("sec"),
      title: t("forms.builder.defaultSectionTitle", { num: String(sections.length + 1) }),
      description: "",
      order: sections.length,
      nextAction: { kind: "submit" },
    };
    setSections((prev) => {
      const sorted = [...prev].sort((a, b) => a.order - b.order);
      const lastId = sorted[sorted.length - 1]?.id;
      return [
        ...prev.map((s) => (s.id === lastId && s.nextAction.kind === "submit" ? { ...s, nextAction: { kind: "continue" as const } } : s)),
        newSec,
      ];
    });
  };

  const updateQuestion = (qid: string, patch: Partial<FormQuestion>) => {
    setQuestions((prev) => prev.map((q) => (q.id === qid ? { ...q, ...patch } : q)));
  };

  const removeQuestion = (qid: string) => {
    setQuestions((prev) => prev.filter((q) => q.id !== qid));
  };

  const moveQuestion = (qid: string, dir: -1 | 1) => {
    setQuestions((prev) => {
      const idx = prev.findIndex((q) => q.id === qid);
      if (idx < 0) return prev;
      const target = idx + dir;
      if (target < 0 || target >= prev.length) return prev;
      const copy = [...prev];
      const [item] = copy.splice(idx, 1);
      copy.splice(target, 0, item);
      return copy.map((q, i) => ({ ...q, order: i }));
    });
  };

  const updateSection = (sid: string, patch: Partial<FormSection>) => {
    setSections((prev) => prev.map((s) => (s.id === sid ? { ...s, ...patch } : s)));
  };

  const removeSection = (sid: string) => {
    if (sections.length <= 1) return;
    const fallback = orderedSections.find((s) => s.id !== sid)!.id;
    setQuestions((prev) => prev.map((q) => (q.sectionId === sid ? { ...q, sectionId: fallback } : q)));
    setSections((prev) => prev.filter((s) => s.id !== sid));
  };

  const changeType = (q: FormQuestion, nextType: FormQuestionType) => {
    const patch: Partial<FormQuestion> = { type: nextType };
    if ((nextType === "multiple_choice" || nextType === "checkboxes" || nextType === "dropdown") && !q.options?.length) {
      patch.options = [
        { id: nextId("opt"), label: t("forms.builder.optionDefault", { num: "1" }) },
        { id: nextId("opt"), label: t("forms.builder.optionDefault", { num: "2" }) },
      ];
    }
    if (nextType === "linear_scale" && q.scaleMin === undefined) {
      patch.scaleMin = 1;
      patch.scaleMax = 5;
    }
    if (nextType === "rating" && q.ratingMax === undefined) {
      patch.ratingMax = 5;
    }
    if ((nextType === "multiple_choice_grid" || nextType === "checkbox_grid") && !q.gridRows?.length) {
      patch.gridRows = [{ id: nextId("row"), label: t("forms.builder.gridRowDefault", { num: "1" }) }];
      patch.gridColumns = [
        { id: nextId("col"), label: t("forms.builder.gridColDefault", { num: "1" }) },
        { id: nextId("col"), label: t("forms.builder.gridColDefault", { num: "2" }) },
      ];
    }
    if (nextType === "currency" && !q.currencyCode) {
      patch.currencyCode = "USD";
    }
    if (nextType === "line_items" && !q.lineItemColumns?.length) {
      patch.lineItemCurrency = "USD";
      patch.lineItemColumns = [
        { id: "description", label: t("forms.lineItems.description"), type: "text", required: true },
        { id: "quantity", label: t("forms.lineItems.quantity"), type: "number", required: true },
        { id: "unitPrice", label: t("forms.lineItems.unitPrice"), type: "currency", required: true },
      ];
    }
    updateQuestion(q.id, patch);
  };

  const encodeNextAction = (action?: FormBranchTarget): string => {
    if (!action || action.kind === "continue") return "continue";
    if (action.kind === "submit") return "submit";
    return `goto:${action.sectionId}`;
  };

  const decodeNextAction = (val: string): FormBranchTarget => {
    if (val === "submit") return { kind: "submit" };
    if (val.startsWith("goto:")) return { kind: "goto", sectionId: val.slice(5) };
    return { kind: "continue" };
  };

  const typeLabel = (qt: FormQuestionType): string => {
    switch (qt) {
      case "short_answer": return t("forms.qtype.shortAnswer");
      case "paragraph": return t("forms.qtype.paragraph");
      case "multiple_choice": return t("forms.qtype.multipleChoice");
      case "checkboxes": return t("forms.qtype.checkboxes");
      case "dropdown": return t("forms.qtype.dropdown");
      case "linear_scale": return t("forms.qtype.linearScale");
      case "rating": return t("forms.qtype.rating");
      case "multiple_choice_grid": return t("forms.qtype.multipleChoiceGrid");
      case "checkbox_grid": return t("forms.qtype.checkboxGrid");
      case "date": return t("forms.qtype.date");
      case "time": return t("forms.qtype.time");
      case "file_upload": return t("forms.qtype.fileUpload");
      case "person": return t("forms.qtype.person");
      case "department": return t("forms.qtype.department");
      case "number": return t("forms.qtype.number");
      case "currency": return t("forms.qtype.currency");
      case "email": return t("forms.qtype.email");
      case "phone": return t("forms.qtype.phone");
      case "line_items": return t("forms.qtype.lineItems");
    }
  };

  return (
    <div className="fm-canvas">
      <div className="fm-card fm-card-header fm-col">
        {theme.headerImageUrl && isSafeHttpUrl(theme.headerImageUrl) && (
          <img className="fm-header-img" src={theme.headerImageUrl} alt="" />
        )}
        <div className="fm-row" style={{ justifyContent: "space-between" }}>
          <input
            className="fm-input"
            style={{ fontSize: 22, fontWeight: 500, flex: 1 }}
            aria-label={t("forms.builder.formTitleLabel")}
            value={title}
            disabled={!canEdit}
            onChange={(e) => setTitle(e.target.value)}
          />
          {canEdit && (
            <div className="fm-row">
              <button type="button" className="fm-btn fm-btn-sm" onClick={() => setShowTheme((v) => !v)}>
                <Palette size={14} /> {t("forms.builder.themeButton")}
              </button>
              <button type="button" className="fm-btn fm-btn-sm" disabled={busy} onClick={() => void handleAiSuggest()}>
                <Sparkles size={14} /> {t("forms.builder.aiSuggest")}
              </button>
              <button type="button" className="fm-btn fm-btn-primary" disabled={busy} onClick={() => void handleSave()}>
                <Check size={14} /> {t("forms.action.save")}
              </button>
            </div>
          )}
        </div>
        <textarea
          className="fm-textarea"
          rows={2}
          aria-label={t("forms.builder.formDescLabel")}
          placeholder={t("forms.builder.formDescPlaceholder")}
          value={description}
          disabled={!canEdit}
          onChange={(e) => setDescription(e.target.value)}
        />

        {showTheme && canEdit && (
          <div className="fm-col" style={{ borderBlockStart: "1px solid var(--ow-color-divider-soft)", paddingBlockStart: 12 }}>
            <div className="fm-row">
              <span style={{ fontSize: 13, fontWeight: 500 }}>{t("forms.builder.themeColor")}</span>
              {ACCENT_SWATCHES.map(([accent, bg]) => (
                <button
                  key={accent}
                  type="button"
                  className={`fm-swatch${theme.accentColor === accent ? " active" : ""}`}
                  style={{ background: accent }}
                  aria-label={accent}
                  onClick={() => setTheme((prev) => ({ ...prev, accentColor: accent, backgroundColor: bg }))}
                />
              ))}
            </div>
            <div className="fm-field">
              <label htmlFor="fm-header-img-url">{t("forms.builder.headerImageLabel")}</label>
              <input
                id="fm-header-img-url"
                className="fm-input"
                value={theme.headerImageUrl ?? ""}
                onChange={(e) => setTheme((prev) => ({ ...prev, headerImageUrl: e.target.value || undefined }))}
              />
            </div>
          </div>
        )}

        {notice && <div className="fm-banner fm-banner-success" role="status">{notice}</div>}
        {error && <div className="fm-banner fm-banner-error" role="alert">{error}</div>}
      </div>

      {orderedSections.map((sec, sIdx) => {
        const secQuestions = questions.filter((q) => q.sectionId === sec.id);
        return (
          <div key={sec.id} className="fm-col" data-section-id={sec.id}>
            <div className="fm-card fm-card-section fm-col">
              <div className="fm-row" style={{ justifyContent: "space-between" }}>
                <span className="fm-badge">
                  <Layers size={12} /> {t("forms.builder.sectionIndex", { current: String(sIdx + 1), total: String(orderedSections.length) })}
                </span>
                {canEdit && orderedSections.length > 1 && (
                  <button type="button" className="fm-btn fm-btn-sm fm-btn-danger" onClick={() => removeSection(sec.id)}>
                    <Trash2 size={12} /> {t("forms.builder.deleteSection")}
                  </button>
                )}
              </div>
              <input
                className="fm-input"
                aria-label={t("forms.builder.sectionTitleLabel")}
                value={sec.title}
                disabled={!canEdit}
                onChange={(e) => updateSection(sec.id, { title: e.target.value })}
              />
              {orderedSections.length > 1 && (
                <div className="fm-row">
                  <label style={{ fontSize: 12, color: "var(--ow-color-on-surface-variant)" }} htmlFor={`fm-sec-next-${sec.id}`}>
                    <GitBranch size={14} /> {t("forms.builder.afterSection")}
                  </label>
                  <select
                    id={`fm-sec-next-${sec.id}`}
                    className="fm-select"
                    style={{ maxWidth: 260 }}
                    disabled={!canEdit}
                    value={encodeNextAction(sec.nextAction)}
                    onChange={(e) => updateSection(sec.id, { nextAction: decodeNextAction(e.target.value) })}
                  >
                    <option value="continue">{t("forms.builder.actionContinue")}</option>
                    <option value="submit">{t("forms.builder.actionSubmit")}</option>
                    {orderedSections.filter((o) => o.id !== sec.id).map((o) => (
                      <option key={o.id} value={`goto:${o.id}`}>{t("forms.builder.actionGoTo", { section: o.title })}</option>
                    ))}
                  </select>
                </div>
              )}
            </div>

            {secQuestions.map((q) => {
              const hasOptions = q.type === "multiple_choice" || q.type === "checkboxes" || q.type === "dropdown";
              const canBranch = q.type === "multiple_choice" || q.type === "dropdown";
              return (
                <div key={q.id} className="fm-card fm-card-question fm-col" data-builder-question-id={q.id}>
                  <div className="fm-row">
                    <input
                      className="fm-input"
                      style={{ flex: 2 }}
                      aria-label={t("forms.builder.questionTitleLabel")}
                      value={q.title}
                      disabled={!canEdit}
                      onChange={(e) => updateQuestion(q.id, { title: e.target.value })}
                    />
                    <select
                      className="fm-select"
                      style={{ flex: 1, minWidth: 170 }}
                      aria-label={t("forms.builder.questionTypeLabel")}
                      disabled={!canEdit}
                      value={q.type}
                      onChange={(e) => changeType(q, e.target.value as FormQuestionType)}
                    >
                      {QUESTION_TYPES.map((qt) => (
                        <option key={qt} value={qt}>{typeLabel(qt)}</option>
                      ))}
                    </select>
                  </div>

                  {hasOptions && (
                    <div className="fm-col" style={{ gap: 6 }}>
                      {(q.options ?? []).map((opt, oIdx) => (
                        <div key={opt.id} className="fm-row">
                          <input
                            className="fm-input"
                            style={{ flex: 2 }}
                            value={opt.label}
                            disabled={!canEdit}
                            onChange={(e) => {
                              const next = [...(q.options ?? [])];
                              next[oIdx] = { ...opt, label: e.target.value };
                              updateQuestion(q.id, { options: next });
                            }}
                          />
                          {canBranch && orderedSections.length > 1 && (
                            <select
                              className="fm-select"
                              style={{ flex: 1 }}
                              aria-label={t("forms.builder.optionBranchLabel")}
                              disabled={!canEdit}
                              value={encodeNextAction(opt.branch)}
                              onChange={(e) => {
                                const next = [...(q.options ?? [])];
                                next[oIdx] = { ...opt, branch: decodeNextAction(e.target.value) };
                                updateQuestion(q.id, { options: next });
                              }}
                            >
                              <option value="continue">{t("forms.builder.actionContinue")}</option>
                              <option value="submit">{t("forms.builder.actionSubmit")}</option>
                              {orderedSections.filter((o) => o.id !== sec.id).map((o) => (
                                <option key={o.id} value={`goto:${o.id}`}>{t("forms.builder.actionGoTo", { section: o.title })}</option>
                              ))}
                            </select>
                          )}
                          {canEdit && (q.options?.length ?? 0) > 1 && (
                            <button
                              type="button"
                              className="fm-btn fm-btn-sm fm-btn-danger"
                              aria-label={t("forms.builder.removeOption")}
                              onClick={() => updateQuestion(q.id, { options: (q.options ?? []).filter((x) => x.id !== opt.id) })}
                            >
                              <Trash2 size={12} />
                            </button>
                          )}
                        </div>
                      ))}
                      {canEdit && (
                        <div className="fm-row" style={{ flexWrap: "wrap", gap: 12 }}>
                          <button
                            type="button"
                            className="fm-btn fm-btn-sm"
                            style={{ width: "fit-content" }}
                            onClick={() =>
                              updateQuestion(q.id, {
                                options: [
                                  ...(q.options ?? []),
                                  { id: nextId("opt"), label: t("forms.builder.optionDefault", { num: String((q.options?.length ?? 0) + 1) }) },
                                ],
                              })
                            }
                          >
                            <Plus size={12} /> {t("forms.builder.addOption")}
                          </button>
                          <label className="fm-toggle">
                            <input
                              type="checkbox"
                              checked={Boolean(q.allowOther)}
                              onChange={(e) => updateQuestion(q.id, { allowOther: e.target.checked })}
                            />
                            <span>{t("forms.builder.allowOther")}</span>
                          </label>
                          <label className="fm-toggle">
                            <input
                              type="checkbox"
                              checked={Boolean(q.shuffleOptions)}
                              onChange={(e) => updateQuestion(q.id, { shuffleOptions: e.target.checked })}
                            />
                            <span>{t("forms.builder.shuffleOptions")}</span>
                          </label>
                        </div>
                      )}
                    </div>
                  )}

                  {(q.type === "multiple_choice_grid" || q.type === "checkbox_grid") && (
                    <div className="fm-col" style={{ gap: 8 }}>
                      <div className="fm-row" style={{ alignItems: "flex-start", gap: 16, flexWrap: "wrap" }}>
                        <div className="fm-col" style={{ flex: 1, minWidth: 180, gap: 6 }}>
                          <strong style={{ fontSize: 12 }}>{t("forms.builder.gridRows")}</strong>
                          {(q.gridRows ?? []).map((row, rIdx) => (
                            <div key={row.id} className="fm-row">
                              <input
                                className="fm-input"
                                value={row.label}
                                disabled={!canEdit}
                                onChange={(e) => {
                                  const next = [...(q.gridRows ?? [])];
                                  next[rIdx] = { ...row, label: e.target.value };
                                  updateQuestion(q.id, { gridRows: next });
                                }}
                              />
                              {canEdit && (q.gridRows?.length ?? 0) > 1 && (
                                <button
                                  type="button"
                                  className="fm-btn fm-btn-sm fm-btn-danger"
                                  aria-label={t("forms.builder.removeGridRow")}
                                  onClick={() => updateQuestion(q.id, { gridRows: (q.gridRows ?? []).filter((x) => x.id !== row.id) })}
                                >
                                  <Trash2 size={12} />
                                </button>
                              )}
                            </div>
                          ))}
                          {canEdit && (
                            <button
                              type="button"
                              className="fm-btn fm-btn-sm"
                              style={{ width: "fit-content" }}
                              onClick={() =>
                                updateQuestion(q.id, {
                                  gridRows: [
                                    ...(q.gridRows ?? []),
                                    { id: nextId("row"), label: t("forms.builder.gridRowDefault", { num: String((q.gridRows?.length ?? 0) + 1) }) },
                                  ],
                                })
                              }
                            >
                              <Plus size={12} /> {t("forms.builder.addGridRow")}
                            </button>
                          )}
                        </div>
                        <div className="fm-col" style={{ flex: 1, minWidth: 180, gap: 6 }}>
                          <strong style={{ fontSize: 12 }}>{t("forms.builder.gridColumns")}</strong>
                          {(q.gridColumns ?? []).map((col, cIdx) => (
                            <div key={col.id} className="fm-row">
                              <input
                                className="fm-input"
                                value={col.label}
                                disabled={!canEdit}
                                onChange={(e) => {
                                  const next = [...(q.gridColumns ?? [])];
                                  next[cIdx] = { ...col, label: e.target.value };
                                  updateQuestion(q.id, { gridColumns: next });
                                }}
                              />
                              {canEdit && (q.gridColumns?.length ?? 0) > 1 && (
                                <button
                                  type="button"
                                  className="fm-btn fm-btn-sm fm-btn-danger"
                                  aria-label={t("forms.builder.removeGridCol")}
                                  onClick={() => updateQuestion(q.id, { gridColumns: (q.gridColumns ?? []).filter((x) => x.id !== col.id) })}
                                >
                                  <Trash2 size={12} />
                                </button>
                              )}
                            </div>
                          ))}
                          {canEdit && (
                            <button
                              type="button"
                              className="fm-btn fm-btn-sm"
                              style={{ width: "fit-content" }}
                              onClick={() =>
                                updateQuestion(q.id, {
                                  gridColumns: [
                                    ...(q.gridColumns ?? []),
                                    { id: nextId("col"), label: t("forms.builder.gridColDefault", { num: String((q.gridColumns?.length ?? 0) + 1) }) },
                                  ],
                                })
                              }
                            >
                              <Plus size={12} /> {t("forms.builder.addGridCol")}
                            </button>
                          )}
                        </div>
                      </div>
                      {canEdit && (
                        <label className="fm-toggle">
                          <input
                            type="checkbox"
                            checked={Boolean(q.validation?.requireOnePerRow)}
                            onChange={(e) =>
                              updateQuestion(q.id, {
                                validation: { ...(q.validation ?? {}), requireOnePerRow: e.target.checked },
                              })
                            }
                          />
                          <span>{t("forms.builder.requireOnePerRow")}</span>
                        </label>
                      )}
                    </div>
                  )}

                  {q.type === "linear_scale" && (
                    <div className="fm-row">
                      <div className="fm-field" style={{ maxWidth: 100 }}>
                        <label>{t("forms.builder.scaleMin")}</label>
                        <input
                          type="number"
                          className="fm-input"
                          disabled={!canEdit}
                          value={q.scaleMin ?? 1}
                          onChange={(e) => updateQuestion(q.id, { scaleMin: Number(e.target.value) })}
                        />
                      </div>
                      <div className="fm-field" style={{ maxWidth: 100 }}>
                        <label>{t("forms.builder.scaleMax")}</label>
                        <input
                          type="number"
                          className="fm-input"
                          disabled={!canEdit}
                          value={q.scaleMax ?? 5}
                          onChange={(e) => updateQuestion(q.id, { scaleMax: Number(e.target.value) })}
                        />
                      </div>
                    </div>
                  )}

                  {q.type === "currency" && (
                    <div className="fm-field" style={{ maxWidth: 140 }}>
                      <label>{t("forms.builder.currencyCode")}</label>
                      <input
                        className="fm-input"
                        disabled={!canEdit}
                        value={q.currencyCode ?? "USD"}
                        onChange={(e) => updateQuestion(q.id, { currencyCode: e.target.value.toUpperCase() })}
                      />
                    </div>
                  )}

                  {canEdit && (
                    <details>
                      <summary style={{ cursor: "pointer", fontSize: 12, color: "var(--ow-color-on-surface-variant)" }}>
                        {t("forms.builder.validationHeading")}
                      </summary>
                      <div className="fm-row" style={{ flexWrap: "wrap", gap: 10, marginTop: 8 }}>
                        {(q.type === "short_answer" || q.type === "paragraph") && (
                          <>
                            <div className="fm-field" style={{ maxWidth: 110 }}>
                              <label>{t("forms.builder.valMinLength")}</label>
                              <input
                                type="number"
                                min={0}
                                className="fm-input"
                                value={q.validation?.minLength ?? ""}
                                onChange={(e) =>
                                  updateQuestion(q.id, {
                                    validation: { ...(q.validation ?? {}), minLength: e.target.value === "" ? undefined : Number(e.target.value) },
                                  })
                                }
                              />
                            </div>
                            <div className="fm-field" style={{ maxWidth: 110 }}>
                              <label>{t("forms.builder.valMaxLength")}</label>
                              <input
                                type="number"
                                min={1}
                                className="fm-input"
                                value={q.validation?.maxLength ?? ""}
                                onChange={(e) =>
                                  updateQuestion(q.id, {
                                    validation: { ...(q.validation ?? {}), maxLength: e.target.value === "" ? undefined : Number(e.target.value) },
                                  })
                                }
                              />
                            </div>
                            <div className="fm-field" style={{ maxWidth: 140 }}>
                              <label>{t("forms.builder.valFormat")}</label>
                              <select
                                className="fm-select"
                                value={q.validation?.format ?? ""}
                                onChange={(e) =>
                                  updateQuestion(q.id, {
                                    validation: {
                                      ...(q.validation ?? {}),
                                      format: (e.target.value || undefined) as "email" | "url" | undefined,
                                    },
                                  })
                                }
                              >
                                <option value="">{t("forms.builder.valFormatNone")}</option>
                                <option value="email">{t("forms.qtype.email")}</option>
                                <option value="url">{t("forms.builder.valFormatUrl")}</option>
                              </select>
                            </div>
                            <div className="fm-field" style={{ minWidth: 160 }}>
                              <label>{t("forms.builder.valPattern")}</label>
                              <input
                                className="fm-input"
                                placeholder={t("forms.builder.valPatternPlaceholder")}
                                value={q.validation?.pattern ?? ""}
                                onChange={(e) =>
                                  updateQuestion(q.id, {
                                    validation: { ...(q.validation ?? {}), pattern: e.target.value || undefined },
                                  })
                                }
                              />
                            </div>
                            <div className="fm-field" style={{ minWidth: 180 }}>
                              <label>{t("forms.builder.valPatternMessage")}</label>
                              <input
                                className="fm-input"
                                value={q.validation?.patternMessage ?? ""}
                                onChange={(e) =>
                                  updateQuestion(q.id, {
                                    validation: { ...(q.validation ?? {}), patternMessage: e.target.value || undefined },
                                  })
                                }
                              />
                            </div>
                          </>
                        )}
                        {(q.type === "number" || q.type === "currency") && (
                          <>
                            <div className="fm-field" style={{ maxWidth: 120 }}>
                              <label>{t("forms.builder.valMin")}</label>
                              <input
                                type="number"
                                className="fm-input"
                                value={q.validation?.min ?? ""}
                                onChange={(e) =>
                                  updateQuestion(q.id, {
                                    validation: { ...(q.validation ?? {}), min: e.target.value === "" ? undefined : Number(e.target.value) },
                                  })
                                }
                              />
                            </div>
                            <div className="fm-field" style={{ maxWidth: 120 }}>
                              <label>{t("forms.builder.valMax")}</label>
                              <input
                                type="number"
                                className="fm-input"
                                value={q.validation?.max ?? ""}
                                onChange={(e) =>
                                  updateQuestion(q.id, {
                                    validation: { ...(q.validation ?? {}), max: e.target.value === "" ? undefined : Number(e.target.value) },
                                  })
                                }
                              />
                            </div>
                          </>
                        )}
                        {q.type === "checkboxes" && (
                          <>
                            <div className="fm-field" style={{ maxWidth: 130 }}>
                              <label>{t("forms.builder.valMinSelected")}</label>
                              <input
                                type="number"
                                min={0}
                                className="fm-input"
                                value={q.validation?.minSelected ?? ""}
                                onChange={(e) =>
                                  updateQuestion(q.id, {
                                    validation: { ...(q.validation ?? {}), minSelected: e.target.value === "" ? undefined : Number(e.target.value) },
                                  })
                                }
                              />
                            </div>
                            <div className="fm-field" style={{ maxWidth: 130 }}>
                              <label>{t("forms.builder.valMaxSelected")}</label>
                              <input
                                type="number"
                                min={1}
                                className="fm-input"
                                value={q.validation?.maxSelected ?? ""}
                                onChange={(e) =>
                                  updateQuestion(q.id, {
                                    validation: { ...(q.validation ?? {}), maxSelected: e.target.value === "" ? undefined : Number(e.target.value) },
                                  })
                                }
                              />
                            </div>
                          </>
                        )}
                        {q.type === "line_items" && (
                          <>
                            <div className="fm-field" style={{ maxWidth: 120 }}>
                              <label>{t("forms.builder.valMinRows")}</label>
                              <input
                                type="number"
                                min={0}
                                className="fm-input"
                                value={q.validation?.minRows ?? ""}
                                onChange={(e) =>
                                  updateQuestion(q.id, {
                                    validation: { ...(q.validation ?? {}), minRows: e.target.value === "" ? undefined : Number(e.target.value) },
                                  })
                                }
                              />
                            </div>
                            <div className="fm-field" style={{ maxWidth: 120 }}>
                              <label>{t("forms.builder.valMaxRows")}</label>
                              <input
                                type="number"
                                min={1}
                                className="fm-input"
                                value={q.validation?.maxRows ?? ""}
                                onChange={(e) =>
                                  updateQuestion(q.id, {
                                    validation: { ...(q.validation ?? {}), maxRows: e.target.value === "" ? undefined : Number(e.target.value) },
                                  })
                                }
                              />
                            </div>
                          </>
                        )}
                        {q.type === "file_upload" && (
                          <div className="fm-field" style={{ maxWidth: 130 }}>
                            <label>{t("forms.builder.valMaxFiles")}</label>
                            <input
                              type="number"
                              min={1}
                              className="fm-input"
                              value={q.validation?.maxFiles ?? ""}
                              onChange={(e) =>
                                updateQuestion(q.id, {
                                  validation: { ...(q.validation ?? {}), maxFiles: e.target.value === "" ? undefined : Number(e.target.value) },
                                })
                              }
                            />
                          </div>
                        )}
                      </div>
                    </details>
                  )}

                  {form.quizConfig.enabled && (
                    <div className="fm-col" style={{ background: "var(--ow-color-surface-tonal)", padding: 10, borderRadius: 8, gap: 8 }}>
                      <div className="fm-row" style={{ flexWrap: "wrap", gap: 10 }}>
                        <div className="fm-field" style={{ maxWidth: 110 }}>
                          <label>{t("forms.quiz.pointsLabel")}</label>
                          <input
                            type="number"
                            min={0}
                            className="fm-input"
                            disabled={!canEdit}
                            value={q.quiz?.points ?? 0}
                            onChange={(e) =>
                              updateQuestion(q.id, {
                                quiz: { ...(q.quiz ?? { points: 0 }), points: Number(e.target.value) || 0 },
                              })
                            }
                          />
                        </div>
                        <div className="fm-field" style={{ flex: 1, minWidth: 180 }}>
                          <label>{t("forms.quiz.answerKeyLabel")}</label>
                          <input
                            className="fm-input"
                            disabled={!canEdit}
                            value={Array.isArray(q.quiz?.correctAnswers) ? q.quiz.correctAnswers.join(", ") : typeof q.quiz?.correctAnswers === "number" ? String(q.quiz.correctAnswers) : ""}
                            onChange={(e) =>
                              updateQuestion(q.id, {
                                quiz: {
                                  ...(q.quiz ?? { points: 1 }),
                                  correctAnswers: e.target.value.split(",").map((s) => s.trim()).filter(Boolean),
                                },
                              })
                            }
                          />
                        </div>
                        <label className="fm-toggle" style={{ alignSelf: "flex-end" }}>
                          <input
                            type="checkbox"
                            disabled={!canEdit}
                            checked={Boolean(q.quiz?.manualGrading)}
                            onChange={(e) =>
                              updateQuestion(q.id, {
                                quiz: { ...(q.quiz ?? { points: 0 }), manualGrading: e.target.checked },
                              })
                            }
                          />
                          <span>{t("forms.quiz.manualGrading")}</span>
                        </label>
                      </div>
                      <div className="fm-row" style={{ flexWrap: "wrap", gap: 10 }}>
                        <div className="fm-field" style={{ flex: 1, minWidth: 180 }}>
                          <label>{t("forms.quiz.correctFeedback")}</label>
                          <input
                            className="fm-input"
                            disabled={!canEdit}
                            value={q.quiz?.correctFeedback ?? ""}
                            onChange={(e) =>
                              updateQuestion(q.id, {
                                quiz: { ...(q.quiz ?? { points: 0 }), correctFeedback: e.target.value || undefined },
                              })
                            }
                          />
                        </div>
                        <div className="fm-field" style={{ flex: 1, minWidth: 180 }}>
                          <label>{t("forms.quiz.incorrectFeedback")}</label>
                          <input
                            className="fm-input"
                            disabled={!canEdit}
                            value={q.quiz?.incorrectFeedback ?? ""}
                            onChange={(e) =>
                              updateQuestion(q.id, {
                                quiz: { ...(q.quiz ?? { points: 0 }), incorrectFeedback: e.target.value || undefined },
                              })
                            }
                          />
                        </div>
                      </div>
                    </div>
                  )}

                  {canEdit && (
                    <div className="fm-row" style={{ justifyContent: "space-between", borderBlockStart: "1px solid var(--ow-color-divider-soft)", paddingBlockStart: 10 }}>
                      <label className="fm-toggle">
                        <input
                          type="checkbox"
                          checked={q.required}
                          onChange={(e) => updateQuestion(q.id, { required: e.target.checked })}
                        />
                        <span>{t("forms.builder.requiredToggle")}</span>
                      </label>
                      <div className="fm-row">
                        <button type="button" className="fm-btn fm-btn-sm" aria-label={t("forms.builder.moveUp")} onClick={() => moveQuestion(q.id, -1)}>
                          <ArrowUp size={14} />
                        </button>
                        <button type="button" className="fm-btn fm-btn-sm" aria-label={t("forms.builder.moveDown")} onClick={() => moveQuestion(q.id, 1)}>
                          <ArrowDown size={14} />
                        </button>
                        <button
                          type="button"
                          className="fm-btn fm-btn-sm fm-btn-danger"
                          aria-label={t("forms.builder.deleteQuestion")}
                          onClick={() => removeQuestion(q.id)}
                        >
                          <Trash2 size={14} />
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              );
            })}

            {canEdit && (
              <div className="fm-row">
                <button type="button" className="fm-btn fm-btn-sm" onClick={() => addQuestion(sec.id)}>
                  <Plus size={14} /> {t("forms.builder.addQuestion")}
                </button>
              </div>
            )}
          </div>
        );
      })}

      {canEdit && (
        <div className="fm-row" style={{ justifyContent: "space-between" }}>
          <button type="button" className="fm-btn" onClick={addSection}>
            <Layers size={16} /> {t("forms.builder.addSection")}
          </button>
          <button type="button" className="fm-btn fm-btn-primary" disabled={busy} onClick={() => void handleSave()}>
            <Check size={16} /> {t("forms.action.save")}
          </button>
        </div>
      )}
    </div>
  );
}
