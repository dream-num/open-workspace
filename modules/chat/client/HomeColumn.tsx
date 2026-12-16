import { useT } from "@open-workspace/client-core/i18n";
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { ChatStorage } from "./local";

const gutter = 16;
const minimumList = 320;
const minimumChat = 360;

// Measure the space inside Chat. The drawer, the application rail and the assistant can all change its width.
export function HomeColumn({ split, storage, children }: { split: boolean; storage: ChatStorage; children: ReactNode }) {
  const t = useT();
  const column = useRef<HTMLDivElement>(null);
  const [available, setAvailable] = useState(0);
  const [share, setShare] = useState(storage.splitPane.share);
  const drag = useRef<{ pointer: number; start: number; width: number; direction: number } | null>(null);

  useLayoutEffect(() => {
    const container = column.current?.parentElement;
    if (!split || !container) return;
    const observer = new ResizeObserver(([entry]) => setAvailable(entry.contentRect.width - gutter));
    observer.observe(container);
    return () => observer.disconnect();
  }, [split]);

  const maximumList = Math.max(minimumList, available - minimumChat);
  const clamp = (value: number) => Math.max(minimumList, Math.min(value, maximumList));
  const width = clamp(available * share);
  function change(value: number, save: boolean) {
    if (available < minimumList + minimumChat) return;
    const next = clamp(value) / available;
    setShare(next);
    if (save) storage.splitPane.setShare(next);
  }
  function reset() {
    storage.splitPane.resetShare();
    setShare(storage.splitPane.share());
  }
  const label = t("chat.home.resize");
  return <div ref={column} className="ch-home-column" data-split={split || undefined}
    style={split ? { width: width + gutter } : undefined}>
    {children}
    {split && <div className="ch-home-divider" role="separator" tabIndex={0} aria-orientation="vertical"
      aria-label={label} title={label} aria-valuemin={minimumList} aria-valuemax={Math.round(maximumList)} aria-valuenow={Math.round(width)}
      style={{ width: gutter }}
      onDoubleClick={reset}
      onKeyDown={event => {
        const step = getComputedStyle(event.currentTarget).direction === "rtl" ? -16 : 16;
        switch (event.key) {
          case "ArrowLeft": change(width - step, true); break;
          case "ArrowRight": change(width + step, true); break;
          case "Home": change(minimumList, true); break;
          case "End": change(maximumList, true); break;
          case "Enter": reset(); break;
          default: return;
        }
        event.preventDefault();
      }}
      onPointerDown={event => {
        if (event.button !== 0 || drag.current) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        const direction = getComputedStyle(event.currentTarget).direction === "rtl" ? -1 : 1;
        drag.current = { pointer: event.pointerId, start: event.clientX, width, direction };
      }}
      onPointerMove={event => {
        const move = drag.current;
        if (move?.pointer === event.pointerId) change(move.width + (event.clientX - move.start) * move.direction, false);
      }}
      onPointerUp={event => {
        const move = drag.current;
        if (move?.pointer !== event.pointerId) return;
        // A click at a clamped width must not replace the user's preferred proportion.
        if (event.clientX !== move.start) change(move.width + (event.clientX - move.start) * move.direction, true);
        else setShare(storage.splitPane.share());
        drag.current = null;
      }}
      onLostPointerCapture={() => {
        if (drag.current) setShare(storage.splitPane.share());
        drag.current = null;
      }}/>}
  </div>;
}
