import type { AnchorHTMLAttributes, ButtonHTMLAttributes, ReactNode, Ref } from "react";
import type { IconComponent } from "./symbol";

export type ButtonVariant = "filled" | "tonal" | "outlined" | "text" | "danger";
export type ButtonSize = "sm" | "md";

interface SharedProps {
  variant?: ButtonVariant;
  size?: ButtonSize;
  icon?: IconComponent;
  active?: boolean;
  expanded?: boolean;
  disabled?: boolean;
  className?: string;
  children?: ReactNode;
}

export type ButtonProps =
  | (SharedProps & { href?: undefined; ref?: Ref<HTMLButtonElement | HTMLElement> } & Omit<ButtonHTMLAttributes<HTMLButtonElement>, keyof SharedProps | "ref">)
  | (SharedProps & { href: string; type?: never; ref?: Ref<HTMLAnchorElement | HTMLElement> } & Omit<AnchorHTMLAttributes<HTMLAnchorElement>, keyof SharedProps | "href" | "ref">);

/**
 * Shared action button (U7a). Renders a semantic `<button>` (or `<a>` when `href` is set) styled entirely by the
 * active interface pack via `.ow-ui-btn` and `[data-variant]`. Replaces `MaterialButton` without shadow DOM overhead.
 */
export function Button(props: ButtonProps) {
  const {
    variant = "text",
    size = "md",
    icon: Icon,
    active,
    expanded,
    disabled,
    className = "",
    children,
    ...rest
  } = props;
  const iconSize = size === "sm" ? 16 : 18;
  const cls = `ow-ui-btn ${className}`.trim();
  const dataAttrs = {
    "data-variant": variant,
    "data-size": size,
    "data-active": active ? "" : undefined,
    "aria-expanded": expanded === undefined ? undefined : expanded,
  };
  if ("href" in rest && rest.href !== undefined) {
    const { href, ref, onClick, ...anchorRest } = rest;
    return (
      <a
        {...anchorRest}
        ref={ref as Ref<HTMLAnchorElement>}
        href={disabled ? undefined : href}
        className={cls}
        aria-disabled={disabled ? true : undefined}
        onClick={disabled ? (event) => { event.preventDefault(); } : onClick}
        {...dataAttrs}
      >
        {Icon && <Icon size={iconSize} filled={active} aria-hidden/>}
        {children}
      </a>
    );
  }
  const { type = "button", ref, ...buttonRest } = rest as Omit<ButtonHTMLAttributes<HTMLButtonElement>, keyof SharedProps | "ref"> & { ref?: Ref<HTMLButtonElement | HTMLElement> };
  return (
    <button
      {...buttonRest}
      ref={ref as Ref<HTMLButtonElement>}
      type={type}
      disabled={disabled}
      className={cls}
      {...dataAttrs}
    >
      {Icon && <Icon size={iconSize} filled={active} aria-hidden/>}
      {children}
    </button>
  );
}
