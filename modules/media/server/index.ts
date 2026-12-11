import { routes } from "@open-workspace/core/api";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { filePartOperations } from "@open-workspace/core/file-parts";
import { CatalogError, contentRevision } from "@open-workspace/core/files";
import {
  ANGLE_LIMIT, checkedTransform, identity, IMAGE_KIND, imageDocument, isInline, largest, outputSize, shrunk, turned, turnedSize, upgraded,
  type ImageContent, type ImageFrame, type ImageTransform,
} from "@open-workspace/media-contracts/image";
import type { Capability } from "@open-workspace/server-core/capabilities";
import { callerOf, DOCUMENTS, PARTS_IN_USE, type Caller, type Documents } from "@open-workspace/server-core/documents";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";

/*
 * An image editor and a video editor, as ordinary apps that make files. Of the two the image editor is built
 * (decision 0092), and this is its side for programs: an image file's state, and its frame set or reset, by the same
 * rules the page checks a drag by (../contracts/image.ts). Nothing here reads or writes pixels: an image file keeps
 * its source as it arrived and a frame over it, so setting the frame is a save of the file, which Drive tells as
 * `files.file.saved`. Drawing the result on the server waits for the step that chooses a decoder (../PLAN.md, P1.3).
 *
 * The source's bytes are a part of the file in content version 2 and inside the content in version 1 (OD2, decision
 * 0093). Both are read here, by the size the content states: the bytes are never decoded. A change to a version 1 file
 * puts its source as a part first and saves version 2, as a person's first save in the page does.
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
      type: "object", required: ["type", "width", "height"],
      description: `The picture as it arrived, upright. Its bytes are not sent: they are a part of the file, named by part and read at url or with ${filePartOperations.get}. A file whose picture is still kept inside its content has neither until its next change.`,
      properties: {
        type: { type: "string", description: "Its media type, such as image/png." },
        width: { type: "integer", description: "Pixels across." }, height: { type: "integer", description: "Pixels down." },
        part: { type: "string", description: `The name of the part of the file that holds the picture's bytes, the SHA-256 of the bytes: give it as name to ${filePartOperations.get} with the file's id.` },
        url: { type: "string", description: "The address of the picture's bytes on the workspace server: GET it whole or with Range. Whoever may read the file reads it, except in a shared drive, where reading a file's parts also needs the right to take a copy (download), as drive.file.read does; without it the address answers 403 though this state names it." },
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
  source: { type: string; width: number; height: number; part?: string; url?: string };
  transform: ImageTransform; output: { width: number; height: number };
}
/** What a program is told of an image file: where its picture is, never the picture itself. */
const stateOf = (id: string, name: string, document: ImageContent, revision: number): State => {
  const { type, width, height } = document.source;
  return {
    id, name, revision,
    source: isInline(document) ? { type, width, height } : { type, width, height, part: document.source.part, url: routes.filePart(id, document.source.part) },
    transform: document.transform, output: outputSize(document.transform),
  };
};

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

/** Where the module says why an image file stayed at version 1: the server's log. */
interface Log { info(details: object, message: string): void; warn(details: object, message: string): void }

/**
 * A version 1 content as version 2, its source put as a part of the file first, for a change that saves the file
 * anyway. Whatever refuses the part (the largest part a file takes, the quota, a lock, the file's protection) leaves
 * the content at version 1, which every reader still reads; a refusal that holds for the save too is told by the save.
 * The log says why, for whoever looks into a file that stays version 1: a refusal as information, anything else, such
 * as the storage failing, as a warning.
 */
async function onParts(documents: Documents, caller: Caller, id: string, document: ImageContent, log: Log): Promise<ImageContent> {
  if (!isInline(document) || !documents.putPart) return document;
  try {
    const bytes = Buffer.from(document.source.data, "base64");
    const part = await documents.putPart(caller, id, { bytes: new Uint8Array(bytes), mediaType: document.source.type, size: bytes.length });
    return upgraded(document, part.name);
  } catch (error) {
    if (error instanceof WorkspaceError || error instanceof CatalogError) log.info({ file: id, reason: error.message }, "The image file keeps its picture inside its content: the part was refused.");
    else log.warn({ err: error, file: id }, "The image file keeps its picture inside its content: the part could not be put.");
    return document;
  }
}

/** Keeps a transform as the file's content, over the revision it was made from. */
async function kept(documents: Documents, log: Log, file: Awaited<ReturnType<typeof opened>>, transform: ImageTransform, base: number | undefined) {
  const { caller, entry, document, revision } = file;
  const next: ImageContent = { ...await onParts(documents, caller, entry.id, document, log), transform };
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

function capabilities(documents: Documents, log: Log): Capability<any, State>[] {
  const get: Capability<{ id: string }, State> = {
    definition: {
      ...shared, id: "media.image.get", kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] },
      acts: [{ act: "read", resource: "drive.file", target: "id" }],
      description: `Reads an image file's state: the source picture's type and upright size, how the result is drawn from it (quarter turns, angle and frame) and the result's size in pixels. Answers with the revision to give media.image.transform as base. Needs read access to the file. It does not send the picture's bytes: they are a part of the file, whose name (source.part) ${filePartOperations.get} reads and whose address (source.url) answers over HTTP.`,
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
      description: "Sets how an image file's result is drawn from its source, without changing the source: quarter turns counterclockwise, an angle clockwise, and the frame that is shown. Give at least one of turns, angle, frame and ratio; what is left out stays, turned with the picture and made smaller around its centre where it would leave the picture. A ratio in place of a frame takes the largest frame of that proportion around the picture's centre. Answers with the new state; refuses a frame that reaches beyond the picture. A file whose picture is still kept inside its content has it put into a part of the file by the change. Needs edit access; read the state with media.image.get first.",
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
      return kept(documents, log, file, checked.transform, input.base);
    },
  };
  const reset: Capability<{ id: string; base?: number }, State> = {
    definition: {
      ...shared, id: "media.image.reset", kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] },
      acts: [{ act: "edit", resource: "drive.file", target: "id" }],
      description: "Returns an image file to its source as it arrived: no turns, no angle, and the whole picture in the frame. The source was never changed, so nothing is lost by editing and nothing by resetting; the file's earlier versions stay in Drive. Answers with the new state. A file whose picture is still kept inside its content has it put into a part of the file by the change. Needs edit access to the file.",
      input: { type: "object", required: ["id"], additionalProperties: false, properties: { id: idInput, base: baseInput } },
      output: stateSchema,
    },
    run: async ({ id, base }, context) => {
      const file = await opened(documents, context, id, true);
      return kept(documents, log, file, identity(file.document.source), base);
    },
  };
  return [get, transform, reset];
}

export const media: ServerModule = {
  manifest: { id: "media", version: "0.1.0", platform: PLATFORM_API, requires: [DOCUMENTS], optional: [PARTS_IN_USE] },
  start(context, services) {
    const documents = services.get(DOCUMENTS);
    // Which parts an image file uses, asked when someone frees its space (OD2): its source, which its content names. The
    // content is Drive's alone, so Drive reads it and every draft of it through the second function; a content this
    // module cannot read, as that of a file no browser has opened yet, says nothing, and then nothing is freed.
    services.find(PARTS_IN_USE)?.register([IMAGE_KIND], async (workspace, id) => {
      const entry = await documents.entry(workspace, id);
      return entry && { names: [], revision: contentRevision(entry), drafts: [] };
    }, async (_kind, content) => {
      const document = imageDocument(content);
      return document && (isInline(document) ? [] : [document.source.part]);
    });
    return { capabilities: capabilities(documents, context.app.log) };
  },
};
