import { displayMoney } from "@open-workspace/client-core/localization";
import { useEffect, useMemo, useState } from "react";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { PeoplePicker } from "@open-workspace/client-core/people/PeoplePicker";
import { ChevronLeft, ChevronRight, Plus, Star, Trash2, X } from "@open-workspace/client-core/ui/icons";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import {
  approvalFormFieldsOf,
  normalizeFieldOptions,
  toSharedFormDefinition,
  validateAndComputeFormValues,
  type ApprovalFormField,
  type ApprovalFormSchema,
} from "@open-workspace/core/approvals";
import { nextSectionFrom, orderedSectionsOf, type CurrencyAnswer, type FormAnswers, type LineItemsAnswer } from "@open-workspace/core/forms";
import { starterChoice } from "@open-workspace/core/approval-starters";
import { DateField } from "./DateField";
import { approvalsApi, type DepartmentOption } from "./api";

interface FormFieldsInputProps {
  schema: ApprovalFormSchema;
  values: Record<string, unknown>;
  onChange: (next: Record<string, unknown>) => void;
  disabled?: boolean;
  templateSlug?: string;
  fieldErrors?: { fieldId: string; message: string }[];
  submitted?: boolean;
}

export function FormFieldsInput({
  schema, values, onChange, disabled, templateSlug = "", fieldErrors = [], submitted,
}: FormFieldsInputProps) {
  const locale = useLocale();
  const [touched, setTouched] = useState<string[]>([]);
  const t = useT();
  const fields = useMemo(() => approvalFormFieldsOf(schema), [schema]);
  const shared = useMemo(() => toSharedFormDefinition(schema), [schema]);
  const sections = useMemo(() => orderedSectionsOf(shared.sections), [shared.sections]);
  const isMultiSection = sections.length > 1;

  const [sectionStack, setSectionStack] = useState<number[]>([0]);
  const [departments, setDepartments] = useState<DepartmentOption[]>([]);
  const [personLabels, setPersonLabels] = useState<Record<string, string>>({});
  const [otherInputs, setOtherInputs] = useState<Record<string, string>>({});

  useEffect(() => {
    setSectionStack([0]);
  }, [schema]);

  useEffect(() => {
    if (!fields.some((f) => f.type === "department")) return;
    let live = true;
    void approvalsApi
      .listDepartments()
      .then((res) => {
        if (live) setDepartments(res.departments ?? []);
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [fields]);

  const computedTotalIds = useMemo(() => {
    const ids = new Set<string>();
    for (const f of fields) {
      if (f.type === "line_items" && f.totalFieldId) ids.add(f.totalFieldId);
    }
    return ids;
  }, [fields]);

  const computed = useMemo(() => validateAndComputeFormValues(schema, values).values, [schema, values]);

  function setField(id: string, val: unknown) {
    // Keep raw user text values intact while typing (spaces/newlines preserved until submit-time validation);
    // copy ONLY server-computed numeric totals (`totalFieldId` / `line_items.total`).
    const draft: Record<string, unknown> = { ...values, [id]: val };
    const recomputed = validateAndComputeFormValues(schema, draft).values;
    for (const totalId of computedTotalIds) {
      if (recomputed[totalId] !== undefined) draft[totalId] = recomputed[totalId];
    }
    const targetField = fields.find((f) => f.id === id);
    if (
      targetField?.type === "line_items" &&
      recomputed[id] &&
      typeof recomputed[id] === "object" &&
      !Array.isArray(recomputed[id]) &&
      "total" in recomputed[id] &&
      draft[id] &&
      typeof draft[id] === "object" &&
      !Array.isArray(draft[id])
    ) {
      draft[id] = { ...(draft[id] as Record<string, unknown>), total: (recomputed[id] as LineItemsAnswer).total };
    }
    onChange(draft);
  }

  const currentIdx = sectionStack[sectionStack.length - 1] ?? 0;
  const currentSection = sections[currentIdx];

  const visibleFields = useMemo(() => {
    if (!isMultiSection || !currentSection) return fields;
    const defaultSectionId = sections[0]?.id;
    return fields
      .filter((f) => (f.sectionId ?? defaultSectionId) === currentSection.id)
      .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  }, [fields, isMultiSection, currentSection, sections]);

  const currentSectionQuestions = useMemo(() => {
    if (!currentSection) return [];
    return shared.questions
      .filter((q) => q.sectionId === currentSection.id)
      .sort((a, b) => a.order - b.order);
  }, [shared.questions, currentSection]);

  const stepDecision = useMemo(() => {
    if (!isMultiSection || !currentSection) return { action: "submit" as const };
    return nextSectionFrom(sections, currentIdx, currentSectionQuestions, computed as FormAnswers);
  }, [isMultiSection, sections, currentIdx, currentSection, currentSectionQuestions, computed]);

  function renderField(field: ApprovalFormField) {
    const val = computedTotalIds.has(field.id) ? (computed[field.id] ?? values[field.id]) : values[field.id];
    const options = normalizeFieldOptions(field.options) ?? [];

    if (field.type === "line_items") {
      const selected = schema.currencyFieldId && values[schema.currencyFieldId];
      const selectedCurrency = typeof selected === "string" && selected ? selected : undefined;
      const columns = field.lineItemColumns ?? field.columns ?? [
        { id: "description", label: t("approvals.form.lineDescription"), type: "text" as const, required: true },
        { id: "quantity", label: t("approvals.form.lineQty"), type: "number" as const, required: true },
        { id: "unitPrice", label: t("approvals.form.lineUnitPrice"), type: "currency" as const, required: true },
      ];
      const isObjectValue = Boolean(val && typeof val === "object" && !Array.isArray(val) && "rows" in val);
      const rows: Record<string, unknown>[] = Array.isArray(val)
        ? (val as Record<string, unknown>[])
        : isObjectValue
          ? ((val as LineItemsAnswer).rows as Record<string, unknown>[])
          : [];
      const computedLi = computed[field.id];
      const lineTotal =
        computedLi && typeof computedLi === "object" && !Array.isArray(computedLi) && "total" in computedLi
          ? (computedLi as LineItemsAnswer).total
          : isObjectValue
            ? (val as LineItemsAnswer).total
            : undefined;
      const emitRows = (nextRows: Record<string, unknown>[]) => {
        if (isObjectValue || (field.lineItemColumns && !field.columns)) {
          setField(field.id, { rows: nextRows, total: 0, ...(field.lineItemCurrency ? { currency: field.lineItemCurrency } : {}) });
        } else {
          setField(field.id, nextRows);
        }
      };
      const addRow = () => {
        const empty: Record<string, unknown> = {};
        for (const col of columns) empty[col.id] = col.type === "number" || col.type === "currency" ? 0 : "";
        emitRows([...rows, empty]);
      };
      const updateCell = (idx: number, colId: string, cellVal: unknown) => {
        emitRows(rows.map((row, i) => (i === idx ? { ...row, [colId]: cellVal } : row)));
      };
      const removeRow = (idx: number) => {
        emitRows(rows.filter((_, i) => i !== idx));
      };
      return (
        <div key={field.id} className="ap-field">
          <div className="ap-row" style={{ justifyContent: "space-between" }}>
            <span>
              {field.label}
              {field.required ? " *" : ""}
            </span>
            <button type="button" className="ap-secondary ap-btn-inline" disabled={disabled} onClick={addRow}>
              <Plus size={16} />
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
                const CellInput = col.type === "date" ? DateField : "input";
                return (
                  <label key={col.id} className="ap-field">
                    <span>{col.label}</span>
                    <CellInput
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
          {typeof lineTotal === "number" && (
            <small className="ap-muted">
              {t("approvals.preview.total", {
                amount: displayMoney(lineTotal, field.lineItemCurrency ?? selectedCurrency ?? schema.defaultCurrency ?? "USD"),
              })}
            </small>
          )}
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
            placeholder={field.placeholder}
            disabled={disabled || field.readOnly}
            onChange={(e) => setField(field.id, e.target.value)}
          />
          {field.description && <small className="ap-muted">{field.description}</small>}
        </label>
      );
    }

    if (field.type === "multiple_choice") {
      const strVal = typeof val === "string" ? val : "";
      const optionLabels = options.map((o) => o.label);
      const isCustomOther = Boolean(field.allowOther && strVal && !optionLabels.includes(strVal));
      const otherText = otherInputs[field.id] ?? (isCustomOther ? strVal : "");
      return (
        <div key={field.id} className="ap-field" role="radiogroup" aria-label={field.label}>
          <span>
            {field.label}
            {field.required ? " *" : ""}
          </span>
          <div className="ap-form" style={{ gap: 6 }}>
            {options.map((opt) => (
              <label key={opt.id} className="ap-check">
                <input
                  type="radio"
                  name={`ap-mc-${field.id}`}
                  checked={strVal === opt.label}
                  disabled={disabled || field.readOnly}
                  onChange={() => setField(field.id, opt.label)}
                />
                <span>{starterChoice(templateSlug, field, opt.label, locale)}</span>
              </label>
            ))}
            {field.allowOther && (
              <div className="ap-row" style={{ gap: 8 }}>
                <label className="ap-check">
                  <input
                    type="radio"
                    name={`ap-mc-${field.id}`}
                    checked={isCustomOther}
                    disabled={disabled || field.readOnly}
                    onChange={() => setField(field.id, otherText || t("approvals.form.otherOption"))}
                  />
                  <span>{t("approvals.form.otherOption")}</span>
                </label>
                <input
                  type="text"
                  aria-label={t("approvals.form.otherPlaceholder")}
                  placeholder={t("approvals.form.otherPlaceholder")}
                  value={otherText}
                  disabled={disabled || field.readOnly}
                  onChange={(e) => {
                    const next = e.target.value;
                    setOtherInputs((prev) => ({ ...prev, [field.id]: next }));
                    setField(field.id, next);
                  }}
                />
              </div>
            )}
          </div>
          {field.description && <small className="ap-muted">{field.description}</small>}
        </div>
      );
    }

    if (field.type === "single_select" || field.type === "dropdown") {
      const strVal = typeof val === "string" ? val : "";
      const optionLabels = options.map((o) => o.label);
      const isCustomOther = Boolean(field.allowOther && strVal && !optionLabels.includes(strVal));
      const selectValue = isCustomOther ? "__other__" : (strVal || (field.type === "single_select" ? (options[0]?.label ?? "") : ""));
      return (
        <div key={field.id} className="ap-field">
          <label className="ap-field">
            <span>
              {field.label}
              {field.required ? " *" : ""}
            </span>
            <SelectControl
              value={selectValue}
              disabled={disabled || field.readOnly}
              onChange={(e) => {
                if (e.target.value === "__other__") {
                  const text = otherInputs[field.id] || "";
                  setField(field.id, text || t("approvals.form.otherOption"));
                } else {
                  setField(field.id, e.target.value);
                }
              }}
            >
              {(!field.required || field.type === "dropdown") && (
                <option value="">{t("approvals.form.selectOption")}</option>
              )}
              {options.map((opt) => (
                <option key={opt.id} value={opt.label}>
                  {starterChoice(templateSlug, field, opt.label, locale)}
                </option>
              ))}
              {field.allowOther && <option value="__other__">{t("approvals.form.otherOption")}</option>}
            </SelectControl>
          </label>
          {field.allowOther && selectValue === "__other__" && (
            <input
              type="text"
              placeholder={t("approvals.form.otherPlaceholder")}
              value={otherInputs[field.id] ?? (isCustomOther ? strVal : "")}
              disabled={disabled || field.readOnly}
              onChange={(e) => {
                const next = e.target.value;
                setOtherInputs((prev) => ({ ...prev, [field.id]: next }));
                setField(field.id, next);
              }}
            />
          )}
          {field.description && <small className="ap-muted">{field.description}</small>}
        </div>
      );
    }

    if (field.type === "multi_select" || field.type === "checkboxes") {
      const selected = Array.isArray(val) ? (val as string[]) : [];
      const optionLabels = options.map((o) => o.label);
      const customEntry = selected.find((x) => !optionLabels.includes(x)) ?? "";
      const otherText = otherInputs[field.id] ?? customEntry;
      return (
        <div key={field.id} className="ap-field">
          <span>
            {field.label}
            {field.required ? " *" : ""}
          </span>
          <div className="ap-row" style={{ flexWrap: "wrap" }}>
            {options.map((opt) => (
              <label key={opt.id} className="ap-check">
                <input
                  type="checkbox"
                  checked={selected.includes(opt.label)}
                  disabled={disabled || field.readOnly}
                  onChange={(e) => {
                    const next = e.target.checked
                      ? [...selected, opt.label]
                      : selected.filter((x) => x !== opt.label);
                    setField(field.id, next);
                  }}
                />
                <span>{starterChoice(templateSlug, field, opt.label, locale)}</span>
              </label>
            ))}
            {field.allowOther && (
              <div className="ap-row" style={{ gap: 6 }}>
                <label className="ap-check">
                  <input
                    type="checkbox"
                    checked={Boolean(customEntry)}
                    disabled={disabled || field.readOnly}
                    onChange={(e) => {
                      const baseSelected = selected.filter((x) => optionLabels.includes(x));
                      if (e.target.checked) {
                        const text = (otherText || t("approvals.form.otherOption")).trim();
                        setField(field.id, [...baseSelected, text]);
                      } else {
                        setField(field.id, baseSelected);
                      }
                    }}
                  />
                  <span>{t("approvals.form.otherOption")}</span>
                </label>
                <input
                  type="text"
                  placeholder={t("approvals.form.otherPlaceholder")}
                  value={otherText}
                  disabled={disabled || field.readOnly}
                  onChange={(e) => {
                    const next = e.target.value;
                    setOtherInputs((prev) => ({ ...prev, [field.id]: next }));
                    const baseSelected = selected.filter((x) => optionLabels.includes(x));
                    setField(field.id, next.trim() ? [...baseSelected, next.trim()] : baseSelected);
                  }}
                />
              </div>
            )}
          </div>
          {field.description && <small className="ap-muted">{field.description}</small>}
        </div>
      );
    }

    if (field.type === "linear_scale") {
      const min = field.scaleMin ?? field.validation?.min ?? 1;
      const max = field.scaleMax ?? field.validation?.max ?? 5;
      const items = Array.from({ length: Math.max(1, max - min + 1) }, (_, i) => min + i);
      return (
        <div key={field.id} className="ap-field">
          <span>
            {field.label}
            {field.required ? " *" : ""}
          </span>
          <div className="ap-row" style={{ gap: 6, alignItems: "center", flexWrap: "wrap" }}>
            {field.scaleMinLabel && <small className="ap-muted">{field.scaleMinLabel}</small>}
            {items.map((n) => (
              <button
                key={n}
                type="button"
                className={val === n ? "ap-primary" : "ap-secondary"}
                disabled={disabled || field.readOnly}
                onClick={() => setField(field.id, n)}
              >
                {n}
              </button>
            ))}
            {field.scaleMaxLabel && <small className="ap-muted">{field.scaleMaxLabel}</small>}
          </div>
          {field.description && <small className="ap-muted">{field.description}</small>}
        </div>
      );
    }

    if (field.type === "rating") {
      const max = field.ratingMax ?? field.validation?.max ?? 5;
      const current = typeof val === "number" ? val : 0;
      return (
        <div key={field.id} className="ap-field">
          <span>
            {field.label}
            {field.required ? " *" : ""}
          </span>
          <div className="ap-row" style={{ gap: 6 }}>
            {Array.from({ length: max }, (_, i) => i + 1).map((n) => (
              <button
                key={n}
                type="button"
                className={current >= n ? "ap-primary" : "ap-secondary"}
                aria-label={t("approvals.form.rateValue", { value: String(n) })}
                disabled={disabled || field.readOnly}
                onClick={() => setField(field.id, n)}
              >
                <Star size={14} filled={current >= n} />
              </button>
            ))}
          </div>
          {field.description && <small className="ap-muted">{field.description}</small>}
        </div>
      );
    }

    if (field.type === "multiple_choice_grid") {
      const rows = field.gridRows ?? [];
      const cols = field.gridColumns ?? [];
      const map = (typeof val === "object" && val !== null && !Array.isArray(val) ? val : {}) as Record<string, string>;
      return (
        <div key={field.id} className="ap-field">
          <span>
            {field.label}
            {field.required ? " *" : ""}
          </span>
          <table className="ap-table">
            <thead>
              <tr>
                <th />
                {cols.map((c) => <th key={c.id}>{c.label}</th>)}
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.id}>
                  <td>{r.label}</td>
                  {cols.map((c) => (
                    <td key={c.id} style={{ textAlign: "center" }}>
                      <input
                        type="radio"
                        name={`ap-grid-${field.id}-${r.id}`}
                        checked={map[r.label] === c.label}
                        disabled={disabled || field.readOnly}
                        onChange={() => setField(field.id, { ...map, [r.label]: c.label })}
                      />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
          {field.description && <small className="ap-muted">{field.description}</small>}
        </div>
      );
    }

    if (field.type === "checkbox_grid") {
      const rows = field.gridRows ?? [];
      const cols = field.gridColumns ?? [];
      const map = (typeof val === "object" && val !== null && !Array.isArray(val) ? val : {}) as Record<string, string[]>;
      return (
        <div key={field.id} className="ap-field">
          <span>
            {field.label}
            {field.required ? " *" : ""}
          </span>
          <table className="ap-table">
            <thead>
              <tr>
                <th />
                {cols.map((c) => <th key={c.id}>{c.label}</th>)}
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => {
                const rowList = Array.isArray(map[r.label]) ? map[r.label] : [];
                return (
                  <tr key={r.id}>
                    <td>{r.label}</td>
                    {cols.map((c) => {
                      const checked = rowList.includes(c.label);
                      return (
                        <td key={c.id} style={{ textAlign: "center" }}>
                          <input
                            type="checkbox"
                            checked={checked}
                            disabled={disabled || field.readOnly}
                            onChange={() => {
                              const nextRow = checked ? rowList.filter((x) => x !== c.label) : [...rowList, c.label];
                              setField(field.id, { ...map, [r.label]: nextRow });
                            }}
                          />
                        </td>
                      );
                    })}
                  </tr>
                );
              })}
            </tbody>
          </table>
          {field.description && <small className="ap-muted">{field.description}</small>}
        </div>
      );
    }

    if (field.type === "person") {
      const currentId = typeof val === "string" ? val : "";
      return (
        <div key={field.id} className="ap-field">
          <span>
            {field.label}
            {field.required ? " *" : ""}
          </span>
          <PeoplePicker
            label={field.label}
            placeholder={field.placeholder ?? t("approvals.form.pickPerson")}
            kinds={["person"]}
            exclude={currentId ? [currentId] : []}
            onPick={(entry) => {
              setPersonLabels((prev) => ({ ...prev, [entry.id]: entry.name }));
              setField(field.id, entry.id);
            }}
          />
          {currentId && (
            <div className="ap-chip-row">
              <span className="ap-pill">
                {personLabels[currentId] ?? currentId}
                {!disabled && !field.readOnly && (
                  <button
                    type="button"
                    aria-label={t("approvals.action.remove")}
                    style={{ padding: 2 }}
                    onClick={() => setField(field.id, "")}
                  >
                    <X size={14} />
                  </button>
                )}
              </span>
            </div>
          )}
          {field.description && <small className="ap-muted">{field.description}</small>}
        </div>
      );
    }

    if (field.type === "department") {
      const currentDept = typeof val === "string" ? val : "";
      return (
        <label key={field.id} className="ap-field">
          <span>
            {field.label}
            {field.required ? " *" : ""}
          </span>
          {departments.length > 0 ? (
            <SelectControl
              value={currentDept}
              disabled={disabled || field.readOnly}
              onChange={(e) => setField(field.id, e.target.value)}
            >
              <option value="">{t("approvals.form.selectDepartment")}</option>
              {departments.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.displayPath ?? d.name}
                </option>
              ))}
            </SelectControl>
          ) : (
            <input
              type="text"
              value={currentDept}
              placeholder={field.placeholder ?? t("approvals.form.selectDepartment")}
              disabled={disabled || field.readOnly}
              onChange={(e) => setField(field.id, e.target.value)}
            />
          )}
          {field.description && <small className="ap-muted">{field.description}</small>}
        </label>
      );
    }

    if (field.type === "file_upload") {
      const items = Array.isArray(val) ? (val as { driveFileId: string; fileName: string }[]) : [];
      return (
        <div key={field.id} className="ap-field">
          <span>
            {field.label}
            {field.required ? " *" : ""}
          </span>
          <input
            type="text"
            placeholder={field.placeholder ?? t("approvals.form.fileRefPlaceholder")}
            value={items.map((x) => x.driveFileId).join(", ")}
            disabled={disabled || field.readOnly}
            onChange={(e) => {
              const ids = e.target.value
                .split(",")
                .map((s) => s.trim())
                .filter(Boolean);
              setField(
                field.id,
                ids.map((id) => ({
                  uploadId: id,
                  driveFileId: id,
                  fileName: id,
                  mediaType: "application/octet-stream",
                  sizeBytes: 0,
                })),
              );
            }}
          />
          {field.description && <small className="ap-muted">{field.description}</small>}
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

    if (field.type === "currency") {
      const numVal =
        typeof val === "number"
          ? val
          : val && typeof val === "object" && "amount" in val
            ? (val as CurrencyAnswer).amount
            : val === undefined || val === null
              ? ""
              : String(val);
      return (
        <label key={field.id} className="ap-field">
          <span>
            {field.label}
            {field.required ? " *" : ""}
            {(field.currencyCode ?? field.currency) ? ` (${field.currencyCode ?? field.currency})` : ""}
          </span>
          <input
            type="number"
            step="any"
            value={numVal}
            disabled={disabled || field.readOnly}
            readOnly={field.readOnly}
            onChange={(e) => setField(field.id, e.target.value === "" ? "" : Number(e.target.value))}
          />
          {field.description && <small className="ap-muted">{field.description}</small>}
        </label>
      );
    }

    const FieldInput = field.type === "date" ? DateField : "input";
    const inputType =
      field.type === "number"
        ? "number"
        : field.type === "date"
          ? "date"
          : field.type === "time"
            ? "time"
            : field.type === "email"
              ? "email"
              : field.type === "phone"
                ? "tel"
                : "text";

    return (
      <label key={field.id} className="ap-field">
        <span>
          {field.label}
          {field.required ? " *" : ""}
        </span>
        <FieldInput
          type={inputType}
          step={inputType === "number" ? "any" : undefined}
          placeholder={field.placeholder}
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

  return (
    <div className="ap-form">
      {isMultiSection && currentSection && (
        <div className="ap-section-box ap-section-tonal">
          <div className="ap-row" style={{ justifyContent: "space-between" }}>
            <strong>{currentSection.title || t("approvals.form.sectionFallback", { num: String(currentIdx + 1) })}</strong>
            <span className="ap-pill">
              {t("approvals.form.sectionProgress", { current: String(currentIdx + 1), total: String(sections.length) })}
            </span>
          </div>
          {currentSection.description && <small className="ap-muted">{currentSection.description}</small>}
        </div>
      )}

      {visibleFields.map((field) => {
        const errors = submitted || touched.includes(field.id) ? fieldErrors.filter(error => error.fieldId === field.id) : [];
        return (
          <div key={field.id} onBlur={(event) => {
            // Inserting an error between pointer-down and click can move the action out from under the pointer.
            if (event.relatedTarget instanceof HTMLButtonElement) return;
            if (!event.currentTarget.contains(event.relatedTarget)) {
              setTouched(previous => previous.includes(field.id) ? previous : [...previous, field.id]);
            }
          }}>
            {renderField(field)}
            {errors.map(({ message }, index) => <div key={index} role="alert" className="ap-error">{message}</div>)}
          </div>
        );
      })}
      {submitted && isMultiSection && fieldErrors.some(error => !visibleFields.some(field => field.id === error.fieldId)) && (
        <p className="ap-error" role="alert">{t("approvals.preview.otherSection")}</p>
      )}

      {isMultiSection && (
        <div className="ap-row" style={{ justifyContent: "space-between", marginTop: 4 }}>
          {sectionStack.length > 1 ? (
            <button
              type="button"
              className="ap-secondary ap-btn-inline"
              disabled={disabled}
              onClick={() => setSectionStack((prev) => prev.slice(0, -1))}
            >
              <ChevronLeft size={16} />
              {t("approvals.form.previousSection")}
            </button>
          ) : (
            <span />
          )}
          {stepDecision.action === "next" && stepDecision.nextIndex !== undefined && (
            <button
              type="button"
              className="ap-secondary ap-btn-inline"
              disabled={disabled}
              onClick={() => setSectionStack((prev) => [...prev, stepDecision.nextIndex!])}
            >
              {t("approvals.form.nextSection")}
              <ChevronRight size={16} />
            </button>
          )}
        </div>
      )}
    </div>
  );
}
