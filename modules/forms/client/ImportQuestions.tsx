import { useEffect, useId, useRef, useState } from "react";
import { putFilePart, readFilePart } from "@open-workspace/client-core/storage";
import { useT } from "@open-workspace/client-core/i18n";
import { Modal } from "@open-workspace/client-core/shell";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import type { FormQuestion } from "@open-workspace/forms-contracts";
import { formsApi } from "./api";
import { useFormList } from "./use-form-list";

interface ImportQuestionsProps {
  formId: string;
  fileId: string;
  onImport: (questions: FormQuestion[]) => void;
  onClose: () => void;
}

export function ImportQuestions({ formId, fileId, onImport, onClose }: ImportQuestionsProps) {
  const t = useT();
  const titleId = useId();
  const source = useRef<HTMLSelectElement>(null);
  const { forms, error } = useFormList();
  const sources = forms.filter((form) => form.role === "editor" && form.id !== formId);
  const [sourceId, setSourceId] = useState("");
  const [questions, setQuestions] = useState<FormQuestion[]>();
  const [selected, setSelected] = useState<string[]>([]);
  const [copying, setCopying] = useState(false);
  const [loadError, setLoadError] = useState("");

  useEffect(() => {
    if (!sourceId) return;
    let active = true;
    void formsApi.get(sourceId).then((result) => {
      if (active) setQuestions(result.canEdit ? result.form?.questions ?? [] : []);
    }, (reason) => {
      if (active) setLoadError(String(reason.message ?? reason));
    });
    return () => { active = false; };
  }, [sourceId]);

  async function copy() {
    const source = sources.find(form => form.id === sourceId);
    if (!source) return;
    const picked = (questions ?? []).filter(q => selected.includes(q.id));
    const pictures = new Set(picked.flatMap(q => [q.imagePart, ...(q.options ?? []).map(o => o.imagePart)]));
    setCopying(true);
    try {
      // Hash names are stable across files, but access and the lifetime of the bytes belong to each file.
      for (const name of pictures) {
        if (name) await putFilePart(fileId, await readFilePart(source.fileId, name));
      }
      onImport(picked);
    } catch (error) { setLoadError(String(error)); }
    finally { setCopying(false); }
  }

  return (
    <Modal className="fm-publish" labelledBy={titleId} focus={source} onClose={() => { if (!copying) onClose(); }}>
      <div className="fm-dialog" inert={copying}>
        <div className="fm-dialog-head">
          <h2 id={titleId}>{t("forms.builder.import")}</h2>
        </div>
        <div className="fm-dialog-body">
          <SelectControl
            ref={source}
            className="fm-select"
            aria-label={t("forms.builder.chooseForm")}
            value={sourceId}
            onChange={(event) => {
              setSelected([]);
              setQuestions(undefined);
              setLoadError("");
              setSourceId(event.target.value);
            }}
          >
            <option value="">{t("forms.builder.chooseForm")}</option>
            {sources.map((form) => <option key={form.id} value={form.id}>{form.title}</option>)}
          </SelectControl>
          {(error || loadError) ? <div role="alert">{error || loadError}</div> : (
            <>
              {!sources.length && <div role="status">{t("forms.builder.noSources")}</div>}
              {sourceId && !questions && <div role="status">{t("forms.loading")}</div>}
              {questions?.map((question) => (
                <label key={question.id} className="fm-toggle">
                  <input
                    type="checkbox"
                    checked={selected.includes(question.id)}
                    onChange={(event) => setSelected(event.target.checked
                      ? [...selected, question.id]
                      : selected.filter((id) => id !== question.id))}
                  />
                  {question.title}
                </label>
              ))}
            </>
          )}
        </div>
        <div className="fm-dialog-footer">
          <button type="button" className="fm-btn" onClick={onClose}>{t("forms.action.close")}</button>
          <button
            type="button"
            className="fm-btn fm-btn-primary"
            disabled={!selected.length || !sources.some((form) => form.id === sourceId)}
            onClick={() => void copy()}
          >
            {t("forms.builder.importSelected")}
          </button>
        </div>
      </div>
    </Modal>
  );
}
