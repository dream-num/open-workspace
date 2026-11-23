import { createHash } from "node:crypto";
import type { Events } from "@open-workspace/server-core/events";
import { officeEvents } from "./events.ts";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { fileEntrySchema, type WorkspaceFile } from "@open-workspace/core/files";
import type { Capability } from "@open-workspace/server-core/capabilities";
import { callerOf, type Documents } from "@open-workspace/server-core/documents";
import type { DocumentExporter } from "../conversions.ts";
import type { Collaboration } from "../collaboration.ts";
import { capability, command, id, present } from "./define.ts";
import { csvOptions, exportable, formatOf, formats, mediaTypes } from "./export.ts";

/*
 * The export tool (T1): a document of the editors as an Office file kept in Drive, beside the document, as Google
 * Drive keeps a file a person converted. The caller needs the right to take a copy out, which a document's settings
 * may withhold (W5c), and the new file is theirs.
 */

export interface ExportOptions {
  documents: Documents;
  collaboration: Collaboration | undefined;
  convert: DocumentExporter | undefined;
  fileOf(context: ExecutionContext, given: string, ...kinds: string[]): Promise<WorkspaceFile>;
  events?: Events;
}

export function exportTools(options: ExportOptions): Capability[] {
  const { documents, collaboration, convert, fileOf } = options;
  const exportCapability = capability<{ id: string; format?: string; name?: string; folder?: string | null; part?: string }>({
    ...command, execution: "task", id: "office.document.export", idempotent: false,
    description: `Exports a document of the editors to an Office file and keeps it in Drive: a spreadsheet or a smart table as xlsx, csv or tsv, a document or smart doc as docx, a presentation or a whiteboard as pptx. The file goes beside the document, or into folder, named after the document unless name says otherwise. A CSV holds one sheet or table: part names it, the first one unless given. Needs the right to take a copy out of the document. Returns a task. Its output is the new Drive file.`,
    input: {
      type: "object", required: ["id"],
      properties: {
        id,
        format: { type: "string", enum: [...formats], description: "Left out: xlsx for a spreadsheet or smart table, docx for a document, pptx for a presentation or whiteboard." },
        name: { type: "string", description: "The new file's name. Left out, the document's name with the format's extension." },
        folder: { type: ["string", "null"], description: "The id of the folder to keep it in; null for the top of My files. Left out, the document's folder." },
        part: { type: "string", description: "For csv and tsv: the sheet or table, by name. Left out, the first." },
      },
    },
    output: fileEntrySchema,
  }, async ({ id: given, format: asked, name, folder, part }, context) => {
    const caller = callerOf(context);
    const file = await fileOf(context, given, ...exportable);
    const format = formatOf(file.kind, file.name, asked);
    if (!await documents.allowed(caller, file.id, "export")) throw new WorkspaceError("forbidden", `Exporting ${file.name} is not allowed to you by its settings.`);
    if (!collaboration || !convert) throw new WorkspaceError("not_configured", "The workspace needs the exchange module and its task queue to export a document.");
    const { type } = await collaboration.open(caller, file.id);
    const namedPart = present(part);
    const exportOptions = format === "csv" || format === "tsv"
      ? csvOptions(file.kind, (await collaboration.read(caller, file.id)).snapshot as Record<string, unknown>, namedPart) : undefined;
    const bytes = await convert({ type, unitID: file.id, format, options: exportOptions }, context);
    // Beside the document when the caller may add there, as a copy goes; at the top of their files otherwise.
    const parentId = folder !== undefined ? folder : file.parentId && await documents.allowed(caller, file.parentId, "create_child") ? file.parentId : null;
    const title = present(name)?.trim() ?? file.name;
    const fileName = title.toLowerCase().endsWith(`.${format}`) ? title : `${title}.${format}`;
    // The capability task can be leased again after a crash. A flow also names the step when its task runs several exports.
    const eventId = context.taskId && createHash("sha256").update(JSON.stringify([
      "office.document.exported", caller.workspace, caller.user, context.taskId, context.idempotencyKey,
    ])).digest("hex");
    return documents.upload(caller, file.id, { name: fileName, parentId, mediaType: mediaTypes[format] }, bytes, {
      async previous() {
        const kept = eventId ? await options.events?.get(eventId) : undefined;
        return (kept?.data as { file?: string } | undefined)?.file;
      },
      async created(made) {
        await options.events?.publish(context, officeEvents.exported.type, { id: file.id, kind: file.kind, format, file: made.id },
          { subject: file.id, id: eventId });
      },
    });
  });
  // Converting needs the exchange module, which sets the converter's license up when it starts.
  return [{ ...exportCapability, availability: (context) => collaboration && convert ? exportCapability.availability!(context)
    : { state: "not_configured", reason: "Exporting needs the exchange module, which converts files. Load it with the others in WORKSPACE_MODULES." } }];
}
