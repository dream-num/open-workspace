import { useCallback, useEffect } from "react";
import type { AppShellProps } from "@open-workspace/client-core/frames/places";
import { setAppShellElement, syncOuterFrameInsets } from "@open-workspace/client-core/frames/shell-store";

/**
 * The default Google Workspace outer shell (U6): mounts once above routes so `PanelHost` (Copilot) and global
 * overlays survive every navigation without unmounting, while each page retains Google's full-bleed inline bar.
 */
export function AppShell({ mode, banner, aside, overlays, children }: AppShellProps) {
  const ref = useCallback((el: HTMLDivElement | null) => { setAppShellElement(el); }, []);
  useEffect(() => {
    syncOuterFrameInsets({ start: "0px", top: "0px" });
    return () => syncOuterFrameInsets({});
  }, []);
  return (
    <div ref={ref} className="ow-app" data-shell-mode={mode}>
      {banner}
      <div className="ow-app-body">{children}</div>
      {aside}
      {overlays}
    </div>
  );
}
