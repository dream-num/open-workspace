import type { CapabilityDefinition } from "@open-workspace/core/capability";
import type { FileLabelSummary } from "@open-workspace/core/document-management";
import { WorkspaceError } from "@open-workspace/core/errors";
import { fileEntrySchema, trashedIds, type FileView } from "@open-workspace/core/files";
import { FALLBACK_LANGUAGE, type LocaleTag } from "@open-workspace/core/localization";
import { canonicalize } from "@open-workspace/intl/negotiate";
import { pageOf, sortContext, type CursorValue } from "@open-workspace/intl/paging";
import { contentLanguage, indexText, searchQuery, type AliasProvider, type IndexedText } from "@open-workspace/intl/search";
import { byCodeUnit, text as runtimeText, type ITextService } from "@open-workspace/intl/text";
import { fileLabelSummarySchema, labelFieldFilterSchema, matchesLabelFilter, type LabelFieldFilter } from "./labels.ts";

/*
 * Finding and ordering files for a program, page by page (G5; GLB-047, GLB-048, GLB-012; GAT-25, GAT-26).
 *
 * The order is stated. Names are sorted by the collation of one language, the caller's interface language unless
 * they name another, and the answer says which: the locale applied, its rules and the release of the data. A file's
 * id breaks every tie, compared as the bytes it is and by no language's rules. A cursor is bound to all of that and
 * to what was asked; shown to another order it is refused as expired, never read as a place in the new one.
 *
 * Search keeps the names as they are. Each is searched in its own language, told from its script and the caller's
 * language, by an index derived for the request (platform/intl/src/search.ts). Other spellings, the name a file was
 * imported under and what a deployment's table of readings gives, are aliases: a hit says it was found by one.
 *
 * Permission comes first. What is matched, counted, ordered and paged is what the caller may see, as
 * `drive.file.list` shows it: a file they cannot see shifts no page, lends no name to a hit and is in no count.
 */

/**
 * How many files a page holds when a caller names no limit, and the most a caller may ask for. Both are the Google
 * Drive API's `pageSize` for files.list: 100 and 1000 (developers.google.com/drive/api/reference/rest/v3/files/list).
 */
export const DEFAULT_PAGE_SIZE = 100;
export const LARGEST_PAGE_SIZE = 1000;
const LONGEST_QUESTION = 200;

export interface FileSearchInput {
  query?: string;
  folder?: string | null;
  labelId?: string;
  labelField?: LabelFieldFilter;
  sort?: "name" | "modifiedAt";
  order?: "asc" | "desc";
  collation?: string;
  language?: string;
  limit?: number;
  cursor?: string;
}

export interface FoundFile {
  id: string; name: string; kind: string; parentId: string | null; driveId?: string; modifiedAt: number; mine: boolean; role: FileView["role"]; firstDaySample?: true;
  labels?: FileLabelSummary[];
  /** With a question: what it was found by. `alias` names the other spelling that matched; the name is never changed. */
  matched?: { field: "name" | "alias"; language: LocaleTag; alias?: string };
}

export interface FileSearchResult {
  files: FoundFile[];
  nextCursor?: string;
  /** The order the page is in, stated: paging with the cursor holds only while this stays the same. */
  sort: { by: "name" | "modifiedAt"; order: "asc" | "desc"; collation: { locale: LocaleTag; rules: string; numeric: boolean; version: string } };
}

export interface FileSearchOptions {
  /** The caller's interface language, when their context has one. */
  locale?: LocaleTag;
  /** The page size when the caller names none. 100 unless given. */
  pageSize?: number;
  /** Other spellings of a name, from a deployment's own table. None ships with the workspace. */
  aliases?: AliasProvider;
  /** The text service to order by. The runtime's own unless a test or a deployment gives another. */
  text?: ITextService;
}

function tagOf(value: string | undefined, what: string): LocaleTag | undefined {
  if (value === undefined) return undefined;
  const tag = canonicalize(value);
  if (!tag) throw new WorkspaceError("invalid_input", `"${value}" is not a language tag. ${what} is a BCP 47 tag such as en-US, zh-CN or de-DE-u-co-phonebk.`, { detail: { field: what === "The collation" ? "collation" : "language" } });
  return tag;
}

/** The searchable texts of one file: its name in its own language, then its aliases, each named as one. */
function textsOf(file: FileView, preferred: LocaleTag, aliases?: AliasProvider): IndexedText[] {
  const language = contentLanguage(file.name, preferred);
  const others = [...(file.importName && file.importName !== file.name ? [file.importName] : []), ...aliases?.(file.name, language) ?? []];
  return [indexText("name", file.name, language), ...others.map((alias) => indexText("alias", alias, contentLanguage(alias, preferred)))];
}

/**
 * One page of the files in `views`, which are already the caller's own view of the catalog: nothing here can add a
 * file to it. Files in Trash are left out, as `drive.file.list` leaves them out.
 */
export function searchFiles(views: readonly FileView[], input: FileSearchInput, options: FileSearchOptions = {}): FileSearchResult {
  const service = options.text ?? runtimeText;
  const reader = options.locale ?? FALLBACK_LANGUAGE;
  const by = input.sort ?? "name";
  const order = input.order ?? (by === "name" ? "asc" : "desc");
  const collation = service.collation(tagOf(input.collation, "The collation") ?? reader, { numeric: true });
  const language = tagOf(input.language, "The language") ?? reader;
  const asked = (input.query ?? "").trim();
  if (service.count(asked) > LONGEST_QUESTION) throw new WorkspaceError("invalid_input", `A question is at most ${LONGEST_QUESTION} characters.`, { detail: { field: "query" } });
  const limit = input.limit ?? options.pageSize ?? DEFAULT_PAGE_SIZE;
  if (!Number.isInteger(limit) || limit < 1 || limit > LARGEST_PAGE_SIZE) throw new WorkspaceError("invalid_input", `A page holds between 1 and ${LARGEST_PAGE_SIZE} files.`, { detail: { field: "limit" } });

  if (input.labelField && !input.labelId) {
    throw new WorkspaceError("invalid_input", "Filtering by labelField requires labelId.", { detail: { field: "labelField" } });
  }
  const query = searchQuery(asked);
  const everything = views as FileView[];
  const trashed = trashedIds(everything);
  const found: { file: FileView; hit?: IndexedText }[] = [];
  for (const file of everything) {
    if (trashed.has(file.id)) continue;
    if (input.folder !== undefined && file.parentId !== input.folder) continue;
    if (!matchesLabelFilter(file.labels, input.labelId, input.labelField)) continue;
    if (query.empty) { found.push({ file }); continue; }
    const hit = query.match(textsOf(file, language, options.aliases));
    if (hit) found.push({ file, hit });
  }

  const direction = order === "asc" ? 1 : -1;
  // The id is compared as it is written. No language's rules for case or accents ever decide between two ids.
  const compare = by === "name"
    ? (name: string, id: string, otherName: string, otherId: string) => direction * (collation.compare(name, otherName) || byCodeUnit(id, otherId))
    : (at: number, id: string, otherAt: number, otherId: string) => direction * (at - otherAt || byCodeUnit(id, otherId));
  const keyOf = ({ file }: { file: FileView }): [never, string] => [(by === "name" ? file.name : file.modifiedAt) as never, file.id];
  found.sort((left, right) => compare(...keyOf(left), ...keyOf(right)));

  // Everything the order and the answer depend on. A cursor made under one of these is no place under another.
  const context = sortContext({
    by, order, collation: collation.id, query: query.text, language: query.empty ? undefined : language, folder: input.folder,
    ...(input.labelId ? { labelId: input.labelId } : {}),
    ...(input.labelField ? { labelField: JSON.stringify(input.labelField) } : {}),
    aliases: options.aliases ? "provider" : undefined,
  });
  const page = pageOf(found, {
    context, limit, cursor: input.cursor,
    position: (entry): CursorValue[] => keyOf(entry),
    compare: (entry, [value, id]) => {
      if (typeof id !== "string" || typeof value !== (by === "name" ? "string" : "number")) throw new WorkspaceError("invalid_input", "This is not a cursor. Use the nextCursor of the page before, as it was given.");
      return compare(...keyOf(entry), value as never, id);
    },
  });
  return {
    files: page.items.map(({ file, hit }) => ({
      id: file.id, name: file.name, kind: file.kind, parentId: file.parentId, ...(file.driveId ? { driveId: file.driveId } : {}),
      modifiedAt: file.modifiedAt, mine: file.owner.me, role: file.role, ...(file.firstDaySample && { firstDaySample: file.firstDaySample }),
      ...(file.labels?.length ? { labels: file.labels } : {}),
      ...(hit ? { matched: { field: hit.field === "name" ? "name" as const : "alias" as const, language: hit.language, ...(hit.field === "name" ? {} : { alias: hit.original }) } } : {}),
    })),
    ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
    sort: { by, order, collation: { locale: collation.locale, rules: collation.rules, numeric: collation.numeric, version: collation.version } },
  };
}

/** `drive.file.search` as programs see it. The module adds what all its capabilities share and how it runs. */
export const fileSearchDefinition = {
  id: "drive.file.search",
  acts: [{ act: "reach", resource: "drive.file" }],
  description: "Finds the caller's files by name and lists them in a stated order, page by page: their own and those shared with them, without Trash. Every piece of the question must begin a word of the name, as the name's own language cuts its words: Chinese, Japanese and Korean by their words, case and accents as each language compares them. Names are never changed; a hit by another spelling says so in matched. Without a question it lists everything, or one folder's content. The answer names the collation it sorted by. For the next page send nextCursor as cursor with the same question, sorting and collation; a cursor from another order, language or release of the sorting rules is refused with detail.reason cursor_expired, and the caller starts again without it.",
  input: {
    type: "object", additionalProperties: false,
    properties: {
      query: { type: "string", maxLength: 2000, description: "What to find in the names. Left out or empty, every file is listed.", examples: ["quarterly report"] },
      folder: { type: ["string", "null"], description: "Only what is directly in this folder or shared drive, by its id; null for the top. Left out, everywhere." },
      labelId: { type: "string", minLength: 1, description: "Only files with this organization classification label attached." },
      labelField: labelFieldFilterSchema,
      sort: { enum: ["name", "modifiedAt"], description: "What to order by. name is the default." },
      order: { enum: ["asc", "desc"], description: "asc or desc. Names default to asc, modifiedAt to desc, the latest first." },
      collation: { type: "string", description: "The language whose order names are sorted by, as a BCP 47 tag, which may name rules: zh-CN, sv-SE, de-DE-u-co-phonebk. Left out, the caller's interface language.", examples: ["zh-CN"] },
      language: { type: "string", description: "The language names are searched in where their script does not say, as a BCP 47 tag. Left out, the caller's interface language." },
      limit: { type: "integer", minimum: 1, maximum: LARGEST_PAGE_SIZE, description: "How many files at most. Left out, 100." },
      cursor: { type: "string", description: "nextCursor of the page before, as it was given." },
    },
    examples: [{ query: "report", limit: 20 }, { sort: "modifiedAt", folder: null }],
  },
  output: {
    type: "object", required: ["files", "sort"],
    properties: {
      files: {
        type: "array",
        items: {
          type: "object", required: ["id", "name", "kind", "parentId", "modifiedAt", "mine", "role"],
          properties: {
            id: { type: "string" }, name: { type: "string", description: "The name as it was written." }, kind: { type: "string" }, parentId: { type: ["string", "null"] }, driveId: { type: "string" },
            modifiedAt: { type: "number", description: "When it last changed, in milliseconds since 1970 UTC." }, mine: { type: "boolean" }, firstDaySample: fileEntrySchema.properties.firstDaySample, role: { enum: ["viewer", "commenter", "editor", "manager"] },
            labels: { type: "array", items: fileLabelSummarySchema, description: "Organization classification labels attached to the file." },
            matched: {
              type: "object", required: ["field", "language"], description: "With a question: what the file was found by.",
              properties: { field: { enum: ["name", "alias"] }, language: { type: "string", description: "The language the text was searched in." }, alias: { type: "string", description: "The other spelling that matched, when it was not the name." } },
            },
          },
        },
      },
      nextCursor: { type: "string", description: "Present when more files follow." },
      sort: {
        type: "object", required: ["by", "order", "collation"],
        properties: {
          by: { enum: ["name", "modifiedAt"] }, order: { enum: ["asc", "desc"] },
          collation: {
            type: "object", required: ["locale", "rules", "numeric", "version"],
            properties: {
              locale: { type: "string", description: "The locale that was applied." }, rules: { type: "string", description: "CLDR's name of the rules, such as default, pinyin or phonebk." },
              numeric: { type: "boolean", description: "Whether digits are ordered by their value, 2 before 10." }, version: { type: "string", description: "The release of the collation data." },
            },
          },
        },
      },
    },
    examples: [{
      files: [{ id: "file-1", name: "Quarterly report", kind: "doc", parentId: null, modifiedAt: 1767225600000, mine: true, role: "manager", matched: { field: "name", language: "en-US" } }],
      sort: { by: "name", order: "asc", collation: { locale: "en-US", rules: "default", numeric: true, version: "icu-78.3/cldr-48.0/unicode-17.0" } },
    }],
  },
} satisfies Pick<CapabilityDefinition, "acts" | "id" | "description" | "input" | "output">;
