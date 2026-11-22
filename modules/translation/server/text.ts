import type { IDocumentBody, IDocumentData } from "@univerjs/core";
import { WorkspaceError } from "@open-workspace/core/errors";

/** Strings that may be sent to the translator, with the edits to make only after every response is validated. */
export class TranslationText {
  readonly parts: string[] = [];
  private readonly updates: Array<(results: readonly string[]) => void> = [];

  /** Preserve separators and exterior whitespace. SDK control characters are structural, including paragraph terminators. */
  string(value: string): (results: readonly string[]) => string {
    const pieces: Array<string | number> = [];
    for (const piece of value.split(/([\u0000-\u001f\u007f\u2028\u2029]+)/u)) {
      if (!piece || /[\u0000-\u001f\u007f\u2028\u2029]/u.test(piece) || !piece.trim()) {
        pieces.push(piece);
        continue;
      }
      const leading = piece.length - piece.trimStart().length;
      const end = piece.trimEnd().length;
      pieces.push(piece.slice(0, leading), this.parts.length, piece.slice(end));
      this.parts.push(piece.slice(leading, end));
    }
    return results => pieces.map(piece => typeof piece === "number" ? results[piece] : piece).join("");
  }

  replace(value: string, set: (text: string) => void) {
    const read = this.string(value);
    this.updates.push(results => set(read(results)));
  }

  update(apply: (results: readonly string[]) => void) { this.updates.push(apply); }

  apply(results: readonly string[]) {
    if (!Array.isArray(results) || results.length !== this.parts.length || Array.from(results).some(text => typeof text !== "string" || !text.trim() || /[\u0000-\u001f\u007f\u2028\u2029]/u.test(text))) {
      throw new WorkspaceError("unavailable", "The translator returned missing, empty or structurally invalid text.");
    }
    for (const apply of this.updates) apply(results);
  }
}

/** Translate only runs of prose. Rebase each UTF-16 position with its SDK-specific inclusive/exclusive convention. */
export function collectBody(text: TranslationText, body: IDocumentBody) {
  const source = body.dataStream;
  const boundaries = new Set([0, source.length]);
  const anchors: Array<{ at: number; set(position: number): void }> = [];
  const pin = (at: number, set: (position: number) => void) => {
    if (!Number.isInteger(at) || at < 0 || at > source.length) {
      throw new WorkspaceError("invalid_input", "The document contains a text position outside its saved body.");
    }
    boundaries.add(at);
    anchors.push({ at, set });
  };
  for (const run of body.textRuns ?? []) {
    pin(run.st, value => { run.st = value; });
    pin(run.ed, value => { run.ed = value; });
  }
  for (const point of [...body.paragraphs ?? [], ...body.sectionBreaks ?? [], ...body.customBlocks ?? [],
    ...body.docxRawCustomBlocks ?? [], ...body.docxRawBlocks ?? []]) {
    pin(point.startIndex, value => { point.startIndex = value; });
  }
  for (const table of body.tables ?? []) {
    pin(table.startIndex, value => { table.startIndex = value; });
    pin(table.endIndex, value => { table.endIndex = value; });
  }
  for (const range of [...body.customRanges ?? [], ...body.customDecorations ?? [], ...body.columnGroups ?? [], ...body.blockRanges ?? []]) {
    pin(range.startIndex, value => { range.startIndex = value; });
    pin(range.endIndex + 1, value => { range.endIndex = value - 1; });
  }
  for (const [i, at] of (body.renderedPageBreaks ?? []).entries()) {
    pin(at, value => { body.renderedPageBreaks![i] = value; });
  }
  const excluded = body.docxExportExcludedRanges ?? [];
  for (const range of excluded) {
    pin(range.start, value => { range.start = value; });
    pin(range.end, value => { range.end = value; });
  }

  const positions = [...boundaries].sort((a, b) => a - b);
  const spans = positions.slice(1).map((end, i) => {
    const start = positions[i];
    const value = source.slice(start, end);
    // Opaque DOCX content has its own source XML; keep its corresponding slice intact.
    return excluded.some(range => range.start <= start && end <= range.end) ? () => value : text.string(value);
  });
  text.update(results => {
    const offsets = new Map([[0, 0]]);
    let length = 0;
    const output = spans.map((part, i) => {
      const translated = part(results);
      length += translated.length;
      offsets.set(positions[i + 1], length);
      return translated;
    });
    body.dataStream = output.join("");
    for (const anchor of anchors) anchor.set(offsets.get(anchor.at)!);
  });
}

export function collectDocument(text: TranslationText, document: Partial<IDocumentData>) {
  if (document.body) collectBody(text, document.body);
  for (const group of [document.headers, document.footers, document.notes, document.footnotes, document.endnotes]) {
    for (const story of Object.values(group ?? {})) {
      if (story.body) collectBody(text, story.body);
    }
  }
}
