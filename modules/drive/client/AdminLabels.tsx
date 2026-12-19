import { useEffect, useState } from "react";
import {
  LABEL_COLOR_TOKENS, LABEL_FIELD_TYPES,
  type LabelColorToken, type LabelDefinition, type LabelFieldType,
} from "@open-workspace/core/document-management";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { errorText } from "@open-workspace/client-core/shell";
import { UserText } from "@open-workspace/client-core/text";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import "./admin-labels.css";

interface FieldDraft {
  id: string;
  name: string;
  type: LabelFieldType;
  required: boolean;
  optionsText: string;
}

const emptyField = (): FieldDraft => ({ id: "", name: "", type: "selection", required: false, optionsText: "" });

export default function AdminLabels() {
  const t = useT();
  const [labels, setLabels] = useState<LabelDefinition[]>();
  const [showArchived, setShowArchived] = useState(false);
  const [editing, setEditing] = useState<LabelDefinition>();
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [color, setColor] = useState<LabelColorToken | "">("blue");
  const [noExternalSharing, setNoExternalSharing] = useState(false);
  const [noDownload, setNoDownload] = useState(false);
  const [fields, setFields] = useState<FieldDraft[]>([emptyField()]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  async function load(includeArchived = showArchived) {
    setError("");
    try {
      const list = await callCapability<LabelDefinition[]>("drive.label.definition.list", { includeArchived });
      setLabels(list);
    } catch (err) {
      setError(t(errorText(err)));
    }
  }

  useEffect(() => { void load(showArchived); }, [showArchived]);

  function resetForm() {
    setEditing(undefined);
    setName("");
    setDescription("");
    setColor("blue");
    setNoExternalSharing(false);
    setNoDownload(false);
    setFields([emptyField()]);
  }

  function startEdit(def: LabelDefinition) {
    setEditing(def);
    setName(def.name);
    setDescription(def.description);
    setColor(def.color ?? "");
    setNoExternalSharing(Boolean(def.rules?.noExternalSharing));
    setNoDownload(Boolean(def.rules?.noDownload));
    setFields(def.fields.length ? def.fields.map((field) => ({
      id: field.id,
      name: field.name,
      type: field.type,
      required: Boolean(field.required),
      optionsText: (field.options ?? []).map((opt) => opt.label).join(", "),
    })) : [emptyField()]);
    setNotice("");
    setError("");
  }

  async function save(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const preparedFields = fields
        .filter((field) => field.name.trim())
        .map((field) => ({
          ...(field.id.trim() ? { id: field.id.trim() } : {}),
          name: field.name.trim(),
          type: field.type,
          required: field.required,
          ...(field.type === "selection" ? {
            options: field.optionsText.split(",").map((item) => item.trim()).filter(Boolean).map((label) => ({ label })),
          } : {}),
        }));
      const rules = noExternalSharing || noDownload
        ? { ...(noExternalSharing ? { noExternalSharing: true } : {}), ...(noDownload ? { noDownload: true } : {}) }
        : undefined;
      if (editing) {
        await callCapability("drive.label.definition.update", {
          id: editing.id,
          expectedVersion: editing.version,
          name: name.trim(),
          description: description.trim(),
          color: color || null,
          fields: preparedFields,
          rules: rules ?? null,
        });
        setNotice(t("drive.labels.admin.updated"));
      } else {
        await callCapability("drive.label.definition.create", {
          name: name.trim(),
          description: description.trim(),
          ...(color ? { color } : {}),
          fields: preparedFields,
          ...(rules ? { rules } : {}),
        });
        setNotice(t("drive.labels.admin.created"));
      }
      resetForm();
      await load(showArchived);
    } catch (err) {
      setError(t(errorText(err)));
    } finally {
      setBusy(false);
    }
  }

  async function archive(def: LabelDefinition) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await callCapability("drive.label.definition.archive", { id: def.id, expectedVersion: def.version });
      if (editing?.id === def.id) resetForm();
      setNotice(t("drive.labels.admin.archived"));
      await load(showArchived);
    } catch (err) {
      setError(t(errorText(err)));
    } finally {
      setBusy(false);
    }
  }

  return <>
    <h1>{t("drive.labels.admin.title")}</h1>
    <p className="ad-lead">{t("drive.labels.admin.lead")}</p>
    {error && <p className="ad-error" role="alert">{error}</p>}
    {notice && <p className="ad-message" role="status">{notice}</p>}

    <form className="dl-form" onSubmit={save} aria-label={t(editing ? "drive.labels.admin.editHeading" : "drive.labels.admin.createHeading")}>
      <h2>{t(editing ? "drive.labels.admin.editHeading" : "drive.labels.admin.createHeading")}</h2>
      <div className="dl-meta-grid">
        <div className="dl-row">
          <label htmlFor="dl-name">{t("drive.labels.admin.name")}</label>
          <input id="dl-name" className="ad-input" required value={name} onChange={(e) => setName(e.target.value)} placeholder={t("drive.labels.admin.namePlaceholder")}/>
        </div>
        <div className="dl-row">
          <label htmlFor="dl-desc">{t("drive.labels.admin.description")}</label>
          <input id="dl-desc" className="ad-input" value={description} onChange={(e) => setDescription(e.target.value)} placeholder={t("drive.labels.admin.descriptionPlaceholder")}/>
        </div>
        <div className="dl-row">
          <label htmlFor="dl-color">{t("drive.labels.admin.color")}</label>
          <SelectControl id="dl-color" className="ad-input" value={color} onChange={(e) => setColor(e.target.value as LabelColorToken | "")}>
            <option value="">{t("drive.labels.color.none")}</option>
            {LABEL_COLOR_TOKENS.map((token) => <option key={token} value={token}>{t(`drive.labels.color.${token}`)}</option>)}
          </SelectControl>
        </div>
      </div>
      <div className="dl-row">
        <label>{t("drive.labels.admin.rules")}</label>
        <div className="dl-actions">
          <label className="ad-switch">
            <input type="checkbox" checked={noExternalSharing} onChange={(e) => setNoExternalSharing(e.target.checked)}/>
            <span>{t("drive.labels.admin.ruleNoExternalSharing")}</span>
          </label>
          <label className="ad-switch">
            <input type="checkbox" checked={noDownload} onChange={(e) => setNoDownload(e.target.checked)}/>
            <span>{t("drive.labels.admin.ruleNoDownload")}</span>
          </label>
        </div>
      </div>
      <div className="dl-row">
        <label>{t("drive.labels.admin.fields")}</label>
        <div className="dl-fields">
          {fields.map((field, index) => <div className="dl-field-card" key={index}>
            <div className="dl-field-grid">
              <input className="ad-input" aria-label={t("drive.labels.admin.fieldName")} placeholder={t("drive.labels.admin.fieldName")}
                value={field.name} onChange={(e) => setFields(fields.map((f, i) => i === index ? { ...f, name: e.target.value } : f))}/>
              <SelectControl className="ad-input" aria-label={t("drive.labels.admin.fieldType")} value={field.type}
                onChange={(e) => setFields(fields.map((f, i) => i === index ? { ...f, type: e.target.value as LabelFieldType } : f))}>
                {LABEL_FIELD_TYPES.map((ft) => <option key={ft} value={ft}>{t(`drive.labels.fieldType.${ft}`)}</option>)}
              </SelectControl>
              <label className="ad-switch">
                <input type="checkbox" checked={field.required}
                  onChange={(e) => setFields(fields.map((f, i) => i === index ? { ...f, required: e.target.checked } : f))}/>
                <span>{t("drive.labels.admin.required")}</span>
              </label>
              <button type="button" className="ad-button" onClick={() => setFields(fields.filter((_, i) => i !== index))}>{t("drive.labels.admin.removeField")}</button>
            </div>
            {field.type === "selection" && <input className="ad-input" aria-label={t("drive.labels.admin.options")}
              placeholder={t("drive.labels.admin.optionsPlaceholder")} value={field.optionsText}
              onChange={(e) => setFields(fields.map((f, i) => i === index ? { ...f, optionsText: e.target.value } : f))}/>}
          </div>)}
          <div className="dl-actions">
            <button type="button" className="ad-button" onClick={() => setFields([...fields, emptyField()])}>{t("drive.labels.admin.addField")}</button>
          </div>
        </div>
      </div>
      <div className="dl-actions">
        <button type="submit" className="ad-button primary" disabled={busy || !name.trim()}>
          {t(editing ? "drive.labels.admin.save" : "drive.labels.admin.create")}
        </button>
        {editing && <button type="button" className="ad-button" onClick={resetForm}>{t("drive.labels.admin.cancelEdit")}</button>}
      </div>
    </form>

    <section className="dl-section">
      <div className="dl-actions dl-toolbar">
        <label className="ad-switch">
          <input type="checkbox" checked={showArchived} onChange={(e) => setShowArchived(e.target.checked)}/>
          <span>{t("drive.labels.admin.showArchived")}</span>
        </label>
      </div>
      {!labels ? !error && <LoadingBar/> : labels.length === 0 ? <p className="ad-message">{t("drive.labels.admin.empty")}</p> : <div className="ad-scroll"><table className="ad-table ad-records" aria-label={t("drive.labels.admin.title")}>
        <thead>
          <tr>
            <th>{t("drive.labels.admin.name")}</th>
            <th>{t("drive.labels.admin.fields")}</th>
            <th>{t("drive.labels.admin.state")}</th>
            <th>{t("drive.labels.admin.actions")}</th>
          </tr>
        </thead>
        <tbody>
          {labels.map((def) => <tr key={def.id}>
            <td className="ad-record-title">
              <span className={`dl-badge dl-badge-${def.color ?? "gray"}`}><UserText>{def.name}</UserText></span>
              {def.rules?.noExternalSharing && <span className="dl-badge dl-badge-gray">{t("drive.labels.admin.ruleNoExternalSharing")}</span>}
              {def.rules?.noDownload && <span className="dl-badge dl-badge-gray">{t("drive.labels.admin.ruleNoDownload")}</span>}
              {def.description && <div className="dl-muted"><UserText>{def.description}</UserText></div>}
            </td>
            <td data-label={t("drive.labels.admin.fields")}>{def.fields.length ? def.fields.map((f) => `${f.name} (${t(`drive.labels.fieldType.${f.type}`)}${f.required ? "*" : ""})`).join(", ") : "—"}</td>
            <td className="ad-record-status">{t(`drive.labels.state.${def.state}`)}</td>
            <td>
              <div className="dl-actions">
                <button type="button" className="ad-button" disabled={busy} onClick={() => startEdit(def)}>{t("drive.labels.admin.edit")}</button>
                {def.state === "active" && <button type="button" className="ad-button" disabled={busy} onClick={() => void archive(def)}>{t("drive.labels.admin.archive")}</button>}
              </div>
            </td>
          </tr>)}
        </tbody>
      </table></div>}
    </section>
  </>;
}
