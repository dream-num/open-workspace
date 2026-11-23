/** The tail returned for a room by /sync, and the pages returned by /rooms/{roomId}/messages. */
export interface RoomTimeline<Event> {
  events?: Event[];
  limited?: boolean;
  prev_batch?: string;
}

export interface HistoryPage<Event> {
  chunk: Event[];
  end?: string;
}

/** Recover the part between the previous sync checkpoint and a limited room timeline before committing the new checkpoint. */
export async function roomTimeline<Event extends { event_id: string }>(
  since: string | undefined, timeline: RoomTimeline<Event>, history: (from: string, to: string) => Promise<HistoryPage<Event>>,
): Promise<Event[]> {
  const tail = timeline.events ?? [];
  if (!since || !timeline.limited) return tail;
  let from = timeline.prev_batch;
  if (!from) throw new Error("A limited Matrix timeline has no history token.");
  const cursors = new Set<string>();
  const earlier: Event[] = [];
  while (from && from !== since) {
    if (cursors.has(from)) throw new Error("Matrix room history pagination did not advance.");
    cursors.add(from);
    const page = await history(from, since);
    for (const event of page.chunk) earlier.push(event);
    from = page.end;
  }
  // Backward pages are newest first. Use the server's timeline order even when the senders' clocks disagree.
  const seen = new Set<string>();
  return earlier.reverse().concat(tail).filter((event) => {
    if (seen.has(event.event_id)) return false;
    seen.add(event.event_id);
    return true;
  });
}
