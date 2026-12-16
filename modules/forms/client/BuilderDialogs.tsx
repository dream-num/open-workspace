import { useEffect, useRef, useState } from "react";
import { useT } from "@open-workspace/client-core/i18n";
import { Dialog } from "@open-workspace/client-core/ui/Dialog";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { isSafeHttpUrl, type FormLayoutBlock, type FormQuestion, type FormQuestionType } from "@open-workspace/forms-contracts";
import { formsApi, type FormListItem } from "./api";
import { FormMedia } from "./FormMedia";

export function useQuestionTypeLabel() {
  const t = useT();
  return (qt: FormQuestionType): string => {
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
}

export function QuestionPreview({ question: q, type }: { question: FormQuestion; type: string }) {
  const t = useT();
  const answers = q.quiz?.correctAnswers;
  return (
    <span className="fm-question-preview">
      <strong>{q.title}</strong>
      {q.description && <small>{q.description}</small>}
      <small>{[type, q.required && t("forms.builder.requiredToggle"),
        q.quiz && t("forms.quiz.pointsBadge", { points: String(q.quiz.points) })].filter(Boolean).join(" · ")}</small>
      {q.options?.map((option, index) => (
        <span className="fm-preview-option" key={option.id}>
          {q.type === "dropdown" ? `${index + 1}.` : <span className={q.type === "checkboxes" ? "fm-opt-check" : "fm-opt-radio"} aria-hidden />}
          {option.label}
        </span>
      ))}
      {q.gridRows && <small>{q.gridRows.map((row) => row.label).join(" · ")} / {q.gridColumns?.map((col) => col.label).join(" · ")}</small>}
      {q.ratingMax && <small>{t("forms.builder.ratingMax")} {q.ratingMax}</small>}
      {q.scaleMax && <small>{q.scaleMin} – {q.scaleMax}</small>}
      {q.quiz?.manualGrading && <small>{t("forms.quiz.manualGrading")}</small>}
      {(Array.isArray(answers) || typeof answers === "number") && (
        <small>{t("forms.builder.answerKeyToggle")} · {Array.isArray(answers) ? answers.join(" · ") : answers}</small>
      )}
    </span>
  );
}

export function ImportDialog({ formId, onInsert, onClose }: {
  formId: string;
  onInsert: (questions: FormQuestion[]) => void;
  onClose: () => void;
}) {
  const typeLabel = useQuestionTypeLabel();
  const t = useT();
  const [forms, setForms] = useState<FormListItem[]>([]);
  const [source, setSource] = useState("");
  const [items, setItems] = useState<FormQuestion[]>([]);
  const [selected, setSelected] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  useEffect(() => {
    let active = true;
    void formsApi.list().then(({ forms }) => {
      if (active) setForms(forms.filter((f) => f.id !== formId && f.role !== "respondent"));
    }).catch((err) => {
      if (active) setError(err.message);
    }).finally(() => {
      if (active) setLoading(false);
    });
    return () => { active = false; };
  }, [formId]);

  const load = async (id: string) => {
    setItems([]);
    setSelected([]);
    setError("");
    setLoading(true);
    try {
      const questions = (await formsApi.get(id)).form?.questions ?? [];
      if (!questions.length) setError(t("forms.builder.noQuestions"));
      setItems(questions);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  return (
    <Dialog open onOpenChange={onClose} title={t("forms.builder.import")} closeLabel={t("forms.action.close")}
      className="fm-builder-dialog"
      actions={items.length > 0 && (
        <button type="button" className="fm-btn fm-btn-primary fm-btn-pill" disabled={!selected.length}
          onClick={() => onInsert(items.filter((item) => selected.includes(item.id)))}>
          {t("forms.builder.insertQuestions", { count: String(selected.length) })}
        </button>
      )}>
      <div className="fm-col">
        <SelectControl className="fm-select" aria-label={t("forms.builder.sourceForm")} disabled={loading}
          value={source} onChange={(e) => { setSource(e.target.value); void load(e.target.value); }}>
          <option value="" disabled>{t("forms.builder.sourceForm")}</option>
          {forms.map((f) => <option key={f.id} value={f.id}>{f.title}</option>)}
        </SelectControl>
        {!loading && !error && !forms.length && <span>{t("forms.builder.noForms")}</span>}
        {loading && <span role="status">{t("forms.loading")}</span>}
        {error && <div role="alert" className="fm-banner fm-banner-error">{error}</div>}
        {items.map((item) => {
          const id = item.id;
          return (
            <label key={id} className="fm-question-pick">
              <input type="checkbox" checked={selected.includes(id)} disabled={loading}
                onChange={(e) => setSelected(e.target.checked ? [...selected, id] : selected.filter((key) => key !== id))} />
              <QuestionPreview question={item} type={typeLabel(item.type)} />
            </label>
          );
        })}
      </div>
    </Dialog>
  );
}

interface MediaDialogProps {
  block: FormLayoutBlock;
  onSave: (block: FormLayoutBlock) => void;
  onClose: () => void;
}

export function MediaDialog({ block, onSave, onClose }: MediaDialogProps) {
  const t = useT();
  const [url, setUrl] = useState(block.url ?? "");
  const [alt, setAlt] = useState(block.alt ?? "");
  const input = useRef<HTMLInputElement>(null);
  const valid = isSafeHttpUrl(url);
  const image = block.kind === "image";
  const title = image ? t("forms.builder.addImage") : t("forms.builder.addVideo");
  const label = image ? t("forms.builder.imageUrl") : t("forms.builder.videoUrl");
  const next = { ...block, url: url.trim(), alt: alt.trim() };
  return (
    <Dialog open onOpenChange={onClose} title={title} closeLabel={t("forms.action.close")}
      initialFocus={input} className="fm-builder-dialog"
      actions={<button type="button" className="fm-btn fm-btn-primary fm-btn-pill" disabled={!valid}
        onClick={() => onSave(next)}>{block.url ? t("forms.action.save") : t("forms.builder.insert")}</button>}>
      <div className="fm-col">
        <label className="fm-field">{label}
          <input ref={input} className="fm-input" type="url" value={url} aria-invalid={!!url && !valid}
            onChange={(e) => setUrl(e.target.value)} />
        </label>
        {url && !valid && <span role="alert">{t("forms.builder.invalidUrl")}</span>}
        {image && (
          <label className="fm-field">{t("forms.builder.imageAlt")}
            <input className="fm-input" value={alt} onChange={(e) => setAlt(e.target.value)} />
          </label>
        )}
        {valid && <FormMedia block={next} />}
      </div>
    </Dialog>
  );
}
