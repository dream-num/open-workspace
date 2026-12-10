import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { CatalogError } from "@open-workspace/core/files";
import {
  ANGLE_LIMIT, checkedTransform, identity, IMAGE_KIND, imageDocument, largest, outputSize, shrunk, turned, turnedSize,
  type ImageDocument, type ImageFrame, type ImageTransform,
} from "@open-workspace/media-contracts/image";
import type { Capability } from "@open-workspace/server-core/capabilities";
import { callerOf, DOCUMENTS, type Documents } from "@open-workspace/server-core/documents";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";

/*
 * An image editor and a video editor, as ordinary apps that make files. Of the two the image editor is built
 * (decision 0091), and this is its side for programs: an image file's state, and its frame set or reset, by the same
 * rules the page checks a drag by (../contracts/image.ts). Nothing here reads or writes pixels: an image file keeps
 * its source as it arrived and a frame over it, so setting the frame is a save of the file, which Drive tells as
 * `files.file.saved`. Drawing the result on the server waits for the step that chooses a decoder (../PLAN.md, P1.3).
 */

const frameSchema = {
  type: "object", required: ["cx", "cy", "width", "height"], additionalProperties: false,
  description: "The part of the turned picture that is shown, in source pixels. Its sides are parallel to the result's, and no corner may lie beyond the picture.",
  properties: {
    cx: { type: "number", description: "The centre's distance from the left edge of the turned picture." },
    cy: { type: "number", description: "The centre's distance from the top edge of the turned picture." },
    width: { type: "number", minimum: 1, description: "The result's width in source pixels." },
    height: { type: "number", minimum: 1, description: "The result's height in source pixels." },
  },
} as const;
const size = (what: string) => ({
  type: "object", required: ["width", "height"], description: what,
  properties: { width: { type: "integer", description: "Pixels across." }, height: { type: "integer", description: "Pixels down." } },
}) as const;
const stateSchema = {
  type: "object", required: ["id", "name", "revision", "source", "transform", "output"],
  properties: {
    id: { type: "string", description: "The image file's id in Drive." },
    name: { type: "string", description: "The file's name." },
    revision: { type: "integer", description: "The revision of the file's content this state was read at. Give it back as `base` to change only what you read." },
    source: {
      type: "object", required: ["type", "width", "height"], description: "The picture as it arrived, upright. Its bytes are not sent.",
      properties: {
        type: { type: "string", description: "Its media type, such as image/png." },
        width: { type: "integer", description: "Pixels across." }, height: { type: "integer", description: "Pixels down." },
      },
    },
    transform: {
      type: "object", required: ["turns", "angle", "frame"], description: "How the result is drawn from the source: quarter turns, then the angle, then the frame.",
      properties: {
        turns: { type: "integer", description: "Quarter turns counterclockwise, 0 to 3." },
        angle: { type: "number", description: "Degrees clockwise around the frame's centre, -90 to 90." },
        frame: frameSchema,
      },
    },
    output: size("The result's size in pixels."),
  },
} as const;

interface State {
  id: string; name: string; revision: number;
  source: { type: string; width: number; height: number };
  transform: ImageTransform; output: { width: number; height: number };
}
const stateOf = (id: string, name: string, document: ImageDocument, revision: number): State => ({
  id, name, revision,
  source: { type: document.source.type, width: document.source.width, height: document.source.height },
  transform: document.transform, output: outputSize(document.transform),
});

/** The image file an input names, for someone who may read it, or change it when `change` is set. */
async function opened(documents: Documents, context: ExecutionContext, id: string, change: boolean) {
  const caller = callerOf(context);
  const entry = await documents.allowed(caller, id, "read") ? await documents.entry(context.workspace, id) : undefined;
  if (!entry || entry.inTrash) throw new WorkspaceError("not_found", "There is no such file, or it is not shared with you.");
  if (entry.kind !== IMAGE_KIND) throw new WorkspaceError("invalid_input", "This file is not an image file. An image file is made from an uploaded picture by Drive's Edit, and drive.file.list shows its kind as image.");
  if (change && !(await documents.allowed(caller, id, "edit"))) throw new WorkspaceError("forbidden", "You may view this image file and not change it.");
  const { snapshot, revision } = await documents.read(caller, id);
  const document = imageDocument(snapshot);
  // Until a browser has read the upload's bytes into the file, there is no source size to check a frame against.
  if (!document) throw new WorkspaceError("precondition_failed", "This image file has not been opened yet. Its picture is read when a person first opens the file in the image editor; ask them to open it once.");
  return { caller, entry, document, revision };
}

/** Keeps a transform as the file's content, over the revision it was made from. */
async function kept(documents: Documents, file: Awaited<ReturnType<typeof opened>>, transform: ImageTransform, base: number | undefined) {
  const { caller, entry, document, revision } = file;
  const next: ImageDocument = { ...document, transform };
  try {
    // The small picture a file list shows is drawn by a browser, so it stays as it was until the file is next opened.
    await documents.save(caller, entry.id, { snapshot: next, preview: entry.preview ?? "" }, base ?? revision);
  } catch (error) {
    if (error instanceof CatalogError) throw new WorkspaceError("conflict", error.message);
    throw error;
  }
  return stateOf(entry.id, entry.name, next, (await documents.read(caller, entry.id)).revision);
}

const shared = { version: 1, module: "media", openWorld: false, channels: ["http", "mcp", "cli", "automation"], execution: "inline" } as const;
const idInput = { type: "string", minLength: 1, description: "The image file's id, from drive.file.list or drive.file.search, where its kind is image." } as const;
const baseInput = { type: "integer", minimum: 0, description: "The revision you read with media.image.get. When the file was saved since, nothing changes and the call fails with conflict. Without it the change is made over the file as it is." } as const;

function capabilities(documents: Documents): Capability<any, State>[] {
  const get: Capability<{ id: string }, State> = {
    definition: {
      ...shared, id: "media.image.get", kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] },
      acts: [{ act: "read", resource: "drive.file", target: "id" }],
      description: "Reads an image file's state: the source picture's type and upright size, how the result is drawn from it (quarter turns, angle and frame) and the result's size in pixels. Answers with the revision to give media.image.transform as base. Needs read access to the file; it does not send the picture's bytes, which drive.file.download does for an uploaded picture.",
      input: { type: "object", required: ["id"], additionalProperties: false, properties: { id: idInput } },
      output: stateSchema,
    },
    run: async ({ id }, context) => {
      const { entry, document, revision } = await opened(documents, context, id, false);
      return stateOf(entry.id, entry.name, document, revision);
    },
  };
  const transform: Capability<{ id: string; turns?: 0 | 1 | 2 | 3; angle?: number; frame?: ImageFrame; ratio?: number; base?: number }, State> = {
    definition: {
      ...shared, id: "media.image.transform", kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] },
      acts: [{ act: "edit", resource: "drive.file", target: "id" }],
      description: "Sets how an image file's result is drawn from its source, without changing the source: quarter turns counterclockwise, an angle clockwise, and the frame that is shown. Give at least one of turns, angle, frame and ratio; what is left out stays, turned with the picture and made smaller around its centre where it would leave the picture. A ratio in place of a frame takes the largest frame of that proportion around the picture's centre. Answers with the new state; refuses a frame that reaches beyond the picture. Needs edit access; read the state with media.image.get first.",
      input: {
        type: "object", required: ["id"], additionalProperties: false,
        properties: {
          id: idInput,
          turns: { type: "integer", minimum: 0, maximum: 3, description: "Quarter turns counterclockwise from the source as it arrived: 0, 1, 2 or 3." },
          angle: { type: "number", minimum: -ANGLE_LIMIT, maximum: ANGLE_LIMIT, description: "Degrees clockwise around the frame's centre." },
          frame: frameSchema,
          ratio: { type: "number", exclusiveMinimum: 0, description: "A proportion, width over height, such as 1.7778 for 16:9. Not together with frame." },
          base: baseInput,
        },
      },
      output: stateSchema,
    },
    run: async (input, context) => {
      if (input.turns === undefined && input.angle === undefined && !input.frame && input.ratio === undefined) {
        throw new WorkspaceError("invalid_input", "Give at least one of turns, angle, frame and ratio.");
      }
      if (input.frame && input.ratio !== undefined) throw new WorkspaceError("invalid_input", "Give a frame or a ratio, not both.");
      const file = await opened(documents, context, input.id, true), { source } = file.document;
      // Quarter turns are taken one at a time, as the editor takes them, so the frame turns with the picture.
      let turnedTo = file.document.transform;
      for (let more = ((input.turns ?? turnedTo.turns) - turnedTo.turns + 4) % 4; more > 0; more--) turnedTo = turned(source, turnedTo);
      const angle = input.angle ?? turnedTo.angle, picture = turnedSize(source, turnedTo.turns);
      const frame = input.frame ?? (input.ratio !== undefined ? largest(picture, angle, input.ratio) : shrunk(picture, turnedTo.frame, angle));
      const checked = checkedTransform(source, { turns: turnedTo.turns, angle, frame });
      if ("reason" in checked) throw new WorkspaceError("invalid_input", checked.reason);
      return kept(documents, file, checked.transform, input.base);
    },
  };
  const reset: Capability<{ id: string; base?: number }, State> = {
    definition: {
      ...shared, id: "media.image.reset", kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] },
      acts: [{ act: "edit", resource: "drive.file", target: "id" }],
      description: "Returns an image file to its source as it arrived: no turns, no angle, and the whole picture in the frame. The source was never changed, so nothing is lost by editing and nothing by resetting; the file's earlier versions stay in Drive. Answers with the new state. Needs edit access to the file.",
      input: { type: "object", required: ["id"], additionalProperties: false, properties: { id: idInput, base: baseInput } },
      output: stateSchema,
    },
    run: async ({ id, base }, context) => {
      const file = await opened(documents, context, id, true);
      return kept(documents, file, identity(file.document.source), base);
    },
  };
  return [get, transform, reset];
}

export const media: ServerModule = {
  manifest: { id: "media", version: "0.1.0", platform: PLATFORM_API, requires: [DOCUMENTS] },
  start(_context, services) {
    return { capabilities: capabilities(services.get(DOCUMENTS)) };
  },
};
