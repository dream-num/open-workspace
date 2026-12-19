import { useEffect, useState } from "react";
import { CapabilityRefusal } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { Dialog } from "@open-workspace/client-core/ui/Dialog";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { Search, Table } from "@open-workspace/client-core/ui/icons";
import { questionTypesForField, type FormQuestion, type FormTableSchema } from "@open-workspace/forms-contracts";
import { formsApi } from "./api";
import { useQuestionTypeLabel } from "./BuilderDialogs";

interface TableFieldsProps {
  baseFileId: string;
  tableId?: string;
  existing?: { questions: FormQuestion[]; sectionId: string; insert: (questions: FormQuestion[]) => void };
  onClose: () => void;
}

export function TableFieldsDialog({ baseFileId, tableId, existing, onClose }: TableFieldsProps) {
  const t = useT();
  const typeLabel = useQuestionTypeLabel();
  const [source, setSource] = useState(tableId);
  const [schema, setSchema] = useState<FormTableSchema>();
  const [title, setTitle] = useState<string>();
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  const loadFailure = t("forms.fields.loadFailure");
  const noAccess = t("forms.fields.noAccess");

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError("");
    void formsApi.fields(baseFileId, source).then((result) => {
      if (!active) return;
      setSchema(result);
      const usable = new Set(result.fields.filter((field) => questionTypesForField(field).length).map((field) => field.id));
      setSelected((ids) => ids.filter((id) => usable.has(id)));
    }).catch((err) => {
      if (!active) return;
      setSchema(undefined);
      setError(err instanceof CapabilityRefusal && err.code === "forbidden" ? noAccess : loadFailure);
    }).finally(() => {
      if (active) setLoading(false);
    });
    return () => { active = false; };
  }, [baseFileId, source, retry, loadFailure, noAccess]);

  const used = new Set(existing?.questions.map((q) => q.baseFieldId));
  const chosen = new Set(selected);
  const search = query.trim().toLowerCase();
  const rows = (schema?.fields ?? []).map((field) => {
    const [type] = questionTypesForField(field);
    let reason = "";
    if (used.has(field.id)) reason = t("forms.fields.added");
    else if (!type) {
      reason = field.type === "singleSelect" || field.type === "multiSelect"
        ? t("forms.fields.noChoices") : t("forms.fields.unsupported");
    }
    return { field, type, reason };
  });
  const visible = rows.filter(({ field }) => field.name.toLowerCase().includes(search));
  const available = visible.filter((row) => !row.reason).map(({ field }) => field.id);
  const all = available.length > 0 && available.every((id) => chosen.has(id));
  const formTitle = title ?? (schema?.name.replace(/\s*\(Responses\)\s*$/i, "").trim().slice(0, 160) || t("forms.home.untitledTitle"));
  const confirm = async () => {
    if (!schema || saving || loading) return;
    const questions: FormQuestion[] = [];
    for (const { field, reason, type } of rows) {
      if (reason || !type || !chosen.has(field.id)) continue;
      questions.push({
        id: crypto.randomUUID(), order: questions.length, sectionId: existing?.sectionId ?? "sec-1",
        baseFieldId: field.id, linkedField: true, title: field.name, type, required: false,
        ...(field.options?.length ? { options: field.options.map((label) => ({ id: crypto.randomUUID(), label })) } : {}),
      });
    }
    if (!questions.length) return;
    if (existing) {
      existing.insert(questions);
      return;
    }
    setSaving(true);
    setError("");
    try {
      const form = await formsApi.create({ title: formTitle.trim(), baseFileId, tableId: schema.tableId, questions });
      const href = `#/forms/${encodeURIComponent(form.id)}`;
      if (tableId) window.location.replace(href);
      else window.location.hash = href;
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setSaving(false);
    }
  };

  return (
    <Dialog open onOpenChange={() => { if (!saving) onClose(); }} closeLabel={t("forms.action.close")}
      title={existing ? t("forms.fields.add") : t("forms.fields.create")}
      className="fm-builder-dialog fm-fields-dialog"
      actions={<>
        <button type="button" className="fm-btn fm-btn-ghost" disabled={saving} onClick={onClose}>{t("forms.fields.cancel")}</button>
        <button type="button" className="fm-btn fm-btn-primary fm-btn-pill" onClick={() => void confirm()}
          disabled={!schema || saving || loading || !selected.length || (!existing && !formTitle.trim())}>
          {saving ? t("forms.home.creating") : existing ? t("forms.builder.insertQuestions", { count: String(selected.length) }) : t("forms.home.create")}
        </button>
      </>}>
      {error && <div className="fm-banner fm-banner-error" role="alert">
        {error}
        <button type="button" className="fm-btn fm-btn-sm" onClick={() => {
          if (schema) setSource(schema.tableId);
          setRetry(retry + 1);
        }}>{t("forms.fields.reload")}</button>
      </div>}
      {loading && <LoadingBar label={t("forms.loading")}/>}
      {schema && !loading && <>
        <div className="fm-fields-source">
          <Table size={18} aria-hidden />
          <span title={schema.name}>{schema.name}</span>
          {existing ? <strong>{schema.tableName}</strong> : (
            <SelectControl className="fm-select" aria-label={t("forms.fields.table")} value={schema.tableId}
              disabled={saving} onChange={(e) => {
                setSelected([]);
                setQuery("");
                setSource(e.target.value);
              }}>
              {schema.tables.map((table) => <option key={table.id} value={table.id}>{table.name}</option>)}
            </SelectControl>
          )}
        </div>
        {!existing && <label className="fm-field">
          {t("forms.builder.formTitleLabel")}
          <input className="fm-input" maxLength={160} disabled={saving} value={formTitle} onChange={(e) => setTitle(e.target.value)} />
        </label>}
        <label className="fm-fields-search">
          <Search size={18} aria-hidden />
          <input type="search" className="fm-input" value={query} onChange={(e) => setQuery(e.target.value)}
            placeholder={t("forms.fields.search")} aria-label={t("forms.fields.search")} />
        </label>
        <div className="fm-fields-all">
          <label>
            <input type="checkbox" disabled={saving || !available.length} checked={all}
              ref={(el) => { if (el) el.indeterminate = !all && available.some((id) => chosen.has(id)); }}
              onChange={() => {
                for (const id of available) {
                  if (all) chosen.delete(id);
                  else chosen.add(id);
                }
                setSelected([...chosen]);
              }} />
            {t("forms.fields.selectAll")}
          </label>
          <span aria-live="polite">{t("forms.fields.count", { count: String(selected.length) })}</span>
        </div>
        <div className="fm-fields-list" style={{ height: Math.min(7, Math.max(1, rows.length)) * 48 + 2 }}>
          {!visible.length && <div className="fm-fields-empty">{t("forms.fields.empty")}</div>}
          {visible.map(({ field, type, reason }) => (
            <label className="fm-field-row" key={field.id}>
              <input type="checkbox" disabled={saving || !!reason} checked={used.has(field.id) || chosen.has(field.id)}
                onChange={(e) => setSelected(e.target.checked ? [...selected, field.id] : selected.filter((id) => id !== field.id))} />
              <span>{field.name}</span>
              <small>{reason || (type && typeLabel(type))}</small>
            </label>
          ))}
        </div>
        <small className="fm-fields-note">{t("forms.fields.hint")}</small>
      </>}
    </Dialog>
  );
}
