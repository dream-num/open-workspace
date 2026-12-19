export interface Reservation {
  occurrence?: string;
  start?: number;
  end?: number;
  key: string;
  project: { id: string };
}

/** Compare visible, accepted occurrences in absolute time. Endpoints that only touch are disjoint. */
export function overlap(rows: Reservation[], shiftFirstMinutes = 0) {
  if (!rows.length) return;
  const first = rows[0].project.id;
  const offset = shiftFirstMinutes * 60_000;
  for (const left of rows) {
    if (left.project.id !== first || !left.occurrence || left.start === undefined || left.end === undefined) continue;
    for (const right of rows) {
      if (right.project.id === first || !right.occurrence || left.key !== right.key || left.occurrence === right.occurrence ||
        right.start === undefined || right.end === undefined) continue;
      const start = Math.max(left.start + offset, right.start);
      const end = Math.min(left.end + offset, right.end);
      if (start < end) return { start, end };
    }
  }
}
