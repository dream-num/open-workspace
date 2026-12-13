import { useId, type Ref, type TextareaHTMLAttributes } from "react";

export interface TextAreaProps extends TextareaHTMLAttributes<HTMLTextAreaElement> {
  label?: string;
  hint?: string;
  error?: string;
  textareaRef?: Ref<HTMLTextAreaElement>;
}

/** Shared multi-line text area (U7a), keeping native form semantics and accessible hint/error descriptions. */
export function TextArea({ label, hint, error, id, className = "", textareaRef, "aria-describedby": describedBy, ...rest }: TextAreaProps) {
  const generated = useId();
  const fieldId = id ?? generated;
  const hintId = hint ? `${fieldId}-hint` : undefined;
  const errorId = error ? `${fieldId}-error` : undefined;
  const described = [describedBy, errorId, hintId].filter(Boolean).join(" ") || undefined;
  const area = (
    <textarea
      {...rest}
      id={fieldId}
      ref={textareaRef}
      className={`ow-ui-textarea ${className}`.trim()}
      aria-invalid={error ? true : rest["aria-invalid"]}
      aria-describedby={described}
    />
  );
  if (!label && !hint && !error) return area;
  return (
    <div className="ow-ui-field">
      {label && <label className="ow-ui-field-label" htmlFor={fieldId}>{label}</label>}
      {area}
      {hint && <span className="ow-ui-field-hint" id={hintId}>{hint}</span>}
      {error && <span className="ow-ui-field-error" id={errorId} role="alert">{error}</span>}
    </div>
  );
}
