import type { ButtonHTMLAttributes, ReactNode } from "react";
import type { IconComponent } from "./symbol";

export interface ChipProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "children"> {
  selected?: boolean;
  icon?: IconComponent;
  children: ReactNode;
}

/** Shared filter/selection chip (U7a), styled by Google as GM3 pill/8px filter chip and by Slack as crisp 6px toggle pill. */
export function Chip({ selected, icon: Icon, className = "", children, type = "button", ...rest }: ChipProps) {
  return (
    <button
      {...rest}
      type={type}
      className={`ow-ui-chip ${className}`.trim()}
      aria-pressed={selected}
      data-selected={selected ? "" : undefined}
    >
      {Icon && <Icon size={16} filled={selected} aria-hidden/>}
      <span>{children}</span>
    </button>
  );
}
