import { createHash, randomUUID } from "node:crypto";
import { WorkspaceError } from "@open-workspace/core/errors";
import { fileEntrySchema, type WorkspaceFile } from "@open-workspace/core/files";
import { IMAGE_KIND, identity, partDocument, type ImageSize, type SourceType } from "@open-workspace/media-contracts/image";
import { sniffed } from "@open-workspace/media-contracts/pictures";
import { originKept } from "@open-workspace/media-contracts/provenance";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { AiDisclosurePort } from "@open-workspace/server-core/ai-disclosure";
import type { Capability } from "@open-workspace/server-core/capabilities";
import { callerOf, type Documents } from "@open-workspace/server-core/documents";
import type { Events } from "@open-workspace/server-core/events";
import type { Tasks } from "@open-workspace/server-core/tasks";
import { mediaEvents } from "./events.ts";
import { headerOf, retriedId, stateOf, type ImageFiles, type State } from "./files.ts";
import { MAX_SENT_BYTES, pictureRefused, RENDERER_MISSING, type PictureRenderer } from "./renderer.ts";
import { idInput, shared, stateSchema } from "./schemas.ts";

/*
 * An image file made from a picture, and its result written out as one, for programs (P1.3). Both are tasks: they read
 * a whole picture, and what has to decode it waits for the optional renderer (decisions 0016 and 0100).
 */

export interface PicturesOptions {
  files: ImageFiles;
  documents: Documents;
  renderer: PictureRenderer;
  tasks: Tasks | undefined;
  events: Events | undefined;
  disclosure(): AiDisclosurePort | undefined;
}

/** What an export can be written as: the same two the page downloads. */
const FORMATS = { png: "image/png", jpg: "image/jpeg" } as const;
type Format = keyof typeof FORMATS;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const named = (name: string | undefined) => name?.trim() || undefined;

export async function renderImageResult(files: ImageFiles, documents: Documents, renderer: PictureRenderer, context: ExecutionContext, id: string, format: Format, signal?: AbortSignal) {
  const file = await files.opened(context, id, false);
  await documents.protect?.(file.caller, id, "export");
  if (!await documents.allowed(file.caller, id, "export")) throw new WorkspaceError("forbidden", "The image cannot be exported.");
  const source = await files.sourceBytes(file);
  const { bytes } = await renderer.draw(source, {
    type: FORMATS[format], source: { width: file.source.width, height: file.source.height }, transform: file.transform,
  }, signal);
  return { file, bytes: originKept(source, bytes, FORMATS[format]) };
}

export function pictureCapabilities({ files, documents, renderer, tasks, events, disclosure }: PicturesOptions): Capability[] {
  /** Beside a file when the caller may add there, as a copy goes; at the top of their files otherwise. */
  const beside = async (context: ExecutionContext, file: WorkspaceFile) =>
    file.parentId && await documents.allowed(callerOf(context), file.parentId, "create_child") ? file.parentId : null;
  /**
   * What a file said of its origin holds for what is made of it (BP65). A task that was cut off before this does it
   * when it runs again, and one that did it once does not do it twice.
   */
  async function passOn(workspace: string, from: string, to: string) {
    try {
      const port = disclosure();
      if (port && !(await port.summariesFor(workspace, "drive.file", [to])).has(to)) await port.copyDisclosure(workspace, "drive.file", from, to);
    } catch { /* The new file stands without it. */ }
  }

  /** The bytes a picture arrives as: an upload's, for someone who may take a copy of it, or what the call carries. */
  async function arrived(context: ExecutionContext, { file: id, data }: { file?: string; data?: string }) {
    if ((id === undefined) === (data === undefined)) throw new WorkspaceError("invalid_input", "Give file, the id of an uploaded picture, or data, the picture's bytes, and not both.");
    if (data !== undefined) {
      const text = data.replace(/\s+/g, "");
      if (!BASE64.test(text) || text.length % 4 === 1) throw new WorkspaceError("invalid_input", "data is the picture's bytes in base64.");
      return { bytes: Buffer.from(text, "base64") };
    }
    const caller = callerOf(context), upload = await documents.find(caller, id!);
    if (!upload) throw new WorkspaceError("not_found", "There is no such file, or it is not shared with you.");
    if (upload.kind === IMAGE_KIND) throw new WorkspaceError("invalid_input", `${upload.name} is an image file already. drive.file.copy makes another one of it.`);
    if (upload.kind !== "upload") throw new WorkspaceError("invalid_input", `${upload.name} is not an uploaded picture.`);
    await documents.protect?.(caller, id!, "export");
    const stored = await documents.bytes?.(caller, id!);
    if (!stored) throw new WorkspaceError("forbidden", `Taking a copy of ${upload.name} is not allowed to you by its settings.`);
    if ((stored.size ?? 0) > MAX_SENT_BYTES) throw pictureRefused("large");
    return { bytes: await files.read(stored.key), upload };
  }

  /** A picture as an image file keeps it: as it arrived when every browser decodes it, drawn to a PNG once otherwise. */
  async function keepable(bytes: Buffer, signal?: AbortSignal): Promise<{ bytes: Buffer; source: ImageSize & { type: SourceType }; drawn: boolean }> {
    const header = headerOf(bytes);
    if (typeof header !== "string") return { bytes, source: header, drawn: false };
    const type = sniffed(bytes);
    if (type === "image/svg+xml") throw new WorkspaceError("invalid_input", "A vector picture becomes an image file in the browser, which draws it: a person does it with Edit in Drive. Send a PNG or a JPEG of it here.", { detail: { picture: "type" } });
    if (type !== "image/tiff" && type !== "image/heic") throw pictureRefused(header);
    if (!renderer.configured) throw type === "image/heic" ? pictureRefused("heic", "not_configured") : new WorkspaceError("not_configured", `A TIFF becomes a PNG as its image file is made. ${RENDERER_MISSING}`);
    const { bytes: png, source } = await renderer.draw(bytes, { type: "image/png" }, signal);
    return { bytes: png, source: { type: "image/png", ...source }, drawn: true };
  }

  const create: Capability<{ file?: string; data?: string; name?: string; folder?: string | null }, State> = {
    definition: {
      ...shared, execution: "task", id: "media.image.create", kind: "command", effect: "write", idempotent: false, requires: { scopes: ["write"] },
      acts: [{ act: "create", resource: "drive.file", undo: "drive.file.trash" }, { act: "copy", resource: "drive.file", target: "file", when: "file" }],
      description: "Makes an image file, which the image editor and media.image.transform work on, from a picture: an uploaded one in Drive (file) or one the call carries (data). The picture stays as it arrived, and so does the upload. Takes PNG, JPEG, WebP, BMP and AVIF, TIFF of one page where the workspace has the picture renderer, and HEIC where its administrator added a reader to it; those two are kept as a PNG. Refuses a moving picture and one that cannot be read, and then leaves no file behind. Needs the right to take a copy of the upload. Returns a task. Its output is the new image file's state, as media.image.get reads it.",
      input: {
        type: "object", additionalProperties: false,
        properties: {
          file: { type: "string", minLength: 1, description: "The id of an uploaded picture in Drive. Not together with data." },
          data: { type: "string", minLength: 1, description: "The picture's bytes in base64. For a large picture, upload it first and give file." },
          name: { type: "string", description: "The image file's name. Left out, the upload's name without its extension, or Untitled image." },
          folder: { type: ["string", "null"], description: "The id of the folder to keep it in; null for the top of My files. Left out, the upload's folder, or the top of My files." },
        },
      },
      output: stateSchema,
    },
    async run({ file, data, name, folder }, context, signal) {
      const caller = callerOf(context), { workspace } = caller;
      const attempts = async () => context.taskId ? (await tasks?.get(context.taskId))?.attempts : undefined, attempt = await attempts();
      // A task that runs again finds what it made the first time, and goes on from there.
      let id = randomUUID() as string;
      for (let round = 0; context.taskId; round++) {
        id = retriedId("media.image.create", workspace, caller.user, context.taskId, context.idempotencyKey, String(round));
        if (!(await documents.entry(workspace, id))?.inTrash) break;
      }
      const begun = await documents.entry(workspace, id);
      if (begun?.savedAt) {
        if (file) await passOn(workspace, file, id);
        return stateOf(await files.opened(context, id, false));
      }
      // Everything that may refuse the picture comes before the file is made.
      const { bytes, upload } = await arrived(context, { file, data });
      const picture = await keepable(bytes, signal);
      let preview = "";
      if (renderer.configured) {
        try {
          preview = await files.thumbnail(picture.bytes, undefined, undefined, signal);
        } catch (error) {
          // The renderer could not read what the header promised: no editor could open the file. While the renderer is
          // busy or away, the file is made without its small picture, which is asked for once it is there.
          if (!(error instanceof WorkspaceError) || error.code === "invalid_input") throw error;
        }
      }
      if (!begun) {
        const parentId = folder !== undefined ? folder : upload ? await beside(context, upload) : null;
        await documents.checkPart?.(caller, parentId, picture.bytes.length);
        await documents.create(caller, {
          id, kind: IMAGE_KIND, name: named(name) ?? (upload ? upload.name.replace(/\.[^.]+$/, "") || upload.name : "Untitled image"), parentId,
        }, undefined, undefined, upload && { source: upload.id, previous: async () => undefined });
      }
      try {
        if (!documents.putPart) throw new WorkspaceError("not_configured", "The workspace cannot keep the picture as a part of the file.");
        const part = await documents.putPart(caller, id, {
          bytes: new Uint8Array(picture.bytes), mediaType: picture.source.type, size: picture.bytes.length, ...(upload && !picture.drawn ? { fileName: upload.name } : {}),
        });
        const { revision } = await documents.read(caller, id);
        const content = partDocument(picture.source.type, picture.source, part.name);
        await documents.save(caller, id, { snapshot: { ...content, transform: identity(picture.source) }, preview }, revision, async () => {
          await events?.publish(context, mediaEvents.created.type, { id, ...(upload ? { source: upload.id } : {}) }, { subject: id });
        });
      } catch (error) {
        // An image file without its picture opens in no editor. Trash is as far as a program takes a file away. A task
        // that went to another attempt meanwhile leaves the file to that one, which fills it or has filled it.
        const lost = (signal?.reason as Error | undefined)?.message === "lost" || await attempts() !== attempt;
        if (!lost && !(await documents.entry(workspace, id))?.savedAt) await documents.trash?.(caller, id).catch(() => undefined);
        throw error;
      }
      if (upload) await passOn(workspace, upload.id, id);
      const made = await files.opened(context, id, false);
      if (!preview) await files.redraw(workspace, id, made.revision);
      return stateOf(made);
    },
  };

  const exported: Capability<{ id: string; format?: Format; name?: string; folder?: string | null }, WorkspaceFile> = {
    definition: {
      ...shared, execution: "task", id: "media.image.export", kind: "command", effect: "write", idempotent: false, requires: { scopes: ["write"] },
      acts: [{ act: "export", resource: "drive.file", target: "id", undo: "drive.file.trash" }],
      description: "Writes an image file's result, its picture turned and cut to its frame, as a PNG or a JPEG and keeps it in Drive: what Download gives a person in the image editor. The file goes beside the image file, or into folder, named after it unless name says otherwise. A JPEG has no transparency and is drawn on white. The image file does not change. Needs the right to take a copy out of it, and the optional picture renderer. Returns a task. Its output is the new Drive file.",
      input: {
        type: "object", required: ["id"], additionalProperties: false,
        properties: {
          id: idInput,
          format: { type: "string", enum: Object.keys(FORMATS), description: "Left out: png, which keeps transparency." },
          name: { type: "string", description: "The new file's name. Left out, the image file's name with the format's extension." },
          folder: { type: ["string", "null"], description: "The id of the folder to keep it in; null for the top of My files. Left out, the image file's folder." },
        },
      },
      output: fileEntrySchema,
    },
    availability: () => renderer.configured ? { state: "ready" } : { state: "not_configured", reason: RENDERER_MISSING },
    async run({ id, format = "png", name, folder }, context, signal) {
      const { file: { caller, entry }, bytes } = await renderImageResult(files, documents, renderer, context, id, format, signal);
      // The task can be leased again after a crash, and a flow names the step when its task runs several exports.
      const eventId = context.taskId && createHash("sha256").update(JSON.stringify([
        mediaEvents.exported.type, caller.workspace, caller.user, context.taskId, context.idempotencyKey,
      ])).digest("hex");
      const title = named(name) ?? entry.name, endings = format === "jpg" ? [".jpg", ".jpeg"] : [".png"];
      const made = await documents.upload(caller, id, {
        name: endings.some((ending) => title.toLowerCase().endsWith(ending)) ? title : `${title}.${format}`,
        parentId: folder !== undefined ? folder : await beside(context, entry), mediaType: FORMATS[format],
      }, bytes, {
        previous: async () => ((eventId ? await events?.get(eventId) : undefined)?.data as { file?: string } | undefined)?.file,
        created: async (kept) => { await events?.publish(context, mediaEvents.exported.type, { id, format, file: kept.id }, { subject: id, ...(eventId ? { id: eventId } : {}) }); },
      });
      await passOn(caller.workspace, id, made.id);
      return made;
    },
  };
  return [create, exported] as Capability[];
}
