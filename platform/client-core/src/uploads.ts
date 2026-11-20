import type { LucideIcon } from "lucide-react";
import { fileKinds } from "./apps";
import type { Kind, WorkspaceFile } from "./model";
import { File, FileArchive, FileAudio, FileCode, FileImage, FileSpreadsheet, FileText, FileVideo, Presentation, FileType } from "./ui/icons";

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

export function uploadIcon(file: Named): LucideIcon {
  const suffix = extension(file.name);
  if (["xlsx", "xls", "csv", "tsv", "ods"].includes(suffix)) return FileSpreadsheet;
  if (["pptx", "ppt", "odp", "key"].includes(suffix)) return Presentation;
  if (["docx", "doc", "odt", "rtf"].includes(suffix)) return FileText;
  if (["zip", "gz", "tgz", "tar", "rar", "7z"].includes(suffix)) return FileArchive;
  const viewer = viewerFor(file);
  return viewer === "image" ? FileImage : viewer === "video" ? FileVideo : viewer === "audio" ? FileAudio
    : viewer === "pdf" ? FileType : viewer === "markdown" ? FileText : viewer === "text" ? FileCode : File;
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

/** A frame from near the start of an uploaded video, as a data URL; `undefined` when the browser cannot play it. */
export async function videoThumbnail(blob: Blob, width = 416) {
  const url = URL.createObjectURL(blob);
  try {
    const video = document.createElement("video");
    video.muted = true;
    video.preload = "auto";
    video.src = url;
    await new Promise<void>((resolve, reject) => {
      video.onloadeddata = () => resolve();
      video.onerror = () => reject(new Error("The video cannot be decoded."));
      window.setTimeout(() => reject(new Error("The video took too long to load.")), 4000);
    });
    // The very first frame is often black, so the picture is taken a little way in.
    await new Promise<void>((resolve) => {
      video.onseeked = () => resolve();
      window.setTimeout(resolve, 1500);
      video.currentTime = Math.min(1, (video.duration || 0) / 4);
    });
    const scale = Math.min(1, width / video.videoWidth);
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
    canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
    canvas.getContext("2d")?.drawImage(video, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL("image/webp", 0.72);
  } catch {
    return undefined;
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** A small picture of an uploaded image for the file grid, as a data URL; `undefined` when the browser cannot decode it. */
export async function imageThumbnail(blob: Blob, width = 416) {
  try {
    const bitmap = await createImageBitmap(blob);
    const scale = Math.min(1, width / bitmap.width);
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    canvas.getContext("2d")?.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close();
    return canvas.toDataURL("image/webp", 0.72);
  } catch {
    return undefined;
  }
}
