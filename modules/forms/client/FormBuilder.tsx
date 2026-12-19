import { useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type Ref } from "react";
import { useT } from "@open-workspace/client-core/i18n";
import {
  AlignJustify,
  AlignLeft,
  ArrowDown,
  ArrowUp,
  Building,
  CalendarDays,
  Check,
  CircleChevronDown,
  Clock3,
  CloudUpload,
  CopyPlus,
  DollarSign,
  Ellipsis,
  EllipsisVertical,
  GalleryVertical,
  GitBranch,
  Grid3x3,
  Grip,
  GripVertical,
  Hash,
  Heart,
  Image,
  Import,
  KeyRound,
  Layers,
  Mail,
  PenLine,
  Phone,
  Plus,
  Slideshow,
  Sparkles,
  SquareCheck,
  Star,
  Table,
  Target,
  ThumbUp,
  Trash2,
  Type,
  Users,
  X,
} from "@open-workspace/client-core/ui/icons";
import { Popover } from "@open-workspace/client-core/ui/Popover";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import {
  baseFieldTypeForQuestion,
  questionTypesForField,
  type FormBranchTarget,
  type FormDefinition,
  type FormLayoutBlock,
  type FormQuestion,
  type FormQuestionType,
  type FormSection,
  type FormTheme,
} from "@open-workspace/forms-contracts";
import { formsApi } from "./api";
import { OptionSuggestions, QuestionSuggestions } from "./FormAssistant";
import { ImportDialog, MediaDialog, useQuestionTypeLabel } from "./BuilderDialogs";
import { TableFieldsDialog } from "./TableFieldsDialog";
import { showSection } from "./FormTypography";
import { artwork } from "./artwork";
import { FormArtwork, HeaderDialog } from "./FormHeader";
import { TextField } from "./FormText";
import { AttachButton, FileField, ImageButton } from "./FieldMedia";
import { Attachments, FormMedia, Picture, sectionItems } from "./FormMedia";
import { useBuilderDrag } from "./useBuilderDrag";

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

// A move can make a formerly valid destination point back to the question's own section.
function placeQuestion(question: FormQuestion, sectionId: string, removedId?: string): FormQuestion {
  if (question.sectionId === sectionId && !removedId) return question;
  const options = question.options?.map((option) => {
    const branch = option.branch;
    if (branch?.kind === "goto" && (branch.sectionId === sectionId || branch.sectionId === removedId)) {
      return { ...option, branch: undefined };
    }
    return option;
  });
  return { ...question, sectionId, options };
}

const questionIcons = {
  short_answer: AlignLeft,
  paragraph: AlignJustify,
  multiple_choice: Target,
  checkboxes: SquareCheck,
  dropdown: CircleChevronDown,
  file_upload: CloudUpload,
  linear_scale: Ellipsis,
  rating: Star,
  multiple_choice_grid: Grip,
  checkbox_grid: Grid3x3,
  date: CalendarDays,
  time: Clock3,
  person: Users,
  department: Building,
  number: Hash,
  currency: DollarSign,
  email: Mail,
  phone: Phone,
  line_items: Table,
} satisfies Record<FormQuestionType, typeof Star>;

const questionTypes = Object.keys(questionIcons) as FormQuestionType[];
const groupStarts = new Set(["multiple_choice", "file_upload", "linear_scale", "date", "person"]);

function nextId(prefix: string): string {
  return `${prefix}-${Math.random().toString(36).slice(2, 8)}`;
}

interface FormBuilderProps {
  form: FormDefinition;
  canEdit: boolean;
  liveTheme: FormTheme;
  onThemeChange: (theme: FormTheme) => void;
  showHeader: boolean;
  onShowHeader: (show: boolean) => void;
  onTitlePreview?: (title: string) => void;
  onDirtyChange?: (dirty: boolean, saving: boolean) => void;
  onSaved: (form: FormDefinition, current: boolean) => void;
  saveRef: Ref<() => Promise<boolean>>;
}

export function FormBuilder({
  form,
  canEdit,
  liveTheme,
  onThemeChange,
  showHeader,
  onShowHeader,
  onTitlePreview,
  onDirtyChange,
  onSaved,
  saveRef,
}: FormBuilderProps) {
  const t = useT();
  const [title, setTitle] = useState(form.title);
  const [description, setDescription] = useState(form.description);
  const header = liveTheme.header;
  const changeHeader = (patch: FormTheme["header"]) => {
    onThemeChange({ ...liveTheme, header: { ...header, ...patch } });
    markDirty();
  };
  const [sections, setSections] = useState<FormSection[]>(form.sections);
  const [questions, setQuestions] = useState<FormQuestion[]>(form.questions);
  const [activeId, setActive] = useState<string | null>(form.questions[0]?.id ?? null);
  const [dialog, setDialog] = useState<"import" | FormLayoutBlock | null>(null);
  const [fieldSection, setFieldSection] = useState<string>();
  const [assistant, setAssistant] = useState<"write" | "suggest" | "options" | null>(null);
  const setActiveId = (id: string | null) => {
    if (id !== activeId) setAssistant(null);
    setActive(id);
  };
  const [descriptions, setDescriptions] = useState<Record<string, boolean>>({});
  const [branches, setBranches] = useState<Record<string, boolean>>({});
  const [menuId, setMenuId] = useState<string | null>(null);
  const [openValidation, setOpenValidation] = useState<Record<string, boolean>>({});
  const [openQuizKey, setOpenQuizKey] = useState<Record<string, boolean>>({});
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const editSeqRef = useRef(0);
  const saveInFlightRef = useRef<Promise<boolean> | null>(null);
  const lastSavedThemeRef = useRef(JSON.stringify(form.theme));

  const orderedSections = [...sections].sort((a, b) => a.order - b.order);
  const column = useRef<HTMLDivElement>(null);
  const rail = useRef<HTMLElement>(null);

  const itemsBySection = orderedSections.map((section) =>
    sectionItems(questions.filter((q) => q.sectionId === section.id), section.layoutBlocks),
  );

  // Questions have a global order, but layout blocks count every card within their own section.
  const applyItems = (lists: typeof itemsBySection) => {
    const next: FormQuestion[] = [];
    const updated = orderedSections.map((section, sectionIndex) => {
      const layoutBlocks: FormLayoutBlock[] = [];
      lists[sectionIndex].forEach((entry, order) => {
        if ("kind" in entry) layoutBlocks.push({ ...entry, order });
        else next.push({ ...placeQuestion(entry, section.id), order: next.length });
      });
      return { ...section, layoutBlocks };
    });
    setQuestions(next);
    setSections(updated);
    markDirty();
  };

  // Slots are counted before removing the source, including any title and media cards.
  const moveItem = (from: number, index: number, to: number, slot: number) => {
    if (from === to && (slot === index || slot === index + 1)) return;
    const lists = itemsBySection.map((items) => [...items]);
    const [item] = lists[from].splice(index, 1);
    lists[to].splice(from === to && index < slot ? slot - 1 : slot, 0, item);
    applyItems(lists);
    setActiveId(item.id);
  };
  const { dragging, start, preview } = useBuilderDrag(moveItem);

  const activeSection = itemsBySection.findIndex((items) => items.some((item) => item.id === activeId));
  const activeIndex = itemsBySection[activeSection]?.findIndex((item) => item.id === activeId);
  useEffect(() => {
    const tools = rail.current;
    const body = column.current;
    if (!tools || !body) return;
    const align = () => {
      const active = body.querySelector(".fm-card-question.active");
      const y = active ? active.getBoundingClientRect().top - body.getBoundingClientRect().top : 0;
      tools.style.setProperty("--fm-rail-offset", `${Math.max(0, y)}px`);
    };
    align();
    const observer = new ResizeObserver(align);
    observer.observe(body);
    return () => observer.disconnect();
  }, [activeId, canEdit, activeSection, activeIndex]);

  useLayoutEffect(() => {
    onDirtyChange?.(dirty, busy);
  }, [dirty, busy, onDirtyChange]);

  const markDirty = () => {
    editSeqRef.current += 1;
    setDirty(true);
    setError(null);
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

  const saveDraft = async (silent: boolean) => {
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
        title: title.trim() ? title : form.title,
        description,
        theme: title.trim() ? liveTheme : {
          ...liveTheme,
          header: { ...liveTheme.header, titleFormat: form.theme.header?.titleFormat },
        },
        sections: normalizedSections,
        questions: normalizedQuestions,
      });
      lastSavedThemeRef.current = JSON.stringify(updated.theme);
      onSaved(updated, editSeqRef.current === seqAtStart);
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
      return editSeqRef.current === seqAtStart;
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      return false;
    } finally {
      saveInFlightRef.current = null;
      setBusy(false);
    }
  };

  const handleSave = (silent = false) => {
    if (!saveInFlightRef.current) saveInFlightRef.current = saveDraft(silent);
    return saveInFlightRef.current;
  };

  // A tab switch unmounts the editor. Finish pending edits before leaving or publishing.
  useImperativeHandle(saveRef, () => () => dirty || busy ? handleSave(true) : Promise.resolve(true));

  // Google Forms-style debounced auto-save whenever edits pause for 1.2s.
  useEffect(() => {
    if (!canEdit || !dirty || busy || dragging || error) return;
    const timer = window.setTimeout(() => {
      void handleSave(true);
    }, 1200);
    return () => window.clearTimeout(timer);
  }, [canEdit, dirty, busy, dragging, error, title, description, sections, questions, liveTheme, form.version]);

  const suggest = async (goal?: string, questionId?: string) => {
    // The model reads the persisted form. Save only the author's existing edits.
    if ((dirty || busy) && !(await handleSave(true))) throw new Error(t("forms.ai.saveFirst"));
    return formsApi.aiSuggest({ formId: form.id, questionId, goal });
  };

  const activeSectionId = orderedSections[activeSection]?.id
    ?? sections.find((s) => s.id === activeId)?.id
    ?? orderedSections.at(-1)!.id;

  const focusItem = (id: string) => {
    setActiveId(id);
    requestAnimationFrame(() => {
      const card = column.current?.querySelector(`[data-builder-question-id="${id}"], [data-block-id="${id}"], [data-section-id="${id}"]`);
      card?.scrollIntoView({ block: "nearest" });
      const input = card?.querySelector<HTMLElement>(".fm-clean-qtitle, .fm-clean-title");
      input?.focus();
      if (input) window.getSelection()?.selectAllChildren(input);
    });
  };

  const insertItems = (sectionId: string, added: (FormQuestion | FormLayoutBlock)[], after = activeId) => {
    const section = orderedSections.findIndex((s) => s.id === sectionId);
    if (section < 0 || !added.length) return;
    const lists = [...itemsBySection];
    const items = [...lists[section]];
    const index = items.findIndex((item) => item.id === after);
    items.splice(index >= 0 ? index + 1 : items.length, 0, ...added);
    lists[section] = items;
    applyItems(lists);
    setDialog(null);
    focusItem(added[0].id);
  };

  const insertQuestions = (picked: FormQuestion[]) => {
    // A source form's smart table bindings and section destinations are private to that form.
    const copies = picked.map((q) => ({
      ...q,
      id: nextId("q"),
      baseFieldId: undefined,
      linkedField: undefined,
      quiz: form.quizConfig.enabled ? q.quiz : undefined,
      options: q.options?.map(({ id, label, image }) => ({ id, label, image })),
    }));
    insertItems(activeSectionId, copies);
  };

  const suggestButton = useRef<HTMLButtonElement>(null);
  const writeButton = useRef<HTMLButtonElement>(null);
  const closeAssistant = () => {
    setAssistant(null);
    requestAnimationFrame(() => {
      const target = assistant === "options" && activeId
        ? column.current?.querySelector<HTMLElement>(`[data-builder-question-id="${CSS.escape(activeId)}"] .fm-generate-options`)
        : assistant === "suggest" ? suggestButton.current : writeButton.current;
      target?.focus({ preventScroll: true });
    });
  };
  const assistantPanel = canEdit && (assistant === "write" || assistant === "suggest") && (
    <QuestionSuggestions key={assistant} automatic={assistant === "suggest"} suggest={suggest}
      onClose={closeAssistant} onInsert={insertQuestions} />
  );

  const addQuestion = (sectionId: string) => {
    insertItems(sectionId, [{
      id: nextId("q"), sectionId, order: 0, type: "multiple_choice",
      title: t("forms.builder.defaultQuestionTitle"), required: false,
      options: [{ id: nextId("opt"), label: t("forms.builder.optionDefault", { num: "1" }) }],
    }]);
  };

  const duplicateQuestion = (q: FormQuestion) => {
    // Option and grid IDs are scoped to a question and may be referenced by its answer key.
    insertItems(q.sectionId, [{ ...structuredClone(q), id: nextId("q"), baseFieldId: undefined, linkedField: undefined }], q.id);
  };

  const addLayoutBlock = (kind: "description" | "image" | "video") => {
    const block = { id: nextId("blk"), kind, order: 0 };
    if (kind === "description") insertItems(activeSectionId, [block]);
    else setDialog(block);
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

  const removeItem = (sectionId: string, id: string) => {
    const lists = itemsBySection.map((items, index) =>
      orderedSections[index].id === sectionId ? items.filter((item) => item.id !== id) : items,
    );
    applyItems(lists);
    setActiveId(sectionId);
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
    focusItem(newSec.id);
  };

  const updateQuestion = (qid: string, patch: Partial<FormQuestion>, fromSuggestion = false) => {
    if (assistant === "options" && !fromSuggestion) setAssistant(null);
    setQuestions((prev) => prev.map((q) => (q.id === qid ? { ...q, ...patch } : q)));
    markDirty();
  };

  const moveByOne = (section: number, index: number, direction: -1 | 1) => {
    setMenuId(null);
    if (direction < 0 && index === 0) {
      if (section > 0) moveItem(section, index, section - 1, itemsBySection[section - 1].length);
    } else if (direction > 0 && index === itemsBySection[section].length - 1) {
      if (section + 1 < orderedSections.length) moveItem(section, index, section + 1, 0);
    } else {
      moveItem(section, index, section, direction < 0 ? index - 1 : index + 2);
    }
  };

  const updateSection = (sid: string, patch: Partial<FormSection>) => {
    setSections((prev) => prev.map((s) => (s.id === sid ? { ...s, ...patch } : s)));
    markDirty();
  };

  const removeSection = (sid: string) => {
    if (sections.length <= 1) return;
    const fallback = orderedSections.find((s) => s.id !== sid)!.id;
    const removed = sections.find((s) => s.id === sid);
    setQuestions((prev) => prev.map((q) => placeQuestion(q, q.sectionId === sid ? fallback : q.sectionId, sid)));
    setSections((prev) => prev.filter((s) => s.id !== sid).map((s) => {
      const section = { ...s };
      if (s.nextAction.kind === "goto" && s.nextAction.sectionId === sid) section.nextAction = { kind: "continue" };
      if (s.id === fallback && removed?.layoutBlocks?.length) {
        const offset = questions.filter((q) => q.sectionId === fallback).length + (s.layoutBlocks?.length ?? 0);
        section.layoutBlocks = [...(s.layoutBlocks ?? []), ...removed.layoutBlocks.map((b) => ({ ...b, order: b.order + offset }))];
      }
      return section;
    }));
    setActiveId(fallback);
    markDirty();
  };

  const changeType = (q: FormQuestion, nextType: FormQuestionType) => {
    const patch: Partial<FormQuestion> = { type: nextType, validation: undefined };
    if (q.quiz) patch.quiz = { points: q.quiz.points, manualGrading: true };
    if (!["multiple_choice", "checkboxes", "dropdown"].includes(nextType)) {
      patch.options = undefined;
      patch.allowOther = undefined;
      patch.shuffleOptions = undefined;
    } else if (nextType === "checkboxes") {
      patch.options = q.options?.map(({ id, label, image }) => ({ id, label, image }));
    }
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

  const typeLabel = useQuestionTypeLabel();

  const canMoveUp = (secIdx: number, qIdxInSec: number) => secIdx > 0 || qIdxInSec > 0;
  const canMoveDown = (secIdx: number, qIdxInSec: number, secLen: number) =>
    secIdx < orderedSections.length - 1 || qIdxInSec < secLen - 1;

  return (
    <div className={`fm-builder-stage${dragging ? " fm-reordering" : ""}`}>
      <div className="fm-drag-preview" ref={preview} aria-hidden hidden={!dragging}>
        <GripVertical size={20} /><span>{dragging?.label}</span>
      </div>
      <div ref={column} className="fm-builder-col">
        <FormArtwork theme={liveTheme} onEdit={canEdit ? () => onShowHeader(true) : undefined} />
        {/* Form header card (borderless Google Forms typography) */}
        <div className="fm-card fm-card-header fm-col">
          <TextField
            className="fm-clean-title"
            value={title}
            disabled={!canEdit}
            label={t("forms.builder.formTitleLabel")}
            format={header?.titleFormat}
            onChange={(text, format) => {
              setTitle(text);
              onTitlePreview?.(text);
              changeHeader({ titleFormat: format });
            }}
          />
          <TextField
            className="fm-clean-desc"
            placeholder={t("forms.builder.formDescPlaceholder")}
            value={description}
            disabled={!canEdit}
            label={t("forms.builder.formDescLabel")}
            format={header?.descriptionFormat}
            onChange={(text, format) => {
              setDescription(text);
              changeHeader({ descriptionFormat: format });
            }}
          />
          <div className="fm-row">
            <FileField files={header?.attachments} disabled={!canEdit} onChange={(attachments) => changeHeader({ attachments })} />
            {canEdit && !artwork(liveTheme) && (
              <button type="button" className="fm-btn fm-btn-sm fm-btn-ghost" aria-haspopup="dialog" onClick={() => onShowHeader(true)}>
                <Image size={16} />{t("forms.builder.chooseArt")}
              </button>
            )}
          </div>

          {notice && <div className="fm-banner fm-banner-success" role="status">{notice}</div>}
          {error && <div className="fm-banner fm-banner-error" role="alert">{error}</div>}
        </div>

        {/* Sections & questions */}
        {orderedSections.map((sec, sIdx) => {
          const items = itemsBySection[sIdx];
          return (
            <div key={sec.id} className="fm-col" data-section-id={sec.id}>
              <div
                hidden={activeId !== sec.id && !showSection(sec, orderedSections.length)}
                onFocus={() => setActiveId(sec.id)}
                onClick={(e) => { if (!(e.target as Element).closest("button")) setActiveId(sec.id); }}
                className="fm-section-wrap"
              >
                {orderedSections.length > 1 && (
                  <div className="fm-section-tab">
                    <Layers size={14} />
                    <span>{t("forms.builder.sectionIndex", { current: String(sIdx + 1), total: String(orderedSections.length) })}</span>
                  </div>
                )}
                <div className="fm-card fm-card-section fm-col">
                  <div className="fm-row-nowrap" style={{ justifyContent: "space-between" }}>
                    <TextField
                      className="fm-clean-title"
                      value={sec.title}
                      disabled={!canEdit}
                      label={t("forms.builder.sectionTitleLabel")}
                      format={sec.titleFormat}
                      onChange={(text, format) => updateSection(sec.id, { title: text, titleFormat: format })}
                    />
                    {canEdit && orderedSections.length > 1 && (
                      <button
                        type="button"
                        className="fm-btn fm-btn-icon danger"
                        aria-label={t("forms.builder.deleteSection")}
                        title={t("forms.builder.deleteSection")}
                        onClick={() => removeSection(sec.id)}
                      >
                        <Trash2 size={20} />
                      </button>
                    )}
                  </div>
                  <TextField
                    className="fm-clean-desc"
                    placeholder={t("forms.builder.sectionDescPlaceholder")}
                    value={sec.description ?? ""}
                    disabled={!canEdit}
                    label={t("forms.builder.sectionDescPlaceholder")}
                    format={sec.descriptionFormat}
                    onChange={(text, format) => updateSection(sec.id, { description: text, descriptionFormat: format })}
                  />
                  <FileField files={sec.attachments} disabled={!canEdit}
                    onChange={(attachments) => updateSection(sec.id, { attachments })} />
                  {orderedSections.length > 1 && (
                    <div className="fm-row" style={{ paddingBlockStart: 4 }}>
                      <label style={{ fontSize: 12, color: "var(--ow-color-on-surface-variant)", display: "inline-flex", alignItems: "center", gap: 4 }} htmlFor={`fm-sec-next-${sec.id}`}>
                        <GitBranch size={16} /> {t("forms.builder.afterSection")}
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

              {items.map((item, index) => {
                const dragLabel = "kind" in item ? t("forms.builder.dragBlock") : t("forms.builder.dragToReorder");
                const handle = canEdit && (
                  <div className="fm-q-drag-handle" title={dragLabel} aria-label={dragLabel}
                    onPointerDown={(e) => start(e, sIdx, index, item.id, item.title || dragLabel)}>
                    <GripVertical size={20} />
                  </div>
                );
                const isActive = activeId === item.id;
                const cardClass = `fm-card fm-card-question fm-col${isActive ? " active" : ""}${dragging?.id === item.id ? " fm-dragging" : ""}`;
                if ("kind" in item) {
                  const blk = item;
                  return (
                    <div key={blk.id} className={cardClass}
                      data-block-id={blk.id} onFocus={() => setActiveId(blk.id)} onClick={(e) => { if (!(e.target as Element).closest("button")) setActiveId(blk.id); }}>
                      {handle}
                      <div className="fm-row-nowrap" style={{ justifyContent: "space-between" }}>
                        <TextField
                          className="fm-clean-title"
                          placeholder={t("forms.builder.blockTitlePlaceholder")}
                          value={blk.title ?? ""}
                          disabled={!canEdit}
                          label={t("forms.builder.blockTitlePlaceholder")}
                          format={blk.titleFormat}
                          onChange={(text, format) => updateLayoutBlock(sec.id, blk.id, { title: text, titleFormat: format })}
                        />
                        {canEdit && (blk.kind === "image" || blk.kind === "video") && (
                          <button type="button" className="fm-btn fm-btn-icon" aria-label={t("forms.builder.editMedia")} onClick={() => setDialog(blk)}>
                            <PenLine size={20} />
                          </button>
                        )}
                        {canEdit && (
                          <button
                            type="button"
                            className="fm-btn fm-btn-icon danger"
                            aria-label={t("forms.builder.deleteBlock")}
                            title={t("forms.builder.deleteBlock")}
                            onClick={() => removeItem(sec.id, blk.id)}
                          >
                            <Trash2 size={20} />
                          </button>
                        )}
                      </div>
                      <TextField
                        className="fm-clean-desc"
                        placeholder={t("forms.builder.blockDescPlaceholder")}
                        value={blk.description ?? ""}
                        disabled={!canEdit}
                        label={t("forms.builder.blockDescPlaceholder")}
                        format={blk.descriptionFormat}
                        onChange={(text, format) => updateLayoutBlock(sec.id, blk.id, { description: text, descriptionFormat: format })}
                      />
                      <FileField files={blk.attachments} disabled={!canEdit}
                        onChange={(attachments) => updateLayoutBlock(sec.id, blk.id, { attachments })} />
                      <FormMedia block={blk} />
                    </div>
                  );
                }
                const q = item;
                const hasOptions = q.type === "multiple_choice" || q.type === "checkboxes" || q.type === "dropdown";
                const canBranch = q.type === "multiple_choice" || q.type === "dropdown";
                const types = q.linkedField
                  ? questionTypesForField({ type: baseFieldTypeForQuestion(q.type), options: q.options?.map((o) => o.label) })
                  : questionTypes;
                const canValidate = ["short_answer", "paragraph", "number", "currency", "checkboxes", "line_items", "file_upload"].includes(q.type);
                const valOpen = canValidate && (openValidation[q.id] ?? Boolean(q.validation));
                const showDescription = descriptions[q.id] ?? Boolean(q.description);
                const showBranches = branches[q.id] ?? Boolean(q.options?.some((option) => option.branch));
                const quizOpen = Boolean(openQuizKey[q.id]);
                const showShortPreview = [
                  "short_answer", "email", "phone", "number", "date", "time", "file_upload", "person", "department",
                ].includes(q.type);

                return (
                  <div
                    key={q.id}
                    className={cardClass}
                    data-builder-question-id={q.id}
                    onFocus={(e) => {
                      if (!e.target.closest("button")) setActiveId(q.id);
                    }}
                    onClickCapture={() => setActiveId(q.id)}
                  >
                    {handle}
                    <div className="fm-q-head-row">
                      <div className="fm-prompt">
                        <TextField
                          className="fm-clean-qtitle"
                          value={q.title}
                          disabled={!canEdit}
                          label={t("forms.builder.questionTitleLabel")}
                          format={q.titleFormat}
                          onChange={(text, format) => updateQuestion(q.id, { title: text, titleFormat: format })}
                        />
                        {canEdit && <ImageButton image={q.image} onChange={(image) => updateQuestion(q.id, { image })} />}
                      </div>
                      <SelectControl
                        className="fm-select fm-question-type"
                        aria-label={t("forms.builder.questionTypeLabel")}
                        disabled={!canEdit || types.length === 1}
                        value={q.type}
                        onChange={(e) => changeType(q, e.target.value as FormQuestionType)}
                      >
                        {types.map((qt) => {
                          const Icon = questionIcons[qt];
                          return (
                            <option key={qt} value={qt} className={groupStarts.has(qt) ? "fm-type-group" : undefined}>
                              <Icon size={20} aria-hidden />{typeLabel(qt)}
                            </option>
                          );
                        })}
                      </SelectControl>
                    </div>

                    {q.linkedField && <small className="fm-fields-note">{t("forms.fields.linked")}</small>}
                    {showDescription && (
                      <TextField
                        className="fm-clean-desc"
                        placeholder={t("forms.builder.questionDescPlaceholder")}
                        value={q.description ?? ""}
                        disabled={!canEdit}
                        label={t("forms.builder.questionDescLabel")}
                        format={q.descriptionFormat}
                        onChange={(text, format) => updateQuestion(q.id, { description: text, descriptionFormat: format })}
                      />
                    )}

                    {q.image && <Picture image={q.image} />}
                    <Attachments files={q.attachments} onRemove={!canEdit ? undefined : (id) =>
                      updateQuestion(q.id, { attachments: q.attachments?.filter((file) => file.id !== id) })} />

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
                              readOnly={q.linkedField}
                              disabled={!canEdit}
                              onChange={(e) => {
                                const next = [...(q.options ?? [])];
                                next[oIdx] = { ...opt, label: e.target.value };
                                updateQuestion(q.id, { options: next });
                              }}
                            />
                            {q.type !== "dropdown" && opt.image && <Picture image={opt.image} />}
                            {q.type !== "dropdown" && canEdit && (
                              <ImageButton image={opt.image} onChange={(image) => {
                                const options = [...(q.options ?? [])];
                                options[oIdx] = { ...opt, image };
                                updateQuestion(q.id, { options });
                              }} />
                            )}
                            {canBranch && showBranches && orderedSections.length > 1 && (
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
                            {canEdit && !q.linkedField && (q.options?.length ?? 0) > 1 && (
                              <button
                                type="button"
                                className="fm-btn fm-btn-icon"
                                aria-label={t("forms.builder.removeOption")}
                                onClick={() => updateQuestion(q.id, { options: (q.options ?? []).filter((x) => x.id !== opt.id) })}
                              >
                                <X size={20} />
                              </button>
                            )}
                          </div>
                        ))}
                        {q.allowOther && (
                          <div className="fm-option-row">
                            <span className="fm-opt-marker" aria-hidden>
                              {q.type === "dropdown" ? `${(q.options?.length ?? 0) + 1}.` : (
                                <span className={q.type === "checkboxes" ? "fm-opt-check" : "fm-opt-radio"} />
                              )}
                            </span>
                            <span className="fm-other-answer">{t("forms.runner.otherOption")}</span>
                            {canEdit && (
                              <button type="button" className="fm-btn fm-btn-icon" aria-label={t("forms.builder.removeOther")}
                                onClick={() => updateQuestion(q.id, { allowOther: false })}>
                                <X size={20} />
                              </button>
                            )}
                          </div>
                        )}
                        {canEdit && !q.linkedField && (
                          <div className="fm-row fm-option-tools">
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
                              <Plus size={16} /> {t("forms.builder.addOption")}
                            </button>
                            {!q.allowOther && (
                              <button type="button" className="fm-btn fm-btn-sm fm-btn-ghost fm-add-other"
                                onClick={() => updateQuestion(q.id, { allowOther: true })}>
                                {t("forms.builder.addOther")}
                              </button>
                            )}
                            {!(isActive && assistant === "options") && (
                              <button type="button" className="fm-btn fm-btn-sm fm-btn-ghost fm-generate-options"
                                onClick={() => setAssistant("options")}>
                                <Sparkles size={16} /> {t("forms.builder.aiOptions")}
                              </button>
                            )}
                          </div>
                        )}
                        {canEdit && !q.linkedField && isActive && assistant === "options" && (
                          <OptionSuggestions questionId={q.id} suggest={suggest} onClose={closeAssistant}
                            onAdd={(labels) => {
                              const added = labels.map((label) => ({ id: nextId("opt"), label }));
                              updateQuestion(q.id, { options: [...(q.options ?? []), ...added] }, true);
                            }} />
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
                                    <X size={20} />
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
                                <Plus size={16} /> {t("forms.builder.addGridRow")}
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
                                    <X size={20} />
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
                                <Plus size={16} /> {t("forms.builder.addGridCol")}
                              </button>
                            )}
                          </div>
                        </div>
                        {canEdit && (
                          <label className="fm-switch">
                            <input
                              type="checkbox"
                              role="switch"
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
                                  aria-label={t("forms.builder.valFormat")}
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
                              role="switch"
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
                          <AttachButton files={q.attachments} onChange={(attachments) => updateQuestion(q.id, { attachments })} />
                          {form.quizConfig.enabled && (
                            <button
                              type="button"
                              className="fm-btn fm-btn-sm fm-btn-ghost"
                              onClick={() => setOpenQuizKey((prev) => ({ ...prev, [q.id]: !prev[q.id] }))}
                            >
                              <KeyRound size={16} /> {t("forms.builder.answerKeyToggle")} ({q.quiz?.points ?? 0})
                            </button>
                          )}
                        </div>

                        <div className="fm-q-footer-right">
                          <button
                            type="button"
                            className="fm-btn fm-btn-icon"
                            aria-label={t("forms.builder.duplicateQuestion")}
                            title={t("forms.builder.duplicateQuestion")}
                            onClick={() => duplicateQuestion(q)}
                          >
                            <CopyPlus size={20} />
                          </button>
                          <button
                            type="button"
                            className="fm-btn fm-btn-icon danger"
                            aria-label={t("forms.builder.deleteQuestion")}
                            title={t("forms.builder.deleteQuestion")}
                            onClick={() => removeItem(sec.id, q.id)}
                          >
                            <Trash2 size={20} />
                          </button>
                          <span className="fm-v-divider" aria-hidden />
                          <label className="fm-switch">
                            <span>{t("forms.builder.requiredToggle")}</span>
                            <input
                              type="checkbox"
                              role="switch"
                              checked={q.required}
                              onChange={(e) => updateQuestion(q.id, { required: e.target.checked })}
                            />
                          </label>
                          <Popover trigger={<EllipsisVertical size={20} />} triggerLabel={t("forms.builder.more")}
                            open={menuId === q.id} onOpenChange={(open) => setMenuId(open ? q.id : null)}
                            triggerClassName="fm-btn fm-btn-icon" className="fm-question-menu">
                            <label className="fm-switch">
                              <span>{t("forms.builder.showDescription")}</span>
                              <input type="checkbox" role="switch" checked={showDescription}
                                onChange={() => setDescriptions((prev) => ({ ...prev, [q.id]: !showDescription }))} />
                            </label>
                            {canBranch && orderedSections.length > 1 && (
                              <label className="fm-switch">
                                <span>{t("forms.builder.showBranches")}</span>
                                <input type="checkbox" role="switch" checked={showBranches}
                                  onChange={() => setBranches((prev) => ({ ...prev, [q.id]: !showBranches }))} />
                              </label>
                            )}
                            {canValidate && (
                              <label className="fm-switch">
                                <span>{t("forms.builder.validationHeading")}</span>
                                <input type="checkbox" role="switch" checked={valOpen}
                                  onChange={() => setOpenValidation((prev) => ({ ...prev, [q.id]: !valOpen }))} />
                              </label>
                            )}
                            {hasOptions && (
                              <label className="fm-switch fm-shuffle">
                                <span>{t("forms.builder.shuffleOptions")}</span>
                                <input type="checkbox" role="switch" checked={Boolean(q.shuffleOptions)}
                                  onChange={(e) => updateQuestion(q.id, { shuffleOptions: e.target.checked })} />
                              </label>
                            )}
                            {(items.length > 1 || orderedSections.length > 1) && (
                              <>
                                <button type="button" className="fm-move-question" disabled={!canMoveUp(sIdx, index)}
                                  onClick={() => moveByOne(sIdx, index, -1)}>
                                  <ArrowUp size={20} /> {t("forms.builder.moveUp")}
                                </button>
                                <button type="button" className="fm-move-question" disabled={!canMoveDown(sIdx, index, items.length)}
                                  onClick={() => moveByOne(sIdx, index, 1)}>
                                  <ArrowDown size={20} /> {t("forms.builder.moveDown")}
                                </button>
                              </>
                            )}
                          </Popover>
                        </div>
                      </div>
                    )}
                  </div>
                );
              }).flatMap((card, index) => (
                assistantPanel && activeSection === sIdx && activeIndex === index ? [card, assistantPanel] : card
              ))}
              {activeSection < 0 && activeSectionId === sec.id && assistantPanel}

              {canEdit && (
                <div className="fm-row fm-section-add">
                  <button type="button" className="fm-btn fm-btn-sm" onClick={() => addQuestion(sec.id)}>
                    <Plus size={16} /> {t("forms.builder.addQuestion")}
                  </button>
                  <button type="button" className="fm-btn fm-btn-sm" onClick={() => setFieldSection(sec.id)}>
                    <Table size={16} /> {t("forms.fields.add")}
                  </button>
                </div>
              )}
            </div>
          );
        })}

        {canEdit && (
          <div className="fm-row" style={{ justifyContent: "space-between", paddingBlockStart: 4 }}>
            <button type="button" className="fm-btn" onClick={addSection}>
              <Layers size={16} /> {t("forms.builder.addSection")}
            </button>
            {questions.length >= 2 && title.trim() && !assistant && (
              <button ref={suggestButton} type="button" className="fm-btn fm-btn-pill" onClick={() => {
                setActive(orderedSections.at(-1)!.id);
                setAssistant("suggest");
              }}>
                <Sparkles size={16} /> {t("forms.builder.aiSuggest")}
              </button>
            )}
            <button type="button" className="fm-btn fm-btn-primary fm-btn-pill" disabled={busy} onClick={() => void handleSave()}>
              <Check size={16} /> {t("forms.action.save")}
            </button>
          </div>
        )}
      </div>

      {canEdit && (
        <aside ref={rail} className="fm-floating-rail" aria-label={t("forms.builder.tools")}>
          <button ref={writeButton} type="button" className="fm-rail-btn fm-rail-ai" aria-expanded={!!assistantPanel}
            aria-label={t("forms.builder.aiWrite")} title={t("forms.builder.aiWrite")} onClick={() => setAssistant(assistantPanel ? null : "write")}>
            <PenLine size={24} /><Sparkles size={14} />
          </button>
          <div className="fm-rail-tools">
            <button type="button" className="fm-rail-btn" aria-label={t("forms.builder.addQuestion")}
              title={t("forms.builder.addQuestion")} onClick={() => addQuestion(activeSectionId)}>
              <Plus size={24} />
            </button>
            <button type="button" className="fm-rail-btn" aria-label={t("forms.builder.import")}
              title={t("forms.builder.import")} onClick={() => setDialog("import")}>
              <Import size={24} />
            </button>
            <button type="button" className="fm-rail-btn" aria-label={t("forms.builder.addBlock")}
              title={t("forms.builder.addBlock")} onClick={() => addLayoutBlock("description")}>
              <Type size={24} />
            </button>
            <button type="button" className="fm-rail-btn" aria-label={t("forms.builder.addImage")}
              title={t("forms.builder.addImage")} onClick={() => addLayoutBlock("image")}>
              <Image size={24} />
            </button>
            <button type="button" className="fm-rail-btn" aria-label={t("forms.builder.addVideo")}
              title={t("forms.builder.addVideo")} onClick={() => addLayoutBlock("video")}>
              <Slideshow size={24} />
            </button>
            <button type="button" className="fm-rail-btn" aria-label={t("forms.builder.addSection")}
              title={t("forms.builder.addSection")} onClick={addSection}>
              <GalleryVertical size={24} />
            </button>
          </div>
        </aside>
      )}
      {showHeader && canEdit && (
        <HeaderDialog form={{ title: title.trim() || form.title, sections, questions, theme: liveTheme }}
          onClose={() => onShowHeader(false)} onChange={next => { onThemeChange(next); onShowHeader(false); }} />
      )}
      {dialog === "import" && (
        <ImportDialog formId={form.id} onInsert={insertQuestions} onClose={() => setDialog(null)}
          onFields={() => { setDialog(null); setFieldSection(activeSectionId); }} />
      )}
      {fieldSection && (
        <TableFieldsDialog baseFileId={form.baseFileId} tableId={form.tableId}
          existing={{ questions, sectionId: fieldSection, insert: (items) => {
            setFieldSection(undefined);
            insertItems(fieldSection, items);
          } }}
          onClose={() => setFieldSection(undefined)} />
      )}
      {dialog && typeof dialog !== "string" && (
        <MediaDialog block={dialog} onClose={() => setDialog(null)} onSave={(block) => {
          const section = sections.find((s) => s.layoutBlocks?.some((b) => b.id === block.id));
          if (section) {
            updateLayoutBlock(section.id, block.id, block);
            setDialog(null);
          } else {
            insertItems(activeSectionId, [block]);
          }
        }} />
      )}
    </div>
  );
}
