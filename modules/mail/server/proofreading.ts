import type { LocaleTag } from "@open-workspace/core/localization";
import { preservesFigures } from "@open-workspace/server-core/models";
import { intlTextProvider } from "@open-workspace/intl/text";
import { MAIL_PROOFREAD_BODY_LIMIT, type MailCorrection } from "@open-workspace/mail-contracts";

export const correctionSchema = {
  type: "object", required: ["changes"], additionalProperties: false,
  properties: {
    changes: {
      type: "array", items: {
        type: "object", required: ["original", "replacement"], additionalProperties: false,
        properties: { original: { type: "string", minLength: 1 }, replacement: { type: "string" } },
      },
    },
  },
};

// Resolve all positions against the same source. A replacement must never
// become the input of a later edit or silently change the writer's figures.
export function applyCorrections(source: string, output: unknown): string | undefined {
  if (!output || typeof output !== "object" || !("changes" in output) || !Array.isArray(output.changes)) return;
  const edits: MailCorrection[] = [];
  for (const change of output.changes) {
    const original = change?.original, replacement = change?.replacement;
    if (typeof original !== "string" || !original.trim() || typeof replacement !== "string") return;
    if (original === replacement) continue;
    const start = source.indexOf(original);
    if (start < 0 || source.lastIndexOf(original) !== start || !preservesFigures(original, replacement)) return;
    edits.push({ start, end: start + original.length, replacement });
  }
  let text = "", end = 0;
  for (const edit of edits.sort((a, b) => a.start - b.start)) {
    if (edit.start < end) return;
    text += source.slice(end, edit.start) + edit.replacement;
    end = edit.end;
  }
  text += source.slice(end);
  return preservesFigures(source, text) ? text : undefined;
}

/** Align words and punctuation, preserving the exact spaces and UTF-16 offsets of the supplied draft. */
export function proofreadingChanges(original: string, corrected: string, locale?: LocaleTag): MailCorrection[] {
  if (original === corrected) return [];
  const segment = (value: string) => Array.from(intlTextProvider.segment(value, locale ?? "und", "word"), piece => piece.segment);
  const before = segment(original), after = segment(corrected);
  let start = 0, end = before.length, otherEnd = after.length;
  while (start < end && start < otherEnd && before[start] === after[start]) start++;
  while (end > start && otherEnd > start && before[end - 1] === after[otherEnd - 1]) {
    end--;
    otherEnd--;
  }
  const offset = before.slice(0, start).join("").length;
  // The input is limited to 4,000 characters. A substantially longer model rewrite can be reviewed as one change.
  const rows = end - start, cols = otherEnd - start;
  if (rows * cols > MAIL_PROOFREAD_BODY_LIMIT ** 2) {
    return [{ start: offset, end: offset + before.slice(start, end).join("").length, replacement: after.slice(start, otherEnd).join("") }];
  }
  // A longest common subsequence gives disjoint edits even for repeated words. Keep only two score rows and a byte per decision.
  const direction = new Uint8Array(rows * cols);
  let next = new Uint16Array(cols + 1), row = new Uint16Array(cols + 1);
  for (let i = rows - 1; i >= 0; i--) {
    for (let j = cols - 1; j >= 0; j--) {
      if (before[start + i] === after[start + j]) row[j] = next[j + 1] + 1;
      else if (next[j] >= row[j + 1]) { direction[i * cols + j] = 1; row[j] = next[j]; }
      else { direction[i * cols + j] = 2; row[j] = row[j + 1]; }
    }
    [next, row] = [row, next];
  }
  const edits: MailCorrection[] = [];
  let i = 0, j = 0, at = offset, pending: MailCorrection | undefined;
  while (i < rows || j < cols) {
    const step = i === rows ? 2 : j === cols ? 1 : direction[i * cols + j];
    if (step === 0) {
      if (pending) { edits.push(pending); pending = undefined; }
      at += before[start + i].length;
      i++;
      j++;
    } else {
      pending ??= { start: at, end: at, replacement: "" };
      if (step === 1) {
        at += before[start + i].length;
        pending.end = at;
        i++;
      } else {
        pending.replacement += after[start + j];
        j++;
      }
    }
  }
  if (pending) edits.push(pending);
  return edits;
}
