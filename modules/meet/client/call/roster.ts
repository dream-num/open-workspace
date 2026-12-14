import { CALL_DEFAULTS, type ParticipantView } from "@open-workspace/core/call";

/** The stage query reads one extra seat and active speakers. Only the full roster gives a large room's total. */
export function participantCount(admitted: number, stage: boolean) {
  return stage && admitted > CALL_DEFAULTS.participants ? `${CALL_DEFAULTS.participants}+` : String(admitted);
}

/** The People panel keeps the complete list. Focus the grid on playing cameras and local controls. */
export function stageTiles<T extends Pick<ParticipantView, "id" | "kind" | "hand">>(people: T[], self: string, cameras: string[]): T[] {
  const limit = CALL_DEFAULTS.participants;
  if (people.length <= limit) return people;
  const selected = new Set([self, ...cameras]);
  const include = (person: T) => {
    if (selected.size < limit) selected.add(person.id);
  };
  for (const person of people) if (person.kind === "agent" || person.hand !== undefined) include(person);
  for (const person of people) include(person);
  return people.filter(person => selected.has(person.id));
}

/**
 * Live events, signaling and the fallback poll read the same roster. Only an actual change during a read
 * needs a follow-up. A slow connection must not build up a queue of polls or apply replies out of order.
 */
export function createRosterRefresh(read: () => Promise<number | undefined>) {
  let running = false;
  let pending = false;
  let participants = 0;

  async function refresh() {
    if (running) { pending = true; return; }
    running = true;
    try {
      do {
        pending = false;
        participants = await read() ?? 0;
      } while (pending);
    } finally { running = false; }
  }

  // The RTC watcher already reports call revisions. Poll while joining, disconnected or recovering
  // from a failed read. Preserve the existing fallback for rooms within the default size.
  function poll(live: boolean) {
    if (!running && (!live || participants <= CALL_DEFAULTS.participants)) void refresh();
  }

  function event(type: string, live: boolean) {
    // Admission already advances the call revision. Let one signaling pass announce a burst of arrivals.
    if (type === "rtc.participant.admitted" && live && participants > CALL_DEFAULTS.participants) return;
    void refresh();
  }

  return { refresh, poll, event };
}
