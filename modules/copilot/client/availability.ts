import { subscribeSession } from "@open-workspace/client-core/account";
import { useLocale } from "@open-workspace/client-core/i18n";
import { useEffect, useState } from "react";
import { capabilityAvailability } from "@open-workspace/client-core/capabilities";
import type { Availability } from "@open-workspace/core/capability";

/** A capability’s id, as the catalog names it. */
export const capability = (id: string) => id;

/** The availability of one capability: `undefined` while it is asked, `null` where the catalog has none such. */
function useEntry(id: string) {
  const locale = useLocale();
  const [entry, setEntry] = useState<Availability | null | "failed">();
  useEffect(() => {
    let revision = 0;
    const refresh = () => {
      const current = ++revision;
      void capabilityAvailability(id).then(
        (value) => { if (current === revision) setEntry(value ?? null); },
        () => { if (current === revision) setEntry("failed"); },
      );
    };
    refresh();
    const stop = subscribeSession(refresh);
    return () => { revision++; stop(); };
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
  return entry.state === "ready" ? true : entry.reason ?? "";
}

/** Whether Copilot can answer here, and why not: no model chosen, the service off (AI-03, EXT-11). */
export function useAvailability() {
  const entry = useEntry(capability("copilot.run.start"));
  if (entry === undefined) return undefined;
  if (entry === null || entry === "failed") return { state: "unavailable" as const, reason: "" };
  return entry.state === "ready" ? null : entry;
}
