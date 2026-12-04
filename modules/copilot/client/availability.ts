import { useEffect, useState } from "react";
import { routes } from "@open-workspace/core/api";
import type { CatalogEntry } from "@open-workspace/core/capability";

/** A capability’s id, as the catalog names it. */
export const capability = (id: string) => id;

/*
 * The catalog, fetched once for everything that asks at the same moment: the panel asks whether Copilot answers and
 * whether a generation is offered as it opens, and both read one answer. A later opening of the panel asks again,
 * since an administrator may have turned a feature on meanwhile.
 */
let pending: Promise<CatalogEntry[]> | undefined;
function catalog(): Promise<CatalogEntry[]> {
  pending ??= fetch(routes.capabilities, { cache: "no-store" }).then((response) => response.ok ? response.json() as Promise<CatalogEntry[]> : [])
    .finally(() => { setTimeout(() => { pending = undefined; }, 0); });
  return pending;
}

/** The availability of one capability: `undefined` while it is asked, `null` where the catalog has none such. */
function useEntry(id: string) {
  const [entry, setEntry] = useState<CatalogEntry | null | "failed">();
  useEffect(() => {
    let live = true;
    void catalog().then((all) => { if (live) setEntry(all.find((each) => each.id === id) ?? null); }, () => { if (live) setEntry("failed"); });
    return () => { live = false; };
  }, [id]);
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
  if (entry === null || entry === "failed") return "";
  return entry.availability.state === "ready" ? null : entry.availability.reason ?? "";
}
