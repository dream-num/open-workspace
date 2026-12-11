import { isContainer, type Kind } from "./files.ts";

/*
 * Drive's search query (DS1): what a person or a program asks Drive for, as one line that can be written, read back,
 * put in an address and sent to `drive.file.search`. The words follow Google Drive's search operators where Drive has
 * one (support.google.com/drive/answer/2375114): `type:`, `owner:`, `-owner:me`, `after:`, `before:`, `is:starred`,
 * `is:trashed`, `title:`. Where the workspace has a place Drive names otherwise, the word is the workspace's own:
 * `in:my-files`, `in:shared-with-me`, `in:shared-drives`, `label:`.
 *
 * The page and the server read a query with these functions and filter with `matchesFileQuery`, so the chips a person
 * clicks and the filters a program sends find the same files. Matching names by the rules of each language is
 * platform/intl's, and finding words inside files is knowledge.search's; neither is here.
 */

/** Where a file is, as the Location filter offers it. */
export const FILE_LOCATIONS = ["my-files", "shared-with-me", "shared-drives"] as const;
export type FileLocation = (typeof FILE_LOCATIONS)[number];

export interface FileQuery {
  /** Free words: found in names, and inside files where the caller also searches content. */
  words: string[];
  /** Words that must be in the name (`title:`), whatever else is searched. */
  title: string[];
  /** The type of file, as `fileTypeOf` names it: a kind of the installed apps, `folder`, `pdf`, `image`, `video`, `audio`, `archive` or `file`. */
  type?: string;
  /** `me` or a person's id. */
  owner?: string;
  /** The owner is anyone but `owner` (`-owner:me`). */
  notOwner?: boolean;
  location?: FileLocation;
  /** The app in which the caller can see a sending of this file. */
  source?: string;
  starred?: boolean;
  /** Only what is in Trash. Without it, nothing in Trash is found, as in Drive. */
  trashed?: boolean;
  /** Changed on this day or later: a plain date, `YYYY-MM-DD`, in the reader's time zone. */
  after?: string;
  /** Changed before this day began: a plain date, `YYYY-MM-DD`, in the reader's time zone. */
  before?: string;
  /** An organization classification label's id. */
  label?: string;
}

export const emptyFileQuery = (): FileQuery => ({ words: [], title: [] });

/* ---- types ---- */

// The extensions each editor takes in (modules/office/client/manifest.tsx): an upload counts as the kind that opens
// it, as in the reference product's type filter, where an uploaded Excel file is a spreadsheet.
const uploadTypes: Record<string, string[]> = {
  doc: ["docx", "doc"],
  sheet: ["xlsx", "xls", "csv", "tsv"],
  slide: ["pptx", "ppt"],
  pdf: ["pdf"],
  image: ["png", "jpg", "jpeg", "gif", "webp", "avif", "bmp", "ico", "svg", "heic"],
  video: ["mp4", "webm", "mov", "m4v", "ogv"],
  audio: ["mp3", "wav", "ogg", "oga", "m4a", "aac", "flac", "opus"],
  archive: ["zip", "gz", "tgz", "tar", "rar", "7z"],
};

/** The words of Google Drive's `type:` for the three editors, read as the workspace's kinds and written back as Drive writes them. */
const typeWords: Record<string, string> = { document: "doc", spreadsheet: "sheet", presentation: "slide" };
const typeWordOf = Object.fromEntries(Object.entries(typeWords).map(([word, kind]) => [kind, word]));

const extensionOf = (name: string) => /\.([^.\\/]+)$/.exec(name)?.[1].toLowerCase() ?? "";

/** What type of file this is, for the Type filter. */
export function fileTypeOf(file: { kind: Kind; name: string; mediaType?: string }): string {
  if (isContainer(file.kind)) return "folder";
  if (file.kind !== "upload") return file.kind;
  const suffix = extensionOf(file.name);
  for (const [type, suffixes] of Object.entries(uploadTypes)) if (suffixes.includes(suffix)) return type;
  const media = file.mediaType ?? "";
  if (media === "application/pdf") return "pdf";
  for (const type of ["image", "video", "audio"]) if (media.startsWith(`${type}/`)) return type;
  return "file";
}

/* ---- reading and writing ---- */

const PLAIN_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Whether a text is a real calendar day written `YYYY-MM-DD`. */
export function isPlainDate(value: string): boolean {
  const match = PLAIN_DATE.exec(value);
  if (!match) return false;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

interface Piece { key: string; value: string; raw: string }

/**
 * The pieces of a line: words, `key:value` filters, and phrases in double quotes kept whole, alone or as a filter's
 * value (`title:"a phrase"`). A key is lower case in what comes back; the value is as it was written.
 */
function pieces(text: string): Piece[] {
  const found: Piece[] = [];
  const pattern = /(?:(-?[a-z]+):)?(?:"([^"]*)"?|(\S*))/gi;
  for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
    if (!match[0]) { pattern.lastIndex++; continue; }
    const value = match[2] ?? match[3] ?? "";
    found.push({ key: (match[1] ?? "").toLowerCase(), value, raw: match[2] !== undefined && !match[1] ? value : match[0] });
  }
  return found;
}

/**
 * Reads a line into a query. A filter word that is not understood, such as `type:` with nothing after it or a date
 * that is no date, stays a word to search for: nothing typed is dropped silently.
 */
export function parseFileQuery(text: string): FileQuery {
  const query = emptyFileQuery();
  for (const { key, value, raw } of pieces(text.trim())) {
    const v = value.trim();
    const lower = v.toLowerCase();
    let understood = Boolean(key && v);
    if (!understood) { /* a word, or a filter with nothing after it */ }
    else if (key === "type") query.type = typeWords[lower] ?? lower;
    else if (key === "owner" || key === "-owner") { query.owner = lower === "me" ? "me" : v; query.notOwner = key === "-owner"; }
    else if (key === "after" && isPlainDate(v)) query.after = v;
    else if (key === "before" && isPlainDate(v)) query.before = v;
    else if (key === "is" && lower === "starred") query.starred = true;
    else if (key === "is" && lower === "trashed") query.trashed = true;
    else if (key === "in" && (FILE_LOCATIONS as readonly string[]).includes(lower)) query.location = lower as FileLocation;
    else if (key === "source" && /^[a-z][a-z0-9-]{0,39}$/.test(lower)) query.source = lower;
    else if (key === "title") query.title.push(v);
    else if (key === "label") query.label = v;
    else understood = false;
    if (!understood && raw.trim()) query.words.push(raw.trim());
  }
  if (!query.notOwner) delete query.notOwner;
  return query;
}

const OPERATOR_LIKE = /^-?[a-z]+:/i;
const quote = (value: string) => /\s|"/.test(value) || !value ? `"${value.replaceAll("\"", "")}"` : value;
const quoteWord = (word: string) => /\s|"/.test(word) || !word || OPERATOR_LIKE.test(word) ? `"${word.replaceAll("\"", "")}"` : word;

/** Splits plain words and double-quoted phrases without reading operators, for fields that take words only. */
export function splitSearchWords(text: string): string[] {
  const found: string[] = [];
  const trimmed = text.trim();
  const pattern = /"([^"]*)"?|(\S+)/g;
  for (let match = pattern.exec(trimmed); match; match = pattern.exec(trimmed)) {
    const word = (match[1] ?? match[2] ?? "").trim();
    if (word) found.push(word);
  }
  return found;
}

/** Writes a query as one line that `parseFileQuery` reads back as the same query. */
export function formatFileQuery(query: FileQuery): string {
  const parts: string[] = [...query.words.filter((word) => word.trim()).map(quoteWord)];
  for (const word of query.title) parts.push(`title:${quote(word)}`);
  if (query.type) parts.push(`type:${typeWordOf[query.type] ?? query.type}`);
  if (query.owner) parts.push(`${query.notOwner ? "-" : ""}owner:${quote(query.owner)}`);
  if (query.after) parts.push(`after:${query.after}`);
  if (query.before) parts.push(`before:${query.before}`);
  if (query.location) parts.push(`in:${query.location}`);
  if (query.starred) parts.push("is:starred");
  if (query.trashed) parts.push("is:trashed");
  if (query.source) parts.push(`source:${query.source}`);
  if (query.label) parts.push(`label:${quote(query.label)}`);
  return parts.join(" ");
}

/** The words a name is searched for: the free words and the `title:` words together. */
export const nameWordsOf = (query: FileQuery) => [...query.words, ...query.title].join(" ");

/** Whether the query narrows by anything but words. */
export const hasFileFilters = (query: FileQuery) => Boolean(query.type || query.owner || query.location || query.starred || query.trashed
  || query.after || query.before || query.label || query.source);

/** Whether the query asks for anything at all. */
export const isEmptyFileQuery = (query: FileQuery) => !query.words.length && !query.title.length && !hasFileFilters(query);

/* ---- filtering ---- */

/** What the filters look at in a file, as one person sees it. */
export interface FileFacts {
  kind: Kind;
  name: string;
  mediaType?: string;
  modifiedAt: number;
  starred?: boolean;
  driveId?: string;
  labels?: readonly { labelId: string }[];
  owner?: { id: string; me: boolean };
}

export interface FileQueryContext {
  /** The source app when the caller can read a matching sending. */
  source?: string;
  /** Whether the file is in Trash, itself or through a folder. */
  trashed: boolean;
  /** When a plain date began where the reader is, in milliseconds since 1970 UTC. */
  startOfDay(date: string): number;
}

/**
 * Whether a file passes the query's filters. The words are not looked at here: the caller finds names by the rules
 * of their language and content by knowledge.search, and keeps what passes both.
 */
export function matchesFileQuery(file: FileFacts, query: FileQuery, context: FileQueryContext): boolean {
  if (query.source && query.source !== context.source) return false;
  if (Boolean(query.trashed) !== context.trashed) return false;
  if (query.starred && !file.starred) return false;
  if (query.type && fileTypeOf(file) !== query.type) return false;
  if (query.owner) {
    // A file kept in the browser alone has no owner but the one person using it.
    const mine = file.owner?.me ?? true;
    const owned = query.owner === "me" ? mine : file.owner?.id === query.owner;
    if (owned === Boolean(query.notOwner)) return false;
  }
  if (query.location) {
    const mine = file.owner?.me ?? true;
    const where: FileLocation = file.driveId ? "shared-drives" : mine ? "my-files" : "shared-with-me";
    if (where !== query.location) return false;
  }
  if (query.after && file.modifiedAt < context.startOfDay(query.after)) return false;
  if (query.before && file.modifiedAt >= context.startOfDay(query.before)) return false;
  if (query.label && !file.labels?.some((entry) => entry.labelId === query.label)) return false;
  return true;
}
