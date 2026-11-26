import type { TranslatedMention } from "@open-workspace/core/translation";

/*
 * What of a Chat message is not translated (design/models.md, section 8): mentions, the everyone mention, links and
 * code, inline or in a block. They travel to the translator as terms whose target is themselves, so that the models
 * module protects them with the glossary's markers and gives them back as written, in their place in the sentence.
 * The mentions are then found again in the translation, so that the page draws them with their original references.
 */

/** Chat's own: the everyone mention and the links it draws (chat contracts, text.ts). */
const EVERYONE = "@all";
const LINK = /\bhttps?:\/\/[^\s<>"'`]+[^\s<>"'`.,;:!?)\]}]/g;
const CODE = /```[\s\S]*?```|`[^`\n]+`/g;

export interface Protected {
  /** The pieces kept as written, each a term whose target is itself. */
  terms: { source: string; target: string }[];
  /** The text without them: what is read for its language and tells whether anything is left to translate. */
  prose: string;
}

export function protectedPieces(text: string, mentions: readonly TranslatedMention[] = [], everyone = false): Protected {
  const ranges: [number, number][] = [];
  for (const mention of mentions) {
    if (mention.start >= 0 && mention.length > 0 && mention.start + mention.length <= text.length) ranges.push([mention.start, mention.start + mention.length]);
  }
  if (everyone) for (let at = text.indexOf(EVERYONE); at >= 0; at = text.indexOf(EVERYONE, at + EVERYONE.length)) ranges.push([at, at + EVERYONE.length]);
  for (const pattern of [LINK, CODE]) for (const found of text.matchAll(pattern)) ranges.push([found.index!, found.index! + found[0].length]);
  ranges.sort((a, b) => a[0] - b[0]);
  const terms = new Map<string, { source: string; target: string }>();
  let prose = "";
  let at = 0;
  for (const [start, end] of ranges) {
    if (start < at) continue;
    prose += text.slice(at, start) + " ";
    const piece = text.slice(start, end);
    if (piece.trim()) terms.set(piece, { source: piece, target: piece });
    at = end;
  }
  prose += text.slice(at);
  return { terms: [...terms.values()], prose };
}

/** Whether a text holds anything to translate: letters outside what is kept as written. */
export const hasWords = (prose: string) => /\p{L}/u.test(prose);

/**
 * The mentions at their places in a translation, in their order in the original. One the translator did not give
 * back as written is left out: its name then reads as text.
 */
export function placeMentions(original: string, translated: string, mentions: readonly TranslatedMention[]): TranslatedMention[] {
  const placed: TranslatedMention[] = [];
  let from = 0;
  for (const mention of [...mentions].sort((a, b) => a.start - b.start)) {
    const name = original.slice(mention.start, mention.start + mention.length);
    if (!name) continue;
    const at = translated.indexOf(name, from);
    if (at < 0) continue;
    placed.push({ ref: mention.ref, start: at, length: name.length });
    from = at + name.length;
  }
  return placed;
}
