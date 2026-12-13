import { useId, type ReactNode, type Ref, type SelectHTMLAttributes } from "react";

export interface SelectOption {
  value: string;
  label: string;
  disabled?: boolean;
}

export interface SelectProps extends SelectHTMLAttributes<HTMLSelectElement> {
  label?: string;
  hint?: string;
  error?: string;
  options?: readonly SelectOption[];
  selectRef?: Ref<HTMLSelectElement>;
  children?: ReactNode;
}

/**
 * Shared single-value select (U7a). Retains native `<select>` styled progressively with CSS `appearance: base-select`
 * (0 KB extra JS, zero DOM inflation, full native keyboard/touch/E2E `.selectOption()` compatibility).
 */
export function Select({ label, hint, error, options, id, className = "", selectRef, children, "aria-describedby": describedBy, ...rest }: SelectProps) {
  const generated = useId();
  const fieldId = id ?? generated;
  const hintId = hint ? `${fieldId}-hint` : undefined;
  const errorId = error ? `${fieldId}-error` : undefined;
  const described = [describedBy, errorId, hintId].filter(Boolean).join(" ") || undefined;
  const select = (
    <select
      {...rest}
      id={fieldId}
      ref={selectRef}
      className={`ow-ui-select ${className}`.trim()}
      aria-invalid={error ? true : rest["aria-invalid"]}
      aria-describedby={described}
    >
      {options ? options.map((opt) => (
        <option key={opt.value} value={opt.value} disabled={opt.disabled}>{opt.label}</option>
      )) : children}
    </select>
  );
  if (!label && !hint && !error) return select;
  return (
    <div className="ow-ui-field">
      {label && <label className="ow-ui-field-label" htmlFor={fieldId}>{label}</label>}
      {select}
      {hint && <span className="ow-ui-field-hint" id={hintId}>{hint}</span>}
      {error && <span className="ow-ui-field-error" id={errorId} role="alert">{error}</span>}
    </div>
  );
}
