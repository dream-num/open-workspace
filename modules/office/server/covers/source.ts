import { UniverInstanceType } from "@univerjs/core";
import { coverTargetFor } from "@open-workspace/core/api";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { CoverSource } from "@open-workspace/server-core/documents";
import type { BlobStorage } from "@open-workspace/server-core/storage";
import type { CoverClient, RenderedCover } from "./client.ts";

/*
 * Resolves a Drive file's authoritative content into a rendered PNG cover (DS2):
 *  - Native Univer snapshots (`doc`, `smartdoc`, `sheet`, `slide`, `base`, `board`): sent directly to `services/covers`.
 *  - Native Univer PDF (`pdf`): exported to PDF bytes in memory via `@univerjs-pro/exchange-node`, then rendered via `POST /cover/pdf`.
 *  - Uploaded PDFs (`.pdf`): bytes read from `BLOB_STORAGE.area("blobs")` and sent directly to `POST /cover/pdf` (no Univer conversion).
 *  - Uploaded Office originals (`.docx`, `.doc`, `.xlsx`, `.xls`, `.csv`, `.tsv`, `.pptx`, `.ppt`): imported in memory via
 *    `@univerjs-pro/exchange-node` without duplicating or modifying the original file, then rendered by `services/covers`.
 */

const MAX_UPLOAD_COVER_BYTES = 50 * 1024 * 1024;

type ExchangeNodeModule = typeof import("@univerjs-pro/exchange-node");
let exchangePromise: Promise<ExchangeNodeModule> | undefined;

async function loadExchangeNode(license?: { license?: string; licenseKey?: string }): Promise<ExchangeNodeModule> {
  if (!exchangePromise) {
    exchangePromise = (async () => {
      const mod = await import("@univerjs-pro/exchange-node");
      await import("@univerjs-pro/exchange-node/pdf");
      // Only configure when caller explicitly supplies a fallback license (standalone covers without exchange).
      if (license?.license || license?.licenseKey) {
        await mod.configureExchange({ license: license.license, licenseKey: license.licenseKey }).catch(() => mod.configureExchange({}));
      }
      return mod;
    })().catch((error) => {
      exchangePromise = undefined;
      throw error;
    });
  }
  return exchangePromise;
}

async function readBoundedBlob(area: BlobStorage, key: string, maxBytes: number): Promise<Buffer> {
  const stream = await area.read(key);
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of stream) {
    const piece = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    length += piece.byteLength;
    if (length > maxBytes) {
      stream.destroy();
      throw new WorkspaceError("invalid_input", "This file is too large to render as a cover.");
    }
    chunks.push(piece);
  }
  return Buffer.concat(chunks, length);
}

function officeFormatFor(name: string, mediaType?: string) {
  const ext = name.match(/\.([a-z0-9]+)$/i)?.[1]?.toLowerCase();
  if (ext === "xlsx") return "xlsx";
  if (ext === "xls") return "xls";
  if (ext === "csv") return "csv";
  if (ext === "tsv") return "tsv";
  if (ext === "docx") return "docx";
  if (ext === "doc") return "doc";
  if (ext === "pptx") return "pptx";
  if (ext === "ppt") return "ppt";
  const mime = mediaType?.split(";")[0]?.trim().toLowerCase();
  if (mime === "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet") return "xlsx";
  if (mime === "application/vnd.ms-excel") return "xls";
  if (mime === "text/csv") return "csv";
  if (mime === "text/tab-separated-values") return "tsv";
  if (mime === "application/vnd.openxmlformats-officedocument.wordprocessingml.document") return "docx";
  if (mime === "application/msword") return "doc";
  if (mime === "application/vnd.openxmlformats-officedocument.presentationml.presentation") return "pptx";
  if (mime === "application/vnd.ms-powerpoint") return "ppt";
  return undefined;
}

/** Renders the first page of any supported Drive file into a PNG cover. */
export async function renderCoverFromSource(
  source: CoverSource,
  options: {
    renderer: CoverClient;
    uploads?: BlobStorage;
    serverLicense?: { license?: string; licenseKey?: string };
  },
): Promise<RenderedCover> {
  if (source.inTrash) throw new WorkspaceError("not_found", "This file is in Trash.");
  if (source.protected) throw new WorkspaceError("forbidden", "Covers are not generated for protected or restricted files.");

  const target = coverTargetFor(source);
  if (!target) throw new WorkspaceError("invalid_input", "This file type does not have a rendered cover.");

  // Native Univer PDF: export snapshot to PDF bytes in memory, then render page 1 via pdf.js.
  if (source.kind === "pdf") {
    if (source.snapshot && typeof source.snapshot === "object") {
      const { ExchangeFormat, exportToBuffer } = await loadExchangeNode(options.serverLicense);
      let pdfBytes: Buffer;
      try {
        pdfBytes = await exportToBuffer(source.snapshot as never, {
          type: UniverInstanceType.UNIVER_PDF,
          format: ExchangeFormat.PDF,
        });
      } catch (error) {
        throw new WorkspaceError("invalid_input", error instanceof Error ? error.message : "This PDF snapshot could not be rendered.");
      }
      return options.renderer.renderPdf(pdfBytes);
    }
    if (source.blobKey && options.uploads) {
      const bytes = await readBoundedBlob(options.uploads, source.blobKey, MAX_UPLOAD_COVER_BYTES);
      return options.renderer.renderPdf(bytes);
    }
    throw new WorkspaceError("not_found", "This PDF has no saved content yet.");
  }

  // Uploaded PDF or Office original.
  if (source.kind === "upload") {
    if (!source.blobKey || !options.uploads) {
      throw new WorkspaceError("not_found", "This uploaded file has no stored bytes.");
    }
    const bytes = await readBoundedBlob(options.uploads, source.blobKey, MAX_UPLOAD_COVER_BYTES);
    if (target.render === "pdf") {
      return options.renderer.renderPdf(bytes);
    }
    const formatKey = officeFormatFor(source.name, source.mediaType);
    if (!formatKey) throw new WorkspaceError("invalid_input", "This uploaded file format cannot be rendered as a cover.");
    const { ExchangeFormat, importBuffer } = await loadExchangeNode(options.serverLicense);
    let snapshot: Record<string, unknown>;
    try {
      if (target.render === "sheet") {
        const format = formatKey === "xls" ? ExchangeFormat.XLS
          : formatKey === "csv" ? ExchangeFormat.CSV
          : formatKey === "tsv" ? ExchangeFormat.TSV
          : ExchangeFormat.XLSX;
        snapshot = await importBuffer(bytes, { type: UniverInstanceType.UNIVER_SHEET, format, fileName: source.name }) as unknown as Record<string, unknown>;
      } else if (target.render === "slide") {
        const format = formatKey === "ppt" ? ExchangeFormat.PPT : ExchangeFormat.PPTX;
        snapshot = await importBuffer(bytes, { type: UniverInstanceType.UNIVER_SLIDE, format, fileName: source.name }) as unknown as Record<string, unknown>;
      } else {
        const format = formatKey === "doc" ? ExchangeFormat.DOC : ExchangeFormat.DOCX;
        snapshot = await importBuffer(bytes, { type: UniverInstanceType.UNIVER_DOC, format, fileName: source.name }) as unknown as Record<string, unknown>;
      }
    } catch (error) {
      throw new WorkspaceError("invalid_input", error instanceof Error ? error.message : "This Office file could not be converted for a cover.");
    }
    return options.renderer.render(target.render, snapshot);
  }

  // Native Univer unit snapshot (`doc`, `smartdoc`, `sheet`, `slide`, `base`, `board`).
  if (target.render === "pdf") {
    throw new WorkspaceError("invalid_input", "This file type does not have a rendered cover.");
  }
  if (!source.snapshot || typeof source.snapshot !== "object") {
    throw new WorkspaceError("not_found", "This file has no saved content yet.");
  }
  return options.renderer.render(target.render, source.snapshot as Record<string, unknown>);
}
