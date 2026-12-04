import { randomUUID } from "node:crypto";
import type { Availability } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { isWorkspaceError, WorkspaceError } from "@open-workspace/core/errors";
import { fileEntrySchema } from "@open-workspace/core/files";
import type { Capability } from "@open-workspace/server-core/capabilities";
import { placesOf, type ConfigurationService } from "@open-workspace/server-core/config/service";
import type { ServerConfigDefinition } from "@open-workspace/server-core/config/values";
import { callerOf, type Documents } from "@open-workspace/server-core/documents";
import type { ModelFeatureDeclaration, ModelService, ModelUseDeclaration } from "@open-workspace/server-core/models";
import { capability, command, id, present, query } from "../tools/define.ts";
import { initialContent } from "../tools/initial-content.ts";
import type { ToolKit } from "../tools/kit.ts";
import { savedResult } from "../tools/recovery.ts";
import { protectedEdit } from "../tools/session.ts";
import { presentations } from "../tools/slide.tools.ts";
import { addSlides, readPresentation } from "../tools/slides.ts";
import {
  checkedOutline, deckMessages, DEFAULT_MAX_SLIDES, DRAFT_USE, MAX_INSTRUCTIONS, MAX_SLIDES_SETTING, outlineMessages, outlineSchema, outlineTokens, slidesOf, SLIDES_CEILING, type Outline,
} from "./presentation.ts";
import {
  CHARACTERS_CEILING, CHARACTERS_FLOOR, CHARACTERS_SETTING, DEFAULT_CHARACTERS, DEFAULT_SOURCES, readSources, SOURCES_CEILING, SOURCES_SETTING, type SourceLimits, type SourceReader,
} from "./sources.ts";
import { draftedSlide, draftMessages, draftSchema } from "./slide-draft.ts";

/*
 * What Office generates with the model an organization chose (BP19): here a presentation from instructions, as a
 * plan a person reviews (`office.presentation.outline`) and then the deck (`office.presentation.generate`). Each is
 * a capability, so that the page, a program and the Workspace Agent do it through one implementation.
 *
 * Nothing is written before a person approved a plan: the first step changes nothing, and the second takes the plan
 * as its input. Sources are read as the caller (sources.ts). The deck is one change: a new file, or slides added to
 * a presentation at the revision the caller saw, through the same path as every document tool, so that an agent's
 * change to a document under review goes to its worktree (AP5).
 */

export const generationUses: ModelUseDeclaration[] = [{
  id: DRAFT_USE, kind: "chat", needs: ["structured-output"], priority: "interactive", label: "Generated presentations", sends: ["typed", "documents"],
  description: "Plans a presentation from a person's instructions and the source documents they name, writes each slide's text and speaker notes from the plan they approved, and drafts or changes one slide at a time.",
}];
export const generationFeatures: ModelFeatureDeclaration[] = [{
  id: "office.generation", name: "Generated presentations", uses: [DRAFT_USE], runs: "asked",
  description: "Makes a presentation from instructions in Slides: a plan to review first, then the slides with their speaker notes; and drafts or changes one slide, shown before it is inserted. It sends the instructions, the presentation's titles and the slide being changed, and the source documents the person names.",
}];
export const generationSettings: ServerConfigDefinition[] = [{
  key: MAX_SLIDES_SETTING, version: 1, type: "integer", default: DEFAULT_MAX_SLIDES, minimum: 1, maximum: SLIDES_CEILING, scopes: ["organization"], effect: "live",
  label: "Slides in a generated presentation",
  description: "How many slides one generated presentation may have. 20 by default, at most 30, which one answer of a model writes in full; neither Google nor Microsoft publishes a number for its own.",
}, {
  key: SOURCES_SETTING, version: 1, type: "integer", default: DEFAULT_SOURCES, minimum: 1, maximum: SOURCES_CEILING, scopes: ["organization"], effect: "live",
  label: "Source documents in one request",
  description: "How many documents a person may name for a model to take facts from in one request. 5 by default, at most 10; neither Google nor Microsoft publishes a number for its own.",
}, {
  key: CHARACTERS_SETTING, version: 1, type: "integer", default: DEFAULT_CHARACTERS, minimum: CHARACTERS_FLOOR, maximum: CHARACTERS_CEILING, scopes: ["organization"], effect: "live",
  label: "Characters read of each source",
  description: "How much of each source document is sent to the model, in characters; the person is told when a source was read in part. 16,000 by default, what Copilot reads of one answer of a tool.",
}];

export interface GenerationOptions {
  models: ModelService;
  kit: ToolKit;
  documents: Documents;
  /** Where a document's saved content is read: the collaboration service where there is one. */
  snapshots: Pick<Documents, "read">;
  textOf(snapshot: unknown): string;
  license: string;
  configuration?: Pick<ConfigurationService, "value">;
}

const outlineView = {
  type: "object", required: ["title", "slides"], additionalProperties: false,
  properties: {
    title: { type: "string", description: "The presentation's title." },
    slides: {
      type: "array", minItems: 1, description: "The slides in order.",
      items: { type: "object", required: ["title"], additionalProperties: false, properties: { title: { type: "string" }, points: { type: "array", items: { type: "string" }, description: "What the slide says, a short line each." } } },
    },
  },
} as const;
const sourceIds = { type: "array", maxItems: SOURCES_CEILING, uniqueItems: true, items: { type: "string", minLength: 1 }, description: "The ids of documents, smart documents and presentations to take facts from, as drive.file.list gives them. Each is read as the caller; a protected one is refused. An organization sets how many (5 unless it changed it) and how much of each is read." };
const instructions = { type: "string", minLength: 1, maxLength: MAX_INSTRUCTIONS, description: "What the presentation is about, for whom, and anything else it should follow, in the person's own words." };
const notices = { type: "array", items: { type: "string" }, description: "What to tell the person beside the result, such as a source read in part or a budget nearly used." };

export function generationTools(options: GenerationOptions): Capability[] {
  const { models, kit, documents, license } = options;

  const reader: SourceReader = {
    find: (context, given) => documents.find(callerOf(context), given),
    async text(context, file) {
      if (file.kind === "slide") {
        const deck = await kit.read(context, file, presentations, (_api, presentation) => readPresentation(presentation));
        return deck.slides.map((slide) => [`Slide ${slide.number}`, ...slide.elements.map((element) => element.text ?? ""), slide.notes ? `Notes: ${slide.notes}` : ""].filter(Boolean).join("\n")).join("\n\n");
      }
      const { snapshot } = await options.snapshots.read(callerOf(context), file.id);
      return snapshot === undefined ? "" : options.textOf(snapshot);
    },
  };
  const setting = async (context: ExecutionContext, key: string, fallback: number, floor: number, ceiling: number) =>
    Math.min(ceiling, Math.max(floor, await options.configuration?.value<number>(key, placesOf(context.workspace)) ?? fallback));
  const maxSlides = (context: ExecutionContext) => setting(context, MAX_SLIDES_SETTING, DEFAULT_MAX_SLIDES, 1, SLIDES_CEILING);
  const limits = async (context: ExecutionContext): Promise<SourceLimits> => ({
    maxSources: await setting(context, SOURCES_SETTING, DEFAULT_SOURCES, 1, SOURCES_CEILING),
    characters: await setting(context, CHARACTERS_SETTING, DEFAULT_CHARACTERS, CHARACTERS_FLOOR, CHARACTERS_CEILING),
  });
  const asked = (given: string | undefined) => {
    const words = present(given)?.trim();
    if (words && words.length > MAX_INSTRUCTIONS) throw new WorkspaceError("invalid_input", `Instructions are at most ${MAX_INSTRUCTIONS} characters long.`);
    return words;
  };
  const together = (...lists: (readonly string[] | undefined)[]) => {
    const all = [...new Set(lists.flatMap((list) => list ?? []))];
    return all.length ? { notices: all } : {};
  };

  const outline = capability<{ instructions: string; slides?: number; sources?: string[]; outline?: Outline }>({
    ...query, id: "office.presentation.outline", openWorld: true,
    acts: [{ act: "read", resource: "drive.file" }],
    description: "Plans a presentation from instructions, with the model the organization chose: answers an outline, its title and its slides in order, each with a title and the points it makes. It changes nothing and makes no file. Name source documents to take facts from; each is read as the caller, and one the caller may not read refuses the whole request before any model is asked. Give the outline back with new instructions to have it planned again. A person reviews the outline, changes it as they like, and passes it to office.presentation.generate.",
    input: {
      type: "object", required: ["instructions"], additionalProperties: false,
      properties: {
        instructions,
        slides: { type: "integer", minimum: 1, maximum: SLIDES_CEILING, description: "How many slides to plan. Left out, the instructions say, or the model chooses. An organization sets the most (20 unless it changed it)." },
        sources: sourceIds,
        outline: { ...outlineView, description: "The outline so far, to plan again by the new instructions." },
      },
    },
    output: { ...outlineView, required: ["title", "slides", "sources"], properties: { ...outlineView.properties, sources: { type: "array", description: "The sources that were read.", items: { type: "object", required: ["id", "name", "kind"], properties: { id: { type: "string" }, name: { type: "string" }, kind: { type: "string" } } } }, notices } },
  }, async (input, context) => {
    const words = asked(input.instructions);
    if (!words) throw new WorkspaceError("invalid_input", "Say what the presentation is about.");
    const most = await maxSlides(context);
    if (input.slides !== undefined && input.slides > most) throw new WorkspaceError("invalid_input", `Your organization makes presentations of at most ${most} slides at once.`);
    const current = input.outline === undefined ? undefined : checkedOutline(input.outline, most);
    const sources = await readSources(reader, context, input.sources, await limits(context));
    const answer = await models.generate({
      use: DRAFT_USE, output: outlineSchema(input.slides ?? most), authorize: sources.authorize, maxOutputTokens: outlineTokens(input.slides ?? most),
      messages: outlineMessages({ instructions: words, slides: input.slides, maxSlides: most, current, sources: sources.list }),
    }, context);
    const planned = checkedOutline(answer.output, most);
    return { ...planned, sources: sources.list.map(({ id: source, name, kind }) => ({ id: source, name, kind })), ...together(sources.notices, answer.notices) };
  });

  const generate = capability<{ outline: Outline; instructions?: string; sources?: string[]; id?: string; expectedRevision?: number; at?: number; name?: string; folder?: string }>({
    ...command, id: "office.presentation.generate", idempotent: false, openWorld: true,
    acts: [
      { act: "create", resource: "drive.file", undo: "drive.file.trash", unless: "id" },
      { act: "edit", resource: "drive.file", target: "id", when: "id" },
    ],
    description: "Makes the slides of an approved outline, with the model the organization chose: one slide for each of the outline's, in its order and with its titles, each with its text as bullets and speaker notes. Without id it makes a new presentation, named by name or the outline's title, in folder or at the top. With id it adds the slides to that presentation, at the number `at` or at the end; with expectedRevision it does so only while the presentation is at that saved revision, and otherwise asks for a new request. It is one change. Sources are read as for office.presentation.outline. Answers the presentation's file and the slides written, with their notes.",
    input: {
      type: "object", required: ["outline"], additionalProperties: false,
      properties: {
        outline: { ...outlineView, description: "The outline a person approved, as office.presentation.outline answers it or as they changed it." },
        instructions: { ...instructions, description: "The instructions the outline was planned from, for the tone and the audience of the text." },
        sources: sourceIds,
        id: { ...id, description: "A presentation to add the slides to. Left out, a new presentation is made." },
        expectedRevision: { type: "integer", minimum: 0, description: "With id: the exact saved revision of the presentation the person saw." },
        at: { type: "integer", minimum: 1, description: "With id: the number the first new slide takes, counted from 1. Left out, they go at the end." },
        name: { type: "string", description: "Without id: the new file's name. Left out, it is the outline's title." },
        folder: { type: "string", description: "Without id: the id of the folder or shared drive to make it in. Left out, it is made at the top." },
      },
    },
    output: {
      type: "object", required: ["file", "slides"],
      properties: {
        file: fileEntrySchema,
        revision: { type: "integer", description: "The presentation's saved revision afterwards, where it was added to." },
        slides: { type: "array", description: "The slides written, in order.", items: { type: "object", required: ["title", "body", "notes"], properties: { title: { type: "string" }, body: { type: "string", description: "A bullet per line." }, notes: { type: "string", description: "The speaker notes." } } } },
        notices,
      },
    },
  }, async (input, context) => {
    const adding = input.id !== undefined;
    if (!adding && (input.expectedRevision !== undefined || input.at !== undefined)) throw new WorkspaceError("invalid_input", "expectedRevision and at belong to a presentation named by id.");
    if (adding && (input.name !== undefined || input.folder !== undefined)) throw new WorkspaceError("invalid_input", "name and folder belong to a new presentation: leave out id to make one.");
    const approved = checkedOutline(input.outline, await maxSlides(context));
    const owner = callerOf(context);
    const moved = "The presentation changed since the outline was approved. Approve it again to add the slides to the presentation as it is now.";
    const asPresentation = (error: unknown) => isWorkspaceError(error) && error.code === "precondition_failed" ? new WorkspaceError("precondition_failed", moved) : error;
    // Everything the person can be refused for is asked before the sources are read and the model is called, so a
    // refusal costs nothing: the presentation, the right to change it, its revision and where the slides go; or the
    // folder a new presentation goes in.
    const target = adding ? await kit.fileOf(context, input.id!, "slide") : undefined;
    if (target) {
      if (!await documents.allowed(owner, target.id, "edit")) {
        throw new WorkspaceError("forbidden", target.protected ? protectedEdit(target.name) : "Editing this presentation requires edit access.", target.protected ? { detail: { protected: true } } : {});
      }
      const count = await kit.read(context, target, presentations, (_api, deck) => deck.getSlides().length, input.expectedRevision).catch((error: unknown) => { throw asPresentation(error); });
      if (input.at !== undefined && input.at > count + 1) throw new WorkspaceError("invalid_input", `at is a slide number from 1 to ${count + 1}.`);
    } else if (input.folder !== undefined) {
      const folder = await documents.find(owner, input.folder);
      if (!folder || (folder.kind !== "folder" && folder.kind !== "project")) throw new WorkspaceError("not_found", "There is no folder or shared drive with that id that you can see.");
      if (!await documents.allowed(owner, folder.id, "create_child")) throw new WorkspaceError("forbidden", `You may not add files to ${folder.name}.`);
    }
    const sources = await readSources(reader, context, input.sources, await limits(context));
    const request = deckMessages({ outline: approved, instructions: asked(input.instructions), sources: sources.list });
    const answer = await models.generate({ use: DRAFT_USE, ...request, authorize: sources.authorize }, context);
    const slides = slidesOf(approved, answer.output);
    const told = together(sources.notices, answer.notices);
    if (target) {
      // The presentation may have changed while the model wrote: then nothing is added, and the person is told why.
      await kit.change(context, "office.presentation.generate", target, presentations, (api, deck) => addSlides(api, deck, slides, input.at), input.expectedRevision)
        .catch((error: unknown) => { throw asPresentation(error); });
      const { revision } = await options.snapshots.read(owner, target.id);
      return { file: await documents.find(owner, target.id) ?? target, revision, slides, ...told };
    }
    const file = { id: randomUUID(), kind: "slide" as const, name: present(input.name)?.trim() || approved.title, parentId: input.folder ?? null };
    const content = await initialContent(license, file, { slides });
    const made = await documents.create(owner, file, content, (entry) => savedResult(entry.id, { file: entry, slides, ...told }));
    // The revision a later request names is the one the editors work at, which the collaboration service counts.
    return { file: made, revision: (await options.snapshots.read(owner, made.id)).revision, slides, ...told };
  });

  const draft = capability<{ id: string; instructions: string; slideId?: string; expectedRevision?: number; sources?: string[] }>({
    ...query, id: "office.slide.draft", openWorld: true,
    acts: [{ act: "read", resource: "drive.file", target: "id" }],
    description: "Drafts one slide for a presentation from instructions, with the model the organization chose, as Gemini drafts a slide: its layout, title, text as bullets and speaker notes. With slideId it drafts a change to that slide, the whole slide as it should be afterwards. It changes nothing: a person reviews the draft, and office.slide.place inserts it or replaces the slide with it. The model is given the presentation's slide titles, the selected slide in full, and the sources named, each read as the caller. With expectedRevision it drafts only while the presentation is at that saved revision.",
    input: {
      type: "object", required: ["id", "instructions"], additionalProperties: false,
      properties: {
        id, instructions: { ...instructions, description: "What the slide should say or how the selected slide should change, in the person's own words." },
        slideId: { type: "string", minLength: 1, description: "The native ID of the slide to change, from office.slide.read. Left out, the draft is a new slide." },
        expectedRevision: { type: "integer", minimum: 0, description: "The exact saved revision of the presentation the person sees." },
        sources: sourceIds,
      },
    },
    output: {
      type: "object", required: ["slide"],
      properties: {
        slide: { type: "object", required: ["layout", "title", "body", "notes"], properties: { layout: { type: "string" }, title: { type: "string" }, body: { type: "string", description: "A bullet per line." }, notes: { type: "string", description: "The speaker notes." } } },
        slideId: { type: "string", description: "The slide the draft changes, where one was named." },
        notices,
      },
    },
  }, async (input, context) => {
    const words = asked(input.instructions);
    if (!words) throw new WorkspaceError("invalid_input", "Say what the slide should say.");
    const file = await kit.fileOf(context, input.id, "slide");
    // The presentation's own titles and the selected slide go to the model: a protected one never does (decision 0044).
    if (file.protected) throw new WorkspaceError("forbidden", `${file.name} is protected: its content opens only in an approved browser and is never sent to a model. Nothing was sent to a model.`, { detail: { protected: true } });
    // The presentation as the caller reads it, at the revision they see; the selected slide must still be there.
    const deck = await kit.read(context, file, presentations, (_api, presentation) => readPresentation(presentation), input.expectedRevision);
    if (input.slideId !== undefined && !deck.slides.some((slide) => slide.id === input.slideId)) throw new WorkspaceError("invalid_input", "The selected slide is no longer available.");
    const sources = await readSources(reader, context, input.sources, await limits(context));
    const answer = await models.generate({
      use: DRAFT_USE, output: draftSchema, maxOutputTokens: 1_500,
      // The presentation is asked again with the sources when the call's turn comes: still readable, still not protected.
      async authorize() {
        await sources.authorize();
        const now = await documents.find(callerOf(context), file.id);
        if (!now) throw new WorkspaceError("forbidden", "The presentation can no longer be read. Nothing was sent to a model.");
        if (now.protected) throw new WorkspaceError("forbidden", `${now.name} is protected: its content opens only in an approved browser and is never sent to a model.`, { detail: { protected: true } });
      },
      messages: draftMessages({ instructions: words, deck, selected: input.slideId, sources: sources.list }),
    }, context);
    const slide = draftedSlide(answer.output);
    if (!slide) throw new WorkspaceError("unavailable", "The model answered with an empty slide. Ask again in other words.");
    return { slide, ...(input.slideId ? { slideId: input.slideId } : {}), ...together(sources.notices, answer.notices) };
  });

  // Offered where a model serves the use for the caller's organization, beside the packages that work on documents.
  for (const tool of [outline, generate, draft]) {
    const headless = tool.availability!;
    tool.availability = async (context): Promise<Availability> => {
      const ready = await headless(context);
      return ready.state === "ready" ? models.available(DRAFT_USE, context) : ready;
    };
  }
  return [outline, generate, draft];
}
