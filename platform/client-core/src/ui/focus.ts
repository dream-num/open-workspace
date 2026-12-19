import { useRef } from "react";

interface FocusClaim {
  element: HTMLElement;
  afterFocus?: () => void;
}

let claimed: FocusClaim | undefined;
let clearTimer: ReturnType<typeof setTimeout> | undefined;

/**
 * Declares an intentional focus destination for a menu action (such as File › Rename focusing the file name input)
 * so closing the menu hands focus directly to that element instead of restoring focus to the editor canvas.
 */
export function claimEditorFocus(element: HTMLElement | null | undefined, afterFocus?: () => void): void {
  if (!element) return;
  const initialValue = element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement ? element.value : undefined;
  const guarded = afterFocus ? () => {
    if (initialValue !== undefined && (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) && element.value !== initialValue) return;
    afterFocus();
  } : undefined;
  const claim: FocusClaim = { element, afterFocus: guarded };
  claimed = claim;
  if (clearTimer !== undefined) clearTimeout(clearTimer);
  // Drop an unconsumed claim on the next macrotask so non-menu invocations cannot hijack a later menu close.
  clearTimer = setTimeout(() => {
    if (claimed === claim) claimed = undefined;
    clearTimer = undefined;
  }, 0);
  element.focus();
  guarded?.();
}

/** Consumes any focus claim registered by the just-invoked menu action. */
export function consumeEditorFocusClaim(): HTMLElement | undefined {
  const next = claimed;
  claimed = undefined;
  if (clearTimer !== undefined) { clearTimeout(clearTimer); clearTimer = undefined; }
  if (!next || !next.element.isConnected) return undefined;
  // Run right after Base UI applies finalFocus, before any subsequent key event is dispatched.
  if (next.afterFocus) queueMicrotask(() => next.afterFocus?.());
  return next.element;
}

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
