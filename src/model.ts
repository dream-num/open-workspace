export const officeKinds = ["doc", "sheet", "slide", "base", "board", "pdf"] as const;
export type OfficeKind = (typeof officeKinds)[number];
export type Kind = OfficeKind | "folder" | "upload";

export const kinds = {
  doc: { label: "Document", plural: "Documents", title: "Untitled document", color: "#466ca9" },
  sheet: { label: "Spreadsheet", plural: "Spreadsheets", title: "Untitled spreadsheet", color: "#41816a" },
  slide: { label: "Presentation", plural: "Presentations", title: "Untitled presentation", color: "#af722f" },
  base: { label: "Base", plural: "Bases", title: "Untitled base", color: "#9334e6" },
  board: { label: "Board", plural: "Boards", title: "Untitled board", color: "#e8710a" },
  pdf: { label: "PDF", plural: "PDFs", title: "Untitled PDF", color: "#d93025" },
  folder: { label: "Folder", plural: "Folders", title: "Untitled folder", color: "#826429" },
  upload: { label: "File", plural: "Uploads", title: "Untitled file", color: "#6e617f" },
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
  preview?: string;
  mediaType?: string;
  size?: number;
}

export const isOffice = (kind: Kind): kind is OfficeKind => kind !== "folder" && kind !== "upload";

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

export function formatBytes(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
