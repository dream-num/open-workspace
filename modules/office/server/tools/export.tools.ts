import { randomUUID } from "node:crypto";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { fileEntrySchema, type WorkspaceFile } from "@open-workspace/core/files";
import type { Capability } from "@open-workspace/server-core/capabilities";
import { callerOf, type Documents } from "@open-workspace/server-core/documents";
import type { Collaboration } from "../collaboration.ts";
import { capability, command, id, present } from "./define.ts";
import { exportable, exportContent, formatOf, formats, mediaTypes } from "./export.ts";

/*
 * The export tool (T1): a document of the editors as an Office file kept in Drive, beside the document, as Google
 * Drive keeps a file a person converted. The caller needs the right to take a copy out, which a document's settings
 * may withhold (W5c), and the new file is theirs.
 */

export interface ExportOptions {
  documents: Documents;
  collaboration: Collaboration | undefined;
  fileOf(context: ExecutionContext, given: string, ...kinds: string[]): Promise<WorkspaceFile>;
  /** Told of each file exported, in the context of the call. */
  exported?(context: ExecutionContext, source: WorkspaceFile, made: WorkspaceFile, format: string): Promise<void>;
}

export function exportTools(options: ExportOptions): Capability[] {
  const { documents, collaboration, fileOf } = options;
  const exportCapability = capability<{ id: string; format?: string; name?: string; folder?: string | null; part?: string }>({
    ...command, id: "office.document.export", idempotent: false,
    description: `Exports a document of the editors to an Office file and keeps it in Drive: a spreadsheet or a smart table as xlsx, csv or tsv, a document or smart doc as docx, a presentation or a whiteboard as pptx. The file goes beside the document, or into folder, named after the document unless name says otherwise. A CSV holds one sheet or table: part names it, the first one unless given. Needs the right to take a copy out of the document. Answers with the new file's entry, which drive.file.read and the file routes download.`,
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
    const { snapshot } = await (collaboration ?? documents).read(caller, file.id);
    const bytes = await exportContent(file.kind, snapshot, format, present(part));
    // Beside the document when the caller may add there, as a copy goes; at the top of their files otherwise.
    const parentId = folder !== undefined ? folder : file.parentId && await documents.allowed(caller, file.parentId, "create_child") ? file.parentId : null;
    const title = present(name)?.trim() ?? file.name;
    const fileName = title.toLowerCase().endsWith(`.${format}`) ? title : `${title}.${format}`;
    const made = await documents.upload(caller, { id: randomUUID(), name: fileName, parentId, mediaType: mediaTypes[format] }, bytes);
    await options.exported?.(context, file, made, format);
    return made;
  });
  // Converting needs the exchange module, which sets the converter's license up when it starts.
  return [{ ...exportCapability, availability: (context) => collaboration ? exportCapability.availability!(context)
    : { state: "not_configured", reason: "Exporting needs the exchange module, which converts files. Load it with the others in WORKSPACE_MODULES." } }];
}
