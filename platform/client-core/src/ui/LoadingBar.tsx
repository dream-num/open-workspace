import { createPortal } from "react-dom";
import { translate, useT } from "../i18n";

interface LoadingBarProps {
  label?: string;
  /** Use overlay in a positioned preview stage, dialog only while the dialog shell itself is downloading. */
  placement?: "overlay" | "dialog" | "list";
}

/** Place first in the waiting region, below any persistent header. Remove on success, failure or dismissal. */
export function LoadingBar({ label, placement }: LoadingBarProps) {
  const t = useT();
  const bar = <span className={placement === "overlay" ? "ow-loading-bar ow-loading-overlay" : "ow-loading-bar"}
    role="progressbar" aria-label={label ?? t("workspace.loadingContent")}/>;
  // A lazy dialog may be requested inside a clipped list or a toolbar. Never move focus ahead of the dialog.
  if (placement === "dialog") return createPortal(<span className="ow-loading-dialog">{bar}</span>, document.body);
  if (placement === "list") return <span className="ow-loading-list">
    {bar}
    <span aria-hidden="true"><span/><span/><span/></span>
  </span>;
  return bar;
}

/** Imperative editor mounts share the same track and timing as React surfaces. */
export function createLoadingBar(label: string) {
  const bar = document.createElement("span");
  bar.className = "ow-loading-bar";
  bar.setAttribute("role", "progressbar");
  bar.setAttribute("aria-label", label);
  return bar;
}

/** Command handlers that must resolve a module before calling openDialog have no Suspense boundary. */
export async function loadDialog<T>(module: Promise<T>): Promise<T> {
  const placeholder = document.createElement("span");
  placeholder.className = "ow-loading-dialog";
  placeholder.append(createLoadingBar(translate("workspace.loadingContent")));
  document.body.append(placeholder);
  try {
    return await module;
  } finally {
    placeholder.remove();
  }
}
