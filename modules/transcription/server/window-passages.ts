import type { TranscriptSegment } from "@open-workspace/core/call-artifacts";
import { WorkspaceError } from "@open-workspace/core/errors";

/** Choose one complete provider hypothesis on each side of a common pause. Never guess a word's offset inside a cue. */
export function mergeWindowPassages(previous: TranscriptSegment[], next: TranscriptSegment[], track: string, start: number, end: number) {
  const original = previous.filter(p => p.sourceTrack === track);
  const ranges = [...original, ...next].filter(p => p.endMs > start && p.startMs < end)
    .sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  const middle = (start + end) / 2;
  let at = start, cut: number | undefined;
  function consider(left: number, right: number) {
    if (right <= left) return;
    const candidate = Math.max(left, Math.min(middle, right));
    if (cut === undefined || Math.abs(candidate - middle) < Math.abs(cut - middle)) cut = candidate;
  }
  for (const range of ranges) {
    consider(at, Math.min(range.startMs, end));
    at = Math.max(at, range.endMs);
  }
  consider(at, end);
  const others = previous.filter(p => p.sourceTrack !== track);
  if (cut !== undefined) {
    const boundary = cut;
    const intersects = (a: TranscriptSegment, b: TranscriptSegment) => a.startMs < b.endMs && a.endMs > b.startMs;
    return [...others, ...original.filter(p => p.endMs <= boundary || !next.some(peer => intersects(p, peer))),
      ...next.filter(p => p.startMs >= boundary || !original.some(peer => intersects(p, peer)))];
  }
  // Speech spans the entire overlap. An identical timed cue can anchor a hand-off without changing either provider interval.
  const matches = (a: TranscriptSegment, b: TranscriptSegment) => a.text.trim() && a.language === b.language && a.text === b.text &&
    a.startMs < b.endMs && a.endMs > b.startMs;
  for (const left of original) {
    if (left.startMs < start || left.endMs > end) continue;
    const candidates = next.filter(right => matches(left, right));
    if (candidates.length !== 1) continue;
    const [right] = candidates;
    if (right.startMs < start || right.endMs > end || original.filter(peer => matches(right, peer)).length !== 1) continue;
    // Keep simultaneous voices together; a cut through someone else's cue is not an established boundary.
    if (original.some(p => p.startMs < left.endMs && p.endMs > left.endMs) ||
        next.some(p => p.startMs < right.endMs && p.endMs > right.endMs)) continue;
    return [...others, ...original.filter(p => p.endMs <= left.endMs), ...next.filter(p => p.startMs >= right.endMs)];
  }
  throw new WorkspaceError("unsupported", "The speech provider did not establish a common pause or matching timed passage between recording windows.");
}
