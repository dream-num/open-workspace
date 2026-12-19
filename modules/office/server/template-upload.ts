import { DocumentFlavor, ImageSourceType } from "@univerjs/core";
import { PdfAssetStorageKind } from "@univerjs-pro/pdfs";
import { isOrgTemplateKind, type OrgTemplateKind } from "@open-workspace/core/document-management";
import { UNIVER_RELEASE } from "@open-workspace/core/files";
import { WorkspaceError } from "@open-workspace/core/errors";
import { WHOLE_FILE } from "@open-workspace/server-core/module";
import { previewOf as documentPreview } from "./tools/docs.ts";
import { embeddedPicturesOnly } from "./pictures.ts";

const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
function invalid(): never {
  throw new WorkspaceError("invalid_input", "Upload a complete, self-contained snapshot from the selected editor.");
}

function collection(order: unknown, entries: unknown, valid: (item: Record<string, unknown>) => boolean) {
  if (!object(entries) || !Array.isArray(order) || !order.length) return false;
  return order.every(id => {
    if (typeof id !== "string" || !Object.hasOwn(entries, id)) return false;
    const item = entries[id];
    return object(item) && item.id === id && valid(item);
  });
}

function matches(kind: OrgTemplateKind, data: Record<string, unknown>) {
  switch (kind) {
    case "doc":
    case "smartdoc": {
      const style = data.documentStyle;
      const flavor = kind === "smartdoc" ? DocumentFlavor.MODERN : DocumentFlavor.TRADITIONAL;
      return object(style) && (style.documentFlavor ?? DocumentFlavor.TRADITIONAL) === flavor &&
        object(data.body) && typeof data.body.dataStream === "string" && Array.isArray(data.body.paragraphs);
    }
    case "sheet":
      return collection(data.sheetOrder, data.sheets, sheet => object(sheet.cellData) &&
        Number.isSafeInteger(sheet.rowCount) && Number.isSafeInteger(sheet.columnCount) &&
        Number(sheet.rowCount) > 0 && Number(sheet.rowCount) <= 1_048_576 &&
        Number(sheet.columnCount) > 0 && Number(sheet.columnCount) <= 16_384);
    case "base":
      return collection(data.tableOrder, data.tables, table => object(table.fields) && object(table.records));
    case "slide":
      return !data.pageOrder && collection(data.slideOrder, data.slides, slide => object(slide.elements) && Array.isArray(slide.elementOrder));
    case "board":
      return collection(data.pageOrder, data.pages, page => object(page.elements) && Array.isArray(page.elementOrder));
    case "pdf":
      return data.schema === "univer-pdf-unit" && object(data.editState) && object(data.document) &&
        data.document.schema === "univer-pdf-document" && Array.isArray(data.document.pages) && data.document.pages.length > 0 &&
        data.document.pages.every(page => object(page) && object(page.size) && typeof page.id === "string");
    case "site":
      return false;
  }
}

function parse(raw: string): unknown {
  try { return JSON.parse(raw); } catch { return invalid(); }
}

// Also inspect JSON-encoded plugin resources. A file can carry drawings and their own links there.
function check(value: unknown, depth = 0) {
  if (depth > 80) return invalid();
  if (Array.isArray(value)) {
    for (const item of value) check(item, depth + 1);
  } else if (object(value)) {
    for (const [key, child] of Object.entries(value)) {
      if (["__proto__", "constructor", "prototype"].includes(key)) return invalid();
      if (typeof child === "string") {
        if (/^\s*(?:javascript|vbscript|file):|^data:(?:text\/html|image\/svg\+xml)/i.test(child)) return invalid();
        if (key === "f" && /\b(?:WEBSERVICE|HYPERLINK|IMPORTXML|IMPORTRANGE|IMAGE)\s*\(/i.test(child)) return invalid();
        if (key === "data" && typeof value.name === "string" && /^\s*[[{]/.test(child)) check(parse(child), depth + 1);
      } else check(child, depth + 1);
    }
  }
}

// Exchange retains the original PDF for export. Its canvas looks up each decoded
// image by asset id in the unit's bindings. Carry only local streams into the
// existing picture pipeline, which gives them new Drive parts on first open.
export function bindTemplateImages(snapshot: unknown) {
  if (!object(snapshot) || snapshot.schema !== "univer-pdf-unit" || !object(snapshot.document)) return;
  const assets = snapshot.document.assets;
  if (!object(assets) || !object(assets.streams)) return;
  if (Object.values(assets.streams).some(stream => object(stream) && stream.storage === "external-file")) return invalid();
  if (!object(assets.images)) return;
  const bindings = snapshot.resourceBindings ?? {};
  if (!object(bindings)) return invalid();
  let encodedBytes = 0;
  for (const [id, image] of Object.entries(assets.images)) {
    if (!object(image) || image.id !== id || Object.hasOwn(bindings, id) || typeof image.decodedAssetId !== "string") continue;
    const stream = assets.streams[image.decodedAssetId];
    if (!object(stream) || stream.storage !== "inline-base64" || typeof stream.value !== "string") continue;
    const mimeType = stream.mimeType;
    if (typeof mimeType !== "string" || !/^image\/(jpeg|png|webp)$/.test(mimeType)) continue;
    if (["__proto__", "constructor", "prototype"].includes(id)) return invalid();
    // Several images can point at the same stream. Bound the expanded bindings too.
    encodedBytes += stream.value.length;
    if (encodedBytes > WHOLE_FILE) return invalid();
    bindings[id] = {
      kind: PdfAssetStorageKind.UNIVERSER_RESOURCE, mimeType, byteLength: Buffer.byteLength(stream.value, "base64"),
      source: `data:${mimeType};base64,${stream.value}`, imageSourceType: ImageSourceType.BASE64,
    };
    snapshot.resourceBindings = bindings;
  }
}

export async function requireSelfContained(data: unknown) {
  check(data);
  if (!await embeddedPicturesOnly(data)) return invalid();
}

/** Read only the small part of an upload shown on the product home. Never evaluate a formula here. */
function excerpt(kind: OrgTemplateKind, data: Record<string, unknown>) {
  if (kind === "doc" || kind === "smartdoc") return documentPreview(data);
  if (kind === "sheet") {
    const first = (data.sheets as Record<string, { cellData: Record<number, Record<number, { v?: unknown }>> }>)[(data.sheetOrder as string[])[0]];
    return Array.from({ length: 6 }, (_, row) => Array.from({ length: 5 }, (_, col) => {
      const value = first.cellData[row]?.[col]?.v;
      return typeof value === "string" || typeof value === "number" || typeof value === "boolean"
        ? String(value).replace(/[\r\n\t]/g, " ").slice(0, 60) : "";
    }).join("\t")).join("\n").trimEnd();
  }
  if (kind === "base") {
    const tables = data.tables as Record<string, { name?: unknown }>;
    return (data.tableOrder as string[]).slice(0, 3).map(id => {
      const name = tables[id].name;
      return typeof name === "string" ? name.slice(0, 60) : "";
    }).join("\n").trim();
  }
  return "";
}

/** The same portable format as File > Download. Do not accept an arbitrary file id, SDK or destination. */
export async function templateUpload(raw: string, title: string) {
  if (Buffer.byteLength(raw) > WHOLE_FILE) return invalid();
  const file = parse(raw);
  if (!object(file) || file.sdk !== UNIVER_RELEASE || typeof file.kind !== "string" || !isOrgTemplateKind(file.kind)) return invalid();
  const { kind, data } = file;
  if (!object(data) || !data.id || typeof data.id !== "string" || !matches(kind, data)) return invalid();
  if (kind === "pdf") bindTemplateImages(data);
  await requireSelfContained(data);
  return { kind, snapshot: data, preview: excerpt(kind, data) || title };
}
