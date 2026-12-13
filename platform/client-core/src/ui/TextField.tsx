import { useId, type InputHTMLAttributes, type Ref } from "react";

export interface TextFieldProps extends Omit<InputHTMLAttributes<HTMLInputElement>, "size"> {
  label?: string;
  hint?: string;
  error?: string;
  inputRef?: Ref<HTMLInputElement>;
}

/** Shared single-line text input (U7a), keeping native form semantics and accessible hint/error descriptions. */
export function TextField({ label, hint, error, id, className = "", inputRef, "aria-describedby": describedBy, ...rest }: TextFieldProps) {
  const generated = useId();
  const fieldId = id ?? generated;
  const hintId = hint ? `${fieldId}-hint` : undefined;
  const errorId = error ? `${fieldId}-error` : undefined;
  const described = [describedBy, errorId, hintId].filter(Boolean).join(" ") || undefined;
  const input = (
    <input
      {...rest}
      id={fieldId}
      ref={inputRef}
      className={`ow-ui-input ${className}`.trim()}
      aria-invalid={error ? true : rest["aria-invalid"]}
      aria-describedby={described}
    />
  );
  if (!label && !hint && !error) return input;
  return (
    <div className="ow-ui-field">
      {label && <label className="ow-ui-field-label" htmlFor={fieldId}>{label}</label>}
      {input}
      {hint && <span className="ow-ui-field-hint" id={hintId}>{hint}</span>}
      {error && <span className="ow-ui-field-error" id={errorId} role="alert">{error}</span>}
    </div>
  );
}
