import { Switch as BaseSwitch } from "@base-ui/react/switch";
import type { ReactNode } from "react";

export interface SwitchProps {
  checked?: boolean;
  defaultChecked?: boolean;
  onCheckedChange?: (checked: boolean) => void;
  disabled?: boolean;
  readOnly?: boolean;
  required?: boolean;
  name?: string;
  id?: string;
  label?: ReactNode;
  "aria-label"?: string;
  "data-testid"?: string;
  className?: string;
}

/** Shared toggle switch (U7a) built on Base UI `Switch`, exposing `[data-checked]` and `[data-disabled]` for packs. */
export function Switch({
  checked,
  defaultChecked,
  onCheckedChange,
  disabled,
  readOnly,
  required,
  name,
  id,
  label,
  "aria-label": ariaLabel,
  "data-testid": testId,
  className = "",
}: SwitchProps) {
  const control = (
    <BaseSwitch.Root
      id={id}
      name={name}
      checked={checked}
      defaultChecked={defaultChecked}
      onCheckedChange={onCheckedChange ? (next) => onCheckedChange(next) : undefined}
      disabled={disabled}
      readOnly={readOnly}
      required={required}
      aria-label={ariaLabel}
      data-testid={testId}
      className={`ow-ui-switch ${label ? "" : className}`.trim()}
    >
      <BaseSwitch.Thumb className="ow-ui-switch-thumb"/>
    </BaseSwitch.Root>
  );
  if (!label) return control;
  return (
    <label className={`ow-ui-switch-row ${className}`.trim()}>
      {control}
      <span className="ow-ui-switch-label">{label}</span>
    </label>
  );
}
