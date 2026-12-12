import { useEffect, useState } from "react";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { Popover } from "@open-workspace/client-core/shell";
import { ShieldCheck } from "@open-workspace/client-core/ui/icons";
import { useT } from "@open-workspace/client-core/i18n";
import type { WorkspaceAppsStatusView } from "@open-workspace/core/outside-connections";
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

  const restricted = status.privateAi.privateDataKinds.length > 0;
  const label = t(restricted ? "copilot.bp29.apps.privateBoundary" : "copilot.bp29.apps.orgIsolated");
  const hint = t(restricted ? "copilot.bp29.apps.privateHint" : "copilot.bp29.apps.orgHint");

  return <section className="cp-bp-apps" aria-label={t("copilot.bp29.apps.title")}>
    <div className="cp-bp-apps-row">
      <span className="cp-bp-apps-label">{t("copilot.bp29.apps.connected", { count: connectedApps.length })}</span>
      <ul className="cp-bp-chips">
        {connectedApps.map((app) => <li key={app.id} className="cp-bp-badge">{app.name}</li>)}
      </ul>
      <span className="cp-bp-badge">
        {t("copilot.bp29.apps.connectors", { crm: status.connectors.crm, code: status.connectors.code })}
      </span>
      {(restricted || status.privateAi.orgIsolationEnforced) && <Popover
        className="cp-bp-private"
        label={label}
        title={hint}
        icon={<><ShieldCheck size={16} aria-hidden/>{label}</>}
      >
        <p>{hint}</p>
      </Popover>}
    </div>
  </section>;
}
