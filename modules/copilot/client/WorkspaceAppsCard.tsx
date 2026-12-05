import { useEffect, useState } from "react";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import type { WorkspaceAppsStatusView } from "@open-workspace/core/workspace-connectors";
import { capability } from "./availability";

export function WorkspaceAppsCard() {
  const t = useT();
  const [status, setStatus] = useState<WorkspaceAppsStatusView>();

  useEffect(() => {
    let live = true;
    void callCapability<WorkspaceAppsStatusView>(capability("copilot.apps.status"), {})
      .then((res) => { if (live) setStatus(res); })
      .catch(() => undefined);
    return () => { live = false; };
  }, []);

  if (!status) return null;

  const connectedApps = status.apps.filter((app) => app.connected);

  return <section className="cp-bp-apps" aria-label={t("copilot.bp29.apps.title")}>
    <div className="cp-bp-apps-row">
      <span className="cp-bp-apps-label">{t("copilot.bp29.apps.connected", { count: connectedApps.length })}</span>
      <ul className="cp-bp-chips">
        {connectedApps.map((app) => <li key={app.id} className="cp-bp-badge">{app.name}</li>)}
      </ul>
      <span className="cp-bp-badge">
        {t("copilot.bp29.apps.connectors", { crm: status.connectors.crm, code: status.connectors.code })}
      </span>
      <span className="cp-bp-badge cp-bp-private">
        {t(status.privateAi.privateDataKinds.length > 0 ? "copilot.bp29.apps.privateBoundary" : "copilot.bp29.apps.orgIsolated")}
      </span>
    </div>
  </section>;
}
