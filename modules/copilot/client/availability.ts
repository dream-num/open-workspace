import { useEffect, useState } from "react";
import { routes } from "@open-workspace/core/api";
import type { CatalogEntry } from "@open-workspace/core/capability";

/** A capability’s id, as the catalog names it. */
export const capability = (id: string) => id;

/** Whether Copilot can answer here, and why not: no model chosen, the service off (AI-03, EXT-11). */
export function useAvailability() {
  const [reason, setReason] = useState<string | null>();
  useEffect(() => {
    let live = true;
    void fetch(routes.capabilities, { cache: "no-store" }).then((response) => response.ok ? response.json() as Promise<CatalogEntry[]> : [])
      .then((catalog) => {
        const entry = catalog.find((each) => each.id === capability("copilot.run.start"));
        if (live) setReason(!entry ? "" : entry.availability.state === "ready" ? null : entry.availability.reason ?? "");
      }, () => { if (live) setReason(""); });
    return () => { live = false; };
  }, []);
  return reason;
}
