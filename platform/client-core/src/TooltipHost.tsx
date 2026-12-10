import { useEffect, useLayoutEffect, useRef, useState } from "react";

/*
 * Material Design 3 plain tooltips for icon-only buttons and links across every app.
 * Automatically activates on buttons/links that carry an icon or avatar with no visible label text
 * (reading `data-tooltip`, `title`, or `aria-label`), suppresses the delayed native browser tooltip
 * only while hovered, and clamps the floating label cleanly inside the viewport.
 */

interface TooltipState {
  target: HTMLElement;
  text: string;
  x: number;
  y: number;
  ready: boolean;
}

const HOVER_DELAY_MS = 200;
const WARM_WINDOW_MS = 350;
const VIEWPORT_MARGIN = 8;
const OFFSET_PX = 6;

function hasVisibleText(node: Node): boolean {
  if (node.nodeType === Node.TEXT_NODE) return Boolean(node.textContent?.trim());
  if (node.nodeType !== Node.ELEMENT_NODE) return false;
  const el = node as Element;
  if (el.getAttribute("aria-hidden") === "true") return false;
  if (el.classList.contains("sr-only") || el.classList.contains("nt-badge") || el.classList.contains("apps-count")) return false;
  for (let child = el.firstChild; child; child = child.nextSibling) {
    if (hasVisibleText(child)) return true;
  }
  return false;
}

function isIconOnlyControl(el: HTMLElement): boolean {
  if (el.hasAttribute("data-tooltip")) return true;
  if (!el.querySelector("svg, .cp-face, .avatar, .product-icon")) return false;
  return !hasVisibleText(el);
}

function tooltipText(el: HTMLElement): string {
  return (
    el.getAttribute("data-tooltip")
    ?? el.getAttribute("data-ow-title")
    ?? el.getAttribute("title")
    ?? el.getAttribute("aria-label")
    ?? ""
  ).trim();
}

function findTarget(node: EventTarget | null): HTMLElement | null {
  if (!(node instanceof Element)) return null;
  const el = node.closest<HTMLElement>("button, a[href], [data-tooltip]");
  if (!el) return null;
  if (el.hasAttribute("data-ow-custom-tooltip")) return null;
  if (el.getAttribute("aria-expanded") === "true") return null;
  if (!isIconOnlyControl(el)) return null;
  return tooltipText(el) ? el : null;
}

/** Global Material Design 3 plain tooltip layer for icon-only controls. */
export function TooltipHost() {
  const [tip, setTip] = useState<TooltipState | null>(null);
  const tipRef = useRef<HTMLDivElement>(null);
  const timerRef = useRef<number | undefined>(undefined);
  const lastShownRef = useRef(0);
  const activeTargetRef = useRef<HTMLElement | null>(null);
  const suppressedRef = useRef<{ el: HTMLElement; title: string } | null>(null);

  useEffect(() => {
    const restoreTitle = () => {
      const saved = suppressedRef.current;
      if (!saved) return;
      suppressedRef.current = null;
      saved.el.removeAttribute("data-ow-title");
      if (!saved.el.hasAttribute("title")) saved.el.setAttribute("title", saved.title);
    };

    const suppressTitle = (el: HTMLElement) => {
      if (suppressedRef.current?.el === el) return;
      restoreTitle();
      const native = el.getAttribute("title");
      if (native) {
        suppressedRef.current = { el, title: native };
        el.setAttribute("data-ow-title", native);
        el.removeAttribute("title");
      }
    };

    const hide = (markWarm = false) => {
      window.clearTimeout(timerRef.current);
      timerRef.current = undefined;
      if (markWarm && activeTargetRef.current) lastShownRef.current = Date.now();
      activeTargetRef.current = null;
      restoreTitle();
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
      const target = findTarget(event.target);
      if (!target) {
        if (activeTargetRef.current) hide(true);
        return;
      }
      if (activeTargetRef.current === target) return;
      suppressTitle(target);
      show(target, false);
    };

    const onPointerOut = (event: PointerEvent) => {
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
      // Show on keyboard focus-visible only, not after a mouse click.
      let keyboardFocus = false;
      try { keyboardFocus = target.matches(":focus-visible"); } catch { keyboardFocus = false; }
      if (!keyboardFocus) return;
      show(target, true);
    };

    const onFocusOut = () => { hide(false); };
    const onPointerDown = () => { hide(false); };
    const onKeyDown = (event: KeyboardEvent) => { if (event.key === "Escape") hide(false); };
    const onScroll = () => { if (activeTargetRef.current) hide(false); };

    document.addEventListener("pointerover", onPointerOver, true);
    document.addEventListener("pointerout", onPointerOut, true);
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("focusin", onFocusIn, true);
    document.addEventListener("focusout", onFocusOut, true);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onScroll);
    window.addEventListener("hashchange", onScroll);
    window.addEventListener("blur", onScroll);
    return () => {
      hide(false);
      document.removeEventListener("pointerover", onPointerOver, true);
      document.removeEventListener("pointerout", onPointerOut, true);
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("focusin", onFocusIn, true);
      document.removeEventListener("focusout", onFocusOut, true);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onScroll);
      window.removeEventListener("hashchange", onScroll);
      window.removeEventListener("blur", onScroll);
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
