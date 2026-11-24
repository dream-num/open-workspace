/*
 * Copilot's answers read aloud (V5; VOI-022; docs/design/voice-input.md, section 7). What a voice reads is the
 * answer's text and nothing else of a run: not the calls Copilot made, not what they gave back, not what the model
 * was told. Reading starts by the person's act, the button under an answer, or by their saved choice to have each new
 * answer read; it is off unless they turn it on.
 */

/** The use of a speech model that reads an answer aloud; the server's manifest declares it. */
export const COPILOT_SPEECH_USE = "copilot.speech";

/** A person's choice of having each new answer read aloud, and whether their organization lets them make it. */
export interface ReadAloudChoice {
  readAloud: boolean;
  may: { readAloud: boolean };
}

/** An answer as a speech model read it: the audio in base64 with its type, and how much of the answer it is. */
export interface SpokenAnswer {
  run: string;
  audio: string;
  mediaType: string;
  size: number;
  /** The characters of the answer's text that are read, and whether that is all of it. */
  characters: number;
  complete: boolean;
}

/**
 * An answer as a voice reads it: its words without the marks of Markdown. Code blocks are left out, since a voice
 * reading code character by character says nothing; a link is its text and an image its description; headings, list
 * marks, emphasis and table rules are dropped. Both sides use it: the server before a speech model reads, the page
 * before the device's voice does.
 */
export function spokenText(markdown: string): string {
  return markdown
    .replace(/^[ \t]*(```|~~~)[^\n]*\n[\s\S]*?(\n[ \t]*\1[ \t]*(?=\n|$)|$)/gm, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/<(https?:[^>\s]+)>/g, "$1")
    .replace(/<\/?[a-zA-Z][^>]*>/g, "")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/^[ \t]*\|?[ \t]*:?-{2,}:?[ \t]*(\|[ \t]*:?-{2,}:?[ \t]*)*\|?[ \t]*$/gm, "")
    .replace(/^[ \t]*([-*_][ \t]*){3,}$/gm, "")
    .replace(/^[ \t]*#{1,6}[ \t]+/gm, "")
    .replace(/^[ \t]*(>[ \t]?)+/gm, "")
    .replace(/^[ \t]*[-*+][ \t]+(\[[ xX]\][ \t]+)?/gm, "")
    .replace(/(\*\*|__|~~)(?=\S)([\s\S]*?\S)\1/g, "$2")
    .replace(/(^|[^\p{L}\p{N}*_])([*_])(?=\S)([^*_\n]*?\S)\2(?![\p{L}\p{N}])/gu, "$1$3")
    .replace(/^[ \t]*\|[ \t]*/gm, "").replace(/[ \t]*\|[ \t]*$/gm, "").replace(/[ \t]*\|[ \t]*/g, ", ")
    .replace(/[ \t]+/g, " ").replace(/ ?\n ?/g, "\n").replace(/\n{2,}/g, "\n")
    .trim();
}
