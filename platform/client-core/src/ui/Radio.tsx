import type { InputHTMLAttributes, ReactNode } from "react";

export interface RadioProps extends Omit<InputHTMLAttributes<HTMLInputElement>, "type"> {
  label?: ReactNode;
}

/** Shared native radio input (U7a) with accessible label wrapping and pack skin styling. */
export function Radio({ label, className = "", ...rest }: RadioProps) {
  if (!label) return <input {...rest} type="radio" className={`ow-ui-radio-input ${className}`.trim()}/>;
  return (
    <label className={`ow-ui-radio ${className}`.trim()}>
      <input {...rest} type="radio" className="ow-ui-radio-input"/>
      <span>{label}</span>
    </label>
  );
}
