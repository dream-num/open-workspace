import { WorkspaceError } from "@open-workspace/core/errors";
import type { JsonSchema } from "@open-workspace/core/capability";
import type { Message } from "@open-workspace/server-core/models";
import type { NewSlide } from "../tools/slides.ts";
import { sourceBlocks, type SourceText } from "./sources.ts";

/*
 * A presentation from instructions (BP19; GEN-001, GEN-002), in the two steps Gemini in Slides has
 * (support.google.com/docs/answer/17111393): a plan the person reviews, then the deck. This file is what both steps
 * agree on and nothing that calls a model or touches a file: the outline, its limits, what a model is asked and how
 * its answer becomes slides.
 *
 * The outline a person approved is kept as it is: its slides, in its order, with its titles. The model writes each
 * slide's text and what the presenter says, and where it leaves one out the outline's own points stand in, so that
 * every slide of a generated deck has speaker notes.
 */

export interface OutlineSlide { title: string; points: string[] }
export interface Outline { title: string; slides: OutlineSlide[] }

/** The use of a model both steps call, as Office's manifest declares it. */
export const DRAFT_USE = "office.draft";
/** The setting of how many slides one request may ask for. */
export const MAX_SLIDES_SETTING = "office.generation.maxSlides";
/** Its default. Chosen: neither Google nor Microsoft publishes a number (DESIGN, Open). */
export const DEFAULT_MAX_SLIDES = 20;
/**
 * The most a setting may allow: as many slides as one answer of the model writes in full, at about 450 tokens a
 * slide within 16,000 tokens, the output a current model of the kind chat gives at least.
 */
export const SLIDES_CEILING = 30;
/** What one slide's text and notes take of an answer, in tokens, and what the answer's frame takes. */
const SLIDE_TOKENS = 450;
const FRAME_TOKENS = 512;
/** The longest instructions, in characters: as a picture's description, a prompt a person types. */
export const MAX_INSTRUCTIONS = 4000;
export const MAX_POINTS = 8;
const TITLE = 200;
const LINE = 400;
const NOTES = 2000;

const text = (maxLength: number) => ({ type: "string", minLength: 1, maxLength });
export const outlineSchema = (maxSlides: number): JsonSchema => ({
  type: "object", required: ["title", "slides"], additionalProperties: false,
  properties: {
    title: { ...text(TITLE), description: "The presentation's title." },
    slides: {
      type: "array", minItems: 1, maxItems: maxSlides, description: "The slides in order.",
      items: {
        type: "object", required: ["title", "points"], additionalProperties: false,
        properties: {
          title: { ...text(TITLE), description: "The slide's title." },
          points: { type: "array", maxItems: MAX_POINTS, items: text(LINE), description: "What the slide says, a short line each." },
        },
      },
    },
  },
});

const deckSchema = (count: number): JsonSchema => ({
  type: "object", required: ["slides"], additionalProperties: false,
  properties: {
    slides: {
      type: "array", minItems: count, maxItems: count,
      items: {
        type: "object", required: ["body", "notes"], additionalProperties: false,
        properties: {
          body: { type: "array", maxItems: MAX_POINTS, items: { type: "string", maxLength: LINE }, description: "The slide's text, a short line per bullet." },
          notes: { type: "string", maxLength: NOTES, description: "What the presenter says on this slide, in full sentences." },
        },
      },
    },
  },
});

const clean = (value: unknown, limit: number) => (typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "").slice(0, limit);

/** An outline as a person or a model gave it, held to its limits; what does not fit is refused with the reason. */
export function checkedOutline(given: unknown, maxSlides: number): Outline {
  const outline = given as Partial<Outline> | undefined;
  const title = clean(outline?.title, TITLE);
  if (!title) throw new WorkspaceError("invalid_input", "An outline needs a title.");
  if (!Array.isArray(outline?.slides) || !outline.slides.length) throw new WorkspaceError("invalid_input", "An outline needs at least one slide.");
  if (outline.slides.length > maxSlides) throw new WorkspaceError("invalid_input", `Your organization makes presentations of at most ${maxSlides} slides at once. Remove slides from the outline, or add the rest afterwards.`);
  const slides = outline.slides.map((slide, index) => {
    const heading = clean(slide?.title, TITLE);
    if (!heading) throw new WorkspaceError("invalid_input", `Slide ${index + 1} of the outline needs a title.`);
    const points = (Array.isArray(slide.points) ? slide.points : []).map((point) => clean(point, LINE)).filter(Boolean).slice(0, MAX_POINTS);
    return { title: heading, points };
  });
  return { title, slides };
}

const material = (sources: readonly SourceText[]) => sources.length ? sourceBlocks(sources) : "";

export function outlineMessages(input: { instructions: string; slides?: number; maxSlides: number; current?: Outline; sources: readonly SourceText[] }): Message[] {
  const count = input.slides
    ? `Plan exactly ${input.slides} slides.`
    : `Plan the number of slides the instructions ask for, at most ${input.maxSlides}; where they name none, plan between 5 and ${Math.min(10, input.maxSlides)}.`;
  return [
    { role: "system", content: [
      `You plan a presentation for the Slides editor of a workspace. Answer with the plan alone: the presentation's title, and its slides in order, each with a short title and up to ${MAX_POINTS} points that say what the slide tells.`,
      count,
      "Write in the language of the instructions. Invent no facts: where sources are given, take facts from them.",
      input.current ? "The person has a plan already and asks for it again: keep what the instructions do not ask to change." : "",
    ].filter(Boolean).join(" ") },
    { role: "user", content: [
      `<instructions>\n${input.instructions}\n</instructions>`,
      input.current ? `<current_plan>\n${JSON.stringify(input.current)}\n</current_plan>` : "",
      material(input.sources),
    ].filter(Boolean).join("\n\n") },
  ];
}

export function deckMessages(input: { outline: Outline; instructions?: string; sources: readonly SourceText[] }): { messages: Message[]; output: JsonSchema; maxOutputTokens: number } {
  const count = input.outline.slides.length;
  return {
    output: deckSchema(count),
    // A slide's bullets and notes are a few hundred tokens; the bound keeps a priced call's reservation honest, and
    // the ceiling on slides keeps it within what a model answers at once.
    maxOutputTokens: deckTokens(count),
    messages: [
      { role: "system", content: [
        `You write the slides of a presentation from the plan a person approved. Answer with exactly ${count} slides, in the plan's order, one for each of its slides.`,
        `For each: the body, as up to ${MAX_POINTS} short lines that become the slide's bullets, and the speaker notes, two to five full sentences the presenter says on that slide. The titles are the plan's and are not yours to change.`,
        "Write in the language of the plan. Invent no facts: where sources are given, take facts from them.",
      ].join(" ") },
      { role: "user", content: [
        input.instructions ? `<instructions>\n${input.instructions}\n</instructions>` : "",
        `<plan>\n${JSON.stringify(input.outline)}\n</plan>`,
        material(input.sources),
      ].filter(Boolean).join("\n\n") },
    ],
  };
}

/** The output a deck of this many slides needs, in tokens. */
export const deckTokens = (count: number) => FRAME_TOKENS + SLIDE_TOKENS * count;
/** The output a plan of this many slides needs, in tokens. */
export const outlineTokens = (count: number) => FRAME_TOKENS + 200 * count;

/** What a presenter says where the model wrote nothing: the slide's own title and points, as sentences. */
const notesFrom = (slide: OutlineSlide) => [slide.title, ...slide.points].map((line) => /[.!?。！？]$/.test(line) ? line : `${line}.`).join(" ");

/** The slides to add: the plan's titles in its order, the model's text and notes, and the plan's own where the model left one out. */
export function slidesOf(outline: Outline, answer: unknown): Required<Pick<NewSlide, "title" | "body" | "notes">>[] {
  const written = Array.isArray((answer as { slides?: unknown } | undefined)?.slides) ? (answer as { slides: { body?: unknown; notes?: unknown }[] }).slides : [];
  return outline.slides.map((slide, index) => {
    const mine = written[index];
    const lines = (Array.isArray(mine?.body) ? mine.body : []).map((line) => clean(line, LINE)).filter(Boolean).slice(0, MAX_POINTS);
    return { title: slide.title, body: (lines.length ? lines : slide.points).join("\n"), notes: clean(mine?.notes, NOTES) || notesFrom(slide) };
  });
}
