import { markdownUpload } from "@open-workspace/core/drive-ai";
import type { IconComponent } from "./ui/symbol";
import { fileKinds } from "./apps";
import type { Kind, WorkspaceFile } from "./model";
import { attachmentIcons } from "./attachment-icons";

/*
 * Uploaded files: what kind of thing the bytes are, how to show them, and which apps can take them in.
 */

/** How an uploaded file is shown. `none` offers a download, and an editor when one can convert the file. */
export type Viewer = "image" | "video" | "audio" | "pdf" | "markdown" | "text" | "none";

type Named = Pick<WorkspaceFile, "name" | "mediaType">;

export const extension = (name: string) => /\.([^.\\/]+)$/.exec(name)?.[1].toLowerCase() ?? "";

const markdown = ["md", "markdown", "mdx"];
const data = ["json", "jsonl", "xml", "yaml", "yml", "toml", "ini", "env"];
const code = ["html", "htm", "css", "js", "mjs", "cjs", "ts", "tsx", "jsx", "py", "rb", "go", "rs", "java", "kt", "swift", "c", "h", "cpp", "cs", "php", "sh", "sql"];
const text = ["txt", "log", "csv", "tsv", ...data, ...code];
const images = ["png", "jpg", "jpeg", "gif", "webp", "avif", "bmp", "ico"];
const videos = ["mp4", "webm", "mov", "m4v", "ogv"];
const audio = ["mp3", "wav", "ogg", "oga", "m4a", "aac", "flac", "opus"];

/** Browsers leave the media type empty for many files, Markdown among them, so the extension decides first. */
export function viewerFor(file: Named): Viewer {
  const suffix = extension(file.name);
  const type = file.mediaType ?? "";
  if (markdown.includes(suffix) || markdownUpload(file.name, type)) return "markdown";
  if (suffix === "pdf" || type === "application/pdf") return "pdf";
  // An SVG is shown as a picture; as an image element it cannot run scripts.
  if (suffix === "svg" || images.includes(suffix) || type.startsWith("image/")) return "image";
  if (videos.includes(suffix) || type.startsWith("video/")) return "video";
  if (audio.includes(suffix) || type.startsWith("audio/")) return "audio";
  if (text.includes(suffix) || type.startsWith("text/") || type === "application/json") return "text";
  return "none";
}

/**
 * The kinds of file an upload can be opened as, by converting it on the workspace server. Each app says which
 * extensions its editor takes; the first kind in launcher order is the default.
 */
export const editorsFor = (file: Named): Kind[] =>
  fileKinds().filter((kind) => kind.converts?.includes(officeExtension(file) ?? extension(file.name))).map((kind) => kind.id);

/** The kind an upload becomes as it arrives, when the person has "Convert uploads" on. A PDF or a CSV stays as it is. */
export const convertsOnUpload = (name: string): Kind | undefined =>
  fileKinds().find((kind) => kind.convertsOnUpload?.includes(extension(name)))?.id;

type Family = keyof typeof attachmentIcons;

const families: Record<Family, readonly string[]> = {
  sheet: ["xlsx", "xls", "ods", "csv", "tsv"], doc: ["docx", "doc", "odt", "rtf"], slide: ["pptx", "ppt", "odp", "key"],
  md: markdown, pdf: ["pdf"], txt: ["txt", "log"], image: images, video: videos, audio, svg: ["svg"],
  code, data,
  archive: ["zip", "gz", "tgz", "tar", "tar.gz", "rar", "7z"], email: ["eml", "msg"], calendar: ["ics"], contact: ["vcf"], unknown: [],
};
const familyByExtension = new Map<string, Family>();
for (const [family, extensions] of Object.entries(families)) {
  for (const ext of extensions) familyByExtension.set(ext, family as Family);
}

const mimeExtensions = new Map(Object.entries({
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx", "application/vnd.ms-excel": "xls",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx", "application/msword": "doc",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": "pptx", "application/vnd.ms-powerpoint": "ppt",
  "application/vnd.oasis.opendocument.spreadsheet": "ods", "application/vnd.oasis.opendocument.text": "odt",
  "application/vnd.oasis.opendocument.presentation": "odp", "application/vnd.apple.keynote": "key",
  "text/csv": "csv", "text/tab-separated-values": "tsv", "application/rtf": "rtf", "text/rtf": "rtf",
  "application/pdf": "pdf", "text/markdown": "md", "text/plain": "txt", "image/svg+xml": "svg",
  "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp", "image/avif": "avif",
  "video/mp4": "mp4", "video/quicktime": "mov", "video/webm": "webm", "audio/mpeg": "mp3", "audio/wav": "wav", "audio/flac": "flac",
  "application/json": "json", "application/yaml": "yaml", "application/toml": "toml", "application/xml": "xml",
  "text/html": "html", "text/css": "css", "text/javascript": "js", "application/zip": "zip", "application/x-7z-compressed": "7z",
  "message/rfc822": "eml", "application/vnd.ms-outlook": "msg", "text/calendar": "ics", "text/vcard": "vcf", "text/x-vcard": "vcf",
}));

function knownFormat(file: Named): string | undefined {
  const ext = extension(file.name);
  if (file.name.toLowerCase().endsWith(".tar.gz")) return "tar.gz";
  if (familyByExtension.has(ext)) return ext;
  return mimeExtensions.get((file.mediaType ?? "").split(";")[0].trim().toLowerCase());
}

function attachmentFamily(file: Named): Family {
  const format = knownFormat(file);
  if (format) return familyByExtension.get(format)!;
  switch (viewerFor(file)) {
    case "image": return "image";
    case "video": return "video";
    case "audio": return "audio";
    case "text": return "txt";
    default: return "unknown";
  }
}

export const uploadIcon = (file: Named): IconComponent => attachmentIcons[attachmentFamily(file)];
export const uploadFormatLabel = (file: Named) => knownFormat(file)?.toUpperCase();

const OFFICE_PREVIEW_EXTENSIONS = new Set(["docx", "doc", "xlsx", "xls", "pptx", "ppt"]);

/**
 * Short uppercase format label (e.g. `DOCX`, `XLSX`, `PPTX`, `PDF`) shown on original uploaded Office/PDF files
 * so people immediately distinguish original uploads from native collaborative Univer documents.
 */
export function officeFormatLabel(file: Named): string | undefined {
  const family = attachmentFamily(file);
  if (family === "doc" || family === "sheet" || family === "slide" || family === "pdf") return uploadFormatLabel(file);
  return undefined;
}

function officeExtension(file: Named) {
  const format = knownFormat(file);
  return format && OFFICE_PREVIEW_EXTENSIONS.has(format) ? format : undefined;
}

/** Exchange chooses the reader by name. Supply the missing suffix only on the temporary preview file. */
export function officeImportName(file: Named & { importName?: string }) {
  const name = file.importName ?? file.name;
  const format = officeExtension(file);
  return format && !OFFICE_PREVIEW_EXTENSIONS.has(extension(name)) ? name + "." + format : name;
}

/** Whether an uploaded file can be rendered inline via Univer's read-only JSON snapshot previewer. */
export function isOfficePreviewable(file: Named): boolean {
  return officeExtension(file) !== undefined;
}

/** The color family of an uploaded file's icon: the office format it is, or media, or none. */
export function uploadTone(file: Named) {
  const family = attachmentFamily(file);
  if (family === "doc" || family === "sheet" || family === "slide" || family === "pdf") return family;
  if (family === "image" || family === "svg" || family === "video" || family === "audio") return "media";
  if (family === "archive") return "archive";
  return "plain";
}
