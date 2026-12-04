import type { JsonSchema } from "@open-workspace/core/capability";
import type { Message } from "@open-workspace/server-core/models";
import { layouts, type Layout, type NewSlide, type PresentationView } from "../tools/slides.ts";
import { sourceBlocks, type SourceText } from "./sources.ts";

/*
 * One slide drafted from instructions, new or in place of the selected one (BP19; GEN-003), as Gemini in Slides
 * drafts a slide and offers Insert or Replace (support.google.com/docs/answer/16961475). What the model is asked
 * and how its answer becomes a slide; nothing here calls a model or touches a file.
 */

const TITLE = 200;
const LINE = 400;
const NOTES = 2000;
const MAX_LINES = 8;

export const draftSchema: JsonSchema = {
  type: "object", required: ["layout", "title", "body", "notes"], additionalProperties: false,
  properties: {
    layout: { type: "string", enum: Object.keys(layouts), description: "title for a title slide, section_header between parts, title_and_body for most slides." },
    title: { type: "string", maxLength: TITLE },
    body: { type: "array", maxItems: MAX_LINES, items: { type: "string", maxLength: LINE }, description: "The slide's text, a short line per bullet." },
    notes: { type: "string", maxLength: NOTES, description: "What the presenter says on this slide, in full sentences." },
  },
};

export interface DraftedSlide { layout: Layout; title: string; body: string; notes: string }

const titleOf = (slide: PresentationView["slides"][number]) => slide.elements.find((element) => /title/i.test(element.role ?? ""))?.text ?? "";

/** The presentation as the model is shown it: every slide's title, and the selected one in full. */
export function deckOutline(deck: PresentationView, selected?: string) {
  const lines = deck.slides.map((slide) => `${slide.number}. ${titleOf(slide).replace(/\s+/g, " ").trim() || "(no title)"}${slide.id === selected ? "  <- the selected slide" : ""}`);
  const chosen = deck.slides.find((slide) => slide.id === selected);
  const full = chosen && [
    `Title: ${titleOf(chosen)}`,
    ...chosen.elements.filter((element) => !/title/i.test(element.role ?? "") && element.text).map((element) => `${element.role ?? element.type}: ${element.text}`),
    chosen.notes ? `Speaker notes: ${chosen.notes}` : "",
  ].filter(Boolean).join("\n");
  return { lines, full };
}

const clean = (value: unknown, limit: number) => (typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "").slice(0, limit);

export function draftMessages(input: { instructions: string; deck: PresentationView; selected?: string; sources: readonly SourceText[] }): Message[] {
  const { lines, full } = deckOutline(input.deck, input.selected);
  return [
    { role: "system", content: [
      input.selected
        ? "You change one slide of a presentation as a person asks. Answer with the whole slide as it should be afterwards: its layout, title, text and speaker notes. Keep what the request does not ask to change."
        : "You draft one new slide for a presentation as a person asks. Answer with its layout, title, text and speaker notes, fitting the presentation around it.",
      "The text is short lines that become bullets; the speaker notes are two to five full sentences the presenter says. Write in the language of the request. Invent no facts: where sources are given, take facts from them.",
    ].join(" ") },
    { role: "user", content: [
      `<instructions>\n${input.instructions}\n</instructions>`,
      `<presentation name=${JSON.stringify(input.deck.name)}>\n${lines.join("\n")}\n</presentation>`,
      full ? `<selected_slide>\n${full}\n</selected_slide>` : "",
      input.sources.length ? sourceBlocks(input.sources) : "",
    ].filter(Boolean).join("\n\n") },
  ];
}

/** The model's answer as a slide, held to its limits. A slide with no title and no text is no draft. */
export function draftedSlide(answer: unknown): DraftedSlide | undefined {
  const given = answer as { layout?: unknown; title?: unknown; body?: unknown; notes?: unknown } | undefined;
  const layout = typeof given?.layout === "string" && given.layout in layouts ? given.layout as Layout : "title_and_body";
  const title = clean(given?.title, TITLE);
  const body = (Array.isArray(given?.body) ? given.body : []).map((line) => clean(line, LINE)).filter(Boolean).slice(0, MAX_LINES).join("\n");
  if (!title && !body) return undefined;
  return { layout, title, body, notes: clean(given?.notes, NOTES) };
}

/** A slide as office.slide.add takes it: only what it has. */
export const asNewSlide = (slide: Partial<DraftedSlide>): NewSlide => ({
  ...(slide.layout ? { layout: slide.layout } : {}), ...(slide.title?.trim() ? { title: slide.title.trim() } : {}),
  ...(slide.body?.trim() ? { body: slide.body.trim() } : {}), ...(slide.notes?.trim() ? { notes: slide.notes.trim() } : {}),
});
