import type { IconComponent } from "./ui/symbol";
import { fileKinds } from "./apps";
import type { Kind, WorkspaceFile } from "./model";
import { File, FileArchive, FileAudio, FileCode, FileImage, FileText, FileVideo, FileType, Sheet, Slideshow } from "./ui/icons";

/*
 * Uploaded files: what kind of thing the bytes are, how to show them, and which apps can take them in.
 */

/** How an uploaded file is shown. `none` offers a download, and an editor when one can convert the file. */
export type Viewer = "image" | "video" | "audio" | "pdf" | "markdown" | "text" | "none";

type Named = Pick<WorkspaceFile, "name" | "mediaType">;

export const extension = (name: string) => /\.([^.\\/]+)$/.exec(name)?.[1].toLowerCase() ?? "";

const markdown = ["md", "markdown", "mdx"];
const text = ["txt", "log", "csv", "tsv", "json", "jsonl", "xml", "yaml", "yml", "toml", "ini", "env", "html", "htm", "css", "js",
  "mjs", "cjs", "ts", "tsx", "jsx", "py", "rb", "go", "rs", "java", "kt", "swift", "c", "h", "cpp", "cs", "php", "sh", "sql", "svg"];
const images = ["png", "jpg", "jpeg", "gif", "webp", "avif", "bmp", "ico", "svg"];
const videos = ["mp4", "webm", "mov", "m4v", "ogv"];
const audio = ["mp3", "wav", "ogg", "oga", "m4a", "aac", "flac", "opus"];

/** Browsers leave the media type empty for many files, Markdown among them, so the extension decides first. */
export function viewerFor(file: Named): Viewer {
  const suffix = extension(file.name);
  const type = file.mediaType ?? "";
  if (markdown.includes(suffix) || type === "text/markdown") return "markdown";
  if (suffix === "pdf" || type === "application/pdf") return "pdf";
  // An SVG is shown as a picture; as an image element it cannot run scripts.
  if (images.includes(suffix) || type.startsWith("image/")) return "image";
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
  fileKinds().filter((kind) => kind.converts?.includes(extension(file.name))).map((kind) => kind.id);

/** The kind an upload becomes as it arrives, when the person has "Convert uploads" on. A PDF or a CSV stays as it is. */
export const convertsOnUpload = (name: string): Kind | undefined =>
  fileKinds().find((kind) => kind.convertsOnUpload?.includes(extension(name)))?.id;

export function uploadIcon(file: Named): IconComponent {
  const suffix = extension(file.name);
  if (["xlsx", "xls", "csv", "tsv", "ods"].includes(suffix)) return Sheet;
  if (["pptx", "ppt", "odp", "key"].includes(suffix)) return Slideshow;
  if (["docx", "doc", "odt", "rtf"].includes(suffix)) return FileText;
  if (["zip", "gz", "tgz", "tar", "rar", "7z"].includes(suffix)) return FileArchive;
  const viewer = viewerFor(file);
  return viewer === "image" ? FileImage : viewer === "video" ? FileVideo : viewer === "audio" ? FileAudio
    : viewer === "pdf" ? FileType : viewer === "markdown" ? FileText : viewer === "text" ? FileCode : File;
}

const OFFICE_PREVIEW_EXTENSIONS = new Set(["docx", "doc", "xlsx", "xls", "pptx", "ppt"]);
const FORMAT_BADGE_EXTENSIONS = new Set(["docx", "doc", "xlsx", "xls", "csv", "tsv", "pptx", "ppt", "pdf"]);

/**
 * Short uppercase format label (e.g. `DOCX`, `XLSX`, `PPTX`, `PDF`) shown on original uploaded Office/PDF files
 * so people immediately distinguish original uploads from native collaborative Univer documents.
 */
export function officeFormatLabel(file: Named): string | undefined {
  const suffix = extension(file.name);
  if (FORMAT_BADGE_EXTENSIONS.has(suffix)) return suffix.toUpperCase();
  if (viewerFor(file) === "pdf") return "PDF";
  return undefined;
}

/** Whether an uploaded file can be rendered inline via Univer's read-only JSON snapshot previewer. */
export function isOfficePreviewable(file: Named): boolean {
  return OFFICE_PREVIEW_EXTENSIONS.has(extension(file.name));
}

/** The color family of an uploaded file's icon: the office format it is, or media, or none. */
export function uploadTone(file: Named) {
  const suffix = extension(file.name);
  if (["xlsx", "xls", "csv", "tsv"].includes(suffix)) return "sheet";
  if (["docx", "doc"].includes(suffix)) return "doc";
  if (["pptx", "ppt"].includes(suffix)) return "slide";
  const viewer = viewerFor(file);
  return viewer === "pdf" ? "pdf" : viewer === "image" || viewer === "video" || viewer === "audio" ? "media" : "plain";
}
