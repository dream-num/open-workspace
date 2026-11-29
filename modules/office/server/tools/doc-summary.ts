import { createHash } from "node:crypto";
import { getBodySlice, JSONX, type IDocumentData } from "@univerjs/core";
import type { FUniver } from "@univerjs/core/facade";
import { WorkspaceError } from "@open-workspace/core/errors";
import { DocError, openDocument, textOf } from "./docs.ts";

const anchorProperty = "OpenWorkspaceSummaryParagraph";
const digestProperty = "OpenWorkspaceSummaryFingerprint";
type Document = ReturnType<typeof openDocument>;

function paragraphDigest(doc: IDocumentData, index: number) {
  const body = doc.body!, paragraphs = body.paragraphs!;
  const start = index ? paragraphs[index - 1].startIndex + 1 : 0;
  const part = getBodySlice(body, start, paragraphs[index].startIndex + 1);
  // PostgreSQL may reorder object keys in a saved snapshot. The digest includes anchored formatting as well as words.
  const canonical = JSON.stringify(part, (_key, value) => value && typeof value === "object" && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : value);
  return createHash("sha256").update(canonical).digest("hex");
}

function summaryParagraph(doc: IDocumentData) {
  const props = doc.customProperties;
  const anchor = props?.[anchorProperty], expected = props?.[digestProperty];
  if (!anchor && !expected) return;
  if (anchor?.type !== "string" || expected?.type !== "string") throw new DocError("The summary's document properties are incomplete.");
  const paragraphs = doc.body?.paragraphs ?? [];
  const index = paragraphs.findIndex(p => p.paragraphId === anchor.value);
  // A deleted paragraph break may have merged old summary text into a neighbor.
  // Its identity can no longer prove which words to exclude from a refresh.
  if (index < 0) throw new WorkspaceError("conflict", "The summary paragraph was removed or merged. Restore the paragraph to refresh it.");
  if (paragraphs.slice(index + 1).some(p => p.paragraphId === anchor.value) || paragraphDigest(doc, index) !== expected.value)
    throw new WorkspaceError("conflict", "The summary was edited. Restore the accepted summary before refreshing it.");
  return anchor.value;
}

export function summarySource(doc: IDocumentData) {
  const text = textOf(doc, summaryParagraph(doc));
  if (!text) throw new DocError("Add source text to the document before requesting a summary.");
  return text;
}

/** Both SDK mutations go into one revision-checked Office changeset, including when the document is already open. */
export async function writeSummary(api: FUniver, doc: Document, text: string, beforeParagraph?: string) {
  if (!text.trim() || /[\u0000-\u001f\u007f\u2028\u2029\ud800-\udfff]/u.test(text)) throw new DocError("The summary must be one paragraph of plain text.");
  const snapshot = doc.save();
  const existing = summaryParagraph(snapshot);
  if (!textOf(snapshot, existing)) throw new DocError("Add source text to the document before inserting a summary.");
  let paragraph;
  if (existing) {
    paragraph = doc.getParagraph(existing);
    if (!paragraph || !paragraph.setText(text)) throw new DocError("The existing summary could not be refreshed.");
  } else {
    const index = beforeParagraph === undefined ? 0 : doc.getParagraphs().findIndex(p => p.getId() === beforeParagraph);
    if (index < 0) throw new WorkspaceError("precondition_failed", "The paragraph selected for the summary no longer exists.");
    paragraph = doc.insertParagraph(index, text);
  }
  const updated = doc.save();
  const id = paragraph.getId();
  const index = updated.body?.paragraphs?.findIndex(p => p.paragraphId === id) ?? -1;
  if (index < 0 || paragraph.getText() !== text) throw new DocError("The summary could not be anchored to the document.");
  const properties = { ...updated.customProperties,
    [anchorProperty]: { type: "string", value: id }, [digestProperty]: { type: "string", value: paragraphDigest(updated, index) } };
  const json = JSONX.getInstance();
  const actions = updated.customProperties ? json.replaceOp(["customProperties"], updated.customProperties, properties) : json.insertOp(["customProperties"], properties);
  await api.executeCommand("doc.mutation.rich-text-editing", { unitId: doc.getId(), actions, textRanges: [] });
  if (summaryParagraph(doc.save()) !== id) throw new DocError("The document could not save the summary's anchor.");
  return text;
}
