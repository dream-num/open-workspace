import "@material/web/button/filled-button.js";
import "@material/web/button/filled-tonal-button.js";
import "@material/web/button/outlined-button.js";
import "@material/web/button/text-button.js";
import "@material/web/iconbutton/icon-button.js";
import "./material-button.css";
import { createElement, type Ref } from "react";
import type { IconComponent } from "./symbol";

interface Props {
  variant?: "filled" | "filled-tonal" | "outlined" | "text";
  icon?: IconComponent;
  type?: "button" | "submit";
  children: string;
  onClick?: () => void;
  href?: string;
  disabled?: boolean;
  expanded?: boolean;
  active?: boolean;
  ref?: Ref<HTMLElement>;
}

/** The accessible label names the icon-only control inside Material Web's shadow root. */
export function MaterialIconButton({ icon: Icon, label, className, ...props }: {
  icon: IconComponent; label: string; onClick?: () => void; href?: string; disabled?: boolean; className?: string;
}) {
  return createElement("md-icon-button", {
    ...props, className: `ow-material-button ${className ?? ""}`.trim(), type: "button", "aria-label": label, title: label,
  }, <Icon size={24}/>);
}

/** React passes the workspace icon to Material Web's named icon slot. */
export function MaterialButton({ variant = "text", icon: Icon, children, expanded, active, ...props }: Props) {
  return createElement(`md-${variant}-button`, {
    className: "ow-material-button", type: "button", ...props,
    "aria-expanded": expanded === undefined ? undefined : String(expanded),
    "data-active": active ? "" : undefined,
  }, Icon && <Icon slot="icon" size={18} filled={active}/>, children);
}
