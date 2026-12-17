import type { BitemporalFact } from "@open-workspace/core/knowledge";
import type { EventSeries } from "@open-workspace/intl/recurrence";

export type Schedule = Omit<EventSeries, "uid">;
export type Entry = Pick<BitemporalFact, "recordedAt" | "supersededAt" | "validFrom" | "validTo"> & {
  revision: number;
  schedule: Schedule;
};

const eventType = ["calendar", "event"].join(".");
export const scheduleKey = (event: string) => "source-history:" + eventType + ":" + event;

export function scheduleEntries(facts: BitemporalFact[], workspace: string, event: string): Entry[] {
  const entries: Entry[] = [];
  for (const fact of facts) {
    if (fact.factKey !== scheduleKey(event) || fact.predicate !== "schedule" || fact.subjectType !== "Event" ||
      fact.extracted || fact.inConflict || fact.sources.length !== 1) continue;
    const { module, origin, resource } = fact.sources[0];
    if (module !== "calendar" || origin !== "module" || resource.workspace !== workspace ||
      resource.type !== eventType || resource.id !== event || resource.source) continue;
    const schedule = fact.valueJson as Schedule | undefined;
    const revision = Number(fact.value);
    if (!Number.isSafeInteger(revision) || revision < 1 || !schedule?.time) continue;
    const { recordedAt, supersededAt, validFrom, validTo } = fact;
    entries.push({ recordedAt, supersededAt, validFrom, validTo, revision, schedule });
  }
  return entries.sort((a, b) => a.revision - b.revision);
}

// Use what the system knew then. A gap can mean Knowledge was off or a revision
// was erased, so never fill it with an earlier plan or today's Calendar data.
export function scheduleAt(entries: Entry[], at: number, currentVersion: number): Entry | undefined {
  const index = entries.findIndex(entry => entry.recordedAt <= at && (entry.supersededAt === null || at < entry.supersededAt)
    && entry.validFrom <= at && (entry.validTo === null || at < entry.validTo));
  if (index < 0) return;
  const entry = entries[index];
  const next = entries[index + 1];
  if (entry.revision > currentVersion || entry.revision < currentVersion && next?.revision !== entry.revision + 1) return;
  return entry;
}
