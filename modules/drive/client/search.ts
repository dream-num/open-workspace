import { emptyFileQuery, formatFileQuery, parseFileQuery, type FileQuery } from "@open-workspace/core/file-query";

/*
 * Drive's search on the page (DS1): the address of a search, the date presets of the Modified filter, the person's
 * recent searches and how close a name is to what was asked. The query itself is platform/core/src/file-query.ts,
 * read the same way by drive.file.search.
 */

/** The page of results, as Google Drive keeps its search in the address (`/drive/search?q=`). */
export const searchHref = (query: FileQuery) => `#/search?${new URLSearchParams({ q: formatFileQuery(query) }).toString()}`;

/** The query an address holds, or undefined when it is no search. */
export function searchOf(route: string): FileQuery | undefined {
  const [path, search = ""] = route.split("?");
  if (path !== "/search") return undefined;
  return parseFileQuery(new URLSearchParams(search).get("q") ?? "");
}

/**
 * What a line typed in the search box asks, over the search already open: the line's words replace the words, a filter
 * written in the line replaces that filter, and the other filters, set by chips, stay.
 */
export function typedOver(line: string, current: FileQuery = emptyFileQuery()): FileQuery {
  const typed = parseFileQuery(line);
  const merged: FileQuery = { ...current, words: typed.words, title: typed.title };
  for (const [key, value] of Object.entries(typed) as [keyof FileQuery, unknown][]) {
    if (key !== "words" && key !== "title" && value !== undefined) (merged as unknown as Record<string, unknown>)[key] = value;
  }
  if (typed.owner && !typed.notOwner) delete merged.notOwner;
  return merged;
}

/** What the search box shows of a query: its words. The filters are shown as chips. */
export const wordsText = (query: FileQuery) => formatFileQuery({ ...emptyFileQuery(), words: query.words, title: query.title });

/* ---- days ---- */

const pad = (value: number) => String(value).padStart(2, "0");
/** A day as a plain date, `YYYY-MM-DD`, where the person is. */
export const plainDate = (day: Date) => `${day.getFullYear()}-${pad(day.getMonth() + 1)}-${pad(day.getDate())}`;
/** When a plain date began in the browser's time zone. */
export function startOfLocalDay(date: string) {
  const [year, month, day] = date.split("-").map(Number);
  return new Date(year, month - 1, day).getTime();
}

/** The presets of the Modified filter, those of the reference product. */
export const modifiedPresets = ["today", "week", "month", "year", "lastYear"] as const;
export type ModifiedPreset = (typeof modifiedPresets)[number];

/** The days a preset covers, as the filter writes them: Today is `after:` today, Last year is the whole year before. */
export function presetRange(preset: ModifiedPreset, now = new Date()): Pick<FileQuery, "after" | "before"> {
  const days = (count: number) => plainDate(new Date(now.getFullYear(), now.getMonth(), now.getDate() - count));
  if (preset === "today") return { after: days(0) };
  if (preset === "week") return { after: days(7) };
  if (preset === "month") return { after: days(30) };
  if (preset === "year") return { after: `${now.getFullYear()}-01-01` };
  return { after: `${now.getFullYear() - 1}-01-01`, before: `${now.getFullYear()}-01-01` };
}

/** Which preset a query's days are, or `custom` for other days, or undefined for none. */
export function presetOf(query: FileQuery, now = new Date()): ModifiedPreset | "custom" | undefined {
  if (!query.after && !query.before) return undefined;
  return modifiedPresets.find((preset) => {
    const range = presetRange(preset, now);
    return range.after === query.after && range.before === query.before;
  }) ?? "custom";
}

/* ---- recent searches ---- */

const RECENT = "ow.drive.recentSearches";
const KEPT = 5;

/** The person's last searches on this browser, newest first; each is a query line. */
export function recentSearches(scope: string): string[] {
  try {
    const kept = JSON.parse(localStorage.getItem(RECENT) ?? "{}") as Record<string, string[]>;
    return Array.isArray(kept[scope]) ? kept[scope].filter((entry) => typeof entry === "string").slice(0, KEPT) : [];
  } catch { return []; }
}

export function rememberSearch(scope: string, line: string) {
  const text = line.trim();
  if (!text) return;
  try {
    const kept = JSON.parse(localStorage.getItem(RECENT) ?? "{}") as Record<string, string[]>;
    kept[scope] = [text, ...(kept[scope] ?? []).filter((entry) => entry !== text)].slice(0, KEPT);
    localStorage.setItem(RECENT, JSON.stringify(kept));
  } catch { /* A browser that keeps nothing keeps no recent searches. */ }
}

/* ---- relevance ---- */

/**
 * How close a name is to what was asked, for "Most relevant": the whole name, then a name that begins with it, then
 * a name that holds every word, then a file found only by its content.
 */
export function relevance(name: string, asked: string, byName: boolean, locale?: string): number {
  if (!byName) return 0;
  const wanted = asked.trim().toLocaleLowerCase(locale);
  const own = name.toLocaleLowerCase(locale).replace(/\.[^.\s]+$/, "");
  if (wanted && own === wanted) return 3;
  if (wanted && own.startsWith(wanted)) return 2;
  return 1;
}

/** Where the words asked appear in a name, to show them in bold. Pieces are `[text, matched]`. */
export function highlighted(name: string, asked: string, locale?: string): [string, boolean][] {
  const words = [...new Set(asked.toLocaleLowerCase(locale).split(/\s+/).filter(Boolean))];
  if (!words.length) return [[name, false]];
  const chars = [...name];
  let lower = "";
  const charOf: number[] = [];
  for (let index = 0; index < chars.length; index++) {
    const folded = chars[index].toLocaleLowerCase(locale);
    lower += folded;
    for (let offset = 0; offset < folded.length; offset++) charOf.push(index);
  }
  const marks = new Array<boolean>(chars.length).fill(false);
  for (const word of words) {
    for (let at = lower.indexOf(word); at >= 0; at = lower.indexOf(word, at + word.length)) {
      for (let pos = at; pos < at + word.length; pos++) marks[charOf[pos]] = true;
    }
  }
  const pieces: [string, boolean][] = [];
  for (let index = 0; index < chars.length; index++) {
    const last = pieces.at(-1);
    if (last && last[1] === marks[index]) last[0] += chars[index];
    else pieces.push([chars[index], marks[index]]);
  }
  return pieces;
}
