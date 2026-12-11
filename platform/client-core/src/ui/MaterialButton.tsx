import "@material/web/button/filled-tonal-button.js";
import "@material/web/button/outlined-button.js";
import "@material/web/button/text-button.js";
import "./material-button.css";
import { createElement, type Ref } from "react";
import type { IconComponent } from "./symbol";

interface Props {
  variant?: "filled-tonal" | "outlined" | "text";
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

/** React passes the workspace icon to Material Web's named icon slot. */
export function MaterialButton({ variant = "text", icon: Icon, children, expanded, active, ...props }: Props) {
  return createElement(`md-${variant}-button`, {
    className: "ow-material-button", type: "button", ...props,
    "aria-expanded": expanded === undefined ? undefined : String(expanded),
    "data-active": active ? "" : undefined,
  }, Icon && <Icon slot="icon" size={18} filled={active}/>, children);
}
