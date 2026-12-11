import { filePartOperations } from "@open-workspace/core/file-parts";
import { CatalogError, contentRevision } from "@open-workspace/core/files";
import { WorkspaceError } from "@open-workspace/core/errors";
import {
  ANGLE_LIMIT, checkedTransform, identity, IMAGE_KIND, imageDocument, isInline, largest, shrunk, turned, turnedSize, type ImageFrame,
} from "@open-workspace/media-contracts/image";
import { AI_DISCLOSURE_PORT } from "@open-workspace/server-core/ai-disclosure";
import type { Capability } from "@open-workspace/server-core/capabilities";
import { DOCUMENTS, PARTS_IN_USE } from "@open-workspace/server-core/documents";
import { EVENTS } from "@open-workspace/server-core/events";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { BLOB_STORAGE } from "@open-workspace/server-core/storage";
import { TASKS } from "@open-workspace/server-core/tasks";
import { mediaEvents } from "./events.ts";
import { imageFiles, stateOf, type ImageFiles, type State } from "./files.ts";
import { pictureCapabilities } from "./pictures.ts";
import { pictureRenderer } from "./renderer.ts";
import { frameSchema, idInput, shared, stateSchema } from "./schemas.ts";

/*
 * An image editor and a video editor, as ordinary apps that make files. Of the two the image editor is built
 * (decision 0092), and this is its side for programs: an image file's state, its frame set or reset by the same rules
 * the page checks a drag by (../contracts/image.ts), and, in ./pictures.ts, an image file made from a picture and its
 * result written out. Setting a frame reads and writes no pixels: an image file keeps its source as it arrived and a
 * frame over it, so it is a save of the file, which Drive tells as `files.file.saved`.
 *
 * The source's bytes are a part of the file in content version 2 and inside the content in version 1 (OD2, decision
 * 0093). Both are read here, by the size the content states. A change to a version 1 file puts its source as a part
 * first and saves version 2, as a person's first save in the page does, and so does one to a file that still holds the
 * upload it was made from. What has to decode a picture asks the optional renderer (./renderer.ts, decision 0100).
 */

const baseInput = { type: "integer", minimum: 0, description: "The revision you read with media.image.get. When the file was saved since, nothing changes and the call fails with conflict. Without it the change is made over the file as it is." } as const;

function capabilities(files: ImageFiles): Capability<any, State>[] {
  const get: Capability<{ id: string }, State> = {
    definition: {
      ...shared, execution: "inline", id: "media.image.get", kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] },
      acts: [{ act: "read", resource: "drive.file", target: "id" }],
      description: `Reads an image file's state: the source picture's type and upright size, how the result is drawn from it (quarter turns, angle and frame) and the result's size in pixels. Answers with the revision to give media.image.transform as base. Needs read access to the file. It does not send the picture's bytes: they are a part of the file, whose name (source.part) ${filePartOperations.get} reads and whose address (source.url) answers over HTTP.`,
      input: { type: "object", required: ["id"], additionalProperties: false, properties: { id: idInput } },
      output: stateSchema,
    },
    run: async ({ id }, context) => stateOf(await files.opened(context, id, false)),
  };
  const transform: Capability<{ id: string; turns?: 0 | 1 | 2 | 3; angle?: number; frame?: ImageFrame; ratio?: number; base?: number }, State> = {
    definition: {
      ...shared, execution: "inline", id: "media.image.transform", kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] },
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
      const file = await files.opened(context, input.id, true), { source } = file;
      // Quarter turns are taken one at a time, as the editor takes them, so the frame turns with the picture.
      let turnedTo = file.transform;
      for (let more = ((input.turns ?? turnedTo.turns) - turnedTo.turns + 4) % 4; more > 0; more--) turnedTo = turned(source, turnedTo);
      const angle = input.angle ?? turnedTo.angle, picture = turnedSize(source, turnedTo.turns);
      const frame = input.frame ?? (input.ratio !== undefined ? largest(picture, angle, input.ratio) : shrunk(picture, turnedTo.frame, angle));
      const checked = checkedTransform(source, { turns: turnedTo.turns, angle, frame });
      if ("reason" in checked) throw new WorkspaceError("invalid_input", checked.reason);
      return files.kept(file, checked.transform, input.base);
    },
  };
  const reset: Capability<{ id: string; base?: number }, State> = {
    definition: {
      ...shared, execution: "inline", id: "media.image.reset", kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] },
      acts: [{ act: "edit", resource: "drive.file", target: "id" }],
      description: "Returns an image file to its source as it arrived: no turns, no angle, and the whole picture in the frame. The source was never changed, so nothing is lost by editing and nothing by resetting; the file's earlier versions stay in Drive. Answers with the new state. A file whose picture is still kept inside its content has it put into a part of the file by the change. Needs edit access to the file.",
      input: { type: "object", required: ["id"], additionalProperties: false, properties: { id: idInput, base: baseInput } },
      output: stateSchema,
    },
    run: async ({ id, base }, context) => {
      const file = await files.opened(context, id, true);
      return files.kept(file, identity(file.source), base);
    },
  };
  return [get, transform, reset];
}

export const media: ServerModule = {
  manifest: { id: "media", version: "0.1.0", platform: PLATFORM_API, requires: [DOCUMENTS], optional: [PARTS_IN_USE, TASKS, EVENTS, BLOB_STORAGE, { ...AI_DISCLOSURE_PORT, lookup: "on-use" }], events: Object.values(mediaEvents) },
  start(context, services) {
    const documents = services.get(DOCUMENTS), renderer = pictureRenderer(context.config.coversUrl);
    const files = imageFiles({ documents, blobs: services.find(BLOB_STORAGE)?.area("blobs"), tasks: services.find(TASKS), renderer, log: context.app.log });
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
    return { capabilities: [
      ...capabilities(files),
      ...pictureCapabilities({ files, documents, renderer, tasks: services.find(TASKS), events: services.find(EVENTS), disclosure: () => services.find(AI_DISCLOSURE_PORT) }),
    ] };
  },
};
