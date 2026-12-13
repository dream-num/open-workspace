export interface Feedback {
  id?: string;
  count?: number;
  totalSeconds?: number;
}

const isCounter = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/** Only use fresh RTCP round-trip measurements for the same SSRC. An idle RID may have no report. */
export function feedbackInterval(first: Feedback[], last: Feedback[]) {
  let count = 0, seconds = 0;
  for (const row of last) {
    const prior = first.find(entry => entry.id && entry.id === row.id);
    if (!prior || !isCounter(row.count) || !isCounter(prior.count) || row.count <= prior.count ||
      prior.totalSeconds === undefined || row.totalSeconds === undefined || !(row.totalSeconds >= prior.totalSeconds)) continue;
    count += row.count - prior.count;
    seconds += row.totalSeconds - prior.totalSeconds;
  }
  return count > 0 ? 1000 * seconds / count : undefined;
}
