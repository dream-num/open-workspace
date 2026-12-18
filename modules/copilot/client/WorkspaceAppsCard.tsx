import { useEffect, useState } from "react";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { Popover } from "@open-workspace/client-core/shell";
import { Link, ShieldCheck } from "@open-workspace/client-core/ui/icons";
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

  const boundary = restricted || status.privateAi.orgIsolationEnforced;
  const connected = t("copilot.bp29.apps.connected", { count: connectedApps.length });
  return <section className="cp-bp-apps" aria-label={t("copilot.bp29.apps.title")}>
    <Popover
      className="cp-bp-private"
      label={boundary ? label : connected}
      title={connected}
      icon={<>{boundary ? <ShieldCheck size={18} aria-hidden/> : <Link size={18} aria-hidden/>}<span>{boundary ? label : connected}</span></>}
    >
      <strong>{connected}</strong>
      <ul className="cp-bp-chips">
        {connectedApps.map((app) => <li key={app.id} className="cp-bp-badge">{app.name}</li>)}
      </ul>
      <p>{t("copilot.bp29.apps.connectors", { crm: status.connectors.crm, code: status.connectors.code })}</p>
      {boundary && <p>{hint}</p>}
    </Popover>
  </section>;
}
