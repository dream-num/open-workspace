/**
 * What a file is. `folder`, `project` and `upload` belong to the catalog itself; every other kind is declared
 * by an installed app (src/platform/apps.ts), which is also what opens it.
 */
export type Kind = string;

/** Folders and projects hold other files. No app opens them: a file list shows what is inside. */
export const containers = {
  folder: { label: "Folder", plural: "Folders", title: "Untitled folder", color: "#826429" },
  // A project is a top-level container next to My files, like a shared drive in Google Drive.
  project: { label: "Project", plural: "Projects", title: "Untitled project", color: "#5f6368" },
} as const;

export interface WorkspaceFile {
  id: string;
  name: string;
  kind: Kind;
  parentId: string | null;
  createdAt: number;
  modifiedAt: number;
  openedAt?: number;
  trashedAt?: number;
  starred?: boolean;
  templateId?: string;
  /** Text of the display watermark, for editors that support one. */
  watermark?: string;
  /**
   * The name of the Office or PDF file this file is converted from. While it is set, the stored content is
   * that file's bytes; the editor converts them the first time the file opens.
   */
  importName?: string;
  preview?: string;
  /** When the content was last saved. A cover is current while it was drawn from this save. */
  savedAt?: number;
  mediaType?: string;
  size?: number;
}

/** The version of a file's content, for anything derived from it. Renaming or moving a file does not change it. */
export const contentRevision = (file: WorkspaceFile) => file.savedAt ?? file.createdAt;

export const isContainer = (kind: Kind) => Object.hasOwn(containers, kind);
/** A file an app makes and opens, as opposed to a container or the bytes someone uploaded. */
export const isDocument = (kind: Kind) => !isContainer(kind) && kind !== "upload";

export function ancestry(files: WorkspaceFile[], file: WorkspaceFile) {
  const parents: WorkspaceFile[] = [];
  const seen = new Set([file.id]);
  let parent = files.find((candidate) => candidate.id === file.parentId);
  while (parent && !seen.has(parent.id)) {
    parents.unshift(parent);
    seen.add(parent.id);
    const nextId = parent.parentId;
    parent = files.find((candidate) => candidate.id === nextId);
  }
  return parents;
}

export function isTrashed(files: WorkspaceFile[], file: WorkspaceFile) {
  return Boolean(file.trashedAt || ancestry(files, file).some((parent) => parent.trashedAt));
}

export function formatDate(time: number) {
  return new Intl.DateTimeFormat("en", { month: "short", day: "numeric", year: "numeric" }).format(time);
}

/** The time for something that happened today and the date otherwise, as the Google home screens show activity. */
export function formatActivity(time: number, locale: string) {
  const today = new Date().toDateString() === new Date(time).toDateString();
  return new Intl.DateTimeFormat(locale, today ? { hour: "numeric", minute: "2-digit" }
    : { month: "short", day: "numeric", year: "numeric" }).format(time);
}

/** How a file list dates activity: the time for today, the day within this year, and the full date before that. */
export function formatWhen(time: number, locale: string) {
  const now = new Date();
  const then = new Date(time);
  return new Intl.DateTimeFormat(locale, now.toDateString() === then.toDateString() ? { hour: "numeric", minute: "2-digit" }
    : now.getFullYear() === then.getFullYear() ? { month: "short", day: "numeric" } : { month: "short", day: "numeric", year: "numeric" }).format(time);
}

export function formatBytes(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
