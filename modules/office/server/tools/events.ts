import type { EventDefinition } from "@open-workspace/core/event";

/*
 * What the document tools tell the rest of the workspace (AGF-003). An event names the file and the tool, not what is
 * in the file: whoever needs the content reads it with their own permission. Drive tells of the same change as
 * files.file.saved once its copy of the content is written; these say which program's tool made it, at once.
 */
const documentEvent = (type: string, description: string, properties: Record<string, unknown>): EventDefinition => ({
  type, version: 1, description, resource: "drive.file", data: { type: "object", required: Object.keys(properties), properties },
});

export const officeEvents = {
  changed: documentEvent("office.document.changed",
    "A program's tool changed what is in a document of the editors: a sheet's cells or shape, a document's text, a presentation's slides, a smart table's records or fields, a whiteboard's elements. `capability` names the tool, `revision` the content's new revision.",
    { id: { type: "string" }, kind: { type: "string" }, capability: { type: "string" }, revision: { type: "number" } }),
  exported: documentEvent("office.document.exported",
    "A document of the editors was exported to an Office file kept in Drive. `file` is the new file's id, `format` its format.",
    { id: { type: "string" }, kind: { type: "string" }, format: { type: "string" }, file: { type: "string" } }),
};
