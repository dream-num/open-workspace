import { useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type Ref } from "react";
import { filePartUrl } from "@open-workspace/client-core/storage";
import { formPictureNames } from "@open-workspace/forms-contracts";
import { FormPicture, pictureUrl } from "./FormPicture";
import { Menu } from "@open-workspace/client-core/ui/Menu";
import { ImportQuestions } from "./ImportQuestions";
import { useT } from "@open-workspace/client-core/i18n";
import {
  ArrowDown,
  ArrowUp,
  AlignLeft,
  Building,
  CalendarDays,
  Check,
  CircleChevronDown,
  Clock3,
  Copy,
  DollarSign,
  EllipsisVertical,
  FileUp,
  Grid3x3,
  GitBranch,
  GripVertical,
  Heart,
  KeyRound,
  Layers,
  Hash,
  Image,
  Import,
  ListChecks,
  Mail,
  Minus,
  Phone,
  Plus,
  SlidersHorizontal,
  SquareCheck,
  Star,
  Table,
  ThumbUp,
  Trash2,
  Type,
  Users,
  Video,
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
  ["#5746e3", "#eeedfc"],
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
  "file_upload",
  "linear_scale",
  "rating",
  "multiple_choice_grid",
  "checkbox_grid",
  "date",
  "time",
  "person",
  "department",
  "number",
  "currency",
  "email",
  "phone",
  "line_items",
];

const TYPE_ICONS = {
  short_answer: Minus, paragraph: AlignLeft, multiple_choice: null, checkboxes: SquareCheck,
  dropdown: CircleChevronDown, file_upload: FileUp, linear_scale: SlidersHorizontal, rating: Star,
  multiple_choice_grid: Grid3x3, checkbox_grid: ListChecks, date: CalendarDays, time: Clock3,
  person: Users, department: Building, number: Hash, currency: DollarSign, email: Mail, phone: Phone, line_items: Table,
};

function QuestionTypeIcon({ type }: { type: FormQuestionType }) {
  const Icon = TYPE_ICONS[type];
  return Icon ? <Icon size={24} aria-hidden /> : <span className="fm-radio-symbol" aria-hidden />;
}

export function blankQuestion(sectionId: string, title: string, option: string): FormQuestion {
  return {
    id: nextId("q"), sectionId, title, order: 0, required: false, type: "multiple_choice",
    options: [{ id: nextId("opt"), label: option }],
  };
}

function nextId(prefix: string): string {
  return `${prefix}-${Math.random().toString(36).slice(2, 8)}`;
}

export interface FormBuilderHandle {
  savePendingChanges(): Promise<boolean>;
  save(): void;
  suggest(): void;
}

interface FormBuilderProps {
  ref?: Ref<FormBuilderHandle>;
  form: FormDefinition;
  canEdit: boolean;
  liveTheme: FormTheme;
  onThemeChange: (theme: FormTheme) => void;
  onTitlePreview?: (title: string) => void;
  onDirtyChange?: (dirty: boolean, saving: boolean) => void;
  onSaved: (form: FormDefinition) => void;
}

export function FormBuilder({
  ref,
  form,
  canEdit,
  liveTheme,
  onThemeChange,
  onTitlePreview,
  onDirtyChange,
  onSaved,
}: FormBuilderProps) {
  const t = useT();
  const [title, setTitle] = useState(form.title);
  const [description, setDescription] = useState(form.description);
  const [sections, setSections] = useState<FormSection[]>(form.sections);
  const [questions, setQuestions] = useState<FormQuestion[]>(form.questions);
  const [activeQId, setActiveQId] = useState<string | null>(form.questions[0]?.id ?? null);
  const [picture, setPicture] = useState<{ apply(name: string): void; url?(): void }>();
  // Until autosave completes only the uploader can read a newly inserted part.
  const savedPictures = useMemo(() => formPictureNames(form), [form]);
  const image = (name: string) => savedPictures.has(name) ? pictureUrl(form.id, name) : filePartUrl(form.fileId, name);
  const [importOpen, setImportOpen] = useState(false);
  const [showDescription, setShowDescription] = useState<Record<string, boolean>>({});
  const [openValidation, setOpenValidation] = useState<Record<string, boolean>>({});
  const [openQuizKey, setOpenQuizKey] = useState<Record<string, boolean>>({});
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [dragOverQId, setDragOverQId] = useState<string | null>(null);
  const [dragOverSecId, setDragOverSecId] = useState<string | null>(null);

  const focusBlockRef = useRef<string | null>(null);
  const column = useRef<HTMLDivElement>(null);
  const rail = useRef<HTMLElement>(null);
  const focusQuestionRef = useRef<string | null>(null);
  const editSeqRef = useRef(0);
  const saveInFlightRef = useRef<Promise<boolean> | null>(null);
  const lastSavedThemeRef = useRef(JSON.stringify(form.theme));

  const orderedSections = [...sections].sort((a, b) => a.order - b.order);

  useEffect(() => {
    onDirtyChange?.(dirty, busy);
  }, [dirty, busy, onDirtyChange]);

  // Anchor the rail to the selected card, even when earlier titles wrap or panels expand.
  useLayoutEffect(() => {
    const container = column.current;
    const toolbar = rail.current;
    if (!container || !toolbar) return;
    const position = () => {
      const active = container.querySelector(".fm-card-question.active");
      const offset = active ? active.getBoundingClientRect().top - container.getBoundingClientRect().top : 0;
      toolbar.style.setProperty("--fm-rail-offset", `${offset + 8}px`);
    };
    position();
    const observer = new ResizeObserver(position);
    observer.observe(container);
    return () => observer.disconnect();
  }, [activeQId, questions, sections]);

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), 4000);
    return () => window.clearTimeout(timer);
  }, [notice]);

  const markDirty = () => {
    editSeqRef.current += 1;
    setDirty(true);
    setNotice(null);
    setError(null);
  };

  // Detect live Theme Drawer edits so auto-save persists theme changes automatically.
  useEffect(() => {
    const serialized = JSON.stringify(liveTheme);
    if (serialized !== lastSavedThemeRef.current && canEdit) {
      editSeqRef.current += 1;
      setDirty(true);
      setError(null);
    }
  }, [liveTheme, canEdit]);

  const persist = async (silent: boolean) => {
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
      if (editSeqRef.current !== seqAtStart) return false;
      setTitle(updated.title);
      onTitlePreview?.(updated.title);
      setDescription(updated.description);
      onThemeChange(updated.theme);
      setSections(updated.sections);
      setQuestions(updated.questions);
      setDirty(false);
      if (!silent) setNotice(t("forms.builder.savedNotice"));
      return true;
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const handleSave = (silent = false) => {
    // Navigation and the debounce timer may both request the same revision.
    saveInFlightRef.current ??= persist(silent).finally(() => { saveInFlightRef.current = null; });
    return saveInFlightRef.current;
  };

  useImperativeHandle(ref, () => ({
    save: () => void handleSave(),
    suggest: () => void handleAiSuggest(),
    savePendingChanges: () => dirty ? handleSave(true) : Promise.resolve(!busy),
  }));

  // Google Forms-style debounced auto-save whenever edits pause for 1.2s.
  useEffect(() => {
    if (!canEdit || !dirty || busy || draggingId || error) return;
    const timer = window.setTimeout(() => {
      void handleSave(true);
    }, 1200);
    return () => window.clearTimeout(timer);
  }, [canEdit, dirty, busy, draggingId, error, title, description, sections, questions, liveTheme, form.version]);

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
    const newQ = blankQuestion(sectionId, t("forms.builder.defaultQuestionTitle"), t("forms.builder.optionDefault", { num: "1" }));
    setQuestions((prev) => {
      const index = prev.findIndex((q) => q.id === activeQId && q.sectionId === sectionId);
      const next = [...prev];
      next.splice(index < 0 ? next.length : index + 1, 0, newQ);
      return next.map((q, order) => ({ ...q, order }));
    });
    focusQuestionRef.current = newQ.id;
    setActiveQId(newQ.id);
    markDirty();
  };

  const copyQuestion = (q: FormQuestion): FormQuestion => ({
    ...structuredClone(q),
    id: nextId("q"),
    baseFieldId: undefined,
    options: q.options?.map((o) => ({ ...o, id: nextId("opt") })),
  });

  const duplicateQuestion = (q: FormQuestion) => {
    const copy = copyQuestion(q);
    setQuestions((prev) => {
      const idx = prev.findIndex((item) => item.id === q.id);
      const next = [...prev];
      next.splice(idx >= 0 ? idx + 1 : next.length, 0, copy);
      return next.map((item, i) => ({ ...item, order: i }));
    });
    focusQuestionRef.current = copy.id;
    setActiveQId(copy.id);
    markDirty();
  };

  const importQuestions = (source: FormQuestion[]) => {
    const copies = source.map((q) => {
      const copy = copyQuestion(q);
      copy.sectionId = activeSectionId;
      // Branch targets belong to the source form.
      copy.options = copy.options?.map((option) => ({ ...option, branch: undefined }));
      return copy;
    });
    setQuestions((prev) => [...prev, ...copies].map((q, order) => ({ ...q, order })));
    focusQuestionRef.current = copies[0].id;
    setActiveQId(copies[0].id);
    setImportOpen(false);
    markDirty();
  };

  const addLayoutBlock = (sectionId: string, kind: FormLayoutBlock["kind"] = "description", imagePart?: string) => {
    const blockId = nextId("blk");
    focusBlockRef.current = blockId;
    setSections((prev) =>
      prev.map((s) => {
        if (s.id !== sectionId) return s;
        const blk: FormLayoutBlock = {
          id: blockId,
          imagePart,
          kind,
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
      {picture && <FormPicture fileId={form.fileId} onUrl={picture.url} onSelect={picture.apply} onClose={() => setPicture(undefined)} />}
      {importOpen && <ImportQuestions fileId={form.fileId} formId={form.id} onImport={importQuestions} onClose={() => setImportOpen(false)} />}
      <div ref={column} className="fm-builder-col">
        {/* Form header card (borderless Google Forms typography) */}
        <div className="fm-card fm-card-header fm-col" onFocus={() => setActiveQId(null)}>
          {liveTheme.headerImagePart ? <img className="fm-header-img" src={image(liveTheme.headerImagePart)} alt="" /> : liveTheme.headerImageUrl && isSafeHttpUrl(liveTheme.headerImageUrl) && (
            <img className="fm-header-img" src={liveTheme.headerImageUrl} alt="" />
          )}
          <input
            className="fm-clean-title"
            aria-label={t("forms.builder.formTitleLabel")}
            placeholder={t("forms.builder.formTitleLabel")}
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
        </div>
        {notice && <div className="fm-banner fm-banner-success fm-builder-feedback" role="status">{notice}</div>}
        {error && <div className="fm-banner fm-banner-error fm-builder-feedback" role="alert">{error}</div>}

        {/* Sections & questions */}
        {orderedSections.map((sec, sIdx) => {
          const secQuestions = questions.filter((q) => q.sectionId === sec.id);
          return (
            <div key={sec.id} className="fm-col" data-section-id={sec.id}>
              <div
                hidden={orderedSections.length === 1 && !sec.description && (!sec.title || sec.title === "Section 1" || sec.title === t("forms.builder.defaultSectionTitle", { num: "1" }))}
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
                      placeholder={t("forms.builder.sectionTitleLabel")}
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
                    aria-label={t("forms.builder.sectionDescPlaceholder")}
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
                <div
                  key={blk.id}
                  className="fm-card fm-col"
                  ref={(card) => {
                    if (card && focusBlockRef.current === blk.id) {
                      focusBlockRef.current = null;
                      // Let the picker restore focus to its trigger before moving into the block.
                      requestAnimationFrame(() => {
                        card.querySelector<HTMLInputElement>(blk.kind === "description" || blk.imagePart ? ".fm-clean-title" : ".fm-input")?.focus();
                        if (blk.imagePart) card.scrollIntoView({ block: "center" });
                      });
                    }
                  }}
                >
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
                  {blk.kind === "image" && canEdit && (
                    <button type="button" className="fm-btn fm-btn-sm" onClick={() => setPicture({ apply: imagePart => updateLayoutBlock(sec.id, blk.id, { imagePart, url: undefined }) })}>
                      <Image size={18} />{t(blk.imagePart ? "forms.picture.replace" : "workspace.picture.choose")}
                    </button>
                  )}
                  {blk.imagePart && <img className="fm-content-picture" src={image(blk.imagePart)} alt={blk.alt ?? ""} />}
                  {((blk.kind === "image" && !blk.imagePart) || blk.kind === "video") && (
                    <input
                      className="fm-input"
                      type="url"
                      aria-label={t(blk.kind === "image" ? "forms.builder.imageUrl" : "forms.builder.videoUrl")}
                      placeholder={t(blk.kind === "image" ? "forms.builder.imageUrl" : "forms.builder.videoUrl")}
                      value={blk.url ?? ""}
                      disabled={!canEdit}
                      onChange={(e) => updateLayoutBlock(sec.id, blk.id, { url: e.target.value })}
                    />
                  )}
                  {blk.kind === "image" && blk.url && isSafeHttpUrl(blk.url) && <img className="fm-header-img" src={blk.url} alt={blk.alt ?? ""} />}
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
                const canValidate = ["short_answer", "paragraph", "number", "currency", "checkboxes", "line_items", "file_upload"].includes(q.type);
                const valOpen = isActive && canValidate && Boolean(openValidation[q.id]);
                const quizOpen = isActive && (!canEdit || Boolean(openQuizKey[q.id]));
                const qTitleRows = Math.max(1, Math.ceil((q.title.length || 1) / 48));
                const showShortPreview = [
                  "short_answer", "email", "phone", "number", "date", "time", "file_upload", "person", "department",
                ].includes(q.type);

                return (
                  <div
                    key={q.id}
                    className={`fm-card fm-card-question fm-col${isActive && canEdit ? " active" : ""}${draggingId === q.id ? " fm-dragging" : ""}${dragOverQId === q.id && draggingId !== q.id ? " fm-drop-before" : ""}`}
                    data-builder-question-id={q.id}
                    onFocus={() => setActiveQId(q.id)}
                    onClickCapture={() => setActiveQId(q.id)}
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
                        ref={(input) => {
                          if (input && focusQuestionRef.current === q.id) {
                            focusQuestionRef.current = null;
                            input.focus();
                            input.select();
                          }
                        }}
                        rows={qTitleRows}
                        aria-label={t("forms.builder.questionTitleLabel")}
                        placeholder={t("forms.builder.questionTitleLabel")}
                        value={q.title}
                        disabled={!canEdit}
                        onChange={(e) => updateQuestion(q.id, { title: e.target.value })}
                      />
                      {!isActive && q.required && <span className="fm-q-required" aria-label={t("forms.builder.requiredToggle")}>*</span>}
                      <button type="button" className="fm-btn fm-btn-icon fm-inline-image" disabled={!canEdit} title={t("forms.builder.addImage")} aria-label={t("forms.builder.addImage")} onClick={() => setPicture({ apply: imagePart => updateQuestion(q.id, { imagePart }) })}>
                        <Image />
                      </button>
                      <div className="fm-type-picker">
                        <QuestionTypeIcon type={q.type} />
                        <SelectControl
                          className="fm-select"
                          aria-label={t("forms.builder.questionTypeLabel")}
                          disabled={!canEdit}
                          value={q.type}
                          onChange={(e) => changeType(q, e.target.value as FormQuestionType)}
                        >
                          {QUESTION_TYPES.map((qt) => (
                            <option key={qt} value={qt}>
                              <QuestionTypeIcon type={qt} />
                              {typeLabel(qt)}
                            </option>
                          ))}
                        </SelectControl>
                      </div>
                    </div>

                    {(showDescription[q.id] ?? Boolean(q.description)) && (
                      <input
                        className="fm-clean-desc"
                        aria-label={t("forms.builder.questionDescLabel")}
                        placeholder={t("forms.builder.questionDescPlaceholder")}
                        value={q.description ?? ""}
                        disabled={!canEdit}
                        onChange={(e) => updateQuestion(q.id, { description: e.target.value || undefined })}
                      />
                    )}

                    {q.imagePart && <div className="fm-picture-row">
                      <img className="fm-content-picture" src={image(q.imagePart)} alt="" />
                      {canEdit && <button type="button" className="fm-btn fm-btn-icon" aria-label={t("forms.picture.remove")} title={t("forms.picture.remove")}
                        onClick={() => updateQuestion(q.id, { imagePart: undefined })}><Trash2 size={18} /></button>}
                    </div>}
                    {/* Authentic visual answer previews for non-choice text/value fields */}
                    {showShortPreview && (
                      <div className="fm-preview-line">
                        {q.type === "short_answer" ? t("forms.builder.shortAnswerPreview") : typeLabel(q.type)}
                      </div>
                    )}
                    {q.type === "paragraph" && (
                      <div className="fm-preview-line wide">{t("forms.builder.longAnswerPreview")}</div>
                    )}

                    {/* Choice options with authentic ○ / ☐ / 1. markers */}
                    {hasOptions && (
                      <div className="fm-col fm-options">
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
                              aria-label={t("forms.builder.optionDefault", { num: String(oIdx + 1) })}
                              className="fm-clean-option"
                              value={opt.label}
                              disabled={!canEdit}
                              onChange={(e) => {
                                const next = [...(q.options ?? [])];
                                next[oIdx] = { ...opt, label: e.target.value };
                                updateQuestion(q.id, { options: next });
                              }}
                            />
                            {q.type !== "dropdown" && opt.imagePart && <img className="fm-choice-picture" src={image(opt.imagePart)} alt="" />}
                            {q.type !== "dropdown" && canEdit && (
                              <button type="button" className="fm-btn fm-btn-icon fm-option-image"
                                aria-label={t(opt.imagePart ? "forms.picture.remove" : "forms.picture.option")}
                                title={t(opt.imagePart ? "forms.picture.remove" : "forms.picture.option")}
                                onClick={() => {
                                  const apply = (imagePart?: string) => updateQuestion(q.id, {
                                    options: q.options?.map(o => o.id === opt.id ? { ...o, imagePart } : o),
                                  });
                                  if (opt.imagePart) apply();
                                  else setPicture({ apply });
                                }}>
                                {opt.imagePart ? <Trash2 size={16} /> : <Image size={18} />}
                              </button>
                            )}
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
                          <div className="fm-row fm-add-option">
                            <span className="fm-opt-marker" aria-hidden><span className={q.type === "checkboxes" ? "fm-opt-check" : "fm-opt-radio"} /></span>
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
                              {t("forms.builder.addOption")}
                            </button>
                            <button
                              type="button"
                              className="fm-btn fm-btn-sm fm-btn-ghost"
                              aria-label={t("forms.builder.allowOther")}
                              aria-pressed={Boolean(q.allowOther)}
                              onClick={() => updateQuestion(q.id, { allowOther: !q.allowOther })}
                            >
                              {q.allowOther && <Check size={16} />}
                              {t(q.allowOther ? "forms.builder.allowOther" : "forms.builder.addOther")}
                            </button>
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
                                  aria-label={t("forms.builder.gridRowDefault", { num: String(rIdx + 1) })}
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
                                  aria-label={t("forms.builder.gridColDefault", { num: String(cIdx + 1) })}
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
                              role="switch"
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
                            <label htmlFor={`fm-scaleMin-${q.id}`}>{t("forms.builder.scaleMin")}</label>
                            <input
                              id={`fm-scaleMin-${q.id}`}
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
                            <label htmlFor={`fm-scaleMax-${q.id}`}>{t("forms.builder.scaleMax")}</label>
                            <input
                              id={`fm-scaleMax-${q.id}`}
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
                            <label htmlFor={`fm-scaleMinLabel-${q.id}`}>{t("forms.builder.scaleMinLabel")}</label>
                            <input
                              id={`fm-scaleMinLabel-${q.id}`}
                              className="fm-input"
                              disabled={!canEdit}
                              value={q.scaleMinLabel ?? ""}
                              onChange={(e) => updateQuestion(q.id, { scaleMinLabel: e.target.value || undefined })}
                            />
                          </div>
                          <div className="fm-field" style={{ minWidth: 140 }}>
                            <label htmlFor={`fm-scaleMaxLabel-${q.id}`}>{t("forms.builder.scaleMaxLabel")}</label>
                            <input
                              id={`fm-scaleMaxLabel-${q.id}`}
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
                            <label htmlFor={`fm-ratingMax-${q.id}`}>{t("forms.builder.ratingMax")}</label>
                            <SelectControl
                              id={`fm-ratingMax-${q.id}`}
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
                            <label htmlFor={`fm-ratingIcon-${q.id}`}>{t("forms.builder.ratingIcon")}</label>
                            <SelectControl
                              id={`fm-ratingIcon-${q.id}`}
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
                        <label htmlFor={`fm-currencyCode-${q.id}`}>{t("forms.builder.currencyCode")}</label>
                        <input
                          id={`fm-currencyCode-${q.id}`}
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
                            <label htmlFor={`fm-lineItemsCurrency-${q.id}`}>{t("forms.builder.lineItemsCurrency")}</label>
                            <input
                              id={`fm-lineItemsCurrency-${q.id}`}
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

                    {canEdit && valOpen && (
                      <div className="fm-subpanel">
                        <div className="fm-row" style={{ gap: 10 }}>
                          {(q.type === "short_answer" || q.type === "paragraph") && (
                            <>
                              <div className="fm-field" style={{ maxWidth: 110 }}>
                                <label htmlFor={`fm-valMinLength-${q.id}`}>{t("forms.builder.valMinLength")}</label>
                                <input
                                  id={`fm-valMinLength-${q.id}`}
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
                                <label htmlFor={`fm-valMaxLength-${q.id}`}>{t("forms.builder.valMaxLength")}</label>
                                <input
                                  id={`fm-valMaxLength-${q.id}`}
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
                                <label htmlFor={`fm-valFormat-${q.id}`}>{t("forms.builder.valFormat")}</label>
                                <SelectControl
                                  id={`fm-valFormat-${q.id}`}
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
                                <label htmlFor={`fm-valPattern-${q.id}`}>{t("forms.builder.valPattern")}</label>
                                <input
                                  id={`fm-valPattern-${q.id}`}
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
                                <label htmlFor={`fm-valPatternMessage-${q.id}`}>{t("forms.builder.valPatternMessage")}</label>
                                <input
                                  id={`fm-valPatternMessage-${q.id}`}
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
                                <label htmlFor={`fm-valMin-${q.id}`}>{t("forms.builder.valMin")}</label>
                                <input
                                  id={`fm-valMin-${q.id}`}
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
                                <label htmlFor={`fm-valMax-${q.id}`}>{t("forms.builder.valMax")}</label>
                                <input
                                  id={`fm-valMax-${q.id}`}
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
                                <label htmlFor={`fm-valMinSelected-${q.id}`}>{t("forms.builder.valMinSelected")}</label>
                                <input
                                  id={`fm-valMinSelected-${q.id}`}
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
                                <label htmlFor={`fm-valMaxSelected-${q.id}`}>{t("forms.builder.valMaxSelected")}</label>
                                <input
                                  id={`fm-valMaxSelected-${q.id}`}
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
                                <label htmlFor={`fm-valMinRows-${q.id}`}>{t("forms.builder.valMinRows")}</label>
                                <input
                                  id={`fm-valMinRows-${q.id}`}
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
                                <label htmlFor={`fm-valMaxRows-${q.id}`}>{t("forms.builder.valMaxRows")}</label>
                                <input
                                  id={`fm-valMaxRows-${q.id}`}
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
                              <label htmlFor={`fm-valMaxFiles-${q.id}`}>{t("forms.builder.valMaxFiles")}</label>
                              <input
                                id={`fm-valMaxFiles-${q.id}`}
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
                    {form.quizConfig.enabled && quizOpen && (
                      <div className="fm-subpanel">
                        <div className="fm-row" style={{ gap: 10 }}>
                          <div className="fm-field" style={{ maxWidth: 110 }}>
                            <label htmlFor={`fm-pointsLabel-${q.id}`}>{t("forms.quiz.pointsLabel")}</label>
                            <input
                              id={`fm-pointsLabel-${q.id}`}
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
                            <label htmlFor={`fm-answerKeyLabel-${q.id}`}>{t("forms.quiz.answerKeyLabel")}</label>
                            <input
                              id={`fm-answerKeyLabel-${q.id}`}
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
                            <label htmlFor={`fm-correctFeedback-${q.id}`}>{t("forms.quiz.correctFeedback")}</label>
                            <input
                              id={`fm-correctFeedback-${q.id}`}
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
                            <label htmlFor={`fm-incorrectFeedback-${q.id}`}>{t("forms.quiz.incorrectFeedback")}</label>
                            <input
                              id={`fm-incorrectFeedback-${q.id}`}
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

                    {canEdit && isActive && (
                      <div className="fm-q-footer">
                        <div className="fm-row" style={{ gap: 6 }}>
                          {form.quizConfig.enabled && (
                            <button
                              type="button"
                              className="fm-btn fm-btn-sm fm-btn-ghost"
                              aria-expanded={quizOpen}
                              onClick={() => setOpenQuizKey((prev) => ({ ...prev, [q.id]: !prev[q.id] }))}
                            >
                              <KeyRound size={14} /> {t("forms.builder.answerKeyToggle")} ({q.quiz?.points ?? 0})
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
                            <Copy size={24} />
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
                              role="switch"
                              className="fm-switch-input"
                              checked={q.required}
                              onChange={(e) => updateQuestion(q.id, { required: e.target.checked })}
                            />
                          </label>
                          <Menu
                            className="fm-action-menu"
                            trigger={<EllipsisVertical size={24} />}
                            triggerLabel={t("forms.builder.more")}
                            triggerClassName="fm-btn fm-btn-icon"
                            entries={[
                              {
                                id: "description",
                                label: t("forms.builder.questionDescLabel"),
                                icon: Type,
                                onSelect: () => setShowDescription((prev) => ({
                                  ...prev,
                                  [q.id]: !(prev[q.id] ?? Boolean(q.description)),
                                })),
                              },
                              ...(canValidate ? [{
                                id: "validation",
                                label: t("forms.builder.validationHeading"),
                                icon: SlidersHorizontal,
                                onSelect: () => setOpenValidation((prev) => ({ ...prev, [q.id]: !prev[q.id] })),
                              }] : []),
                              ...(hasOptions ? [{
                                id: "shuffle",
                                label: t("forms.builder.shuffleOptions"),
                                icon: q.shuffleOptions ? Check : undefined,
                                onSelect: () => updateQuestion(q.id, { shuffleOptions: !q.shuffleOptions }),
                              }] : []),
                              { id: "divider", separator: true },
                              {
                                id: "up",
                                label: t("forms.builder.moveUp"),
                                icon: ArrowUp,
                                disabled: !canMoveUp(sIdx, qIdx),
                                onSelect: () => moveQuestion(q.id, -1),
                              },
                              {
                                id: "down",
                                label: t("forms.builder.moveDown"),
                                icon: ArrowDown,
                                disabled: !canMoveDown(sIdx, qIdx, secQuestions.length),
                                onSelect: () => moveQuestion(q.id, 1),
                              },
                            ]}
                          />
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}

              {canEdit && (orderedSections.length > 1 || !secQuestions.length) && (
                <div className="fm-row">
                  <button type="button" className="fm-btn fm-btn-sm" onClick={() => addQuestion(sec.id)}>
                    <Plus size={14} /> {t("forms.builder.addQuestion")}
                  </button>
                </div>
              )}
            </div>
          );
        })}

      </div>

      {canEdit && (
        <aside ref={rail} className="fm-floating-rail" aria-label={t("forms.builder.addQuestion")}>
          <button
            type="button"
            className="fm-rail-btn"
            aria-label={t("forms.builder.addQuestion")}
            title={t("forms.builder.addQuestion")}
            onClick={() => addQuestion(activeSectionId)}
          >
            <Plus size={24} />
          </button>
          <button type="button" className="fm-rail-btn" aria-label={t("forms.builder.import")} title={t("forms.builder.import")} onClick={() => setImportOpen(true)}>
            <Import size={24} />
          </button>
          <button
            type="button"
            className="fm-rail-btn"
            aria-label={t("forms.builder.addBlock")}
            title={t("forms.builder.addBlock")}
            onClick={() => addLayoutBlock(activeSectionId)}
          >
            <Type size={24} />
          </button>
          <button type="button" className="fm-rail-btn" aria-label={t("forms.builder.addImage")} title={t("forms.builder.addImage")} onClick={() => setPicture({
            apply: name => addLayoutBlock(activeSectionId, "image", name),
            url: () => { setPicture(undefined); addLayoutBlock(activeSectionId, "image"); },
          })}>
            <Image size={24} />
          </button>
          <button type="button" className="fm-rail-btn" aria-label={t("forms.builder.addVideo")} title={t("forms.builder.addVideo")} onClick={() => addLayoutBlock(activeSectionId, "video")}>
            <Video size={24} />
          </button>
          <button
            type="button"
            className="fm-rail-btn"
            aria-label={t("forms.builder.addSection")}
            title={t("forms.builder.addSection")}
            onClick={addSection}
          >
            <Layers size={24} />
          </button>
        </aside>
      )}
    </div>
  );
}
