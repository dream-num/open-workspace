import { currentPack } from "../interface";
import type { ShellBarFrameProps } from "./places";

/**
 * The bar of Google's products (docs/ui/home.md): the mark at the start, the search or the page's navigation in the
 * middle, and the language, the panels, the launcher and the account at the end.
 */
export function ShellBarFrame({ variant, drawer, mark, search, navigation, language, panels, launcher, account }: ShellBarFrameProps) {
  return <header className={variant ? `ph-bar ${variant}` : "ph-bar"}>
    <div className="ph-bar-start">{drawer}{mark}</div>
    {navigation ? <div className="ph-bar-navigation">{navigation}</div> : search || <div/>}
    <div className="ph-bar-end">{language}{panels}{launcher}{account}</div>
  </header>;
}

/** The installed pack's frame, or this one. */
export const shellBarFrame = () => currentPack()?.frames?.bar ?? ShellBarFrame;
