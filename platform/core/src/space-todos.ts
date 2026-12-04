import type { JsonSchema } from "./capability.ts";
import type { PlainDate } from "./localization.ts";

/*
 * To-dos in a Chat space (CA4; requirements-agent-host, AGH-230 to AGH-234): a space's shared task list granted to its
 * conversation so that access follows membership (as CHAT-041 grants a file), deterministic rules that run before any
 * model (WSA-014, AGH-306), and the shared helpers for check-mark reactions and completion replies. Kept in core so
 * Chat, Todos and Calendar share the contract without importing one another.
 */

/** Who a to-do list may be shared with: a person, a group, or a Chat conversation whose membership it follows (AGH-231). */
export const TODO_LIST_SUBJECT_KINDS = ["user", "group", "chat.conversation"] as const;
export type TodoListSubjectKind = (typeof TODO_LIST_SUBJECT_KINDS)[number];
export interface TodoListSubject { kind: TodoListSubjectKind; id: string }

export const todoListSubjectSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["kind", "id"],
  description: "Whom: a person by user id, a group by id, or a Chat conversation by id so that access follows its membership.",
  properties: {
    kind: { type: "string", enum: [...TODO_LIST_SUBJECT_KINDS] },
    id: { type: "string", minLength: 1, maxLength: 200 },
  },
};

/** Prefix of a Chat space's own shared to-do list id. */
export const SPACE_TODO_LIST_PREFIX = "space:";
export const spaceTodoListId = (conversation: string) => `${SPACE_TODO_LIST_PREFIX}${conversation}`;
export const spaceIdOfTodoList = (list: string): string | undefined =>
  list.startsWith(SPACE_TODO_LIST_PREFIX) && list.length > SPACE_TODO_LIST_PREFIX.length ? list.slice(SPACE_TODO_LIST_PREFIX.length) : undefined;

/** The model use that extracts a commitment from a space message as a pending to-do proposal (AGH-230). */
export const CHAT_SPACE_TODOS_USE = "chat.spaceTodos";

/** Reminder kind for a space to-do: once before it is due, and once when overdue (AGH-232). */
export const spaceTodoReminderKinds = ["before_due", "overdue"] as const;
export type SpaceTodoReminderKind = (typeof spaceTodoReminderKinds)[number];

/** Defaults for space to-do reminders and the weekly list of open items (requirements section 8; AGH-232, AGH-233). */
export const SPACE_TODOS_DEFAULTS = {
  /** Local time (HH:MM in the organization's zone) for date-only "before due" reminders on the due date. */
  dueDayReminderTime: "09:00",
  /** Minutes before a due time (with clock time) to send the before-due reminder; Google Calendar's default. */
  dueTimeReminderMinutes: 30,
  /** Local time (HH:MM in the organization's zone) for the weekly list of open items (section 8). */
  weeklyTime: "09:00",
  /** Day of the week for the weekly list: 1 = Monday (first working day, section 8). */
  weeklyWeekday: 1,
} as const;

/** Check-mark reactions that mark a reminded to-do done when sent by its owner (AGH-234, HAT-86). */
export const CHECK_MARK_EMOJIS = ["\u2705", "\u2611", "\u2714", "\u2713"] as const;
const stripVariation = (emoji: string) => emoji.replace(/\uFE0F/g, "").trim();
export function isCheckMarkEmoji(emoji: string): boolean {
  return (CHECK_MARK_EMOJIS as readonly string[]).includes(stripVariation(emoji));
}

/** Whether a reply to a reminder thread indicates the owner completed the to-do (AGH-234). */
export function isDoneReply(text: string): boolean {
  const cleaned = text.trim();
  if (!cleaned || cleaned.length > 160) return false;
  if (/[?？]\s*$/u.test(cleaned)) return false;
  if (isCheckMarkEmoji(cleaned)) return true;
  if (/\b(not\s+done|not\s+yet|not\s+finished|not\s+completed|haven'?t|didn'?t)\b/iu.test(cleaned)) return false;
  if (/(还没|未完成|没有完成|没做完|还没发)/u.test(cleaned)) return false;
  return /\b(done|all\s+done|completed|finished|sent\s+it|taken\s+care\s+of|wrapped\s+up|marked\s+done)\b/iu.test(cleaned)
    || /^(完成|完成了|已完成|搞定|搞定了|做好了|发了|已发|已发送|已处理)[。!！~～]*$/u.test(cleaned);
}

/**
 * Fast rule-based pre-filter for whether a message may hold a commitment before any model is asked (WSA-014, AGH-230,
 * AGH-306). Questions and empty messages are never commitments.
 */
export function looksLikeCommitment(text: string): boolean {
  const cleaned = text.trim();
  if (!cleaned || cleaned.length < 4 || /[?？]\s*$/u.test(cleaned)) return false;
  return /\b(i'?ll|i\s+will|i'?m\s+going\s+to|i\s+am\s+going\s+to|i\s+promise\s+to|let\s+me|i\s+can\s+(send|share|prepare|write|review|update|finish|handle|deliver|check|follow\s+up|fix|draft|file|submit|schedule|arrange|complete|do))\b/iu.test(cleaned)
    || /(我来|我会|我负责|交给我|我明天|我今天|我这周|我下周|我周[一二三四五六日天]|我星期[一二三四五六日天]|我发|我整理|我跟进|我处理|我提交|我安排)/u.test(cleaned);
}

/** Whether a message mentioning the space agent explicitly asks to turn a message into a to-do (AGH-230, HAT-87). */
export function asksToTrackTodo(text: string): boolean {
  const cleaned = text.trim();
  if (!cleaned) return false;
  return /\b(to-?do|task|action\s+item|track\s+(this|that|it)|remind(\s+me|\s+us)?|add\s+(this|that|it)\s+to\s+(the\s+)?(board|tasks|list))\b/iu.test(cleaned)
    || /(待办|任务|跟进|提醒|加入看板|记一下|记下来)/u.test(cleaned);
}

const WEEKDAYS: Record<string, number> = {
  monday: 1, mon: 1, tuesday: 2, tue: 2, tues: 2, wednesday: 3, wed: 3, thursday: 4, thu: 4, thurs: 4,
  friday: 5, fri: 5, saturday: 6, sat: 6, sunday: 7, sun: 7,
  "\u4e00": 1, "\u4e8c": 2, "\u4e09": 3, "\u56db": 4, "\u4e94": 5, "\u516d": 6, "\u65e5": 7, "\u5929": 7,
};

function addCalendarDays(date: PlainDate, days: number): PlainDate {
  const value = new Date(`${date}T00:00:00Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10) as PlainDate;
}

function isoWeekday(date: PlainDate): number {
  const day = new Date(`${date}T00:00:00Z`).getUTCDay();
  return day === 0 ? 7 : day;
}

/** Resolves a weekday name relative to `referenceDate` (ISO 8601 date YYYY-MM-DD). */
function resolveWeekday(referenceDate: PlainDate, targetWeekday: number, nextWeek: boolean): PlainDate {
  const current = isoWeekday(referenceDate);
  let delta = (targetWeekday - current + 7) % 7;
  if (nextWeek) delta += 7;
  return addCalendarDays(referenceDate, delta);
}

/** Parses a plain due date mentioned in a commitment relative to `referenceDate`. */
export function parseCommitmentDueDate(text: string, referenceDate: PlainDate): PlainDate | undefined {
  const iso = text.match(/\b(\d{4}-\d{2}-\d{2})\b/);
  if (iso) {
    const parsed = new Date(`${iso[1]}T00:00:00Z`);
    if (!Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === iso[1]) return iso[1] as PlainDate;
  }
  if (/\btoday\b/iu.test(text) || /今天/u.test(text)) return referenceDate;
  if (/\btomorrow\b/iu.test(text) || /明天/u.test(text)) return addCalendarDays(referenceDate, 1);
  const enDay = text.match(/\b(next\s+)?(monday|mon|tuesday|tues?|wednesday|wed|thursday|thurs?|friday|fri|saturday|sat|sunday|sun)\b/iu);
  if (enDay) {
    const weekday = WEEKDAYS[enDay[2].toLowerCase()];
    if (weekday) return resolveWeekday(referenceDate, weekday, Boolean(enDay[1]));
  }
  const zhDay = text.match(/(下)?(?:周|星期)([一二三四五六日天])/u);
  if (zhDay) {
    const weekday = WEEKDAYS[zhDay[2]];
    if (weekday) return resolveWeekday(referenceDate, weekday, Boolean(zhDay[1]));
  }
  return undefined;
}

/**
 * Deterministic commitment extraction from a member's message, used by stand-ins and as a fallback parser (AGH-230).
 * Strips leading "I'll" / "I will" / "Let me" / "我来" prefixes and trailing date clauses so the proposed to-do title
 * reads cleanly, while keeping the resolved due date when one was named.
 */
export function extractDeterministicCommitment(text: string, referenceDate: PlainDate): { title: string; due?: PlainDate } | undefined {
  const trimmed = text.trim();
  if (!looksLikeCommitment(trimmed)) return undefined;
  const due = parseCommitmentDueDate(trimmed, referenceDate);
  let title = trimmed
    .replace(/^(i'?ll|i\s+will|i'?m\s+going\s+to|i\s+am\s+going\s+to|i\s+promise\s+to|let\s+me|i\s+can)\s+/iu, "")
    .replace(/^(我来|我会|我负责|交给我来?|我明天|我今天|我这周|我下周|我周[一二三四五六日天]|我星期[一二三四五六日天])\s*/u, "")
    .replace(/\s+(on|by)\s+(next\s+)?(monday|mon|tuesday|tues?|wednesday|wed|thursday|thurs?|friday|fri|saturday|sat|sunday|sun|today|tomorrow|\d{4}-\d{2}-\d{2})\s*[.!]?$/iu, "")
    .replace(/\s+(today|tomorrow)\s*[.!]?$/iu, "")
    .replace(/[.!。！]+$/u, "")
    .trim();
  if (!title) title = trimmed.replace(/[.!。！]+$/u, "").trim();
  if (!title) return undefined;
  if (/^[a-z]/.test(title)) title = title[0].toUpperCase() + title.slice(1);
  return { title: title.slice(0, 200), ...(due ? { due } : {}) };
}
