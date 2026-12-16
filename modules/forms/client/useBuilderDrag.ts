import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";

type MoveItem = (fromSection: number, fromIndex: number, toSection: number, slot: number) => void;

function scrollParent(column: HTMLElement) {
  for (let parent = column.parentElement; parent; parent = parent.parentElement) {
    if (parent.scrollHeight > parent.clientHeight && /^(auto|scroll)$/.test(getComputedStyle(parent).overflowY)) return parent;
  }
  return document.scrollingElement ?? document.documentElement;
}

// The pointer can stay still for many frames while the cards move past it.
function edgeSpeed(y: number, top: number, bottom: number) {
  const edge = Math.min(96, (bottom - top) / 4);
  if (edge <= 0) return 0;
  const distance = Math.min(y - top, bottom - y);
  if (distance >= edge) return 0;
  const fraction = 1 - Math.max(0, distance) / edge;
  return (y < top + edge ? -1 : 1) * 1200 * fraction * fraction;
}

export function useBuilderDrag(moveItem: MoveItem) {
  const preview = useRef<HTMLDivElement>(null);
  const [dragging, setDragging] = useState<{ id: string; label: string } | null>(null);
  const cancel = useRef<(() => void) | null>(null);
  // A save already in flight can finish while the pointer is held.
  const move = useRef(moveItem);
  useLayoutEffect(() => { move.current = moveItem; });
  useEffect(() => () => cancel.current?.(), []);

  const start = (event: ReactPointerEvent<HTMLElement>, section: number, index: number, id: string, label: string) => {
    if (event.button !== 0 || !event.isPrimary || cancel.current) return;
    const handle: HTMLElement = event.currentTarget;
    const column = handle.closest<HTMLElement>(".fm-builder-col");
    const ghost = preview.current;
    if (!column || !ghost) return;
    event.preventDefault();
    const { pointerId, pointerType, clientX: startX, clientY: startY } = event;
    handle.setPointerCapture(pointerId);
    const scroll = scrollParent(column);
    const bar = column.closest(".fm-shell")?.querySelector(".fm-topbar");
    const sections = Array.from(column.querySelectorAll<HTMLElement>("[data-section-id]"), (element) => ({
      element,
      cards: Array.from(element.querySelectorAll<HTMLElement>(".fm-card-question")),
      end: element.querySelector<HTMLElement>(".fm-section-add"),
    }));
    let x = startX, y = startY;
    let active = false;
    let indicator: HTMLElement | null = null;
    let frame = 0, previousTime = 0, remainder = 0;
    const listeners = new AbortController();
    const { signal } = listeners;

    function destination() {
      const bounds = scroll === document.scrollingElement ? null : scroll.getBoundingClientRect();
      const top = Math.max(0, bounds?.top ?? 0, bar?.getBoundingClientRect().bottom ?? 0);
      const bottom = Math.min(window.innerHeight, bounds?.bottom ?? window.innerHeight);
      const cursor = Math.max(top, Math.min(bottom, y));
      let toSection = sections.findIndex(({ element }) => element.getBoundingClientRect().bottom >= cursor);
      if (toSection < 0) toSection = sections.length - 1;
      const { cards, end } = sections[toSection];
      let slot = cards.findIndex((card) => {
        const rect = card.getBoundingClientRect();
        return cursor < rect.top + rect.height / 2;
      });
      if (slot < 0) slot = cards.length;
      return { toSection, slot, marker: cards[slot] ?? end, speed: edgeSpeed(y, top, bottom) };
    }

    const render = (time: number) => {
      frame = 0;
      const { marker, speed } = destination();
      const elapsed = previousTime ? Math.min(32, time - previousTime) : 16;
      previousTime = time;
      // Resolve the preview's width in CSS, even if React hasn't painted its title yet.
      const above = y + 64 >= window.innerHeight || (pointerType === "touch" && y > 80);
      const top = above ? y - 64 : y + 12;
      ghost.style.transform = `translate3d(clamp(8px, ${x + 12}px, 100vw - 100% - 8px), ${top}px, 0)`;
      if (marker !== indicator) {
        indicator?.classList.remove("fm-drop-before");
        indicator = marker;
        indicator?.classList.add("fm-drop-before");
      }
      if (speed && (speed < 0 ? scroll.scrollTop > 0 : scroll.scrollTop + scroll.clientHeight < scroll.scrollHeight)) {
        const distance = speed * elapsed / 1000 + remainder;
        const step = Math.trunc(distance);
        remainder = distance - step;
        if (step) scroll.scrollBy({ top: step, behavior: "instant" });
        schedule();
      }
    };

    function schedule() {
      if (active && !frame) frame = requestAnimationFrame(render);
    }

    function stop() {
      listeners.abort();
      cancelAnimationFrame(frame);
      indicator?.classList.remove("fm-drop-before");
      if (handle.hasPointerCapture(pointerId)) handle.releasePointerCapture(pointerId);
      cancel.current = null;
      if (active) setDragging(null);
    }

    cancel.current = stop;
    handle.addEventListener("pointermove", (e) => {
      if (e.pointerId !== pointerId) return;
      x = e.clientX;
      y = e.clientY;
      if (!active) {
        if (Math.hypot(x - startX, y - startY) < 4) return;
        active = true;
        if (document.activeElement instanceof HTMLElement && column.contains(document.activeElement)) document.activeElement.blur();
        window.getSelection()?.removeAllRanges();
        setDragging({ id, label });
      }
      schedule();
    }, { signal });
    handle.addEventListener("pointerup", (e) => {
      if (e.pointerId !== pointerId) return;
      y = e.clientY;
      const target = active ? destination() : null;
      stop();
      if (target) move.current(section, index, target.toSection, target.slot);
    }, { signal });
    handle.addEventListener("pointercancel", stop, { signal });
    handle.addEventListener("lostpointercapture", stop, { signal });
    window.addEventListener("blur", stop, { signal });
    window.addEventListener("scroll", schedule, { capture: true, signal });
    window.addEventListener("keydown", (e) => {
      if (e.key === "Escape") stop();
    }, { signal });
  };

  return { dragging, start, preview };
}
