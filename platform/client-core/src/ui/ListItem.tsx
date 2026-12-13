import type { ReactNode } from "react";

export interface ListItemProps {
  leading?: ReactNode;
  title: ReactNode;
  subtitle?: ReactNode;
  trailing?: ReactNode;
  selected?: boolean;
  href?: string;
  onClick?: () => void;
  className?: string;
  "data-testid"?: string;
}

/** Shared list row (U7a) with leading/body/trailing slots, styled by the active pack via `.ow-ui-list-item`. */
export function ListItem({ leading, title, subtitle, trailing, selected, href, onClick, className = "", "data-testid": testId }: ListItemProps) {
  const cls = `ow-ui-list-item ${className}`.trim();
  const body = (
    <>
      {leading}
      <span className="ow-ui-list-item-body">
        <span className="ow-ui-list-item-title">{title}</span>
        {subtitle && <span className="ow-ui-list-item-sub">{subtitle}</span>}
      </span>
      {trailing}
    </>
  );
  if (href !== undefined) {
    return <a href={href} className={cls} data-selected={selected ? "" : undefined} data-testid={testId} onClick={onClick}>{body}</a>;
  }
  if (onClick) {
    return <button type="button" className={cls} data-selected={selected ? "" : undefined} data-testid={testId} onClick={onClick}>{body}</button>;
  }
  return <div className={cls} data-selected={selected ? "" : undefined} data-testid={testId}>{body}</div>;
}
