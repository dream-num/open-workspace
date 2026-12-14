import { calendarDays, isPlainDate, plainDate } from "@open-workspace/intl/time";
import type { MailFolder, MailSearch } from "@open-workspace/mail-contracts";

/*
 * What the search box of Web Mail means (MAIL-027), with Gmail's operators: from:, to:, subject:, after: and before:
 * with a date as 2024/01/31, has:attachment and -has:attachment, in:inbox, in:sent, in:drafts and in:anywhere; a value
 * in quotes or parentheses keeps its spaces; every other word is looked for anywhere. Without in:, the whole mailbox
 * is searched, as Gmail searches all mail.
 */

export type SearchQuery = Omit<MailSearch, "limit" | "position">;

const folders: Record<string, MailFolder> = { inbox: "inbox", sent: "sent", drafts: "drafts", draft: "drafts", anywhere: "all", all: "all" };

/** A date as Gmail writes it in a search, 2024/01/31 or 2024-01-31, as the start of that day here. */
function dayOf(value: string, zone: string): number | undefined {
  const match = /^(\d{4})[/-](\d{1,2})[/-](\d{1,2})$/.exec(value);
  if (!match) return undefined;
  const [year, month, day] = match.slice(1).map(Number);
  const date = plainDate({ year, month, day });
  return isPlainDate(date) ? calendarDays(zone).start(date) : undefined;
}
const dayText = (time: number, zone: string) => calendarDays(zone).day(time).replaceAll("-", "/");

/** Reads what a person typed into what the server is asked. */
export function parseSearch(input: string, zone: string): SearchQuery {
  const query: SearchQuery = { folder: "all" };
  const words: string[] = [];
  const tokens = input.match(/-?[a-z]+:(?:"[^"]*"|\([^)]*\)|\S+)|"[^"]*"|\S+/gi) ?? [];
  for (const token of tokens) {
    const match = /^(-?)([a-z]+):(.*)$/i.exec(token);
    const value = match?.[3].replace(/^"(.*)"$|^\((.*)\)$/, (_whole, quoted?: string, grouped?: string) => quoted ?? grouped ?? "").trim() ?? "";
    const operator = match?.[2].toLowerCase();
    if (operator === "from" || operator === "to" || operator === "subject" || operator === "body") { if (value) query[operator] = value; continue; }
    if (operator === "after" || operator === "before") {
      const time = dayOf(value, zone);
      if (time !== undefined) { query[operator] = time; continue; }
    }
    if (operator === "has" && value.toLowerCase() === "attachment") { query.hasAttachment = match![1] !== "-"; continue; }
    if (operator === "in" && folders[value.toLowerCase()]) { query.folder = folders[value.toLowerCase()]; continue; }
    words.push(token.replace(/^"(.*)"$/, "$1"));
  }
  if (words.length) query.text = words.join(" ");
  return query;
}

const quote = (value: string) => /\s/.test(value) ? `(${value})` : value;

/** Writes a query back as the search box shows it, so that the options and the box say the same. */
export function searchText(query: SearchQuery, zone: string): string {
  const parts: string[] = [];
  for (const key of ["from", "to", "subject", "body"] as const) if (query[key]?.trim()) parts.push(`${key}:${quote(query[key]!.trim())}`);
  if (query.after !== undefined) parts.push(`after:${dayText(query.after, zone)}`);
  if (query.before !== undefined) parts.push(`before:${dayText(query.before, zone)}`);
  if (query.hasAttachment !== undefined) parts.push(`${query.hasAttachment ? "" : "-"}has:attachment`);
  if (query.folder && query.folder !== "all") parts.push(`in:${query.folder}`);
  if (query.text?.trim()) parts.push(query.text.trim());
  return parts.join(" ");
}

/** Whether a query asks anything beyond where to look. */
export const asksSomething = (query: SearchQuery) => Object.entries(query).some(([key, value]) => key !== "folder" && value !== undefined && value !== "");
