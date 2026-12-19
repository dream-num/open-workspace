/** Counts words and characters like Google Docs: words are separated by whitespace, and each CJK character is a word. */
export interface TextCounts {
  words: number;
  characters: number;
  charactersExcludingSpaces: number;
}

export interface DocWordCountStats extends TextCounts {
  /** Number of rendered pages in a paged document; undefined in pageless Smart Docs. */
  pages?: number;
  /** Present when the user has a non-empty text selection. */
  selected?: TextCounts;
}

const IDEOGRAPHS = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af\uf900-\ufaff]/g;

/**
 * Strips Univer's internal stream control characters (`\r`, `\n`, table/block markers in `0x00..0x1f`) while keeping
 * visible spaces so word boundaries, character counts, and characters-excluding-spaces match Google Docs.
 */
export function countText(raw: string): TextCounts {
  // Replace control characters (paragraph breaks, table/custom block tokens) with a word-boundary separator,
  // while keeping visible spaces separate so "Characters" excludes control markers and line endings.
  const withoutControls = raw.replace(/[\u0000-\u001f]/g, "\n");
  const forWords = withoutControls.replace(/\n/g, " ");
  const words = (forWords.match(IDEOGRAPHS)?.length ?? 0)
    + forWords.replace(IDEOGRAPHS, " ").split(/\s+/).filter(Boolean).length;
  const visible = withoutControls.replace(/\n/g, "");
  const characters = Array.from(visible).length;
  const charactersExcludingSpaces = Array.from(visible.replace(/\s/g, "")).length;
  return { words, characters, charactersExcludingSpaces };
}
