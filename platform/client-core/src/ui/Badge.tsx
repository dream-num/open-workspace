import type { HTMLAttributes, ReactNode } from "react";

export type BadgeTone = "neutral" | "primary" | "success" | "warning" | "error";

export interface BadgeProps extends HTMLAttributes<HTMLSpanElement> {
  tone?: BadgeTone;
  children: ReactNode;
}

/** Shared count/status pill (U7a), styled per tone via `.ow-ui-badge[data-tone]`. */
export function Badge({ tone = "neutral", className = "", children, ...rest }: BadgeProps) {
  return (
    <span {...rest} className={`ow-ui-badge ${className}`.trim()} data-tone={tone}>
      {children}
    </span>
  );
}
