import { useEffect, useState } from "react";

/** Whether the person asked for less motion: then everything is still and complete (SET-027). */
export const stillness = () => typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/**
 * Words that appear a letter at a time, as the agent's first words do when a model answers (SET-011, SET-027). With
 * reduced motion they are there whole. The whole text is in the page from the start for a screen reader, which reads
 * the live region once it is complete.
 */
export function Typed({ text, className }: { text: string; className?: string }) {
  const [shown, setShown] = useState(() => stillness() ? text.length : 0);
  useEffect(() => {
    if (stillness()) { setShown(text.length); return; }
    setShown(0);
    let frame = 0;
    let started: number | undefined;
    const step = (time: number) => {
      started ??= time;
      // About 30 ms a letter; a frame the browser skips only shows more letters at once.
      const count = Math.min(text.length, Math.floor((time - started) / 30) + 1);
      setShown(count);
      if (count < text.length) frame = requestAnimationFrame(step);
    };
    frame = requestAnimationFrame(step);
    return () => cancelAnimationFrame(frame);
  }, [text]);
  const complete = shown >= text.length;
  return <p className={`setup-typed${className ? ` ${className}` : ""}`} aria-live="polite" aria-busy={!complete}>
    <span aria-hidden={!complete}>{text.slice(0, shown)}</span>
    {!complete && <span className="setup-typed-rest" aria-hidden="true">{text.slice(shown)}</span>}
  </p>;
}
