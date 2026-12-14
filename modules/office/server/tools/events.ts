import { OFFICE_COMMENT_REACTION_CHANGED } from "@open-workspace/core/office-mention";
import type { EventDefinition } from "@open-workspace/core/event";

/*
 * What the document tools tell the rest of the workspace (AGF-003). An event names the file and the tool, not what is
 * in the file: whoever needs the content reads it with their own permission. Drive tells of the same change as
 * files.file.saved once its copy of the content is written; these say which program's tool made it, at once.
 */
const documentEvent = (type: string, description: string, properties: Record<string, unknown>): EventDefinition => ({
  type, version: 1, description, resource: "drive.file", data: { type: "object", required: Object.keys(properties), properties },
});

const string = { type: "string" };
const integer = { type: "integer", minimum: 0 };
const commit = { id: string, revision: integer };
const range = { startRow: integer, endRow: integer, startColumn: integer, endColumn: integer };
const sheetCommit = {
  ...commit, sheetId: string,
  ranges: { type: "array", items: { type: "object", required: Object.keys(range), properties: range } },
  namedRangeIds: { type: "array", items: string },
};

export const officeEvents = {
  committed: { ...documentEvent("office.document.committed", "A collaborative main document accepted this committed revision.", commit), flowSubjectRead: true as const },
  reactionChanged: { ...documentEvent(OFFICE_COMMENT_REACTION_CHANGED, "A comment reaction changed. Read the thread for the caller's current reactions.", { id: string, threadId: string, commentId: string }), flowSubjectRead: true as const },
  commentsChanged: { ...documentEvent("office.document.comments.changed", "An anchored thread in a main document changed.", { id: string, revision: string }), flowSubjectRead: true as const },
  rangeEdited: documentEvent("office.sheet.range.edited",
    "A main sheet revision wrote literal cell content. Ranges use zero-based inclusive coordinates in the committed sheet. Named ranges are identified at that revision.", sheetCommit),
  rangeChanged: documentEvent("office.sheet.range.changed",
    "Directly written cells have a different stored value than in the preceding main revision. Ranges contain only those cells, without their values.", sheetCommit),
  chartAdded: documentEvent("office.sheet.chart.added", "A main sheet revision added a chart.", { ...commit, sheetId: string, chartId: string }),
  pageAdded: documentEvent("office.slide.page.added", "A main presentation revision added a slide page.", { ...commit, pageId: string }),
  contentEdited: documentEvent("office.doc.content.edited", "A main document revision edited its body.", commit),
  draftUpdated: documentEvent("office.worktree.updated", "A private worktree received a draft revision. Its content stays in the worktree.", { ...commit, file: string }),
  changed: documentEvent("office.document.changed",
    "A program's tool changed what is in a document of the editors: a sheet's cells or shape, a document's text, a presentation's slides, a smart table's records or fields, a whiteboard's elements. `capability` names the tool, `revision` the content's new revision.",
    { id: { type: "string" }, kind: { type: "string" }, capability: { type: "string" }, revision: { type: "number" } }),
  exported: documentEvent("office.document.exported",
    "A document of the editors was exported to an Office file or PDF in Drive. `file` is the new file's id, `format` its format.",
    { id: { type: "string" }, kind: { type: "string" }, format: { type: "string" }, file: { type: "string" } }),
  spoken: documentEvent("office.doc.spoken",
    "A spoken audio version of a document was created and kept in Drive beside it. `file` is the audio file's id, `revision` the document revision it reads, `sections` how many sections were read, and `mediaType` its audio format.",
    { id: string, kind: string, file: string, revision: integer, sections: integer, mediaType: string }),
  sheetAiEvaluated: documentEvent("office.sheet.ai.evaluated",
    "One or more `=AI()` spreadsheet cell prompts were evaluated through `office.sheetAi` and written to the worksheet with recorded provenance.",
    { id: string, sheet: string, range: string, cells: integer, revision: integer, provenanceId: string }),
};
