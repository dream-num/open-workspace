import { useEffect, useState } from "react";
import { useSession } from "@open-workspace/client-core/account";
import { capabilityAvailability } from "@open-workspace/client-core/capabilities";
import { useLiveEvents } from "@open-workspace/client-core/live";
import { usePanelApps } from "@open-workspace/client-core/panels";

/** Keep the home action and editor panel in sync with model configuration. */
export function useSiteAssistant() {
  const session = useSession();
  const organization = session?.principal?.workspace?.id;
  const assistantInstalled = usePanelApps().some(app => app.id === "copilot");
  const [availabilityVersion, refreshAvailability] = useState(0);
  useLiveEvents(assistantInstalled ? ["models.use.*", "models.connection.*"] : [],
    () => refreshAvailability(value => value + 1), () => refreshAvailability(value => value + 1));
  const [ready, setReady] = useState<boolean>();
  useEffect(() => {
    if (!assistantInstalled) { setReady(false); return; }
    let active = true;
    const refresh = () => void capabilityAvailability("copilot.run.start", { refresh: availabilityVersion > 0 }).then(availability => {
      if (active) setReady(availability?.state === "ready");
    }, () => { if (active) setReady(false); });
    refresh();
    return () => { active = false; };
  }, [assistantInstalled, organization, session?.principal?.user.id, availabilityVersion]);
  return assistantInstalled ? ready : false;
}
