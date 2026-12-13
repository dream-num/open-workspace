import { useCallback } from "react";
import { currentPack } from "../interface";
import type { AppShellProps, EditorFrameProps, HomeFrameProps, PageSurfaceProps, ShellBarFrameProps } from "./places";
import { setAppShellElement } from "./shell-store";

/*
 * The platform's own frames (U2, docs/design/interface.md, section 6; U6, docs/design/interface-packs.md, section 4.2):
 * what a page draws when no pack is installed, or the installed one brings no frame of the kind. They draw every place
 * in its order and decide nothing about layout, which is the pack's; the look of the default interface is in the pack
 * `google` (interfaces/google/frames/).
 *
 * Each keeps the class names of its outermost element and the attributes the platform's rules read: the apps'
 * stylesheets find a page's bar and an editor by them, and the editor's print restriction (`data-print-restricted`,
 * base.css) holds with any frame.
 */

/** Persistent outer shell, drawing banner, active page body, aside panel, and global overlays in order. */
export function OwnAppShell({ mode, banner, aside, overlays, children }: AppShellProps) {
  const ref = useCallback((el: HTMLDivElement | null) => { setAppShellElement(el); }, []);
  return <div ref={ref} className="ow-app" data-shell-mode={mode}>
    {banner}
    <div className="ow-app-body">{children}</div>
    {aside}
    {overlays}
  </div>;
}

/** Platform fallback page surface: renders sidebar, children, aside, and overlays in document order. */
export function OwnPageSurface({ className, rootRef, style, sidebar, aside, overlays, chrome, children }: PageSurfaceProps) {
  const Tag = chrome?.as ?? "div";
  return <Tag ref={rootRef as never} className={className} style={style}>
    {sidebar}
    {children}
    {aside}
    {overlays}
  </Tag>;
}

/** The bar across the top of an app's page, with its places in order. */
export function OwnShellBarFrame({ variant, drawer, mark, search, navigation, language, panels, launcher, account }: ShellBarFrameProps) {
  return <header className={variant ? `ph-bar ${variant}` : "ph-bar"}>
    {drawer}{mark}{navigation || search}{language}{panels}{launcher}{account}
  </header>;
}

/** The frame around an open file, with its places in order and the editor's node last but the overlays. */
export function OwnEditorFrame({
  root, kind, phone, menusHidden, printRestricted, home, name, fileActions, access, back, saveState, menus, actions, panels, account,
  toolbar, error, status, canvas, overlays,
}: EditorFrameProps) {
  return <main ref={root} className={`editor-shell editor-${kind} editor-${phone ? "mobile" : "desktop"} ${menusHidden ? "menus-hidden" : ""}`}
    data-print-restricted={printRestricted || undefined}>
    <header className="editor-header">{home}{name}{fileActions}{access}{back}{saveState}{menus}{actions}{panels}{account}</header>
    {toolbar}
    {error}
    {status}
    {canvas}
    {overlays}
  </main>;
}

/** The home page of an app that makes files, with its places in order. */
export function OwnHomeFrame({ variants, style, bar, navigation, templates, recent, create, overlays }: HomeFrameProps) {
  return <div className={["ph", "ph-file-home", ...variants].join(" ")} style={style}>
    {bar}
    {navigation}
    <main>
      {templates}
      {recent}
    </main>
    {create}
    {overlays}
  </div>;
}

/** The installed pack's outer shell, or the platform's own. */
export const appShellFrame = () => currentPack()?.frames?.appShell ?? OwnAppShell;
/** The installed pack's page surface, or the platform's own. */
export const pageSurfaceFrame = () => currentPack()?.frames?.pageSurface ?? OwnPageSurface;
/** The installed pack's bar, or the platform's own. */
export const shellBarFrame = () => currentPack()?.frames?.bar ?? OwnShellBarFrame;
/** The installed pack's editor frame, or the platform's own. */
export const editorFrame = () => currentPack()?.frames?.editor ?? OwnEditorFrame;
/** The installed pack's home frame, or the platform's own. */
export const homeFrame = () => currentPack()?.frames?.home ?? OwnHomeFrame;
