import type { Capability } from "@open-workspace/server-core/capabilities";
import { capability, command, id, kinds, query } from "./define.ts";
import type { ToolKit } from "./kit.ts";
import type { UnitKind } from "./session.ts";
import { reviewSlideWording } from "./slide-wording.ts";
import { addSlides, changeSlide, layouts, openPresentation, previewOf, readPresentation, reviewSlideTitle, SlideError, slideChanges, type NewSlide, type Presentation, type SlideChange } from "./slides.ts";

/* The tools for presentations (T1): what a person does in Slides' filmstrip and on a slide's placeholders. */

const presentations: UnitKind<Presentation> = {
  type: kinds.slide,
  open: (api, file, snapshot) => openPresentation(api, file.id, file.name, snapshot),
  save: (presentation) => presentation.save(),
  preview: previewOf,
};

const box = { type: "number", description: "In points of the slide, from its top left corner." };
const presentationView = {
  type: "object", required: ["name", "width", "height", "slides"],
  properties: {
    name: { type: "string" },
    width: { type: "number", description: "The width of a slide." }, height: { type: "number", description: "The height of a slide." },
    slides: {
      type: "array", description: "The slides in the order they are shown.",
      items: {
        type: "object", required: ["id", "number", "elements"],
        properties: {
          id: { type: "string" }, number: { type: "integer", description: "Its place in the presentation, counted from 1." },
          layout: { type: "string", description: `The layout it follows: ${Object.keys(layouts).join(", ")}, or the name of another.` },
          notes: { type: "string", description: "The speaker notes." },
          elements: {
            type: "array", description: "What is on the slide, from back to front.",
            items: {
              type: "object", required: ["id", "type", "left", "top", "width", "height"],
              properties: {
                id: { type: "string" }, type: { type: "string", description: "placeholder, text, shape, connector, image, table, chart, group or media." },
                role: { type: "string", description: "For a placeholder: what it holds, such as title, centerTitle, subtitle or body." },
                text: { type: "string", description: "The text it shows, a paragraph per line." },
                left: box, top: box, width: box, height: box,
              },
            },
          },
        },
      },
    },
  },
};
const revision = { type: "integer", minimum: 0, description: "The exact saved revision of the presentation." };
const slide = { type: ["integer", "string"], description: "Use a slide ID from office.slide.read, or its position as an integer counted from 1. A string that matches an ID addresses that slide." };

const paragraphs = { type: "array", items: { type: "array", items: { type: "string" } }, description: "The paragraphs and their formatted text spans, in their existing order." };

export function slideTools(kit: ToolKit): Capability[] {
  return [
    capability<{ id: string; slideId?: string; titleRevision?: number; element?: string; expectedRevision?: number }>({
      ...query, id: "office.slide.read",
      acts: [{ act: "read", resource: "drive.file", target: "id" }],
      description: "Reads a presentation: its slides in order, each with its layout, its speaker notes and what is on it, from back to front: placeholders with what they hold (title, body), text, shapes and pictures, each with its text and where it is. Answers with the presentation's name, the size of a slide and the slides. Give slideId to read only that native slide. With titleRevision, return just its plain-text title at the stated revision. With element and expectedRevision, return only the selected text box as paragraphs of formatted spans.",
      input: { type: "object", required: ["id"], properties: { id, titleRevision: revision, expectedRevision: revision, element: { type: "string", minLength: 1 }, slideId: { type: "string", minLength: 1, description: "Exact native slide ID; positions are not accepted here." } } },
      output: { oneOf: [presentationView, { type: "string" }, paragraphs] },
    }, async ({ id: given, slideId, titleRevision, element, expectedRevision }, context) => {
      const file = await kit.fileOf(context, given, "slide");
      if (element !== undefined || expectedRevision !== undefined) {
        if (!slideId || !element || expectedRevision === undefined || titleRevision !== undefined) throw new SlideError("A reviewed text box needs the native slide and element IDs and its saved revision.");
        return kit.read(context, file, presentations, (_api, deck) => reviewSlideWording(deck, slideId, element), expectedRevision);
      }
      if (titleRevision !== undefined) {
        if (!slideId) throw new SlideError("A reviewed title needs the native slide ID.");
        return kit.read(context, file, presentations, (_api, deck) => reviewSlideTitle(deck, slideId), titleRevision);
      }
      return kit.read(context, file, presentations, (_api, presentation) => readPresentation(presentation, slideId));
    }),
    capability<{ id: string; slides: NewSlide[]; at?: number }>({
      ...command, id: "office.slide.add", idempotent: false,
      acts: [{ act: "edit", resource: "drive.file", target: "id" }],
      description: "Adds slides to a presentation, each made from a layout with its title, its body and its speaker notes. The body's lines become the bullets of the body placeholder. A presentation that holds nothing but the empty slide it was made with has that slide replaced. Answers with the presentation afterwards, as office.slide.read does.",
      input: {
        type: "object", required: ["id", "slides"],
        properties: {
          id,
          slides: {
            type: "array", minItems: 1, maxItems: 100, description: "The slides to add, in order.",
            items: {
              type: "object", additionalProperties: false,
              properties: {
                layout: { type: "string", enum: Object.keys(layouts), description: "Left out, it is title for a first slide with a title alone, and title_and_body otherwise." },
                title: { type: "string" },
                body: { type: "string", description: "Lines of text, one paragraph per line; the layout shows them as bullets." },
                notes: { type: "string", description: "The speaker notes." },
              },
            },
          },
          at: { type: "integer", minimum: 1, description: "The number the first new slide takes, counted from 1. Left out, they go at the end." },
        },
      },
      output: presentationView,
    }, async ({ id: given, slides, at }, context) => {
      const file = await kit.fileOf(context, given, "slide");
      return kit.change(context, "office.slide.add", file, presentations, (api, presentation) => addSlides(api, presentation, slides, at));
    }),
    capability<{ id: string; change: SlideChange; slide: string | number; expectedRevision?: number; element?: string; text?: string; paragraphs?: string[][]; to?: number }>({
      ...command, id: "office.slide.change", idempotent: false,
      acts: [{ act: "edit", resource: "drive.file", target: "id" }],
      description: "Changes one slide of a presentation: set_title, set_body or set_notes puts text in its title, its body or its speaker notes; set_text puts text in one element office.slide.read names; move puts the slide at the number `to`; duplicate adds a copy after it; delete removes it; delete_element removes one element from it. With expectedRevision, set_title requires the exact native slide ID and returns the accepted title. With expectedRevision, set_text replaces the selected element with the reviewed paragraphs and returns those paragraphs. Other changes return the presentation.",
      input: {
        type: "object", required: ["id", "change", "slide"],
        properties: {
          expectedRevision: revision, paragraphs, id, change: { type: "string", enum: [...slideChanges] }, slide,
          element: { type: "string", description: "For set_text and delete_element: the element's id." },
          text: { type: "string", description: "For set_title, set_body, set_notes and set_text. A body's lines are its bullets." },
          to: { type: "integer", minimum: 1, description: "For move: the number the slide takes, counted from 1." },
        },
      },
      output: { oneOf: [presentationView, { type: "string" }, paragraphs] },
    }, async ({ id: given, change, slide: which, element, text, paragraphs: wording, to, expectedRevision }, context) => {
      const file = await kit.fileOf(context, given, "slide");
      if (wording !== undefined) {
        if (change !== "set_text" || typeof which !== "string" || !element || expectedRevision === undefined || text !== undefined) throw new SlideError("A reviewed text box needs set_text, the native slide and element IDs, paragraphs and the saved revision.");
        return kit.change(context, "office.slide.change", file, presentations, (_api, deck) => reviewSlideWording(deck, which, element, wording), expectedRevision);
      }
      if (expectedRevision !== undefined) {
        if (change !== "set_title" || typeof which !== "string" || typeof text !== "string") throw new SlideError("A reviewed change requires set_title, a native slide ID and replacement text.");
        return kit.change(context, "office.slide.change", file, presentations, (_api, deck) => reviewSlideTitle(deck, which, text), expectedRevision);
      }
      return kit.change(context, "office.slide.change", file, presentations, (_api, presentation) => changeSlide(presentation, change, { slide: which, element, text, to }));
    }),
  ];
}
