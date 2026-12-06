import { useCallback, useEffect, useState } from "react";
import { EMERGENCY_STOP_ROUTE, type EmergencyStopState } from "@open-workspace/core/aiops";
import { useSession } from "./account";
import { useT } from "./i18n";
import { TriangleAlert } from "./ui/icons";

/** Custom window event dispatched whenever an administrator activates or lifts Emergency Stop. */
export const EMERGENCY_STOP_EVENT = "ow:emergency-stop-changed";

/** Notifies every mounted EmergencyStopBanner to refresh immediately. */
export function notifyEmergencyStopChanged(): void {
  if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent(EMERGENCY_STOP_EVENT));
}

/**
 * Persistent organization-wide Emergency Stop banner (BP63 O.6): shown across Admin and the entire
 * workspace shell whenever an administrator has activated Emergency Stop to halt proactive agent wakes
 * and automatic AIOps actions.
 */
export function EmergencyStopBanner() {
  const t = useT();
  const who = useSession();
  const workspaceId = who?.principal?.workspace?.id;
  const isGuest = who?.principal?.workspace?.role === "guest";
  const [state, setState] = useState<EmergencyStopState>();

  const load = useCallback(async () => {
    if (!workspaceId) { setState(undefined); return; }
    try {
      const response = await fetch(EMERGENCY_STOP_ROUTE, { cache: "no-store" });
      if (!response.ok) return;
      const data = await response.json() as EmergencyStopState;
      setState(data);
    } catch {
      // Offline or transient network issue leaves the previous state in place.
    }
  }, [workspaceId]);

  useEffect(() => {
    void load();
    if (!workspaceId) return;
    const refresh = () => void load();
    window.addEventListener(EMERGENCY_STOP_EVENT, refresh);
    window.addEventListener("focus", refresh);
    window.addEventListener("hashchange", refresh);
    return () => {
      window.removeEventListener(EMERGENCY_STOP_EVENT, refresh);
      window.removeEventListener("focus", refresh);
      window.removeEventListener("hashchange", refresh);
    };
  }, [load, workspaceId]);

  if (!state?.active) return null;

  return <div className="ow-estop-banner" role="alert" data-testid="emergency-stop-banner">
    <TriangleAlert size={18} aria-hidden="true"/>
    <span className="ow-estop-text">
      <strong>{t("workspace.emergencyStop.active")}</strong>
      {state.reason && <span className="ow-estop-reason"> — {state.reason}</span>}
      {" · "}{t("workspace.emergencyStop.detail")}
    </span>
    {!isGuest && <a className="ow-estop-link" href="#/admin/p/console.alerts">{t("workspace.emergencyStop.manage")}</a>}
  </div>;
}
