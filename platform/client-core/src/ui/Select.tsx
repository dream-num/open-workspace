import { createElement, useId, type ComponentPropsWithRef, type ReactNode, type Ref, type SelectHTMLAttributes } from "react";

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

// The browser's implicit value box cannot be styled when the label is wider than the field.
// Let the native picker clone the selected option into a shrinkable, single-line value box.
const customizable = typeof window !== "undefined" && "HTMLSelectedContentElement" in window;

/** Native select for inline controls and fields that already have their own label and layout. */
export function SelectControl({ children, onKeyDown, ...props }: ComponentPropsWithRef<"select">) {
  return (
    <select {...props} onKeyDown={(event) => {
      // A customizable picker dispatches Escape from its option. Let the browser close just the picker.
      if (event.key === "Escape" && event.target instanceof HTMLOptionElement) {
        event.stopPropagation();
        const select = event.currentTarget;
        // Wait for the modal's next-frame focus guard. Never take focus from another control.
        const dialog = select.closest('[role="dialog"], dialog');
        if (dialog) requestAnimationFrame(() => requestAnimationFrame(() => {
          if (document.activeElement === dialog) select.focus({ preventScroll: true });
        }));
        return;
      }
      onKeyDown?.(event);
    }}>
      {customizable && !props.multiple && props.size === undefined && (
        <button type="button">{createElement("selectedcontent")}</button>
      )}
      {children}
    </select>
  );
}

/** Shared field with optional label, hint and validation feedback. */
export function Select({ label, hint, error, options, id, className = "", selectRef, children, "aria-describedby": describedBy, ...rest }: SelectProps) {
  const generated = useId();
  const fieldId = id ?? generated;
  const hintId = hint ? `${fieldId}-hint` : undefined;
  const errorId = error ? `${fieldId}-error` : undefined;
  const described = [describedBy, errorId, hintId].filter(Boolean).join(" ") || undefined;
  const select = (
    <SelectControl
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
    </SelectControl>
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
