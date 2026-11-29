import type { LocaleTag } from "@open-workspace/core/localization";
import { intlTextProvider } from "@open-workspace/intl/text";
import { MAIL_PROOFREAD_BODY_LIMIT, type MailCorrection } from "@open-workspace/mail-contracts";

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
