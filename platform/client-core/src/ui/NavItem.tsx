import type { ReactNode } from "react";
import type { IconComponent } from "./symbol";

export interface NavItemProps {
  icon?: IconComponent;
  label: ReactNode;
  badge?: ReactNode;
  active?: boolean;
  href?: string;
  onClick?: () => void;
  disabled?: boolean;
  className?: string;
  title?: string;
  "data-testid"?: string;
}

/** Shared navigation item (U7a) for sidebars and rails, rendering an `<a>` or `<button>` with consistent active state. */
export function NavItem({ icon: Icon, label, badge, active, href, onClick, disabled, className = "", title, "data-testid": testId }: NavItemProps) {
  const cls = `ow-ui-nav-item ${className}`.trim();
  const content = (
    <>
      {Icon && <Icon size={20} filled={active} aria-hidden/>}
      <span className="ow-ui-nav-label">{label}</span>
      {badge !== undefined && <span className="ow-ui-nav-badge">{badge}</span>}
    </>
  );
  if (href !== undefined) {
    return (
      <a
        href={disabled ? undefined : href}
        className={cls}
        aria-current={active ? "page" : undefined}
        aria-disabled={disabled ? true : undefined}
        data-active={active ? "" : undefined}
        title={title}
        data-testid={testId}
        onClick={onClick}
      >
        {content}
      </a>
    );
  }
  return (
    <button
      type="button"
      className={cls}
      disabled={disabled}
      aria-current={active ? "page" : undefined}
      data-active={active ? "" : undefined}
      title={title}
      data-testid={testId}
      onClick={onClick}
    >
      {content}
    </button>
  );
}
