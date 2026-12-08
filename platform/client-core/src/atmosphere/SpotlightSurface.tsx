import { useCallback, useEffect, useRef, useState, type PointerEvent, type ReactNode, type RefObject } from "react";
import "./atmosphere.css";

export interface SpotlightSurfaceProps {
  as?: "div" | "section" | "article";
  /** When true, wraps an existing card without adding duplicate glass background or shadow. */
  flush?: boolean;
  /** Enables pointer-tracking hairline border spotlight on fine-pointer devices. */
  interactive?: boolean;
  className?: string;
  children: ReactNode;
}

const prefersReducedMotion = () =>
  typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/**
 * Elevated architectural frosted glass surface with a subtle pointer-tracking 1px hairline border spotlight.
 * Updates `--mx` and `--my` directly on the DOM node inside `requestAnimationFrame` so pointer movement never
 * triggers React re-renders; inert on touch devices and under `prefers-reduced-motion: reduce`.
 */
export function SpotlightSurface({ as = "div", flush = false, interactive = true, className, children }: SpotlightSurfaceProps) {
  const surfaceRef = useRef<HTMLElement>(null);
  const frameRef = useRef<number>(0);
  const pointRef = useRef<{ x: number; y: number } | null>(null);
  const [active, setActive] = useState(false);

  useEffect(() => () => {
    if (frameRef.current) cancelAnimationFrame(frameRef.current);
  }, []);

  const handlePointerMove = useCallback((event: PointerEvent<HTMLElement>) => {
    if (!interactive || event.pointerType === "touch" || prefersReducedMotion()) return;
    const node = surfaceRef.current;
    if (!node) return;
    const rect = node.getBoundingClientRect();
    pointRef.current = { x: event.clientX - rect.left, y: event.clientY - rect.top };
    if (!active) setActive(true);
    if (!frameRef.current) {
      frameRef.current = requestAnimationFrame(() => {
        frameRef.current = 0;
        const target = surfaceRef.current;
        const coords = pointRef.current;
        if (!target || !coords) return;
        target.style.setProperty("--mx", `${coords.x.toFixed(1)}px`);
        target.style.setProperty("--my", `${coords.y.toFixed(1)}px`);
      });
    }
  }, [interactive, active]);

  const handlePointerLeave = useCallback(() => {
    if (frameRef.current) {
      cancelAnimationFrame(frameRef.current);
      frameRef.current = 0;
    }
    setActive(false);
  }, []);

  const classes = [
    "atmo-spotlight",
    flush ? "atmo-spotlight-flush" : "",
    active ? "atmo-spotlight-active" : "",
    className ?? "",
  ].filter(Boolean).join(" ");

  const shared = {
    className: classes,
    onPointerMove: interactive ? handlePointerMove : undefined,
    onPointerLeave: interactive ? handlePointerLeave : undefined,
  };

  if (as === "section") return <section ref={surfaceRef} {...shared}>{children}</section>;
  if (as === "article") return <article ref={surfaceRef} {...shared}>{children}</article>;
  return <div ref={surfaceRef as RefObject<HTMLDivElement | null>} {...shared}>{children}</div>;
}
