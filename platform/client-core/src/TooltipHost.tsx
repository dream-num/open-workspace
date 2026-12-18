import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { findTooltipControl, findTooltipTarget, tooltipText } from "./tooltip";

/*
 * Material Design 3 plain tooltips for icon-only buttons and links across every app.
 * Automatically activates on buttons/links that carry an icon or avatar with no visible label text
 * (reading `data-tooltip`, `title`, or `aria-label`), keeps any native `title` suppressed for the
 * entire hover (including across clicks, React re-renders, and open `aria-expanded="true"` menus),
 * skips subtrees that render their own tooltips (such as `data-ow-custom-tooltip` and embedded
 * Univer editors/portals), and clamps the floating label cleanly inside the viewport.
 */

interface TooltipState {
  target: HTMLElement;
  text: string;
  x: number;
  y: number;
  ready: boolean;
}

interface SuppressedTitle {
  el: HTMLElement;
  title: string;
  observer: MutationObserver;
}

const HOVER_DELAY_MS = 200;
const WARM_WINDOW_MS = 350;
const VIEWPORT_MARGIN = 8;
const OFFSET_PX = 6;

function findControl(node: EventTarget | null): HTMLElement | null {
  if (!(node instanceof Element)) return null;
  return findTooltipControl<HTMLElement>(node);
}

function findTarget(node: EventTarget | null): HTMLElement | null {
  if (!(node instanceof Element)) return null;
  return findTooltipTarget<HTMLElement>(node);
}

/** Global Material Design 3 plain tooltip layer for icon-only controls. */
export function TooltipHost() {
  const [tip, setTip] = useState<TooltipState | null>(null);
  const tipRef = useRef<HTMLDivElement>(null);
  const timerRef = useRef<number | undefined>(undefined);
  const lastShownRef = useRef(0);
  const activeTargetRef = useRef<HTMLElement | null>(null);
  const suppressedRef = useRef<SuppressedTitle | null>(null);

  useEffect(() => {
    const restoreTitle = () => {
      const saved = suppressedRef.current;
      if (!saved) return;
      suppressedRef.current = null;
      saved.observer.disconnect();
      saved.el.removeAttribute("data-ow-title");
      if (!saved.el.hasAttribute("title")) saved.el.setAttribute("title", saved.title);
    };

    const suppressTitle = (el: HTMLElement) => {
      if (suppressedRef.current?.el === el) return;
      restoreTitle();
      const native = el.getAttribute("title");
      if (!native) return;
      const entry: SuppressedTitle = {
        el,
        title: native,
        observer: new MutationObserver(() => {
          // If React re-applies or updates `title` while the pointer is still on `el`
          // (e.g. clicking a toggle button or opening a menu), capture the latest text and
          // strip `title` before the browser can show a native tooltip.
          const latest = el.getAttribute("title");
          if (latest !== null) {
            entry.title = latest;
            el.setAttribute("data-ow-title", latest);
            el.removeAttribute("title");
          }
        }),
      };
      suppressedRef.current = entry;
      el.setAttribute("data-ow-title", native);
      el.removeAttribute("title");
      entry.observer.observe(el, { attributes: true, attributeFilter: ["title"] });
    };

    const hide = (markWarm = false) => {
      window.clearTimeout(timerRef.current);
      timerRef.current = undefined;
      if (markWarm && activeTargetRef.current) lastShownRef.current = Date.now();
      activeTargetRef.current = null;
      setTip(null);
    };

    const show = (target: HTMLElement, immediate: boolean) => {
      const text = tooltipText(target);
      if (!text) return;
      window.clearTimeout(timerRef.current);
      activeTargetRef.current = target;
      const delay = immediate || Date.now() - lastShownRef.current < WARM_WINDOW_MS ? 0 : HOVER_DELAY_MS;
      const open = () => {
        if (activeTargetRef.current !== target || !target.isConnected) return;
        if (target.getAttribute("aria-expanded") === "true") return;
        const rect = target.getBoundingClientRect();
        if (rect.width === 0 && rect.height === 0) return;
        lastShownRef.current = Date.now();
        setTip({ target, text, x: rect.left + rect.width / 2, y: rect.bottom + OFFSET_PX, ready: false });
      };
      if (delay === 0) open();
      else timerRef.current = window.setTimeout(open, delay);
    };

    const onPointerOver = (event: PointerEvent) => {
      if (event.pointerType === "touch") return;
      const control = findControl(event.target);
      if (!control) {
        restoreTitle();
        if (activeTargetRef.current) hide(true);
        return;
      }
      suppressTitle(control);
      if (control.getAttribute("aria-expanded") === "true") {
        if (activeTargetRef.current) hide(false);
        return;
      }
      if (activeTargetRef.current === control) return;
      show(control, false);
    };

    const onPointerOut = (event: PointerEvent) => {
      const suppressed = suppressedRef.current?.el ?? null;
      if (suppressed && !(event.relatedTarget instanceof Node && suppressed.contains(event.relatedTarget))) {
        const nextControl = findControl(event.relatedTarget);
        if (nextControl !== suppressed) restoreTitle();
      }
      const current = activeTargetRef.current;
      if (!current) return;
      if (event.relatedTarget instanceof Node && current.contains(event.relatedTarget)) return;
      const next = findTarget(event.relatedTarget);
      if (next && next === current) return;
      hide(true);
    };

    const onFocusIn = (event: FocusEvent) => {
      const target = findTarget(event.target);
      if (!target) return;
      // Don't float a tooltip over text inputs while typing or tabbing into them.
      if (target.tagName === "INPUT" || target.tagName === "TEXTAREA") return;
      // Show on keyboard focus-visible only, not after a mouse click.
      let keyboardFocus = false;
      try { keyboardFocus = target.matches(":focus-visible"); } catch { keyboardFocus = false; }
      if (!keyboardFocus) return;
      suppressTitle(target);
      show(target, true);
    };

    const onFocusOut = (event: FocusEvent) => {
      const current = activeTargetRef.current;
      // Roving focus inside menus fires focusout on the previous node right after pointerover enters
      // the newly hovered item; only hide when focus leaves the active tooltip target while unhovered.
      if (current && event.target instanceof Node && current.contains(event.target)) {
        let hovered = false;
        try { hovered = current.matches(":hover"); } catch { hovered = false; }
        if (!hovered) hide(false);
      }
      const saved = suppressedRef.current?.el;
      if (saved) {
        let hovered = false;
        try { hovered = saved.matches(":hover"); } catch { hovered = false; }
        if (!hovered) restoreTitle();
      }
    };
    const isPopupTrigger = (el: HTMLElement) =>
      el.hasAttribute("aria-haspopup") || el.getAttribute("aria-expanded") === "true";

    const onPointerDown = () => {
      hide(false);
      // Keep native `title` suppressed on menu/popover triggers after click so it never floats
      // over the menu that just opened; restore it on plain buttons so DOM title checks stay intact.
      const saved = suppressedRef.current?.el;
      if (saved && !isPopupTrigger(saved)) restoreTitle();
    };
    const onInput = () => { if (activeTargetRef.current) hide(false); };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" || (activeTargetRef.current && (activeTargetRef.current.tagName === "INPUT" || activeTargetRef.current.tagName === "TEXTAREA"))) {
        hide(false);
      }
    };
    const onScroll = () => { if (activeTargetRef.current) hide(false); };
    const onBlur = () => { hide(false); restoreTitle(); };

    document.addEventListener("pointerover", onPointerOver, true);
    document.addEventListener("pointerout", onPointerOut, true);
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("input", onInput, true);
    document.addEventListener("focusin", onFocusIn, true);
    document.addEventListener("focusout", onFocusOut, true);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onScroll);
    window.addEventListener("hashchange", onBlur);
    window.addEventListener("blur", onBlur);
    return () => {
      hide(false);
      restoreTitle();
      document.removeEventListener("pointerover", onPointerOver, true);
      document.removeEventListener("pointerout", onPointerOut, true);
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("input", onInput, true);
      document.removeEventListener("focusin", onFocusIn, true);
      document.removeEventListener("focusout", onFocusOut, true);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onScroll);
      window.removeEventListener("hashchange", onBlur);
      window.removeEventListener("blur", onBlur);
    };
  }, []);

  useLayoutEffect(() => {
    if (!tip || tip.ready || !tipRef.current) return;
    if (!tip.target.isConnected) { setTip(null); return; }
    const trigger = tip.target.getBoundingClientRect();
    const box = tipRef.current.getBoundingClientRect();
    const maxX = Math.max(VIEWPORT_MARGIN, window.innerWidth - box.width - VIEWPORT_MARGIN);
    const x = Math.round(Math.min(maxX, Math.max(VIEWPORT_MARGIN, trigger.left + trigger.width / 2 - box.width / 2)));
    let y = Math.round(trigger.bottom + OFFSET_PX);
    if (y + box.height > window.innerHeight - VIEWPORT_MARGIN) {
      y = Math.round(Math.max(VIEWPORT_MARGIN, trigger.top - box.height - OFFSET_PX));
    }
    setTip((prev) => prev && prev.target === tip.target ? { ...prev, x, y, ready: true } : prev);
  }, [tip]);

  if (!tip) return null;
  return <div
    ref={tipRef}
    className="ow-tooltip"
    role="tooltip"
    style={{ left: tip.x, top: tip.y, opacity: tip.ready ? 1 : 0 }}
  >{tip.text}</div>;
}
