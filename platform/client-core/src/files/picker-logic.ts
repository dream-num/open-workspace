/*
 * What the shared picker shows on each tab and what it lets be chosen (OD3, decision 0093, point 5), apart from how it
 * is drawn, so that the rules are tested without a browser. The contract of the options is core's
 * (platform/core/src/file-sending.ts).
 */
import type { FilePickerOptions } from "@open-workspace/core/file-sending";
import { isContainer, trashedIds, type FileAccess, type WorkspaceFile as Entry } from "@open-workspace/core/files";

/** A file as the page has it (model.ts): from the server, with whose it is and whether it was shared. */
type WorkspaceFile = Entry & Partial<FileAccess>;
const isMine = (file: WorkspaceFile) => file.owner?.me ?? true;

/** The tabs, in Google's picker's order, Upload last. */
export const PICKER_TABS = ["recent", "mine", "shared", "drives", "upload"] as const;
export type PickerTab = typeof PICKER_TABS[number];

/** Why a row cannot be chosen, when it cannot. */
export type Unchoosable = "protected" | "kind" | "limit" | "already";

/** The files the picker may show at all: none in Trash. */
export function usable(files: readonly WorkspaceFile[]): WorkspaceFile[] {
  const trashed = trashedIds(files);
  return files.filter((file) => !trashed.has(file.id));
}

export function acceptsMedia(mediaType: string | undefined, types?: readonly string[]): boolean {
  return !types?.length || Boolean(mediaType && types.some((type) => type.endsWith("/*") ? mediaType.startsWith(type.slice(0, -1)) : type === mediaType));
}

/** Whether a file is of a kind the app takes. Folders are taken only with `folders`, shared drives never. */
export function offered(file: WorkspaceFile, options: FilePickerOptions): boolean {
  if (file.kind === "project") return false;
  if (file.kind === "folder") return Boolean(options.folders);
  return (!options.kinds?.length || options.kinds.includes(file.kind)) && (file.kind === "image" && options.kinds?.includes("image") || acceptsMedia(file.mediaType, options.mediaTypes));
}

/** Why a file cannot be chosen now, or undefined when it can. */
export function unchoosable(file: WorkspaceFile, options: FilePickerOptions, chosen: readonly string[]): Unchoosable | undefined {
  if (options.already?.includes(file.id)) return "already";
  if (!offered(file, options)) return "kind";
  if (file.protected && !options.protectedFiles) return "protected";
  if (!chosen.includes(file.id) && remaining(options, chosen) === 0) return "limit";
  return undefined;
}

/**
 * How many more may be chosen, or undefined without a limit. Where one file is chosen, a choice gives its place to the
 * next, so it takes none of the room.
 */
export function remaining(options: FilePickerOptions, chosen: readonly string[]): number | undefined {
  return options.limit === undefined ? undefined : Math.max(0, options.limit - (options.already?.length ?? 0) - (options.multiple ? chosen.length : 0));
}

/** How many of the files brought from the device are taken: one, or what the limit leaves beside those chosen. */
export function room(options: FilePickerOptions, chosen: readonly string[], brought: number): number {
  return Math.min(brought, options.multiple ? Infinity : 1, remaining(options, chosen) ?? Infinity);
}

/** The row the arrows go to from `current` in a list of `count`, or undefined where the key moves nowhere. */
export function moved(key: string, current: number, count: number): number | undefined {
  if (!count) return undefined;
  switch (key) {
    case "ArrowDown": return Math.min(current + 1, count - 1);
    case "ArrowUp": return Math.max(current - 1, 0);
    case "Home": return 0;
    case "End": return count - 1;
    default: return undefined;
  }
}

/** One more chosen, or one fewer, within one or many and the limit. */
export function toggle(chosen: readonly string[], id: string, options: FilePickerOptions): string[] {
  if (chosen.includes(id)) return chosen.filter((each) => each !== id);
  if (remaining(options, chosen) === 0) return [...chosen];
  return options.multiple ? [...chosen, id] : [id];
}

const newest = (file: WorkspaceFile) => file.openedAt ?? file.savedAt ?? file.modifiedAt ?? 0;
const byName = (left: WorkspaceFile, right: WorkspaceFile) => left.name.localeCompare(right.name);
/** Folders first, then by name, as Drive lists a folder. */
const inFolderOrder = (left: WorkspaceFile, right: WorkspaceFile) => Number(right.kind === "folder") - Number(left.kind === "folder") || byName(left, right);

/**
 * The rows of a tab, in `folder` when one is open. Recent is the person's files by when they last opened or changed
 * them, without folders; My files their own top level or an open folder; Shared with me what others shared with them
 * on its own; Shared drives the drives, then what is in the one open. Folders stay to be opened even where they cannot
 * be chosen; other kinds the app does not take are left out.
 */
export function rowsOf(tab: Exclude<PickerTab, "upload">, files: readonly WorkspaceFile[], options: FilePickerOptions, folder?: string): WorkspaceFile[] {
  const shown = (file: WorkspaceFile) => file.kind === "folder" || file.kind === "project" || offered(file, options);
  if (folder !== undefined) return files.filter((file) => file.parentId === folder && file.kind !== "project" && shown(file)).sort(inFolderOrder);
  switch (tab) {
    case "recent": return files.filter((file) => !isContainer(file.kind) && offered(file, options)).sort((left, right) => newest(right) - newest(left)).slice(0, 50);
    case "mine": return files.filter((file) => file.parentId === null && file.kind !== "project" && !file.shared && !file.driveId && isMine(file) && shown(file)).sort(inFolderOrder);
    case "shared": return files.filter((file) => file.shared && file.kind !== "project" && shown(file)).sort((left, right) => newest(right) - newest(left));
    case "drives": return files.filter((file) => file.kind === "project").sort(byName);
  }
}

/** What a search finds, in every tab at once: all files and folders whose names match, the newest first. */
export function found(files: readonly WorkspaceFile[], options: FilePickerOptions, matches: (name: string) => boolean): WorkspaceFile[] {
  return files.filter((file) => file.kind !== "project" && (offered(file, options) || file.kind === "folder") && matches(file.name))
    .sort((left, right) => newest(right) - newest(left));
}

/** How many rows are drawn at first, and how many more each time the end of them is near. */
export const DRAWN = 100;

/** The number of rows to draw so that the one at `index` is among them, in whole steps. */
export const drawnFor = (index: number) => (Math.floor(index / DRAWN) + 1) * DRAWN;

/**
 * The tab a folder opened from a search or from Recent belongs to, so that the path above the list is its own: the
 * shared drive it is in, else whose the top of its path is.
 */
export function tabOf(files: readonly WorkspaceFile[], folder: WorkspaceFile): PickerTab {
  const top = trail(files, folder.id)[0] ?? folder;
  if (folder.driveId || top.driveId || top.kind === "project") return "drives";
  return isMine(top) && !top.shared ? "mine" : "shared";
}

/** The folders from the tab's top down to `folder`, for the path above the list. */
export function trail(files: readonly WorkspaceFile[], folder: string | undefined): WorkspaceFile[] {
  const byId = new Map(files.map((file) => [file.id, file]));
  const path: WorkspaceFile[] = [];
  const seen = new Set<string>();
  for (let id = folder; id && !seen.has(id);) {
    const entry = byId.get(id);
    if (!entry) break;
    path.unshift(entry);
    seen.add(id);
    id = entry.parentId ?? undefined;
  }
  return path;
}

/** Whether Upload is offered: the app named a folder, and it takes uploads. */
export const uploads = (options: FilePickerOptions, hasFolder: boolean) => hasFolder && (!options.kinds?.length || options.kinds.includes("upload"));

/** Whether a request failed on its way, so that the error's words are the browser's own and not a sentence of the server. */
export const unreached = (error: unknown) => error instanceof TypeError || error instanceof DOMException;
