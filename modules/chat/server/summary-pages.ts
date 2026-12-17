import type { ChatMessage } from "@open-workspace/chat-contracts";
import { excerpts, materialBudget, modelBatches } from "@open-workspace/server-core/models";

/** Keep each message addressable even in a long thread, with local numbering for citations. */
export function messagePages<T extends { text: string; number: number }>(
  messages: ChatMessage[], rows: T[], attachments: readonly { id: string; name: string; kind: string; excerpt: string }[] = [],
) {
  const bodies = excerpts(rows.map(row => row.text), "", 4 * materialBudget);
  const snippets = excerpts(attachments.map(file => file.excerpt), "", 1800);
  const records = rows.map((row, index) => ({ ...row, text: bodies[index] }));
  let start = 0;
  return modelBatches(records, 8000).map(page => {
    const group = messages.slice(start, start + page.length);
    start += page.length;
    const ids = new Set(group.flatMap(message => message.files.map(file => file.id)));
    const files = attachments.flatMap((file, index) => ids.has(file.id)
      ? [{ name: file.name, kind: file.kind, excerpt: snippets[index] }] : []);
    return { group, rows: page.map((row, index) => ({ ...row, number: index + 1 })), files };
  });
}

/** Preserve the digest length contract and represent both ends of a long reporting period. */
export function highlights<T>(points: T[], limit: number) {
  if (points.length <= limit) return points;
  return Array.from({ length: limit }, (_, i) => points[Math.round(i * (points.length - 1) / (limit - 1))]);
}
