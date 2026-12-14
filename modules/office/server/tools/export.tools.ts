import { createHash, randomUUID } from "node:crypto";
import type { Events } from "@open-workspace/server-core/events";
import { officeEvents } from "./events.ts";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { fileEntrySchema, UNIVER_RELEASE, type WorkspaceFile } from "@open-workspace/core/files";
import type { Capability } from "@open-workspace/server-core/capabilities";
import { callerOf, type Documents } from "@open-workspace/server-core/documents";
import { printableUnits } from "@open-workspace/core/api";
import type { CoverClient } from "../covers/client.ts";
import type { DocumentExporter } from "../conversions.ts";
import type { Collaboration } from "../collaboration.ts";
import { productDefaults } from "@open-workspace/core/localization";
import type { Tasks } from "@open-workspace/server-core/tasks";
import type { OfficeRepository } from "../locale/repository.ts";
import type { DocumentLocales } from "../locale/settings.ts";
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
  printPdf: CoverClient["printPdf"];
  convert: DocumentExporter | undefined;
  fileOf(context: ExecutionContext, given: string, ...kinds: string[]): Promise<WorkspaceFile>;
  events?: Events;
  /** Where the context of each export is kept (G6), with the document's own locale it reads. */
  repository?: OfficeRepository;
  locales?: DocumentLocales;
  tasks?: Tasks;
}

export function exportTools(options: ExportOptions): Capability[] {
  const { documents, collaboration, convert, fileOf } = options;

  /** The language, region and zone of whoever asked, the document's own locale, the converter and when it was asked. */
  async function exportContext(context: ExecutionContext, file: WorkspaceFile, format: string, revision: number, key: string | undefined) {
    const settings = await options.locales!.values(callerOf(context), file);
    const asked = context.taskId ? (await options.tasks?.get(context.taskId))?.createdAt : undefined;
    const localization = context.localization ?? productDefaults;
    return {
      workspace: context.workspace, id: key ?? randomUUID(), task: context.taskId ?? null, source: file.id, kind: file.kind, format, revision, file: null,
      uiLocale: localization.uiLocale, formatLocale: localization.formatLocale, timeZone: localization.timeZone,
      contentLanguage: settings.contentLanguage, calculationLocale: settings.calculationLocale, calculationTimeZone: settings.calculationTimeZone,
      dateSystem: settings.dateSystem, template: null,
      converter: { name: format === "pdf" ? "@univer-cli/univer-render-runtime" : "@univerjs-pro/exchange-node", version: UNIVER_RELEASE },
      // The printer uses fonts installed on the renderer. The SDK does not report individual font versions.
      fonts: { provider: format === "pdf" ? "chromium" : "none", sets: [] },
      exportedBy: { id: context.actor.id, name: context.actor.name }, askedAt: new Date(asked ?? Date.now()).toISOString(),
    };
  }
  const exportCapability = capability<{ id: string; format?: string; name?: string; folder?: string | null; part?: string }>({
    ...command, execution: "task", id: "office.document.export", idempotent: false,
    acts: [{ act: "export", resource: "drive.file", target: "id", undo: "drive.file.trash" }],
    description: `Exports a document of the editors to a file in Drive: a spreadsheet or a smart table as xlsx, csv or tsv, a document or smart doc as docx, a presentation or a whiteboard as pptx. With the render service, all except smart tables can also print to pdf. The file goes beside the document, or into folder, named after the document unless name says otherwise. A CSV holds one sheet or table: part names it, the first one unless given. Needs the right to take a copy out of the document. Returns a task. Its output is the new Drive file.`,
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
    if (!await documents.allowed(caller, file.id, "export")) {
      // Protected parts the caller does not pass are told by name, with how to ask for them (PP1).
      await documents.protect?.(caller, file.id, "export");
      throw new WorkspaceError("forbidden", `Exporting ${file.name} is not allowed to you by its settings.`);
    }
    if (format === "pdf" && !await documents.allowed(caller, file.id, "print")) {
      await documents.protect?.(caller, file.id, "download");
      throw new WorkspaceError("forbidden", `Printing ${file.name} is not allowed to you by its settings.`);
    }
    if (!collaboration || !convert) throw new WorkspaceError("not_configured", "The workspace needs the exchange module and its task queue to export a document.");
    const { type, revision } = await collaboration.open(caller, file.id);
    // The capability task can be leased again after a crash. A flow also names the step when its task runs several exports.
    const eventId = context.taskId && createHash("sha256").update(JSON.stringify([
      "office.document.exported", caller.workspace, caller.user, context.taskId, context.idempotencyKey,
    ])).digest("hex");
    const kept = eventId ? await options.events?.get(eventId) : undefined;
    // What the export is made with is fixed the first time its task runs and read back when it runs again (GLB-041).
    const record = options.repository && options.locales ? await options.repository.fixExport(await exportContext(context, file, format, revision, eventId)) : undefined;
    if (record && record.revision !== revision && !kept) {
      throw new WorkspaceError("conflict", `${file.name} changed since this export first ran at revision ${record.revision}. Ask for a new export to get the newest content.`, { retryable: false });
    }
    let bytes: Uint8Array;
    if (format === "pdf") {
      const unit = printableUnits.find(kind => kind === (file.kind === "smartdoc" ? "doc" : file.kind));
      if (!unit) throw new WorkspaceError("invalid_input", "This file cannot be printed to PDF.");
      const content = await collaboration.read(caller, file.id);
      if (content.revision !== revision) throw new WorkspaceError("conflict", "The document changed before printing. Request a new export.");
      bytes = await options.printPdf(unit, content.snapshot);
      if (context.taskId && (await options.tasks?.get(context.taskId))?.cancelRequested) {
        throw new WorkspaceError("conflict", "The export was cancelled.");
      }
    } else {
      const exportOptions = format === "csv" || format === "tsv"
        ? csvOptions(file.kind, (await collaboration.read(caller, file.id)).snapshot as Record<string, unknown>, present(part)) : undefined;
      bytes = await convert({ type, unitID: file.id, format, options: exportOptions }, context);
    }
    // Beside the document when the caller may add there, as a copy goes; at the top of their files otherwise.
    const parentId = folder !== undefined ? folder : file.parentId && await documents.allowed(caller, file.parentId, "create_child") ? file.parentId : null;
    const title = present(name)?.trim() ?? file.name;
    const fileName = title.toLowerCase().endsWith(`.${format}`) ? title : `${title}.${format}`;
    const made = await documents.upload(caller, file.id, { name: fileName, parentId, mediaType: mediaTypes[format] }, bytes, {
      async previous() {
        const kept = eventId ? await options.events?.get(eventId) : undefined;
        return (kept?.data as { file?: string } | undefined)?.file;
      },
      async created(made) {
        await options.events?.publish(context, officeEvents.exported.type, { id: file.id, kind: file.kind, format, file: made.id },
          { subject: file.id, id: eventId });
      },
    });
    if (record) await options.repository!.exported(caller.workspace, record.id, made.id);
    return made;
  });
  // Converting needs the exchange module, which sets the converter's license up when it starts.
  return [{ ...exportCapability, availability: (context) => collaboration && convert ? exportCapability.availability!(context)
    : { state: "not_configured", reason: "Exporting needs the exchange module, which converts files. Load it with the others in WORKSPACE_MODULES." } }];
}
