import { currentPack } from "../interface";
import type { EditorFrameProps } from "./places";

/**
 * The editor frame of Google's editors (docs/ui/editor.md): the product's mark on the left of a title row over the menu
 * bar, the actions and the account on the right, the toolbar under them, and the editor's node filling the rest.
 */
export function EditorFrame({
  root, kind, phone, menusHidden, printRestricted, home, name, fileActions, access, back, saveState, menus, actions, panels, account,
  toolbar, error, status, canvas, overlays,
}: EditorFrameProps) {
  return <main ref={root} className={`editor-shell editor-${kind} editor-${phone ? "mobile" : "desktop"} ${menusHidden ? "menus-hidden" : ""}`}
    data-print-restricted={printRestricted || undefined}>
    <header className="editor-header">
      {home}
      {/* As in the Google editors: the title row and the menu bar stack to the right of the product icon. */}
      <div className="editor-titleblock">
        <div className="editor-titlerow">{name}{fileActions}{access}{back}{saveState}</div>
        {menus}
      </div>
      <div className="editor-header-actions">{actions}{panels}{account}</div>
    </header>
    {toolbar}
    {error}
    {status}
    {canvas}
    {overlays}
  </main>;
}

/** The installed pack's frame, or this one. */
export const editorFrame = () => currentPack()?.frames?.editor ?? EditorFrame;
