import { useLocale } from "@open-workspace/client-core/i18n";
import { useEffect, useState } from "react";
import { capabilityCatalog } from "@open-workspace/client-core/capabilities";
import type { CatalogEntry } from "@open-workspace/core/capability";

/** A capability’s id, as the catalog names it. */
export const capability = (id: string) => id;

/** The availability of one capability: `undefined` while it is asked, `null` where the catalog has none such. */
function useEntry(id: string) {
  const locale = useLocale();
  const [entry, setEntry] = useState<CatalogEntry | null | "failed">();
  useEffect(() => {
    let live = true;
    void capabilityCatalog().then((all) => { if (live) setEntry(all.find((each) => each.id === id) ?? null); }, () => { if (live) setEntry("failed"); });
    return () => { live = false; };
  }, [id, locale]);
  return entry;
}

/**
 * Whether a capability is offered to the person now: `null` while that is asked or where the server has none such,
 * `true`, or the reason it is not, such as a feature an administrator has not turned on.
 */
export function useOffered(id: string) {
  const entry = useEntry(id);
  if (!entry || entry === "failed") return null;
  return entry.availability.state === "ready" ? true : entry.availability.reason ?? "";
}

/** Whether Copilot can answer here, and why not: no model chosen, the service off (AI-03, EXT-11). */
export function useAvailability() {
  const entry = useEntry(capability("copilot.run.start"));
  if (entry === undefined) return undefined;
  if (entry === null || entry === "failed") return { state: "unavailable" as const, reason: "" };
  return entry.availability.state === "ready" ? null : entry.availability;
}
