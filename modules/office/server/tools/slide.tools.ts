import { ImageSourceType } from "@univerjs/core";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { Capability } from "@open-workspace/server-core/capabilities";
import { inspectAiProvenance, type AiDisclosurePort } from "@open-workspace/server-core/ai-disclosure";
import type { EmbeddedImageStore } from "../embedded-files.ts";
import { allowedImageTypes, decodeImageInput, MAX_IMAGE_ALT, safeImageFilename, sanitizeAlt, type AllowedImageType } from "../generate/illustration.ts";
import { presentationMentions } from "../mentions.ts";
import { capability, command, id, kinds, query } from "./define.ts";
import type { ToolKit } from "./kit.ts";
import type { UnitKind } from "./session.ts";
import { reviewSlideWording } from "./slide-wording.ts";
import { addSlides, changeSlide, layouts, openPresentation, placeSlide, placeSlideImage, previewOf, readPresentation, reviewSlideTitle, SlideError, slideChanges, type NewSlide, type Presentation, type SlideChange } from "./slides.ts";

/* The tools for presentations (T1): what a person does in Slides' filmstrip and on a slide's placeholders. */

export const presentations: UnitKind<Presentation> = {
  type: kinds.slide,
  open: (api, file, snapshot) => openPresentation(api, file.id, file.name, snapshot),
  save: (presentation) => presentation.save(),
  preview: previewOf,
};

export const newSlides = {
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
const slideView = presentationView.properties.slides.items;
const slide = { type: ["integer", "string"], description: "Use a slide ID from office.slide.read, or its position as an integer counted from 1. A string that matches an ID addresses that slide." };

const paragraphs = { type: "array", items: { type: "array", items: { type: "string" } }, description: "The paragraphs and their formatted text spans, in their existing order." };
const secondVersion = { type: "object", required: ["element", "paragraphs"], properties: { element: { type: "string", description: "The id of the text box added below the original." }, paragraphs } };

export function slideTools(kit: ToolKit, embedded?: EmbeddedImageStore, aiDisclosure?: () => AiDisclosurePort | undefined,
  currentNames?: (context: ExecutionContext, people: string[]) => Promise<ReadonlyMap<string, string>>): Capability[] {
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
      return kit.read(context, file, presentations, async (_api, presentation) => {
        // Each mention reads with its person's name now (MN2, PAT-05).
        const people = currentNames ? presentationMentions(file.id, presentation.save()).map((mention) => mention.person) : [];
        return readPresentation(presentation, slideId, people.length ? await currentNames!(context, people) : undefined);
      });
    }),
    capability<{ id: string; slides: NewSlide[]; at?: number }>({
      ...command, id: "office.slide.add", idempotent: false,
      acts: [{ act: "edit", resource: "drive.file", target: "id" }],
      description: "Adds slides to a presentation, each made from a layout with its title, its body and its speaker notes. The body's lines become the bullets of the body placeholder. A presentation that holds nothing but the empty slide it was made with has that slide replaced. Answers with the presentation afterwards, as office.slide.read does.",
      input: {
        type: "object", required: ["id", "slides"],
        properties: {
          id,
          slides: newSlides,
          at: { type: "integer", minimum: 1, description: "The number the first new slide takes, counted from 1. Left out, they go at the end." },
        },
      },
      output: presentationView,
    }, async ({ id: given, slides, at }, context) => {
      const file = await kit.fileOf(context, given, "slide");
      return kit.change(context, "office.slide.add", file, presentations, (api, presentation) => addSlides(api, presentation, slides, at));
    }),
    capability<{ id: string; slide: NewSlide; mode: "insert" | "replace"; slideId?: string; expectedRevision: number }>({
      ...command, id: "office.slide.place", idempotent: false,
      acts: [{ act: "edit", resource: "drive.file", target: "id" }],
      description: "Puts one slide a person reviewed into a presentation, as Gemini's Insert and Replace do: mode insert adds it after the slide slideId names, or at the end without one; mode replace puts it in place of the slide slideId names, which is removed. It is one change, made only while the presentation is at expectedRevision; otherwise it asks for a new draft. office.slide.draft writes such a slide. Answers the new slide as office.slide.read shows one.",
      input: {
        type: "object", required: ["id", "slide", "mode", "expectedRevision"], additionalProperties: false,
        properties: {
          id, slide: newSlides.items, mode: { type: "string", enum: ["insert", "replace"] },
          slideId: { type: "string", minLength: 1, description: "The native ID of the slide to insert after or to replace, from office.slide.read." },
          expectedRevision: revision,
        },
      },
      output: slideView,
    }, async ({ id: given, slide: wanted, mode, slideId, expectedRevision }, context) => {
      const file = await kit.fileOf(context, given, "slide");
      return kit.change(context, "office.slide.place", file, presentations, (api, deck) => placeSlide(api, deck, wanted, mode, slideId), expectedRevision);
    }),
    capability<{ id: string; slideId?: string; expectedRevision: number; data: string; mediaType: AllowedImageType; alt?: string; left?: number; top?: number; width?: number; height?: number }>({
      ...command, id: "office.slide.image.place", idempotent: false,
      acts: [{ act: "edit", resource: "drive.file", target: "id" }],
      description: "Inserts a reviewed PNG, JPEG or WebP illustration onto a slide as one change at expectedRevision, positioned cleanly inside the slide canvas without overflowing. Validates image bytes, size and media type; external URLs are not accepted. Keeps the bytes as a part of the file when collaboration runs, named by their SHA-256 (drive.file.part.list lists it; fileId is its name). Refuses when the presentation moved on from expectedRevision or is protected. office.slide.illustrate draws such an illustration.",
      input: {
        type: "object", required: ["id", "expectedRevision", "data", "mediaType"], additionalProperties: false,
        properties: {
          id,
          slideId: { type: "string", minLength: 1, description: "Native ID of the target slide, from office.slide.read. Omit for the first slide." },
          expectedRevision: revision,
          data: { type: "string", minLength: 1, description: "Base64-encoded PNG, JPEG or WebP image bytes." },
          mediaType: { type: "string", enum: [...allowedImageTypes], description: "Image media type matching the bytes." },
          alt: { type: "string", maxLength: MAX_IMAGE_ALT, description: "Optional sanitized alt text / element name." },
          left: { type: "number", minimum: 0, description: "Optional left position in slide points." },
          top: { type: "number", minimum: 0, description: "Optional top position in slide points." },
          width: { type: "number", minimum: 24, description: "Optional width in slide points." },
          height: { type: "number", minimum: 24, description: "Optional height in slide points." },
        },
      },
      output: {
        type: "object", required: ["slide", "element"],
        properties: {
          slide: slideView,
          element: {
            type: "object", required: ["id", "type", "left", "top", "width", "height", "alt", "sourceType"],
            properties: {
              id: { type: "string" }, type: { type: "string" },
              left: box, top: box, width: box, height: box,
              alt: { type: "string" }, sourceType: { type: "string" },
              fileId: { type: "string" },
            },
          },
        },
      },
    }, async ({ id: given, slideId, expectedRevision, data, mediaType, alt, left, top, width, height }, context) => {
      const valid = decodeImageInput(data, mediaType);
      const cleanAlt = sanitizeAlt(alt, "Slide illustration");
      const file = await kit.fileOf(context, given, "slide");
      const storedFileIds: string[] = [];
      let committedFileId: string | undefined;
      try {
        const outcome = await kit.change(context, "office.slide.image.place", file, presentations, async (_api, deck) => {
          const slides = deck.getSlides();
          if (!slides.length) throw new SlideError("This presentation has no slides.");
          if (slideId !== undefined && !slides.some((s) => s.getId() === slideId)) {
            throw new SlideError("The selected slide is no longer available.");
          }
          let source: string;
          let sourceType: ImageSourceType;
          let currentFileId: string | undefined;
          if (embedded) {
            const saved = await embedded.save({
              unitId: file.id,
              context,
              name: safeImageFilename(cleanAlt, valid.mediaType, "slide-illustration"),
              contentType: valid.mediaType,
              bytes: valid.bytes,
            });
            storedFileIds.push(saved.fileId);
            currentFileId = saved.fileId;
            source = saved.fileId;
            sourceType = ImageSourceType.UUID;
          } else {
            source = `data:${valid.mediaType};base64,${Buffer.from(valid.bytes).toString("base64")}`;
            sourceType = ImageSourceType.BASE64;
          }
          const placed = placeSlideImage(deck, {
            slideId,
            source,
            sourceType,
            intrinsic: { width: valid.width, height: valid.height },
            alt: cleanAlt,
            box: {
              ...(left !== undefined ? { left } : {}),
              ...(top !== undefined ? { top } : {}),
              ...(width !== undefined ? { width } : {}),
              ...(height !== undefined ? { height } : {}),
            },
          });
          committedFileId = currentFileId;
          return {
            slide: placed.slide,
            element: { ...placed.element, ...(currentFileId ? { fileId: currentFileId } : {}) },
          };
        }, expectedRevision);
        for (const stale of storedFileIds) {
          if (stale !== committedFileId) await embedded?.remove?.(stale, context);
        }
        // BP65 (W.3): if the placed image carries C2PA / GB 45438 AI provenance, record disclosure on the presentation so PDF/PPTX exports preserve it.
        const disclosure = aiDisclosure?.();
        if (disclosure) {
          const inspected = inspectAiProvenance(valid.bytes, valid.mediaType);
          if (inspected.containsAiGenerated) {
            await disclosure.recordDisclosure({
              workspace: context.workspace,
              resourceType: "drive.file",
              resourceId: file.id,
              contentKind: "media",
              modelUse: inspected.modelUse ?? "office.slide.illustrate",
              standards: inspected.standards,
              humanEdited: inspected.humanEdited ?? false,
              sourceOrigin: "generated",
              explicitLabel: "AI-generated",
            }).catch(() => undefined);
          }
        }
        return outcome;
      } catch (error) {
        for (const created of storedFileIds) await embedded?.remove?.(created, context);
        throw error;
      }
    }),
    capability<{ id: string; change: SlideChange; slide: string | number; expectedRevision?: number; element?: string; text?: string; paragraphs?: string[][]; to?: number; bullets?: boolean; placement?: "replace" | "below" }>({
      ...command, id: "office.slide.change", idempotent: false,
      acts: [{ act: "edit", resource: "drive.file", target: "id" }],
      description: "Changes one slide of a presentation: set_title, set_body or set_notes puts text in its title, its body or its speaker notes; set_text puts text in one element office.slide.read names; move puts the slide at the number `to`; duplicate adds a copy after it; delete removes it; delete_element removes one element from it. With expectedRevision, set_title requires the exact native slide ID and returns the accepted title. With expectedRevision, set_text replaces the selected element with the reviewed paragraphs and returns those paragraphs; with placement below it keeps the element as it was and adds the reviewed paragraphs as a text box under it, and returns that box's id with them; with bullets every reviewed paragraph becomes a bullet. Other changes return the presentation.",
      input: {
        type: "object", required: ["id", "change", "slide"],
        properties: {
          expectedRevision: revision, paragraphs, id, change: { type: "string", enum: [...slideChanges] }, slide,
          bullets: { type: "boolean", description: "With paragraphs: make every reviewed paragraph a bullet. A paragraph that is a bullet already keeps its list." },
          placement: { type: "string", enum: ["replace", "below"], description: "With paragraphs: replace the element (the default), or keep it and add the reviewed paragraphs as a text box below it." },
          element: { type: "string", description: "For set_text and delete_element: the element's id." },
          text: { type: "string", description: "For set_title, set_body, set_notes and set_text. A body's lines are its bullets." },
          to: { type: "integer", minimum: 1, description: "For move: the number the slide takes, counted from 1." },
        },
      },
      output: { oneOf: [presentationView, { type: "string" }, paragraphs, secondVersion] },
    }, async ({ id: given, change, slide: which, element, text, paragraphs: wording, to, expectedRevision, bullets, placement }, context) => {
      const file = await kit.fileOf(context, given, "slide");
      if (wording === undefined && (bullets !== undefined || placement !== undefined)) throw new SlideError("bullets and placement belong to reviewed paragraphs.");
      if (wording !== undefined) {
        if (change !== "set_text" || typeof which !== "string" || !element || expectedRevision === undefined || text !== undefined) throw new SlideError("A reviewed text box needs set_text, the native slide and element IDs, paragraphs and the saved revision.");
        return kit.change(context, "office.slide.change", file, presentations,
          (_api, deck) => reviewSlideWording(deck, which, element, wording, { bullets: bullets === true, below: placement === "below" }), expectedRevision);
      }
      if (expectedRevision !== undefined) {
        if (change !== "set_title" || typeof which !== "string" || typeof text !== "string") throw new SlideError("A reviewed change requires set_title, a native slide ID and replacement text.");
        return kit.change(context, "office.slide.change", file, presentations, (_api, deck) => reviewSlideTitle(deck, which, text), expectedRevision);
      }
      return kit.change(context, "office.slide.change", file, presentations, (_api, presentation) => changeSlide(presentation, change, { slide: which, element, text, to }));
    }),
  ];
}
