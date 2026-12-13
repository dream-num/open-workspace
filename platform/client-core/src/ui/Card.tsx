import type { HTMLAttributes, ReactNode } from "react";

export interface CardProps extends HTMLAttributes<HTMLDivElement> {
  interactive?: boolean;
  selected?: boolean;
  children: ReactNode;
}

/** Shared surface card container (U7a) styled by the active pack via `.ow-ui-card`. */
export function Card({ interactive, selected, className = "", children, ...rest }: CardProps) {
  return (
    <div
      {...rest}
      className={`ow-ui-card ${interactive ? "ow-ui-card-interactive" : ""} ${className}`.trim()}
      data-selected={selected ? "" : undefined}
    >
      {children}
    </div>
  );
}
