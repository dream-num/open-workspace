import type { AnchorHTMLAttributes, ButtonHTMLAttributes, Ref } from "react";
import type { IconComponent } from "./symbol";

interface SharedProps {
  icon: IconComponent;
  label: string;
  size?: "sm" | "md";
  active?: boolean;
  disabled?: boolean;
  className?: string;
}

export type IconButtonProps =
  | (SharedProps & { href?: undefined; ref?: Ref<HTMLButtonElement> } & Omit<ButtonHTMLAttributes<HTMLButtonElement>, keyof SharedProps | "ref">)
  | (SharedProps & { href: string; type?: never; ref?: Ref<HTMLAnchorElement> } & Omit<AnchorHTMLAttributes<HTMLAnchorElement>, keyof SharedProps | "href" | "ref">);

/**
 * Shared icon-only action control (U7a). Always carries an accessible label and title; styled by the active pack via
 * `.ow-ui-icon-btn`.
 */
export function IconButton(props: IconButtonProps) {
  const {
    icon: Icon,
    label,
    size = "md",
    active,
    disabled,
    className = "",
    title,
    ...rest
  } = props;
  const iconSize = size === "sm" ? 18 : 22;
  const cls = `ow-ui-icon-btn ${className}`.trim();
  const common = {
    className: cls,
    "aria-label": label,
    title: title ?? label,
    "data-size": size,
    "data-active": active ? "" : undefined,
  };
  if ("href" in rest && rest.href !== undefined) {
    const { href, ref, onClick, ...anchorRest } = rest;
    return (
      <a
        {...anchorRest}
        ref={ref}
        href={disabled ? undefined : href}
        aria-disabled={disabled ? true : undefined}
        onClick={disabled ? (event) => { event.preventDefault(); } : onClick}
        {...common}
      >
        <Icon size={iconSize} filled={active} aria-hidden/>
      </a>
    );
  }
  const { type = "button", ref, ...buttonRest } = rest as Omit<ButtonHTMLAttributes<HTMLButtonElement>, keyof SharedProps | "ref"> & { ref?: Ref<HTMLButtonElement> };
  return (
    <button
      {...buttonRest}
      ref={ref}
      type={type}
      disabled={disabled}
      {...common}
    >
      <Icon size={iconSize} filled={active} aria-hidden/>
    </button>
  );
}
