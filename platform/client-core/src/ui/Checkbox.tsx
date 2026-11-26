import type { ComponentProps } from "react";
import { Check, Minus } from "./icons";

/** Keep the native label, keyboard and mixed-state behavior under the pack's selection marks. */
export function Checkbox({ indeterminate = false, ...props }: Omit<ComponentProps<"input">, "type" | "ref"> & { indeterminate?: boolean }) {
  const Mark = indeterminate ? Minus : Check;
  return <span className="ow-checkbox">
    <input {...props} type="checkbox" ref={input => { if (input) input.indeterminate = indeterminate; }}/>
    <Mark size={16} aria-hidden/>
  </span>;
}
