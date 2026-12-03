/** A source-level upper bound for permission checks. Large vocabularies remain unfiltered. */
export function sourceTermCounts(passages: Iterable<readonly string[]>, previous?: string | null, removed: readonly string[] = []) {
  if (previous === null) return null;
  const counts = new Map<string, number>(previous ? Object.entries(JSON.parse(previous) as Record<string, number>) : []);
  for (const text of removed) for (const word of text.split(" ")) {
    const count = counts.get(word);
    if (count === undefined) continue;
    if (count === 1) counts.delete(word);
    else counts.set(word, count - 1);
  }
  let size = Array.from(counts.keys()).reduce((total, word) => total + Buffer.byteLength(word) + 16, 0);
  for (const words of passages) for (const word of words) {
    if (!word) continue;
    const count = counts.get(word) ?? 0;
    if (!count) {
      size += Buffer.byteLength(word) + 16;
      if (size > 128 * 1024) return null;
    }
    counts.set(word, count + 1);
  }
  return JSON.stringify(Object.fromEntries(counts));
}
