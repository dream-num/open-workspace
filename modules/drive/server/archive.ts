import { isWorkspaceError, WorkspaceError } from "@open-workspace/core/errors";
import { readableTextUpload, TEXT_READ_LIMIT } from "@open-workspace/core/drive-ai";
import { isOsArchiveJunk, readArchiveSafely, sanitizeRelativeImportPath } from "@open-workspace/server-core/export-import/zip";
import { extractPdfPagesFromBytes, type PdfPassagesReader } from "./pdf.ts";

/** Keep room for paths and JSON framing in a single assistant tool answer. Never unpack to disk or follow nested archives. */
export async function readArchive(bytes: Uint8Array, pdf: PdfPassagesReader | undefined, path?: string) {
  const files = readArchiveSafely(bytes).filter(file => !isOsArchiveJunk(file.path));
  const target = path === undefined ? undefined : sanitizeRelativeImportPath(path);
  const selected = target === undefined ? files : files.filter(file => file.path === target);
  if (target && !selected.length) throw new WorkspaceError("not_found", "The archive has no such member.");
  const entries: { path: string; size: number; text?: string; truncated?: boolean }[] = [];
  let remaining = 15_000;
  let pdfCount = 0;
  let truncated = false;
  for (const file of selected) {
    const { path, data } = file;
    const metadata = { path, size: data.length };
    remaining -= JSON.stringify(metadata).length + 40;
    if (remaining <= 0) break;
    let text = "";
    let partial = false;
    if (readableTextUpload(path) && data.length <= TEXT_READ_LIMIT && !data.includes(0)) {
      try { text = new TextDecoder("utf-8", { fatal: true }).decode(data).trim(); }
      catch { /* Keep non-UTF-8 files in the inventory only. */ }
    } else if (/\.pdf$/i.test(path)) {
      // Archive members have no separate indexing policy or revision. Never submit them to OCR.
      if (pdfCount++ < 4) {
        try {
          const result = await extractPdfPagesFromBytes(data, pdf);
          text = result.pages.map(page => page.text).join("\n");
          partial = result.truncated || Boolean(result.redacted);
        } catch (error) {
          if (!isWorkspaceError(error) || error.code !== "invalid_input") throw error;
        }
      } else partial = true;
    }
    if (text) {
      // Spread the summary across members. A second read by exact path gives one file the full budget.
      let excerpt = text.slice(0, Math.min(remaining, Math.max(512, Math.floor(remaining / (selected.length - entries.length)))));
      while (excerpt && JSON.stringify(excerpt).length > remaining) excerpt = excerpt.slice(0, Math.floor(excerpt.length / 2));
      partial ||= excerpt.length < text.length;
      remaining -= JSON.stringify(excerpt).length;
      text = excerpt;
    }
    truncated ||= partial;
    entries.push({ ...metadata, ...(text && { text }), ...(partial && { truncated: true }) });
  }
  return { total: files.length, truncated: truncated || entries.length < selected.length, entries };
}
