import type { VoiceTidied } from "@open-workspace/core/voice";

/*
 * A transcript tidied before it is sent (V5; VOI-013). Where the organization tidies Copilot's voice input, the
 * composer sends the words said, and nothing typed around them, to the tidying capability, and holds the answer as a
 * proposal: the tidied words stand in the composer, the words as said are shown beside them, and the person sends
 * the one or goes back to the other. Nothing is sent to Copilot until they do. The words as said are kept in the
 * page until then and nowhere after.
 */

/** A tidied transcript waiting in the composer: the composer's text with the tidied words, the same with the words as said, and those words. */
export interface TidyProposal { tidied: string; spoken: string; said: string }

/** Where the words said stand in the composer's text, as the voice input names them. */
export interface SaidAt { said: string; start: number; end: number }

/**
 * The proposal a tidying answer makes of the composer's text, or none: when the answer changed nothing, and when
 * the words are no longer where the voice input put them, since the person's own edit stands.
 */
export function proposalFor(text: string, heard: SaidAt, answer: VoiceTidied | undefined): TidyProposal | undefined {
  if (!answer?.changed || !answer.text.trim() || text.slice(heard.start, heard.end) !== heard.said) return undefined;
  return { tidied: text.slice(0, heard.start) + answer.text.trim() + text.slice(heard.end), spoken: text, said: heard.said };
}
