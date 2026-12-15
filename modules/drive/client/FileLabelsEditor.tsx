import { useEffect, useState } from "react";
import type { FileLabelSummary, LabelDefinition, LabelFieldValue } from "@open-workspace/core/document-management";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import type { WorkspaceFile } from "@open-workspace/client-core/model";
import { errorText } from "@open-workspace/client-core/shell";
import { UserText } from "@open-workspace/client-core/text";
import { SelectControl } from "@open-workspace/client-core/ui/Select";

export function FileLabelsEditor({
  file, canEdit, definitions, onChanged,
}: {
  file: WorkspaceFile;
  canEdit: boolean;
  definitions: LabelDefinition[];
  onChanged: () => void;
}) {
  const t = useT();
  const [attached, setAttached] = useState<FileLabelSummary[]>(file.labels ?? []);
  const [selectedLabelId, setSelectedLabelId] = useState("");
  const [draftValues, setDraftValues] = useState<Record<string, string | boolean>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");

  useEffect(() => {
    let active = true;
    callCapability<FileLabelSummary[]>("drive.file.label.list", { id: file.id })
      .then((list) => { if (active) setAttached(list); })
      .catch(() => undefined);
    return () => { active = false; };
  }, [file.id]);

  const activeDefs = definitions.filter((def) => def.state === "active");
  const chosenDef = activeDefs.find((def) => def.id === selectedLabelId);

  function selectLabel(labelId: string) {
    setSelectedLabelId(labelId);
    setError("");
    setStatus("");
    const existing = attached.find((entry) => entry.labelId === labelId);
    const def = activeDefs.find((entry) => entry.id === labelId);
    const initial: Record<string, string | boolean> = {};
    for (const field of def?.fields ?? []) {
      const current = existing?.values[field.id];
      if (field.type === "boolean") initial[field.id] = Boolean(current);
      else initial[field.id] = current !== undefined ? String(current) : "";
    }
    setDraftValues(initial);
  }

  async function saveLabel(event: React.FormEvent) {
    event.preventDefault();
    if (!chosenDef) return;
    setBusy(true);
    setError("");
    setStatus("");
    try {
      const values: Record<string, LabelFieldValue> = {};
      for (const field of chosenDef.fields) {
        const raw = draftValues[field.id];
        if (field.type === "boolean") {
          values[field.id] = Boolean(raw);
        } else if (field.type === "integer") {
          const text = String(raw ?? "").trim();
          if (text !== "") {
            const parsed = Number(text);
            if (!Number.isSafeInteger(parsed)) throw new Error(t("drive.labels.invalidInteger", { field: field.name }));
            values[field.id] = parsed;
          }
        } else {
          const text = String(raw ?? "").trim();
          if (text !== "") values[field.id] = text;
        }
      }
      await callCapability("drive.file.label.set", { id: file.id, labelId: chosenDef.id, values });
      const refreshed = await callCapability<FileLabelSummary[]>("drive.file.label.list", { id: file.id });
      setAttached(refreshed);
      setStatus(t("drive.labels.saved"));
      onChanged();
    } catch (err) {
      setError(t(errorText(err)));
    } finally {
      setBusy(false);
    }
  }

  async function removeLabel(labelId: string) {
    setBusy(true);
    setError("");
    setStatus("");
    try {
      await callCapability("drive.file.label.remove", { id: file.id, labelId });
      setAttached((list) => list.filter((entry) => entry.labelId !== labelId));
      if (selectedLabelId === labelId) setSelectedLabelId("");
      setStatus(t("drive.labels.removed"));
      onChanged();
    } catch (err) {
      setError(t(errorText(err)));
    } finally {
      setBusy(false);
    }
  }

  return <section className="dr-labels-panel" aria-label={t("drive.labels.heading")}>
    <h3>{t("drive.labels.heading")}</h3>
    {error && <p className="dr-labels-error" role="alert">{error}</p>}
    {status && <p className="dr-labels-status" role="status">{status}</p>}
    {attached.length === 0 ? <p className="dr-labels-empty">{t("drive.labels.noneAttached")}</p> : <ul className="dr-labels-list">
      {attached.map((entry) => {
        const def = definitions.find((d) => d.id === entry.labelId);
        return <li key={entry.labelId} className="dr-labels-item">
          <div className="dr-labels-item-head">
            <span className={`dr-label-chip dr-label-${entry.color ?? "gray"}`}><UserText>{entry.labelName}</UserText></span>
            {canEdit && <div className="dr-labels-item-actions">
              {entry.state === "active" && <button type="button" className="text-button" disabled={busy} onClick={() => selectLabel(entry.labelId)}>{t("drive.labels.editValues")}</button>}
              <button type="button" className="text-button" disabled={busy} onClick={() => void removeLabel(entry.labelId)}>{t("drive.labels.remove")}</button>
            </div>}
          </div>
          {Object.keys(entry.values).length > 0 && <dl className="dr-labels-values">
            {Object.entries(entry.values).map(([fieldId, val]) => {
              const field = def?.fields.find((f) => f.id === fieldId);
              const display = field?.type === "selection"
                ? (field.options?.find((o) => o.id === String(val))?.label ?? String(val))
                : typeof val === "boolean" ? t(val ? "drive.labels.yes" : "drive.labels.no") : String(val);
              return <div key={fieldId} className="dr-labels-kv"><dt>{field?.name ?? fieldId}</dt><dd>{display}</dd></div>;
            })}
          </dl>}
        </li>;
      })}
    </ul>}

    {activeDefs.length > 0 && (canEdit ? <form className="dr-labels-form" onSubmit={saveLabel}>
      <label className="dr-labels-field">
        <span>{t("drive.labels.chooseLabel")}</span>
        <SelectControl value={selectedLabelId} onChange={(e) => selectLabel(e.target.value)} aria-label={t("drive.labels.chooseLabel")}>
          <option value="">{t("drive.labels.selectPlaceholder")}</option>
          {activeDefs.map((def) => <option key={def.id} value={def.id}>{def.name}</option>)}
        </SelectControl>
      </label>
      {chosenDef && chosenDef.fields.map((field) => <label className="dr-labels-field" key={field.id}>
        <span>{field.name}{field.required ? " *" : ""}</span>
        {field.type === "selection" ? <SelectControl required={field.required} value={String(draftValues[field.id] ?? "")}
          aria-label={field.name} onChange={(e) => setDraftValues({ ...draftValues, [field.id]: e.target.value })}>
          <option value="">{t("drive.labels.selectPlaceholder")}</option>
          {(field.options ?? []).map((opt) => <option key={opt.id} value={opt.id}>{opt.label}</option>)}
        </SelectControl> : field.type === "boolean" ? <input type="checkbox" checked={Boolean(draftValues[field.id])}
          aria-label={field.name} onChange={(e) => setDraftValues({ ...draftValues, [field.id]: e.target.checked })}/>
          : field.type === "date" ? <input type="date" required={field.required} value={String(draftValues[field.id] ?? "")}
            aria-label={field.name} onChange={(e) => setDraftValues({ ...draftValues, [field.id]: e.target.value })}/>
            : field.type === "integer" ? <input type="number" step="1" required={field.required} value={String(draftValues[field.id] ?? "")}
              aria-label={field.name} onChange={(e) => setDraftValues({ ...draftValues, [field.id]: e.target.value })}/>
              : <input type="text" required={field.required} value={String(draftValues[field.id] ?? "")}
                aria-label={field.name} onChange={(e) => setDraftValues({ ...draftValues, [field.id]: e.target.value })}/>}
      </label>)}
      {chosenDef && <button type="submit" className="primary" disabled={busy}>{t("drive.labels.apply")}</button>}
    </form> : <p className="dr-labels-empty">{t("drive.labels.readOnlyNote")}</p>)}
  </section>;
}
