import type { IBullet, IParagraph } from "@univerjs/core";

export interface ParagraphSpan extends IParagraph {
  paragraphStart: number;
  paragraphEnd: number;
}

export interface ListOperationPlan {
  /** Paragraphs that should receive the target list bullet. */
  apply: ParagraphSpan[];
  /** Paragraphs whose existing bullet should be removed (toggle off or stray bullets on empty lines). */
  clear: ParagraphSpan[];
}

// Structural tokens that frame tables, columns, blocks, custom ranges and breaks rather than user-visible text.
// Inline custom blocks (\u0008: images, equations, mentions) are intentionally kept so paragraphs holding them count as non-empty.
const CONTAINER_TOKENS = /[\r\n\u0000\u000b\u000c\u000e-\u001f]/g;
const VISIBLE_CONTENT = /[\S\u0008]/;

/**
 * Whether a paragraph holds no visible text or inline object.
 * Empty paragraphs between text paragraphs are skipped when applying lists across a multi-paragraph selection.
 */
export function isEmptyDocParagraph(paragraph: ParagraphSpan, dataStream: string): boolean {
  if (paragraph.paragraphEnd <= paragraph.paragraphStart) return true;
  const content = dataStream.slice(paragraph.paragraphStart, paragraph.paragraphEnd).replace(CONTAINER_TOKENS, "");
  return !VISIBLE_CONTENT.test(content);
}

/**
 * Decides which paragraphs in a selection should receive or lose list bullets.
 *
 * - A single selected paragraph (including a blank line) or a selection made solely of blank lines keeps default behavior
 *   so clicking a list button on an empty line starts a new list item.
 * - A multi-paragraph selection mixing content and blank lines applies lists only to the non-empty paragraphs (and cleans
 *   up any stray bullets on blank lines in between), while toggling off removes bullets from all bulleted lines.
 */
export function planListOperation(
  paragraphs: readonly ParagraphSpan[],
  dataStream: string,
  resolveBullet: (paragraph: IParagraph) => Partial<IBullet> | null | undefined,
  listType: string,
  mode: "toggle" | "set",
): ListOperationPlan {
  const byIndex = new Map<number, ParagraphSpan>();
  for (const paragraph of paragraphs) byIndex.set(paragraph.startIndex, paragraph);
  const unique = [...byIndex.values()].sort((left, right) => left.startIndex - right.startIndex);
  if (unique.length === 0) return { apply: [], clear: [] };

  const matches = (paragraph: ParagraphSpan) => {
    const bullet = resolveBullet(paragraph);
    return Boolean(bullet?.listType && bullet.listType.indexOf(listType) === 0);
  };

  if (unique.length === 1) {
    return mode === "toggle" && matches(unique[0])
      ? { apply: [], clear: unique }
      : { apply: unique, clear: [] };
  }

  const nonEmpty = unique.filter((paragraph) => !isEmptyDocParagraph(paragraph, dataStream));
  const empty = unique.filter((paragraph) => isEmptyDocParagraph(paragraph, dataStream));

  if (nonEmpty.length === 0) {
    return mode === "toggle" && unique.every(matches)
      ? { apply: [], clear: unique }
      : { apply: unique, clear: [] };
  }

  const bulletedEmpty = empty.filter((paragraph) => Boolean(resolveBullet(paragraph)));
  if (mode === "toggle" && nonEmpty.every(matches)) {
    const clear = [...nonEmpty, ...bulletedEmpty].sort((left, right) => left.startIndex - right.startIndex);
    return { apply: [], clear };
  }

  return { apply: nonEmpty, clear: bulletedEmpty };
}

/**
 * Picks the representative paragraph for toolbar/menu state reflection.
 * When a multi-paragraph selection includes leading or trailing blank lines, prefers the first non-empty paragraph.
 */
export function pickFormatParagraph(paragraphs: readonly ParagraphSpan[], dataStream: string): ParagraphSpan | undefined {
  if (paragraphs.length <= 1) return paragraphs[0];
  return paragraphs.find((paragraph) => !isEmptyDocParagraph(paragraph, dataStream)) ?? paragraphs[0];
}
