import { useEffect, useRef } from "react";
import temml from "temml";

/** Temml builds MathML nodes. Untrusted expressions cannot open links, style the page or load images. */
export default function Formula({ expression, display }: { expression: string; display?: boolean }) {
  const host = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const element = host.current;
    if (!element || expression.length > 1500) return;
    try {
      temml.render(expression, element, { displayMode: display, strict: true, trust: false, throwOnError: true, maxExpand: 100, maxSize: [10, 10] });
    } catch {
      element.textContent = expression;
    }
  }, [expression, display]);
  return <span className={display ? "cp-equation" : "cp-math"} dir="ltr" ref={host}>{expression}</span>;
}
