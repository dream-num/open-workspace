import { calendarOccurrenceDue } from "@open-workspace/core/calendar-occurrence";
import { calendarDay, meetingRequest } from "./draft-bindings.ts";
import { automaticStart, chineseWallTime, manualStart, meetingStart, ordinalWeek, quotedMaterial, recurringStart } from "./starter-words.zh-CN.ts";
import { clarify } from "./draft-clarification.ts";

type Start =
  | { kind: "manual" }
  | { kind: "schedule"; cron?: string; day?: ReturnType<typeof calendarDay> }
  | { kind: "event"; event?: string; meeting?: ReturnType<typeof meetingRequest> };

function englishWallTime(text: string) {
  const clause = text.split(/[,;\n]/, 1)[0];
  const match = /^(?:please )?(?:(?:every )?(sunday|monday|tuesday|wednesday|thursday|friday|saturday|weekdays?)|every day|daily|(?:monthly on|every month on) (?:the )?(\d{1,2})(?:st|nd|rd|th)?)\s+(?:at )?(\d{1,2})(?::(\d\d))?(?:\s*(am|pm))?\b/i.exec(clause);
  if (!match || /^(?:[:\d]|\s+(?:to|and|or|through)\b)/i.test(clause.slice(match[0].length))) return;
  const [, name, day, hours, minutes, period] = match;
  const weekday = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"].indexOf(name?.toLowerCase());
  if (period && (+hours < 1 || +hours > 12)) return;
  const hour = period ? +hours % 12 + (period.toLowerCase() === "pm" ? 12 : 0) : +hours;
  return { hour, minute: Number(minutes ?? 0), day: day ? Number(day) : undefined, week: name ? weekday < 0 ? "1-5" : String(weekday) : undefined };
}

/** A wall clock describes the starter. It never supplies a date or a deadline to an action. */
function schedule(text: string) {
  if (ordinalWeek.test(text) || /\b(?:first|second|third|fourth|last) (?:mon|tues|wednes|thurs|fri|satur|sun)day (?:of|each|every) (?:the )?month/i.test(text)) {
    // Restricting both month-day and weekday in cron is a union, not an ordinal weekday.
    clarify("schedule");
  }
  const time = chineseWallTime(text) ?? englishWallTime(text);
  if (!time) return;
  const { hour, minute, day, week } = time;
  if (!(hour >= 0 && hour < 24 && minute >= 0 && minute < 60) || day !== undefined && !(day >= 1 && day <= 31)) clarify("schedule");
  return [minute, hour, day ?? "*", "*", week ?? "*"].join(" ");
}

/** Keep the same discriminator for catalog selection, constrained generation and validation. */
export function starterRequest(description: string, events: ReadonlyMap<string, unknown>): Start | undefined {
  const text = description.replace(quotedMaterial, " ").trim();
  const meeting = meetingRequest(text);
  if (meeting.offset || meetingStart.test(text) || /^(?:please )?(?:\d+ (?:minutes?|hours?|days?) )?(?:before|after)\b.{0,32}\b(?:meetings?|events?)\b/i.test(text)) {
    return { kind: "event", event: calendarOccurrenceDue.type, meeting };
  }
  if (recurringStart.test(text) || /^(?:please )?(?:every (?:weekdays?|day|week|month|monday|tuesday|wednesday|thursday|friday|saturday|sunday)|daily|weekly|monthly)\b/i.test(text)) {
    return { kind: "schedule", cron: schedule(text), day: calendarDay(text) };
  }
  if (manualStart.test(text) || /\b(?:manually|manual (?:start|trigger|flow)|when I (?:run|start|click)|on demand)\b/i.test(text)) return { kind: "manual" };
  if (events.has("mail.message.arrived") && /^(?:when|whenever|each time)\s+(?:(?:an?|new|incoming)\s+)*(?:emails?|mail)\s+(?:arrives?|is received|are received)\b/i.test(text)) {
    return { kind: "event", event: "mail.message.arrived" };
  }
  if (automaticStart.test(text) || /^(when|whenever|each time)\b.{0,64}\b(arrives?|received|created|updated|edited|changes?)\b/i.test(text)) return { kind: "event" };
}
