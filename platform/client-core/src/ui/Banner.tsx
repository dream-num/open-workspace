import type { ReactNode } from "react";

export type BannerTone = "info" | "warning" | "error" | "success";

export interface BannerProps {
  tone?: BannerTone;
  children: ReactNode;
  actions?: ReactNode;
  className?: string;
  "data-testid"?: string;
}

/** Shared inline/top notice banner (U7a) — used for non-blocking alerts such as interface change reload notices. */
export function Banner({ tone = "info", children, actions, className = "", "data-testid": testId }: BannerProps) {
  return (
    <div
      className={`ow-ui-banner ${className}`.trim()}
      data-tone={tone}
      role={tone === "error" || tone === "warning" ? "alert" : "status"}
      aria-live={tone === "error" ? "assertive" : "polite"}
      data-testid={testId}
    >
      <div className="ow-ui-banner-body">{children}</div>
      {actions && <div className="ow-ui-banner-actions">{actions}</div>}
    </div>
  );
}
