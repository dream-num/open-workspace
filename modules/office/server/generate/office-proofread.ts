import { preservesFigures } from "@open-workspace/server-core/models";
import { formatCell, parseRangeBounds } from "./sheets-ai.ts";
import type { ProofreadCategory, ProofreadSuggestion } from "./docs-ai.ts";
import type { Cell } from "../tools/sheets.ts";
import type { PresentationView } from "../tools/slides.ts";

export interface SheetTextEntry {
  cell: string;
  text: string;
}

export interface SheetProofreadSuggestion extends ProofreadSuggestion {
  sheet: string;
  cell: string;
}

export interface SlideTextEntry {
  slideId: string;
  slideNumber: number;
  elementId: string;
  text: string;
}

export interface SlideProofreadSuggestion extends ProofreadSuggestion {
  slideId: string;
  slideNumber: number;
  elementId: string;
}

export const SLIDE_NOTES_ELEMENT_ID = "__notes__";
const MAX_PROOFREAD_CELLS = 200;
const HAS_WORD_CHARS = /[\p{L}]/u;

/** Extracts non-formula, non-numeric text cells with A1 coordinates from a `readSheet` view. */
export function extractSheetTextEntries(values: Cell[][], rangeRef: string | undefined): SheetTextEntry[] {
  if (!values.length) return [];
  const origin = rangeRef ? parseRangeBounds(rangeRef) : { top: 0, left: 0, bottom: values.length - 1, right: (values[0]?.length ?? 1) - 1 };
  const entries: SheetTextEntry[] = [];
  for (let r = 0; r < values.length && entries.length < MAX_PROOFREAD_CELLS; r++) {
    const row = values[r] ?? [];
    for (let c = 0; c < row.length && entries.length < MAX_PROOFREAD_CELLS; c++) {
      const cell = row[c];
      if (typeof cell !== "string") continue;
      const trimmed = cell.trim();
      if (!trimmed || trimmed.startsWith("=") || !HAS_WORD_CHARS.test(trimmed)) continue;
      entries.push({ cell: formatCell(origin.top + r, origin.left + c), text: cell });
    }
  }
  return entries;
}

/** Formats extracted sheet entries as plain text for proofreading without losing cell context. */
export function sheetProofreadBody(entries: readonly SheetTextEntry[]): string {
  return entries.map((entry) => entry.text).join("\n");
}

/** Maps generic proofread suggestions back to the exact worksheet cells that contain each span. */
export function mapSheetSuggestions(
  sheet: string,
  entries: readonly SheetTextEntry[],
  suggestions: readonly ProofreadSuggestion[],
): SheetProofreadSuggestion[] {
  const mapped: SheetProofreadSuggestion[] = [];
  const seen = new Set<string>();
  for (const item of suggestions) {
    for (const entry of entries) {
      if (!entry.text.includes(item.original)) continue;
      const key = `${entry.cell}\u0000${item.original}\u0000${item.replacement}`;
      if (seen.has(key)) continue;
      seen.add(key);
      mapped.push({
        id: `sp-${mapped.length + 1}`,
        sheet,
        cell: entry.cell,
        category: item.category as ProofreadCategory,
        original: item.original,
        replacement: item.replacement,
        explanation: item.explanation,
      });
    }
  }
  return mapped;
}

/** Extracts editable text elements and speaker notes from a presentation view. */
export function extractSlideTextEntries(deck: PresentationView, slideId?: string): SlideTextEntry[] {
  const entries: SlideTextEntry[] = [];
  for (const slide of deck.slides) {
    if (slideId && slide.id !== slideId) continue;
    for (const element of slide.elements) {
      const text = element.text?.trim();
      if (!text || !HAS_WORD_CHARS.test(text)) continue;
      entries.push({ slideId: slide.id, slideNumber: slide.number, elementId: element.id, text: element.text! });
    }
    const notes = slide.notes?.trim();
    if (notes && HAS_WORD_CHARS.test(notes)) {
      entries.push({ slideId: slide.id, slideNumber: slide.number, elementId: SLIDE_NOTES_ELEMENT_ID, text: slide.notes! });
    }
  }
  return entries;
}

/** Formats extracted slide text entries for proofreading. */
export function slideProofreadBody(entries: readonly SlideTextEntry[]): string {
  return entries.map((entry) => entry.text).join("\n\n");
}

/** Maps generic proofread suggestions back to exact slide elements and speaker notes. */
export function mapSlideSuggestions(
  entries: readonly SlideTextEntry[],
  suggestions: readonly ProofreadSuggestion[],
): SlideProofreadSuggestion[] {
  const mapped: SlideProofreadSuggestion[] = [];
  const seen = new Set<string>();
  for (const item of suggestions) {
    for (const entry of entries) {
      if (!entry.text.includes(item.original)) continue;
      const key = `${entry.slideId}\u0000${entry.elementId}\u0000${item.original}\u0000${item.replacement}`;
      if (seen.has(key)) continue;
      seen.add(key);
      mapped.push({
        id: `sl-${mapped.length + 1}`,
        slideId: entry.slideId,
        slideNumber: entry.slideNumber,
        elementId: entry.elementId,
        category: item.category as ProofreadCategory,
        original: item.original,
        replacement: item.replacement,
        explanation: item.explanation,
      });
    }
  }
  return mapped;
}

/** Applies one local replacement while refusing changes that alter numeric figures. */
export function applyLocalCorrection(source: string, original: string, replacement: string): string | undefined {
  if (!original || !source.includes(original)) return undefined;
  const updated = source.replace(original, replacement);
  if (updated === source) return undefined;
  if (!preservesFigures(source, updated)) return undefined;
  return updated;
}
