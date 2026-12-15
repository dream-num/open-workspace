import { useEffect, useRef, useState } from "react";
import { AgentEntryMark } from "@open-workspace/client-core/AgentEntryMark";
import { useT } from "@open-workspace/client-core/i18n";
import {
  ArrowDown,
  ArrowUp,
  Check,
  CopyPlus,
  GitBranch,
  GripVertical,
  Heart,
  KeyRound,
  Layers,
  Palette,
  Plus,
  SlidersHorizontal,
  Star,
  ThumbUp,
  Trash2,
  Type,
  X,
} from "@open-workspace/client-core/ui/icons";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import {
  isSafeHttpUrl,
  type FormBranchTarget,
  type FormDefinition,
  type FormLayoutBlock,
  type FormQuestion,
  type FormQuestionType,
  type FormSection,
  type FormTheme,
} from "@open-workspace/forms-contracts";
import { formsApi } from "./api";

export const ACCENT_SWATCHES: [string, string][] = [
  ["#673ab7", "#f0ebf8"],
  ["#1a73e8", "#e8f0fe"],
  ["#00897b", "#e0f2f1"],
  ["#d93025", "#fce8e6"],
  ["#e37400", "#fef7e0"],
  ["#188038", "#e6f4ea"],
  ["#3f51b5", "#e8eaf6"],
  ["#ad1457", "#fce4ec"],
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
  liveTheme: FormTheme;
  onThemeChange: (theme: FormTheme) => void;
  onTitlePreview?: (title: string) => void;
  onDirtyChange?: (dirty: boolean, saving: boolean) => void;
  onToggleThemeDrawer?: () => void;
  onSaved: (form: FormDefinition) => void;
}

export function FormBuilder({
  form,
  canEdit,
  liveTheme,
  onThemeChange,
  onTitlePreview,
  onDirtyChange,
  onToggleThemeDrawer,
  onSaved,
}: FormBuilderProps) {
  const t = useT();
  const [title, setTitle] = useState(form.title);
  const [description, setDescription] = useState(form.description);
  const [sections, setSections] = useState<FormSection[]>(form.sections);
  const [questions, setQuestions] = useState<FormQuestion[]>(form.questions);
  const [activeQId, setActiveQId] = useState<string | null>(form.questions[0]?.id ?? null);
  const [openValidation, setOpenValidation] = useState<Record<string, boolean>>({});
  const [openQuizKey, setOpenQuizKey] = useState<Record<string, boolean>>({});
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [dragOverQId, setDragOverQId] = useState<string | null>(null);
  const [dragOverSecId, setDragOverSecId] = useState<string | null>(null);

  const editSeqRef = useRef(0);
  const saveInFlightRef = useRef(false);
  const lastSavedThemeRef = useRef(JSON.stringify(form.theme));

  const orderedSections = [...sections].sort((a, b) => a.order - b.order);

  useEffect(() => {
    onDirtyChange?.(dirty, busy);
  }, [dirty, busy, onDirtyChange]);

  const markDirty = () => {
    editSeqRef.current += 1;
    setDirty(true);
    setNotice(null);
  };

  // Detect live Theme Drawer edits so auto-save persists theme changes automatically.
  useEffect(() => {
    const serialized = JSON.stringify(liveTheme);
    if (serialized !== lastSavedThemeRef.current && canEdit) {
      editSeqRef.current += 1;
      setDirty(true);
    }
  }, [liveTheme, canEdit]);

  const handleSave = async (silent = false) => {
    if (saveInFlightRef.current) return;
    saveInFlightRef.current = true;
    const seqAtStart = editSeqRef.current;
    setBusy(true);
    setError(null);
    if (!silent) setNotice(null);
    try {
      const normalizedSections = orderedSections.map((s, idx) => ({ ...s, order: idx }));
      // Normalize question order grouped cleanly by section order
      const normalizedQuestions: FormQuestion[] = [];
      let ord = 0;
      for (const sec of normalizedSections) {
        for (const q of questions.filter((item) => item.sectionId === sec.id)) {
          normalizedQuestions.push({ ...q, order: ord++ });
        }
      }
      const updated = await formsApi.update({
        id: form.id,
        expectedVersion: form.version,
        title: title.trim() || form.title,
        description,
        theme: liveTheme,
        sections: normalizedSections,
        questions: normalizedQuestions,
      });
      lastSavedThemeRef.current = JSON.stringify(updated.theme);
      onSaved(updated);
      // Only overwrite local draft state if the user did not type again while the request was in flight.
      if (editSeqRef.current === seqAtStart) {
        setTitle(updated.title);
        setDescription(updated.description);
        onThemeChange(updated.theme);
        setSections(updated.sections);
        setQuestions(updated.questions);
        setDirty(false);
      }
      if (!silent) setNotice(t("forms.builder.savedNotice"));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      saveInFlightRef.current = false;
      setBusy(false);
    }
  };

  // Google Forms-style debounced auto-save whenever edits pause for 1.2s.
  useEffect(() => {
    if (!canEdit || !dirty || busy || draggingId) return;
    const timer = window.setTimeout(() => {
      void handleSave(true);
    }, 1200);
    return () => window.clearTimeout(timer);
  }, [canEdit, dirty, busy, draggingId, title, description, sections, questions, liveTheme, form.version]);

  const dropQuestion = (sourceId: string, targetSectionId: string, targetQuestionId?: string) => {
    if (!sourceId || sourceId === targetQuestionId) return;
    setQuestions((prev) => {
      const dragged = prev.find((q) => q.id === sourceId);
      if (!dragged) return prev;
      const without = prev.filter((q) => q.id !== sourceId);
      const moved: FormQuestion = { ...dragged, sectionId: targetSectionId };
      if (targetQuestionId) {
        const targetIdx = without.findIndex((q) => q.id === targetQuestionId);
        if (targetIdx >= 0) {
          without.splice(targetIdx, 0, moved);
          return without.map((item, i) => ({ ...item, order: i }));
        }
      }
      // Append at the end of targetSectionId
      let insertAt = without.length;
      for (let i = without.length - 1; i >= 0; i--) {
        if (without[i].sectionId === targetSectionId) {
          insertAt = i + 1;
          break;
        }
      }
      without.splice(insertAt, 0, moved);
      return without.map((item, i) => ({ ...item, order: i }));
    });
    setActiveQId(sourceId);
    markDirty();
  };

  const handleAiSuggest = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await formsApi.aiSuggest({ formId: form.id });
      const activeSectionId =
        questions.find((q) => q.id === activeQId)?.sectionId
        ?? orderedSections[orderedSections.length - 1]?.id
        ?? "sec-1";
      const appended = res.questions.map((q, i) => ({
        ...q,
        id: nextId("q"),
        sectionId: activeSectionId,
        order: questions.length + i,
      }));
      setQuestions((prev) => [...prev, ...appended]);
      if (appended[0]) setActiveQId(appended[0].id);
      markDirty();
      setNotice(t("forms.builder.suggestedNotice", { count: String(appended.length) }));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const activeSectionId =
    questions.find((q) => q.id === activeQId)?.sectionId
    ?? orderedSections[orderedSections.length - 1]?.id
    ?? "sec-1";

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
    setActiveQId(newQ.id);
    markDirty();
  };

  const duplicateQuestion = (q: FormQuestion) => {
    const copy: FormQuestion = {
      ...structuredClone(q),
      id: nextId("q"),
      baseFieldId: undefined,
      options: q.options?.map((o) => ({ ...o, id: nextId("opt") })),
      gridRows: q.gridRows?.map((r) => ({ ...r, id: nextId("row") })),
      gridColumns: q.gridColumns?.map((c) => ({ ...c, id: nextId("col") })),
    };
    setQuestions((prev) => {
      const idx = prev.findIndex((item) => item.id === q.id);
      const next = [...prev];
      next.splice(idx >= 0 ? idx + 1 : next.length, 0, copy);
      return next.map((item, i) => ({ ...item, order: i }));
    });
    setActiveQId(copy.id);
    markDirty();
  };

  const addLayoutBlock = (sectionId: string) => {
    setSections((prev) =>
      prev.map((s) => {
        if (s.id !== sectionId) return s;
        const blk: FormLayoutBlock = {
          id: nextId("blk"),
          kind: "description",
          title: "",
          description: "",
          order: (s.layoutBlocks ?? []).length,
        };
        return { ...s, layoutBlocks: [...(s.layoutBlocks ?? []), blk] };
      }),
    );
    markDirty();
  };

  const updateLayoutBlock = (sectionId: string, blockId: string, patch: Partial<FormLayoutBlock>) => {
    setSections((prev) =>
      prev.map((s) =>
        s.id === sectionId
          ? { ...s, layoutBlocks: (s.layoutBlocks ?? []).map((b) => (b.id === blockId ? { ...b, ...patch } : b)) }
          : s,
      ),
    );
    markDirty();
  };

  const removeLayoutBlock = (sectionId: string, blockId: string) => {
    setSections((prev) =>
      prev.map((s) =>
        s.id === sectionId
          ? { ...s, layoutBlocks: (s.layoutBlocks ?? []).filter((b) => b.id !== blockId) }
          : s,
      ),
    );
    markDirty();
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
    markDirty();
  };

  const updateQuestion = (qid: string, patch: Partial<FormQuestion>) => {
    setQuestions((prev) => prev.map((q) => (q.id === qid ? { ...q, ...patch } : q)));
    markDirty();
  };

  const removeQuestion = (qid: string) => {
    setQuestions((prev) => prev.filter((q) => q.id !== qid));
    if (activeQId === qid) setActiveQId(null);
    markDirty();
  };

  /** Moves a question up or down cleanly within its section, or across section boundaries when at the edge! */
  const moveQuestion = (qid: string, dir: -1 | 1) => {
    setQuestions((prev) => {
      const targetQ = prev.find((q) => q.id === qid);
      if (!targetQ) return prev;
      const secIdx = orderedSections.findIndex((s) => s.id === targetQ.sectionId);
      if (secIdx < 0) return prev;

      const secQuestions = prev.filter((q) => q.sectionId === targetQ.sectionId);
      const posInSec = secQuestions.findIndex((q) => q.id === qid);

      // Reorder within the same section
      if (posInSec + dir >= 0 && posInSec + dir < secQuestions.length) {
        const swapWith = secQuestions[posInSec + dir];
        const idxA = prev.findIndex((q) => q.id === targetQ.id);
        const idxB = prev.findIndex((q) => q.id === swapWith.id);
        const copy = [...prev];
        [copy[idxA], copy[idxB]] = [copy[idxB], copy[idxA]];
        return copy.map((q, i) => ({ ...q, order: i }));
      }

      // Cross section boundary into adjacent section
      const nextSec = orderedSections[secIdx + dir];
      if (!nextSec) return prev;
      const without = prev.filter((q) => q.id !== qid);
      const moved = { ...targetQ, sectionId: nextSec.id };
      if (dir === -1) {
        // Append to end of previous section
        let insertAt = without.length;
        for (let i = without.length - 1; i >= 0; i--) {
          if (without[i].sectionId === nextSec.id) {
            insertAt = i + 1;
            break;
          }
        }
        without.splice(insertAt, 0, moved);
      } else {
        // Prepend to start of next section
        const firstInNext = without.findIndex((q) => q.sectionId === nextSec.id);
        without.splice(firstInNext >= 0 ? firstInNext : without.length, 0, moved);
      }
      return without.map((q, i) => ({ ...q, order: i }));
    });
    markDirty();
  };

  const updateSection = (sid: string, patch: Partial<FormSection>) => {
    setSections((prev) => prev.map((s) => (s.id === sid ? { ...s, ...patch } : s)));
    markDirty();
  };

  const removeSection = (sid: string) => {
    if (sections.length <= 1) return;
    const fallback = orderedSections.find((s) => s.id !== sid)!.id;
    setQuestions((prev) => prev.map((q) => (q.sectionId === sid ? { ...q, sectionId: fallback } : q)));
    setSections((prev) => prev.filter((s) => s.id !== sid));
    markDirty();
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
      patch.ratingIcon = "star";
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

  const canMoveUp = (secIdx: number, qIdxInSec: number) => secIdx > 0 || qIdxInSec > 0;
  const canMoveDown = (secIdx: number, qIdxInSec: number, secLen: number) =>
    secIdx < orderedSections.length - 1 || qIdxInSec < secLen - 1;

  return (
    <div className="fm-builder-stage">
      <div className="fm-builder-col">
        {/* Form header card (borderless Google Forms typography) */}
        <div className="fm-card fm-card-header fm-col">
          {liveTheme.headerImageUrl && isSafeHttpUrl(liveTheme.headerImageUrl) && (
            <img className="fm-header-img" src={liveTheme.headerImageUrl} alt="" />
          )}
          <input
            className="fm-clean-title"
            aria-label={t("forms.builder.formTitleLabel")}
            value={title}
            disabled={!canEdit}
            onChange={(e) => {
              setTitle(e.target.value);
              onTitlePreview?.(e.target.value);
              markDirty();
            }}
          />
          <textarea
            className="fm-clean-desc"
            rows={Math.max(1, Math.min(4, description.split("\n").length))}
            aria-label={t("forms.builder.formDescLabel")}
            placeholder={t("forms.builder.formDescPlaceholder")}
            value={description}
            disabled={!canEdit}
            onChange={(e) => {
              setDescription(e.target.value);
              markDirty();
            }}
          />

          {canEdit && (
            <div className="fm-row" style={{ justifyContent: "space-between", paddingBlockStart: 8, borderBlockStart: "1px solid var(--ow-color-divider-soft)" }}>
              <span className="fm-topbar-save-state">
                {busy ? t("forms.builder.savingShort") : dirty ? t("forms.builder.unsavedShort") : t("forms.builder.savedShort")}
              </span>
              <div className="fm-row" style={{ gap: 6 }}>
                {onToggleThemeDrawer && (
                  <button type="button" className="fm-btn fm-btn-sm fm-btn-ghost" onClick={onToggleThemeDrawer}>
                    <Palette size={14} /> {t("forms.builder.themeButton")}
                  </button>
                )}
                <button type="button" className="fm-btn fm-btn-sm fm-btn-ghost" disabled={busy} onClick={() => void handleAiSuggest()}>
                  <AgentEntryMark size={14}/> {t("forms.builder.aiSuggest")}
                </button>
                <button type="button" className="fm-btn fm-btn-sm fm-btn-primary fm-btn-pill" disabled={busy} onClick={() => void handleSave()}>
                  <Check size={14} /> {t("forms.action.save")}
                </button>
              </div>
            </div>
          )}

          {notice && <div className="fm-banner fm-banner-success" role="status">{notice}</div>}
          {error && <div className="fm-banner fm-banner-error" role="alert">{error}</div>}
        </div>

        {/* Sections & questions */}
        {orderedSections.map((sec, sIdx) => {
          const secQuestions = questions.filter((q) => q.sectionId === sec.id);
          return (
            <div key={sec.id} className="fm-col" data-section-id={sec.id}>
              <div
                className={`fm-section-wrap${dragOverSecId === sec.id ? " fm-drop-section" : ""}`}
                onDragOver={(e) => {
                  if (!draggingId) return;
                  e.preventDefault();
                  e.dataTransfer.dropEffect = "move";
                  setDragOverSecId(sec.id);
                }}
                onDragLeave={() => setDragOverSecId((cur) => (cur === sec.id ? null : cur))}
                onDrop={(e) => {
                  if (!draggingId) return;
                  e.preventDefault();
                  const src = e.dataTransfer.getData("text/plain") || draggingId;
                  dropQuestion(src, sec.id);
                  setDraggingId(null);
                  setDragOverQId(null);
                  setDragOverSecId(null);
                }}
              >
                <div className="fm-section-tab">
                  <Layers size={12} />
                  <span>{t("forms.builder.sectionIndex", { current: String(sIdx + 1), total: String(orderedSections.length) })}</span>
                </div>
                <div className="fm-card fm-card-section fm-col">
                  <div className="fm-row-nowrap" style={{ justifyContent: "space-between" }}>
                    <input
                      className="fm-clean-title"
                      style={{ fontSize: 19, paddingBlock: 2 }}
                      aria-label={t("forms.builder.sectionTitleLabel")}
                      value={sec.title}
                      disabled={!canEdit}
                      onChange={(e) => updateSection(sec.id, { title: e.target.value })}
                    />
                    {canEdit && orderedSections.length > 1 && (
                      <button
                        type="button"
                        className="fm-btn fm-btn-icon danger"
                        aria-label={t("forms.builder.deleteSection")}
                        title={t("forms.builder.deleteSection")}
                        onClick={() => removeSection(sec.id)}
                      >
                        <Trash2 size={16} />
                      </button>
                    )}
                  </div>
                  <input
                    className="fm-clean-desc"
                    placeholder={t("forms.builder.sectionDescPlaceholder")}
                    value={sec.description ?? ""}
                    disabled={!canEdit}
                    onChange={(e) => updateSection(sec.id, { description: e.target.value })}
                  />
                  {orderedSections.length > 1 && (
                    <div className="fm-row" style={{ paddingBlockStart: 4 }}>
                      <label style={{ fontSize: 12, color: "var(--ow-color-on-surface-variant)", display: "inline-flex", alignItems: "center", gap: 4 }} htmlFor={`fm-sec-next-${sec.id}`}>
                        <GitBranch size={14} /> {t("forms.builder.afterSection")}
                      </label>
                      <SelectControl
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
                      </SelectControl>
                    </div>
                  )}
                </div>
              </div>

              {/* Section layout blocks (Title & Text) */}
              {(sec.layoutBlocks ?? []).map((blk) => (
                <div key={blk.id} className="fm-card fm-col">
                  <div className="fm-row-nowrap" style={{ justifyContent: "space-between" }}>
                    <input
                      className="fm-clean-title"
                      style={{ fontSize: 17 }}
                      placeholder={t("forms.builder.blockTitlePlaceholder")}
                      value={blk.title ?? ""}
                      disabled={!canEdit}
                      onChange={(e) => updateLayoutBlock(sec.id, blk.id, { title: e.target.value })}
                    />
                    {canEdit && (
                      <button
                        type="button"
                        className="fm-btn fm-btn-icon danger"
                        aria-label={t("forms.builder.deleteBlock")}
                        title={t("forms.builder.deleteBlock")}
                        onClick={() => removeLayoutBlock(sec.id, blk.id)}
                      >
                        <Trash2 size={15} />
                      </button>
                    )}
                  </div>
                  <input
                    className="fm-clean-desc"
                    placeholder={t("forms.builder.blockDescPlaceholder")}
                    value={blk.description ?? ""}
                    disabled={!canEdit}
                    onChange={(e) => updateLayoutBlock(sec.id, blk.id, { description: e.target.value })}
                  />
                </div>
              ))}

              {/* Questions in section */}
              {secQuestions.map((q, qIdx) => {
                const hasOptions = q.type === "multiple_choice" || q.type === "checkboxes" || q.type === "dropdown";
                const canBranch = q.type === "multiple_choice" || q.type === "dropdown";
                const isActive = activeQId === q.id;
                const valOpen = Boolean(openValidation[q.id]);
                const quizOpen = Boolean(openQuizKey[q.id]);
                const qTitleRows = Math.max(1, Math.ceil((q.title.length || 1) / 48));
                const showShortPreview = [
                  "short_answer", "email", "phone", "number", "date", "time", "file_upload", "person", "department",
                ].includes(q.type);

                return (
                  <div
                    key={q.id}
                    className={`fm-card fm-card-question fm-col${isActive ? " active" : ""}${draggingId === q.id ? " fm-dragging" : ""}${dragOverQId === q.id && draggingId !== q.id ? " fm-drop-before" : ""}`}
                    data-builder-question-id={q.id}
                    onClick={() => setActiveQId(q.id)}
                    onDragOver={(e) => {
                      if (!draggingId || draggingId === q.id) return;
                      e.preventDefault();
                      e.dataTransfer.dropEffect = "move";
                      setDragOverQId(q.id);
                      setDragOverSecId(null);
                    }}
                    onDragLeave={() => setDragOverQId((cur) => (cur === q.id ? null : cur))}
                    onDrop={(e) => {
                      if (!draggingId) return;
                      e.preventDefault();
                      e.stopPropagation();
                      const src = e.dataTransfer.getData("text/plain") || draggingId;
                      dropQuestion(src, sec.id, q.id);
                      setDraggingId(null);
                      setDragOverQId(null);
                      setDragOverSecId(null);
                    }}
                  >
                    {canEdit && (
                      <div
                        className="fm-q-drag-handle"
                        draggable
                        title={t("forms.builder.dragToReorder")}
                        aria-label={t("forms.builder.dragToReorder")}
                        onDragStart={(e) => {
                          setDraggingId(q.id);
                          e.dataTransfer.effectAllowed = "move";
                          e.dataTransfer.setData("text/plain", q.id);
                          const card = e.currentTarget.closest(".fm-card-question");
                          if (card instanceof HTMLElement) {
                            e.dataTransfer.setDragImage(card, 40, 20);
                          }
                        }}
                        onDragEnd={() => {
                          setDraggingId(null);
                          setDragOverQId(null);
                          setDragOverSecId(null);
                        }}
                      >
                        <GripVertical size={16} />
                      </div>
                    )}
                    <div className="fm-q-head-row">
                      <textarea
                        className="fm-clean-qtitle"
                        rows={qTitleRows}
                        aria-label={t("forms.builder.questionTitleLabel")}
                        value={q.title}
                        disabled={!canEdit}
                        onChange={(e) => updateQuestion(q.id, { title: e.target.value })}
                      />
                      <SelectControl
                        className="fm-select"
                        style={{ width: 196, flexShrink: 0 }}
                        aria-label={t("forms.builder.questionTypeLabel")}
                        disabled={!canEdit}
                        value={q.type}
                        onChange={(e) => changeType(q, e.target.value as FormQuestionType)}
                      >
                        {QUESTION_TYPES.map((qt) => (
                          <option key={qt} value={qt}>{typeLabel(qt)}</option>
                        ))}
                      </SelectControl>
                    </div>

                    {(isActive || q.description) && (
                      <input
                        className="fm-clean-desc"
                        aria-label={t("forms.builder.questionDescLabel")}
                        placeholder={t("forms.builder.questionDescPlaceholder")}
                        value={q.description ?? ""}
                        disabled={!canEdit}
                        onChange={(e) => updateQuestion(q.id, { description: e.target.value || undefined })}
                      />
                    )}

                    {/* Authentic visual answer previews for non-choice text/value fields */}
                    {showShortPreview && (
                      <div className="fm-preview-line">
                        {typeLabel(q.type)} — {t("forms.builder.shortAnswerPreview")}
                      </div>
                    )}
                    {q.type === "paragraph" && (
                      <div className="fm-preview-line wide">{t("forms.builder.longAnswerPreview")}</div>
                    )}

                    {/* Choice options with authentic ○ / ☐ / 1. markers */}
                    {hasOptions && (
                      <div className="fm-col" style={{ gap: 6 }}>
                        {(q.options ?? []).map((opt, oIdx) => (
                          <div key={opt.id} className="fm-option-row">
                            <span className="fm-opt-marker" aria-hidden>
                              {q.type === "multiple_choice" ? (
                                <span className="fm-opt-radio" />
                              ) : q.type === "checkboxes" ? (
                                <span className="fm-opt-check" />
                              ) : (
                                `${oIdx + 1}.`
                              )}
                            </span>
                            <input
                              className="fm-clean-option"
                              value={opt.label}
                              disabled={!canEdit}
                              onChange={(e) => {
                                const next = [...(q.options ?? [])];
                                next[oIdx] = { ...opt, label: e.target.value };
                                updateQuestion(q.id, { options: next });
                              }}
                            />
                            {canBranch && orderedSections.length > 1 && (
                              <SelectControl
                                className="fm-select fm-branch-select"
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
                              </SelectControl>
                            )}
                            {canEdit && (q.options?.length ?? 0) > 1 && (
                              <button
                                type="button"
                                className="fm-btn fm-btn-icon"
                                aria-label={t("forms.builder.removeOption")}
                                onClick={() => updateQuestion(q.id, { options: (q.options ?? []).filter((x) => x.id !== opt.id) })}
                              >
                                <X size={15} />
                              </button>
                            )}
                          </div>
                        ))}
                        {canEdit && (
                          <div className="fm-row" style={{ gap: 14, paddingBlockStart: 4 }}>
                            <button
                              type="button"
                              className="fm-btn fm-btn-sm fm-btn-ghost"
                              onClick={() =>
                                updateQuestion(q.id, {
                                  options: [
                                    ...(q.options ?? []),
                                    { id: nextId("opt"), label: t("forms.builder.optionDefault", { num: String((q.options?.length ?? 0) + 1) }) },
                                  ],
                                })
                              }
                            >
                              <Plus size={13} /> {t("forms.builder.addOption")}
                            </button>
                            <label className="fm-switch">
                              <input
                                type="checkbox"
                                className="fm-switch-input"
                                checked={Boolean(q.allowOther)}
                                onChange={(e) => updateQuestion(q.id, { allowOther: e.target.checked })}
                              />
                              <span>{t("forms.builder.allowOther")}</span>
                            </label>
                            <label className="fm-switch">
                              <input
                                type="checkbox"
                                className="fm-switch-input"
                                checked={Boolean(q.shuffleOptions)}
                                onChange={(e) => updateQuestion(q.id, { shuffleOptions: e.target.checked })}
                              />
                              <span>{t("forms.builder.shuffleOptions")}</span>
                            </label>
                          </div>
                        )}
                      </div>
                    )}

                    {/* Grids with clean non-wrapping row/column inputs */}
                    {(q.type === "multiple_choice_grid" || q.type === "checkbox_grid") && (
                      <div className="fm-col" style={{ gap: 10 }}>
                        <div className="fm-row" style={{ alignItems: "flex-start", gap: 20 }}>
                          <div className="fm-col" style={{ flex: 1, minWidth: 180, gap: 6 }}>
                            <strong style={{ fontSize: 12, color: "var(--ow-color-on-surface-variant)" }}>{t("forms.builder.gridRows")}</strong>
                            {(q.gridRows ?? []).map((row, rIdx) => (
                              <div key={row.id} className="fm-grid-row-item">
                                <span className="fm-opt-marker">{rIdx + 1}.</span>
                                <input
                                  className="fm-clean-option"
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
                                    className="fm-btn fm-btn-icon"
                                    aria-label={t("forms.builder.removeGridRow")}
                                    onClick={() => updateQuestion(q.id, { gridRows: (q.gridRows ?? []).filter((x) => x.id !== row.id) })}
                                  >
                                    <X size={14} />
                                  </button>
                                )}
                              </div>
                            ))}
                            {canEdit && (
                              <button
                                type="button"
                                className="fm-btn fm-btn-sm fm-btn-ghost"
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
                            <strong style={{ fontSize: 12, color: "var(--ow-color-on-surface-variant)" }}>{t("forms.builder.gridColumns")}</strong>
                            {(q.gridColumns ?? []).map((col, cIdx) => (
                              <div key={col.id} className="fm-grid-row-item">
                                <span className="fm-opt-marker" aria-hidden>
                                  {q.type === "multiple_choice_grid" ? <span className="fm-opt-radio" /> : <span className="fm-opt-check" />}
                                </span>
                                <input
                                  className="fm-clean-option"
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
                                    className="fm-btn fm-btn-icon"
                                    aria-label={t("forms.builder.removeGridCol")}
                                    onClick={() => updateQuestion(q.id, { gridColumns: (q.gridColumns ?? []).filter((x) => x.id !== col.id) })}
                                  >
                                    <X size={14} />
                                  </button>
                                )}
                              </div>
                            ))}
                            {canEdit && (
                              <button
                                type="button"
                                className="fm-btn fm-btn-sm fm-btn-ghost"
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
                          <label className="fm-switch">
                            <input
                              type="checkbox"
                              className="fm-switch-input"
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

                    {/* Linear scale with min/max AND endpoint labels */}
                    {q.type === "linear_scale" && (
                      <div className="fm-col" style={{ gap: 8 }}>
                        <div className="fm-row">
                          <div className="fm-field" style={{ maxWidth: 110 }}>
                            <label>{t("forms.builder.scaleMin")}</label>
                            <input
                              type="number"
                              min={0}
                              max={1}
                              className="fm-input"
                              disabled={!canEdit}
                              value={q.scaleMin ?? 1}
                              onChange={(e) => updateQuestion(q.id, { scaleMin: Number(e.target.value) })}
                            />
                          </div>
                          <div className="fm-field" style={{ maxWidth: 110 }}>
                            <label>{t("forms.builder.scaleMax")}</label>
                            <input
                              type="number"
                              min={2}
                              max={10}
                              className="fm-input"
                              disabled={!canEdit}
                              value={q.scaleMax ?? 5}
                              onChange={(e) => updateQuestion(q.id, { scaleMax: Number(e.target.value) })}
                            />
                          </div>
                          <div className="fm-field" style={{ minWidth: 140 }}>
                            <label>{t("forms.builder.scaleMinLabel")}</label>
                            <input
                              className="fm-input"
                              disabled={!canEdit}
                              value={q.scaleMinLabel ?? ""}
                              onChange={(e) => updateQuestion(q.id, { scaleMinLabel: e.target.value || undefined })}
                            />
                          </div>
                          <div className="fm-field" style={{ minWidth: 140 }}>
                            <label>{t("forms.builder.scaleMaxLabel")}</label>
                            <input
                              className="fm-input"
                              disabled={!canEdit}
                              value={q.scaleMaxLabel ?? ""}
                              onChange={(e) => updateQuestion(q.id, { scaleMaxLabel: e.target.value || undefined })}
                            />
                          </div>
                        </div>
                      </div>
                    )}

                    {/* Rating with levels & icon selector + live star preview */}
                    {q.type === "rating" && (
                      <div className="fm-col" style={{ gap: 8 }}>
                        <div className="fm-row">
                          <div className="fm-field" style={{ maxWidth: 120 }}>
                            <label>{t("forms.builder.ratingMax")}</label>
                            <SelectControl
                              className="fm-select"
                              disabled={!canEdit}
                              value={q.ratingMax ?? 5}
                              onChange={(e) => updateQuestion(q.id, { ratingMax: Number(e.target.value) })}
                            >
                              {[3, 4, 5, 6, 7, 8, 9, 10].map((n) => (
                                <option key={n} value={n}>{n}</option>
                              ))}
                            </SelectControl>
                          </div>
                          <div className="fm-field" style={{ maxWidth: 160 }}>
                            <label>{t("forms.builder.ratingIcon")}</label>
                            <SelectControl
                              className="fm-select"
                              disabled={!canEdit}
                              value={q.ratingIcon ?? "star"}
                              onChange={(e) => updateQuestion(q.id, { ratingIcon: e.target.value as "star" | "heart" | "thumb" })}
                            >
                              <option value="star">{t("forms.builder.ratingIconStar")}</option>
                              <option value="thumb">{t("forms.builder.ratingIconThumb")}</option>
                              <option value="heart">{t("forms.builder.ratingIconHeart")}</option>
                            </SelectControl>
                          </div>
                        </div>
                        <div
                          className="fm-row"
                          style={{
                            gap: 6,
                            color: q.ratingIcon === "heart"
                              ? "#d93025"
                              : q.ratingIcon === "thumb"
                                ? "var(--fm-accent, var(--ow-color-primary))"
                                : "#f59e0b",
                          }}
                        >
                          {Array.from({ length: q.ratingMax ?? 5 }, (_, i) => (
                            q.ratingIcon === "thumb"
                              ? <ThumbUp key={i} size={20} />
                              : q.ratingIcon === "heart"
                                ? <Heart key={i} size={20} />
                                : <Star key={i} size={20} />
                          ))}
                        </div>
                      </div>
                    )}

                    {/* Currency */}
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

                    {/* Line items configuration + preview */}
                    {q.type === "line_items" && (
                      <div className="fm-col" style={{ gap: 8 }}>
                        <div className="fm-row">
                          <div className="fm-field" style={{ maxWidth: 130 }}>
                            <label>{t("forms.builder.lineItemsCurrency")}</label>
                            <input
                              className="fm-input"
                              disabled={!canEdit}
                              value={q.lineItemCurrency ?? "USD"}
                              onChange={(e) => updateQuestion(q.id, { lineItemCurrency: e.target.value.toUpperCase() })}
                            />
                          </div>
                          <span style={{ fontSize: 12, color: "var(--ow-color-on-surface-variant)", alignSelf: "flex-end", paddingBottom: 8 }}>
                            {t("forms.builder.lineItemsColumnsHint")}
                          </span>
                        </div>
                        <table className="fm-line-table">
                          <thead>
                            <tr>
                              {(q.lineItemColumns ?? [
                                { id: "description", label: t("forms.lineItems.description"), type: "text" as const },
                                { id: "quantity", label: t("forms.lineItems.quantity"), type: "number" as const },
                                { id: "unitPrice", label: t("forms.lineItems.unitPrice"), type: "currency" as const },
                              ])
                                .filter((col) => col.id !== (q.lineItemAmountColumn ?? "amount"))
                                .map((col) => (
                                  <th key={col.id}>{col.label}</th>
                                ))}
                              <th>{t("forms.lineItems.amount")}</th>
                            </tr>
                          </thead>
                        </table>
                      </div>
                    )}

                    {/* Validation subpanel (clean pill toggle instead of raw details) */}
                    {canEdit && valOpen && (
                      <div className="fm-subpanel">
                        <div className="fm-row" style={{ gap: 10 }}>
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
                                <SelectControl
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
                                </SelectControl>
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
                      </div>
                    )}

                    {/* Quiz answer key subpanel */}
                    {form.quizConfig.enabled && (quizOpen || isActive) && (
                      <div className="fm-subpanel">
                        <div className="fm-row" style={{ gap: 10 }}>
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
                          <label className="fm-switch" style={{ alignSelf: "flex-end", paddingBottom: 6 }}>
                            <input
                              type="checkbox"
                              className="fm-switch-input"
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
                        <div className="fm-row" style={{ gap: 10 }}>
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

                    {/* Google Forms question footer: left validation/answer key, right actions + MD3 Required switch */}
                    {canEdit && (
                      <div className="fm-q-footer">
                        <div className="fm-row" style={{ gap: 6 }}>
                          {form.quizConfig.enabled && (
                            <button
                              type="button"
                              className="fm-btn fm-btn-sm fm-btn-ghost"
                              style={{ color: "var(--fm-accent, var(--ow-color-primary))" }}
                              onClick={() => setOpenQuizKey((prev) => ({ ...prev, [q.id]: !prev[q.id] }))}
                            >
                              <KeyRound size={14} /> {t("forms.builder.answerKeyToggle")} ({q.quiz?.points ?? 0})
                            </button>
                          )}
                          <button
                            type="button"
                            className="fm-btn fm-btn-sm fm-btn-ghost"
                            onClick={() => setOpenValidation((prev) => ({ ...prev, [q.id]: !prev[q.id] }))}
                          >
                            <SlidersHorizontal size={13} /> {t("forms.builder.validationHeading")}
                          </button>
                        </div>

                        <div className="fm-q-footer-right">
                          <button
                            type="button"
                            className="fm-btn fm-btn-icon"
                            aria-label={t("forms.builder.duplicateQuestion")}
                            title={t("forms.builder.duplicateQuestion")}
                            onClick={() => duplicateQuestion(q)}
                          >
                            <CopyPlus size={16} />
                          </button>
                          <button
                            type="button"
                            className="fm-btn fm-btn-icon"
                            aria-label={t("forms.builder.moveUp")}
                            title={t("forms.builder.moveUp")}
                            disabled={!canMoveUp(sIdx, qIdx)}
                            onClick={() => moveQuestion(q.id, -1)}
                          >
                            <ArrowUp size={16} />
                          </button>
                          <button
                            type="button"
                            className="fm-btn fm-btn-icon"
                            aria-label={t("forms.builder.moveDown")}
                            title={t("forms.builder.moveDown")}
                            disabled={!canMoveDown(sIdx, qIdx, secQuestions.length)}
                            onClick={() => moveQuestion(q.id, 1)}
                          >
                            <ArrowDown size={16} />
                          </button>
                          <button
                            type="button"
                            className="fm-btn fm-btn-icon danger"
                            aria-label={t("forms.builder.deleteQuestion")}
                            title={t("forms.builder.deleteQuestion")}
                            onClick={() => removeQuestion(q.id)}
                          >
                            <Trash2 size={16} />
                          </button>
                          <span className="fm-v-divider" aria-hidden />
                          <label className="fm-switch">
                            <span>{t("forms.builder.requiredToggle")}</span>
                            <input
                              type="checkbox"
                              className="fm-switch-input"
                              checked={q.required}
                              onChange={(e) => updateQuestion(q.id, { required: e.target.checked })}
                            />
                          </label>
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
          <div className="fm-row" style={{ justifyContent: "space-between", paddingBlockStart: 4 }}>
            <button type="button" className="fm-btn" onClick={addSection}>
              <Layers size={15} /> {t("forms.builder.addSection")}
            </button>
            <button type="button" className="fm-btn fm-btn-primary fm-btn-pill" disabled={busy} onClick={() => void handleSave()}>
              <Check size={15} /> {t("forms.action.save")}
            </button>
          </div>
        )}
      </div>

      {/* Authentic Google Forms sticky floating right-side toolbar */}
      {canEdit && (
        <aside className="fm-floating-rail" aria-label={t("forms.builder.addQuestion")}>
          <button
            type="button"
            className="fm-rail-btn"
            aria-label={t("forms.builder.addQuestion")}
            title={t("forms.builder.addQuestion")}
            onClick={() => addQuestion(activeSectionId)}
          >
            <Plus size={20} />
          </button>
          <button
            type="button"
            className="fm-rail-btn"
            aria-label={t("forms.builder.addBlock")}
            title={t("forms.builder.addBlock")}
            onClick={() => addLayoutBlock(activeSectionId)}
          >
            <Type size={18} />
          </button>
          <button
            type="button"
            className="fm-rail-btn"
            aria-label={t("forms.builder.addSection")}
            title={t("forms.builder.addSection")}
            onClick={addSection}
          >
            <Layers size={18} />
          </button>
          <button
            type="button"
            className="fm-rail-btn"
            disabled={busy}
            aria-label={t("forms.builder.aiSuggest")}
            title={t("forms.builder.aiSuggest")}
            onClick={() => void handleAiSuggest()}
          >
            <AgentEntryMark size={18}/>
          </button>
        </aside>
      )}
    </div>
  );
}
