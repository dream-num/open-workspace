import type { FilePickerOptions } from "@open-workspace/core/file-sending";

/** A field's meaning belongs to the capability. In particular, task and approval ids never identify Drive files. */
const documents = ["doc", "smartdoc"];
const sources = [...documents, "slide"];
const office = [...sources, "sheet", "base", "board"];
export const driveTargets = {
  file: {},
  entry: { folders: true },
  folder: { folders: true, kinds: ["folder", "project"] },
  document: { kinds: documents },
  workbook: { kinds: ["sheet"] },
  data: { kinds: ["sheet", "base"] },
  presentation: { kinds: ["slide"] },
  source: { kinds: sources },
  office: { kinds: office },
  base: { kinds: ["base"] },
  board: { kinds: ["board"] },
  image: { kinds: ["image"] },
  picture: { kinds: ["upload"], mediaTypes: ["image/png", "image/jpeg", "image/webp"] },
  upload: { kinds: ["upload"], mediaTypes: ["image/*"] },
  translatable: { kinds: [...sources, "sheet"] },
  pdf: { kinds: ["upload"], mediaTypes: ["application/pdf"] },
  meeting: { kinds: [...sources, "sheet", "upload"] },
  exported: { kinds: ["upload"] },
} satisfies Record<string, FilePickerOptions>;
export type DriveTarget = keyof typeof driveTargets;

const fields = new Map<string, DriveTarget>();
function register(target: DriveTarget, field: string, actions: string[]) {
  for (const action of actions) fields.set(action + "." + field, target);
}

register("folder", "folder", [
  "drive.file.list", "drive.file.search", "drive.file.update", "drive.file.move.batch", "drive.folder.create", "drive.pdf.spoken",
  "sites.project.create", "automation.ai.document", "automation.ai.research", "forms.form.create", "forms.ai.draft",
  "media.image.create", "media.image.export", "translation.document.create",
]);
register("folder", "folderId", ["drive.ai.organize.preview", "copilot.deck.create"]);
register("folder", "targetFolderId", ["drive.publish.request"]);
register("folder", "destinationFolderId", ["admin.import.preview"]);
register("entry", "id", ["drive.file.read", "drive.file.update", "drive.file.trash", "drive.file.label.list", "drive.file.label.set", "drive.file.label.remove"]);
register("entry", "ids", ["drive.file.move.batch"]);
register("file", "id", [
  "drive.file.copy", "drive.file.part.list", "drive.file.part.get", "drive.file.part.put", "drive.file.part.fromimage",
  "drive.file.sent.list", "drive.file.space.get", "drive.file.space.free", "drive.file.lock", "drive.file.unlock",
  "drive.file.versions", "drive.draft.keep", "drive.draft.get", "drive.draft.discard", "drive.draft.copy", "drive.source.unmount",
]);
register("file", "fileId", ["drive.approval.request", "drive.approval.list", "models.disclosure.inspect"]);
register("file", "sourceFileId", ["drive.publish.request"]);
register("file", "supersedesFileId", ["drive.publish.request"]);
register("file", "driveFileId", ["projects.policy.createDraft", "projects.policy.updateDraft"]);
register("file", "fileIds", ["drive.ai.organize.preview"]);
register("file", "selectedFileIds", ["drive.ai.organize.apply"]);
register("file", "file", ["chat.file.grant", "mail.card.check"]);
register("file", "files", [
  "drive.file.access.check", "chat.message.send", "chat.file.check", "chat.file.grant", "automation.mentiontask.dispatch",
  "meet.meeting.create", "meet.meeting.update", "meet.message.post", "meet.assistant.ask", "meet.agent.ask",
]);
register("file", "attachments", ["copilot.run.start"]);
register("file", "sourceFiles", ["copilot.gem.create", "copilot.gem.update", "copilot.research.create"]);
register("meeting", "file", ["meet.present.start", "meet.present.view", "meet.present.narrate"]);
register("document", "file", ["chat.meeting.minutes.post"]);
register("document", "document", ["minutes.summary.notify"]);
register("translatable", "id", ["translation.document.create"]);
register("file", "sources", ["copilot.deck.create"]);
register("upload", "file", ["media.image.create"]);
register("image", "id", ["media.image.get", "media.image.transform", "media.image.reset", "media.image.export",
  "media.image.background.remove", "media.image.edit", "media.image.text.set"]);
register("image", "source", ["drive.file.part.fromimage"]);
register("pdf", "id", ["drive.pdf.read", "drive.pdf.ask", "drive.pdf.spoken"]);
register("workbook", "sheetFileId", ["forms.sheet.link"]);
register("base", "baseFileId", ["forms.form.create"]);
register("workbook", "file", ["automation.table.find"]);
register("data", "targetFileId", ["automation.datasync.sync"]);

/** Approval attachments can pin a version. Reusing the original object keeps that pin when another file is added. */
export function driveAttachments(action: string, value: unknown) {
  const calendar = action === "calendar.event.create" || action === "calendar.event.update";
  const approval = ["approvals.request.create", "approvals.request.resubmit", "projects.project.approval.start"].includes(action);
  if (!calendar && !approval) return;
  const key = calendar ? "id" : "fileId";
  const items = value === undefined ? [] : value;
  if (!Array.isArray(items) || !items.every(item => item && typeof item[key] === "string" && (!calendar || item.type === "drive.file"))) return;
  return {
    ids: items.map(item => item[key] as string),
    update(ids: string[]) {
      return ids.map(id => items.find(item => item[key] === id) ?? (calendar ? { type: "drive.file", id } : { fileId: id }));
    },
  };
}

export function driveTarget(action: string, key: string): DriveTarget | undefined {
  if (!action.startsWith("office.")) return fields.get(action + "." + key);
  if (key === "folder") return "folder";
  if (key === "sources") return "source";
  if (key === "attachments") return "file";
  if (key === "sample") return "document";
  if (key === "sourceFileId") return "picture";
  if (key === "file" && action.startsWith("office.part.")) return "office";
  if (key !== "id") return;
  if (action.startsWith("office.doc.")) return "document";
  if (action.startsWith("office.sheet.") || action.startsWith("office.range.")) return "workbook";
  if (action.startsWith("office.slide.") || action === "office.presentation.generate") return "presentation";
  if (action.startsWith("office.base.")) return "base";
  if (action.startsWith("office.board.")) return "board";
  if (action === "office.image.isolate") return "source";
  if (action === "office.export.get") return "exported";
  if (action === "office.tool.result" || action === "office.template.org.use" || action === "office.template.org.cover") return;
  return "office";
}

export type StepInput = Record<string, unknown>;

export function sheetFields(action: string) {
  const record = ["office.range.read", "office.range.append", "office.range.try", "automation.table.find"].includes(action);
  const removal = action === "office.range.remove";
  const mixed = ["office.mention.create", "office.comment.add", "office.part.protect"].includes(action);
  const byId = action === "office.sheet.read" || action.startsWith("office.sheet.cell.") || (mixed && action !== "office.part.protect");
  if (!record && !removal && !mixed && action !== "office.range.name" && !action.startsWith("office.sheet.")) return;
  const file = action === "automation.table.find" || action === "office.part.protect" ? "file" : "id";
  const keys = removal ? ["name"] : record ? ["sheet", "table", "name"] : ["sheet", "sheetId", "cell", "range", "contextRange"];
  const creates = action === "office.sheet.generate";
  const needsSheet = record || action.startsWith("office.sheet.cell.");
  return { record, removal, mixed, byId, file, keys, creates, needsSheet };
}

export function withFields(input: StepInput, changes: StepInput, clear: string[] = []) {
  const next = { ...input };
  for (const key of clear) delete next[key];
  for (const [key, value] of Object.entries(changes)) {
    if (value === undefined) delete next[key];
    else next[key] = value;
  }
  return next;
}

/** A sheet, named range or cell in the previous workbook must never turn into a write in the new one. */
export function withDriveValue(action: string, input: StepInput, key: string, value: unknown) {
  if (action === "automation.datasync.sync" && key === "targetFileId" && input[key] !== value) {
    return withFields(input, { [key]: value }, ["sheet", "cell", "table"]);
  }
  const fields = sheetFields(action);
  const reset = fields && key === fields.file && input[key] !== undefined && input[key] !== value;
  return withFields(input, { [key]: value }, reset ? fields.keys : []);
}

export function isQueuedOfficeTool(id: string) {
  return ["office.document.create", "office.mention.list", "office.mention.create"].includes(id) ||
    /^office\.(sheet|doc|range|slide|base|board)\.(read|write|reshape|cell\.(get|set)|place|image\.place|list|append|try|name|remove|add|change)$/.test(id);
}
