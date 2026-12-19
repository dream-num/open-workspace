import { useEffect, useRef, useState } from "react";
import { useT } from "@open-workspace/client-core/i18n";
import { FilePicker } from "@open-workspace/client-core/files/FilePicker";
import { readPicture } from "@open-workspace/client-core/pictures";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { Dialog } from "@open-workspace/client-core/ui/Dialog";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { isSafeHttpUrl, validImageData, type FormLayoutBlock, type FormQuestion, type FormQuestionType } from "@open-workspace/forms-contracts";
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

export function ImportDialog({ formId, onInsert, onClose, onFields }: {
  formId: string;
  onFields: () => void;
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
        <button type="button" className="fm-btn" onClick={onFields}>{t("forms.fields.add")}</button>
        <SelectControl className="fm-select" aria-label={t("forms.builder.sourceForm")} disabled={loading}
          value={source} onChange={(e) => { setSource(e.target.value); void load(e.target.value); }}>
          <option value="" disabled>{t("forms.builder.sourceForm")}</option>
          {forms.map((f) => <option key={f.id} value={f.id}>{f.title}</option>)}
        </SelectControl>
        {!loading && !error && !forms.length && <span>{t("forms.builder.noForms")}</span>}
        {loading && <LoadingBar label={t("forms.loading")}/>}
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

// A raster copy belongs to the form. Respondents need no permission on the source Drive image.
async function imageCopy(blob: Blob) {
  const bitmap = await createImageBitmap(blob);
  try {
    const canvas = document.createElement("canvas");
    const scale = Math.min(1, 1440 / Math.max(bitmap.width, bitmap.height));
    for (const factor of [1, 0.75, 0.5, 0.25]) {
      canvas.width = Math.max(1, Math.round(bitmap.width * scale * factor));
      canvas.height = Math.max(1, Math.round(bitmap.height * scale * factor));
      canvas.getContext("2d")!.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      const data = canvas.toDataURL("image/webp", 0.86);
      if (validImageData(data)) return data;
    }
  } finally {
    bitmap.close();
  }
}

export function useImageSource(title: string, onCopy: (data: string) => void) {
  const t = useT();
  const [drive, setDrive] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const selectImage = async (source: Blob | Promise<Blob | undefined>) => {
    setBusy(true);
    setFailed(false);
    try {
      const blob = await source;
      const copy = blob && await imageCopy(blob);
      if (!copy) setFailed(true);
      else onCopy(copy);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };
  const picker = drive && (
    <FilePicker title={title} kinds={["upload", "image"]} mediaTypes={["image/*"]}
      onClose={() => setDrive(false)} onPick={({ files: [file] }) => {
        setDrive(false);
        void selectImage(readPicture(file));
      }} />
  );
  const buttons = <>
    <label className="fm-btn fm-btn-pill">{t("forms.media.upload")}
      <input type="file" className="fm-local-image" accept="image/png,image/jpeg,image/webp,image/gif" disabled={busy}
        onChange={(e) => {
          const file = e.target.files?.[0];
          if (file) void selectImage(file);
          e.target.value = "";
        }} />
    </label>
    <button type="button" className="fm-btn fm-btn-pill" disabled={busy} onClick={() => setDrive(true)}>
      {t("forms.media.drive")}
    </button>
  </>;
  return { picker, buttons, busy, failed, selectImage, clearError: () => setFailed(false) };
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
  const [data, setData] = useState(block.data);
  const { picker, buttons, busy, failed, clearError } = useImageSource(t("forms.builder.addImage"), copy => {
    setData(copy);
    setUrl("");
  });
  const valid = !busy && !failed && (isSafeHttpUrl(url) || validImageData(data));
  const image = block.kind === "image";
  const title = image ? t("forms.builder.addImage") : t("forms.builder.addVideo");
  const label = image ? t("forms.builder.imageUrl") : t("forms.builder.videoUrl");
  const next = { ...block, data, url: url.trim() || undefined, alt: alt.trim() };
  if (picker) return picker;
  return (
    <Dialog open onOpenChange={onClose} title={title} closeLabel={t("forms.action.close")}
      initialFocus={input} className="fm-builder-dialog"
      actions={<button type="button" className="fm-btn fm-btn-primary fm-btn-pill" disabled={!valid}
        onClick={() => onSave(next)}>{block.url || block.data ? t("forms.action.save") : t("forms.builder.insert")}</button>}>
      <div className="fm-col">
        <label className="fm-field">{label}
          <input ref={input} className="fm-input" type="url" value={url} aria-invalid={!!url && !valid}
            disabled={busy} onChange={(e) => { setUrl(e.target.value); setData(undefined); clearError(); }} />
        </label>
        {url && !valid && <span role="alert">{t("forms.builder.invalidUrl")}</span>}
        {image && (
          <>
            <div className="fm-row">
              {buttons}
            </div>
            <small>{t("forms.media.copy")}</small>
            {busy && <LoadingBar label={t("forms.loading")}/>}
            {failed && <span role="alert">{t("forms.media.failed")}</span>}
          </>
        )}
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
