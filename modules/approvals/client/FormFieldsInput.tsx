import { useT } from "@open-workspace/client-core/i18n";
import { Plus, Trash2 } from "@open-workspace/client-core/ui/icons";
import { validateAndComputeFormValues, type ApprovalFormField, type ApprovalFormSchema } from "@open-workspace/core/approvals";

interface FormFieldsInputProps {
  schema: ApprovalFormSchema;
  values: Record<string, unknown>;
  onChange: (next: Record<string, unknown>) => void;
  disabled?: boolean;
}

export function FormFieldsInput({ schema, values, onChange, disabled }: FormFieldsInputProps) {
  const t = useT();
  const computed = validateAndComputeFormValues(schema, values).values;

  function setField(id: string, val: unknown) {
    const draft = { ...values, [id]: val };
    const recomputed = validateAndComputeFormValues(schema, draft).values;
    onChange(recomputed);
  }

  function renderField(field: ApprovalFormField) {
    const val = computed[field.id] ?? values[field.id];

    if (field.type === "line_items") {
      const columns = field.columns ?? [];
      const rows: Record<string, unknown>[] = Array.isArray(val) ? (val as Record<string, unknown>[]) : [];
      const addRow = () => {
        const empty: Record<string, unknown> = {};
        for (const col of columns) empty[col.id] = col.type === "number" || col.type === "currency" ? 0 : "";
        setField(field.id, [...rows, empty]);
      };
      const updateCell = (idx: number, colId: string, cellVal: unknown) => {
        const next = rows.map((row, i) => (i === idx ? { ...row, [colId]: cellVal } : row));
        setField(field.id, next);
      };
      const removeRow = (idx: number) => {
        setField(field.id, rows.filter((_, i) => i !== idx));
      };
      return (
        <div key={field.id} className="ap-field">
          <div className="ap-row" style={{ justifyContent: "space-between" }}>
            <span>
              {field.label}
              {field.required ? " *" : ""}
            </span>
            <button type="button" className="ap-secondary ap-btn-inline" disabled={disabled} onClick={addRow}>
              <Plus size={14} />
              {t("approvals.form.addLineItem")}
            </button>
          </div>
          {rows.length === 0 && <p className="ap-muted">{t("approvals.form.noLineItems")}</p>}
          {rows.map((row, idx) => (
            <div
              key={idx}
              className="ap-line-row"
              style={{ gridTemplateColumns: `repeat(${Math.max(1, columns.length)}, minmax(0, 1fr)) auto` }}
            >
              {columns.map((col) => {
                const isNum = col.type === "number" || col.type === "currency";
                return (
                  <label key={col.id} className="ap-field">
                    <span>{col.label}</span>
                    <input
                      type={isNum ? "number" : col.type === "date" ? "date" : "text"}
                      step={isNum ? "any" : undefined}
                      value={row[col.id] === undefined || row[col.id] === null ? "" : String(row[col.id])}
                      disabled={disabled}
                      onChange={(e) =>
                        updateCell(idx, col.id, isNum ? (e.target.value === "" ? "" : Number(e.target.value)) : e.target.value)
                      }
                    />
                  </label>
                );
              })}
              <button
                type="button"
                aria-label={t("approvals.form.removeLineItem")}
                disabled={disabled}
                onClick={() => removeRow(idx)}
              >
                <Trash2 size={16} />
              </button>
            </div>
          ))}
        </div>
      );
    }

    if (field.type === "paragraph") {
      return (
        <label key={field.id} className="ap-field">
          <span>
            {field.label}
            {field.required ? " *" : ""}
          </span>
          <textarea
            value={typeof val === "string" ? val : ""}
            disabled={disabled || field.readOnly}
            onChange={(e) => setField(field.id, e.target.value)}
          />
          {field.description && <small className="ap-muted">{field.description}</small>}
        </label>
      );
    }

    if (field.type === "single_select") {
      const options = field.options ?? [];
      return (
        <label key={field.id} className="ap-field">
          <span>
            {field.label}
            {field.required ? " *" : ""}
          </span>
          <select
            value={typeof val === "string" ? val : options[0] ?? ""}
            disabled={disabled || field.readOnly}
            onChange={(e) => setField(field.id, e.target.value)}
          >
            {!field.required && <option value="">{t("approvals.form.selectOption")}</option>}
            {options.map((opt) => (
              <option key={opt} value={opt}>
                {opt}
              </option>
            ))}
          </select>
        </label>
      );
    }

    if (field.type === "multi_select") {
      const options = field.options ?? [];
      const selected = Array.isArray(val) ? (val as string[]) : [];
      return (
        <div key={field.id} className="ap-field">
          <span>
            {field.label}
            {field.required ? " *" : ""}
          </span>
          <div className="ap-row">
            {options.map((opt) => (
              <label key={opt} className="ap-check">
                <input
                  type="checkbox"
                  checked={selected.includes(opt)}
                  disabled={disabled || field.readOnly}
                  onChange={(e) => {
                    const next = e.target.checked ? [...selected, opt] : selected.filter((x) => x !== opt);
                    setField(field.id, next);
                  }}
                />
                <span>{opt}</span>
              </label>
            ))}
          </div>
        </div>
      );
    }

    if (field.type === "checkbox") {
      return (
        <label key={field.id} className="ap-check">
          <input
            type="checkbox"
            checked={Boolean(val)}
            disabled={disabled || field.readOnly}
            onChange={(e) => setField(field.id, e.target.checked)}
          />
          <span>{field.label}</span>
        </label>
      );
    }

    const inputType =
      field.type === "number" || field.type === "currency"
        ? "number"
        : field.type === "date"
          ? "date"
          : field.type === "time"
            ? "time"
            : field.type === "email"
              ? "email"
              : "text";

    return (
      <label key={field.id} className="ap-field">
        <span>
          {field.label}
          {field.required ? " *" : ""}
        </span>
        <input
          type={inputType}
          step={inputType === "number" ? "any" : undefined}
          value={val === undefined || val === null ? "" : String(val)}
          disabled={disabled || field.readOnly}
          readOnly={field.readOnly}
          onChange={(e) =>
            setField(
              field.id,
              inputType === "number" ? (e.target.value === "" ? "" : Number(e.target.value)) : e.target.value,
            )
          }
        />
        {field.description && <small className="ap-muted">{field.description}</small>}
      </label>
    );
  }

  return <div className="ap-form">{schema.fields.map(renderField)}</div>;
}
