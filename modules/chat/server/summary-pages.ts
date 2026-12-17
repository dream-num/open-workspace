import type { ChatMessage } from "@open-workspace/chat-contracts";
import { compactEvidence, excerpts, materialBudget, modelBatches } from "@open-workspace/server-core/models";

/** Keep each message addressable even in a long thread, with local numbering for citations. */
export function messagePages<T extends { text: string; number: number }>(
  messages: ChatMessage[], rows: T[], attachments: readonly { id: string; name: string; kind: string; excerpt: string }[] = [],
) {
  // Only consecutive copies from the same member in the same thread can
  // share a representative citation. Retain separate file and reply contexts.
  const unique: { message: ChatMessage; row: T; occurrences: number }[] = [];
  for (const [index, row] of rows.entries()) {
    const message = messages[index];
    const last = unique.at(-1);
    if (last && message.text && message.text === last.message.text && message.thread === last.message.thread &&
        message.sender.kind === last.message.sender.kind && message.sender.id === last.message.sender.id &&
        message.sender.name === last.message.sender.name && !message.files.length && !last.message.files.length) {
      last.occurrences++;
    } else unique.push({ message, row, occurrences: 1 });
  }
  const bodies = excerpts(unique.map(({ row }) => compactEvidence(row.text)), "", 4 * materialBudget);
  const snippets = excerpts(attachments.map(file => file.excerpt), "", 1800);
  const records = unique.map(({ row, occurrences }, index) => ({ ...row, text: bodies[index], ...(occurrences > 1 && { occurrences }) }));
  let start = 0;
  return modelBatches(records, 8000).map(page => {
    const group = unique.slice(start, start + page.length).map(entry => entry.message);
    start += page.length;
    const ids = new Set(group.flatMap(message => message.files.map(file => file.id)));
    const files = attachments.flatMap((file, index) => ids.has(file.id)
      ? [{ name: file.name, kind: file.kind, excerpt: snippets[index] }] : []);
    return { group, rows: page.map((row, index) => ({ ...row, number: index + 1 })), files };
  });
}

/** Message indices and compression counts are metadata, never quantities a sender asserted.
 * For an unsupported claim, use a plain-text excerpt from the cited message. */
export function citedPoint(text: string, sources: readonly string[], attachments: readonly string[] = []) {
  const figures = (s: string) => s.normalize("NFKC").match(/[+\-\u2212]?\p{Nd}+(?:[.,:/-]\p{Nd}+)*(?:%|\u2030|\u4e07|\u4ebf)?/gu) ?? [];
  const claims = figures(text);
  if (!claims.length) return text.trim().slice(0, 500);
  const evidence = new Set([...sources, ...attachments].flatMap(figures));
  if (claims.every(value => evidence.has(value))) return text.trim().slice(0, 500);
  const quote = sources.find(source => source.trim())?.trim();
  if (!quote) return;
  const first = /^[\s\S]{1,498}?[.!?\u3002\uff01\uff1f](?:\s|$|(?=[^\x00-\x7f]))/u.exec(quote)?.[0];
  return (first || quote.slice(0, 498)).trim();
}

/** Preserve the digest length contract and represent both ends of a long reporting period. */
export function highlights<T extends { text: string }>(points: T[], limit: number) {
  const seen = new Set<string>();
  points = points.filter(point => {
    if (!point.text) return true;
    const key = JSON.stringify({ ...point, text: point.text.trim().toLowerCase() });
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  if (points.length <= limit) return points;
  return Array.from({ length: limit }, (_, i) => points[Math.round(i * (points.length - 1) / (limit - 1))]);
}
