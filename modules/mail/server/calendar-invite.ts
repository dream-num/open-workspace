import type { MailCalendarInvite } from "@open-workspace/mail-contracts";

/*
 * Pure RFC 5545 iCalendar invitation extractor for Web Mail (BP22: Company inboxes and calendars).
 * Extracts VEVENT metadata from text/calendar attachments or inline iTIP parts without importing modules/calendar.
 */

function unfold(raw: string): string[] {
  return raw.replace(/\r\n[ \t]/g, "").replace(/\n[ \t]/g, "").split(/\r?\n/);
}

function unescapeText(value: string): string {
  return value.replace(/\\n/gi, "\n").replace(/\\,/g, ",").replace(/\\;/g, ";").replace(/\\\\/g, "\\").trim();
}

export function parseCalendarInvite(raw: string): MailCalendarInvite | undefined {
  if (!raw || !raw.includes("BEGIN:VCALENDAR") || !raw.includes("BEGIN:VEVENT")) return undefined;
  const lines = unfold(raw);
  let method = "REQUEST";
  let inEvent = false;
  let uid = "";
  let summary = "";
  let start: string | undefined;
  let end: string | undefined;
  let location: string | undefined;
  let organizer: string | undefined;

  for (const line of lines) {
    if (line === "BEGIN:VEVENT") { inEvent = true; continue; }
    if (line === "END:VEVENT") { inEvent = false; continue; }
    const colon = line.indexOf(":");
    if (colon < 0) continue;
    const key = line.slice(0, colon).split(";")[0].trim().toUpperCase();
    const value = line.slice(colon + 1).trim();
    if (!inEvent && key === "METHOD" && value) method = value.toUpperCase();
    if (!inEvent) continue;
    if (key === "UID" && !uid) uid = value;
    else if (key === "SUMMARY" && !summary) summary = unescapeText(value);
    else if (key === "DTSTART" && !start) start = value;
    else if (key === "DTEND" && !end) end = value;
    else if (key === "LOCATION" && !location) location = unescapeText(value);
    else if (key === "ORGANIZER" && !organizer) organizer = value.replace(/^mailto:/i, "").trim().toLowerCase();
  }
  if (!uid && !summary) return undefined;
  return {
    uid: uid || "event",
    method,
    summary: summary || "Calendar invitation",
    ...(start ? { start } : {}),
    ...(end ? { end } : {}),
    ...(location ? { location } : {}),
    ...(organizer ? { organizer } : {}),
    raw,
  };
}
