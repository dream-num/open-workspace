import { useRef } from "react";

/**
 * A bar of controls above the editor must not keep the focus it takes: when one of its popups closes, focus goes
 * back to where it was, so typing carries on in the document.
 *
 * `remember` goes on the bar (pointer down and focus, both in the capture phase) and notes what had focus just
 * before; `back` is what Base UI's `finalFocus` asks for. It answers `false` ("leave focus alone") when nothing
 * was focused, as in a sheet with no cell being edited, where the editor reads the keyboard from the page.
 */
export function useEditorFocus() {
  const editor = useRef<HTMLElement | null>(null);
  function remember(event: { currentTarget: HTMLElement }) {
    const active = document.activeElement;
    if (!(active instanceof HTMLElement) || active === document.body) editor.current = null;
    else if (!event.currentTarget.contains(active) && !active.closest(".ow-layer")) editor.current = active;
  }
  const back = (): HTMLElement | false => (editor.current?.isConnected ? editor.current : false);
  return { remember, back };
}
