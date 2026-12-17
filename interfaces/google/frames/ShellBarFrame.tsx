import type { ComponentPropsWithoutRef } from "react";
import type { ShellBarFrameProps } from "@open-workspace/client-core/frames/places";

// Mail and Calendar can wrap their controls onto a second row while a panel is open.
function observeBarHeight(bar: HTMLElement | null) {
  const shell = bar?.closest<HTMLElement>(".ow-app");
  if (!bar || !shell) return;
  const observer = new ResizeObserver(([entry]) => {
    shell.style.setProperty("--ph-bar-height", `${entry.borderBoxSize[0].blockSize}px`);
  });
  observer.observe(bar, { box: "border-box" });
  return () => {
    observer.disconnect();
    shell.style.removeProperty("--ph-bar-height");
  };
}

export function PageBar({ className, ...props }: ComponentPropsWithoutRef<"header">) {
  return <header ref={observeBarHeight} className={`ow-app-bar ${className}`} {...props}/>;
}

/**
 * The bar of Google's products (docs/ui/home.md): the mark at the start, the search or the page's navigation in the
 * middle, and the language, the panels, the launcher and the account at the end.
 */
export function ShellBarFrame({ variant, drawer, mark, search, navigation, language, panels, launcher, account }: ShellBarFrameProps) {
  return <PageBar className={variant ? `ph-bar ${variant}` : "ph-bar"} data-tools-only={(!variant && !search && !navigation) || undefined}>
    <div className="ph-bar-start">{drawer}{mark}</div>
    {navigation ? <div className="ph-bar-navigation">{navigation}</div> : search || <div/>}
    <div className="ph-bar-end">{language}{panels}{launcher}{account}</div>
  </PageBar>;
}
