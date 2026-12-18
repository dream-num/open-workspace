import { Component, createContext, useContext, useEffect, useId, useMemo, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { Modal } from "@open-workspace/client-core/shell";
import { Info, X } from "@open-workspace/client-core/ui/icons";
import { univerLocale } from "../commands";
import { compareUnits, type ComparisonInput } from "./engine";
import { createComparisonUniver } from "./runtime";
import { UnitComparisonViewer, type UnitComparisonViewerValue } from "./viewer";
import "./compare.css";

class ViewerBoundary extends Component<{ children: ReactNode; fallback: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() { return this.state.failed ? this.props.fallback : this.props.children; }
}

// Keep the toolbar in the dialog header but under the viewer's error boundary.
const Toolbar = createContext<HTMLDivElement | null>(null);

/** Hosts both a verified pair of saved revisions and an authorized agent merge preview. */
export function CompareFrame({ onClose, children, controls }: { onClose(): void; children: ReactNode; controls?: ReactNode }) {
  const t = useT();
  const title = useId();
  const [toolbar, setToolbar] = useState<HTMLDivElement | null>(null);
  return <Modal className="office-compare" labelledBy={title} onClose={onClose}>
    <div className="oc-bar">
      <h2 id={title}>{t("office.comparison.title")}</h2>
      <div className="oc-tools" ref={setToolbar}/>
      {controls}
      <button type="button" className="icon-button" aria-label={t("workspace.close")} onClick={onClose}><X size={20}/></button>
    </div>
    <Toolbar.Provider value={toolbar}><div className="oc-canvas">{children}</div></Toolbar.Provider>
  </Modal>;
}

export function SnapshotComparison({ input, left, right, children }: { input: ComparisonInput; left: string; right: string; children?: ReactNode }) {
  const t = useT();
  const [attempt, retry] = useState(0);
  const toolbar = useContext(Toolbar);
  const [details, setDetails] = useState(false);
  const info = useId();
  return <ViewerBoundary key={attempt} fallback={<div className="oc-status">
    <p role="alert">{t("office.comparison.unavailable")}</p>
    <button type="button" className="text-button" onClick={() => retry(n => n + 1)}>{t("workspace.tryAgain")}</button>
  </div>}>
    {toolbar && createPortal(<>
      <button type="button" className="icon-button oc-info" aria-label={t("office.comparison.method")}
        title={t("office.comparison.method")} aria-expanded={details} aria-controls={info} onClick={() => setDetails(!details)}>
        <Info size={18}/>
      </button>
      {children}
      {details && <p id={info} className="oc-detail">
        {t(input.history ? "office.comparison.byHistory" : "office.comparison.bySnapshot")}
        {input.formulaPreview && <> {t("office.comparison.draftFormulas")}</>}
      </p>}
    </>, toolbar)}
    <Viewer input={input} left={left} right={right}/>
  </ViewerBoundary>;
}

function Viewer({ input, left, right }: { input: ComparisonInput; left: string; right: string }) {
  const locale = useLocale();
  const [darkMode, setDarkMode] = useState(() => document.documentElement.dataset.theme === "dark");
  useEffect(() => {
    const root = document.documentElement;
    const observer = new MutationObserver(() => setDarkMode(root.dataset.theme === "dark"));
    observer.observe(root, { attributes: true, attributeFilter: ["data-theme"] });
    return () => observer.disconnect();
  }, []);
  const comparison = useMemo(() => ({
    result: compareUnits(input),
    left: { unitData: input.left.unitData, label: left },
    right: { unitData: input.right.unitData, label: right },
  }) as UnitComparisonViewerValue, [input, left, right]);
  return <UnitComparisonViewer comparison={comparison} createUniver={createComparisonUniver}
    locale={univerLocale(locale)} darkMode={darkMode} formulaPreview={!!input.formulaPreview}/>;
}
