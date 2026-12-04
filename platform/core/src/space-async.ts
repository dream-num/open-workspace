import type { JsonSchema } from "./capability.ts";
import type { TimeZoneId } from "./localization.ts";
import { defaultWallClock, DEFAULT_WORKING_DAYS, DEFAULT_WORKING_HOURS } from "./space-meeting.ts";

/*
 * Asynchronous work in a Chat space (CA7; requirements-agent-host, AGH-260 to AGH-262; HAT-96 to HAT-98).
 *
 * Pure types, bounds, JSON schemas, and deterministic helpers shared between Chat's server, client, and database:
 * - Polls in Chat (AGH-260): built for people and programs first with no agent or model required; 2 to 10 options,
 *   single or multiple choice, named or anonymous, optional closing time with live tallies and automatic closing.
 * - Short surveys (AGH-261): up to 10 choice or text questions answered privately; anonymous surveys keep no author
 *   identity alongside answers and never expose who answered what to anyone (managers, admins, or the agent's person).
 * - Daily stand-up (AGH-262): scheduled on working days via G4 business calendars, asks active participants, reminds
 *   once, leaves out people who are off by their calendar, and posts the compiled digest at cut-off.
 */

/** Model use for optional space async-work summarization (surveys and stand-ups). */
export const CHAT_SPACE_ASYNC_USE = "chat.spaceAsync";

/** Bounds from requirements-agent-host section 8. */
export const POLL_OPTION_MIN = 2;
export const POLL_OPTION_MAX = 10;
export const SURVEY_QUESTION_MAX = 10;

export const STANDUP_DEFAULTS = {
  time: "09:30",
  cutoffMinutes: 60,
  remindAfterMinutes: 30,
  questions: [
    "What did you finish yesterday?",
    "What are you working on today?",
    "Any blockers?",
  ] as readonly string[],
} as const;

export const pollStates = ["open", "closed"] as const;
export type PollState = (typeof pollStates)[number];

export const surveyQuestionKinds = ["choice", "text"] as const;
export type SurveyQuestionKind = (typeof surveyQuestionKinds)[number];

export const standupRoundStates = ["collecting", "compiled"] as const;
export type StandupRoundState = (typeof standupRoundStates)[number];

export interface ChatPollOptionView {
  index: number;
  text: string;
  count: number;
  /** Present only for named polls (`anonymous: false`); always omitted for anonymous polls. */
  voters?: string[];
}

export interface ChatPollView {
  id: string;
  conversation: string;
  thread?: string;
  messageId: string;
  question: string;
  options: ChatPollOptionView[];
  multiple: boolean;
  anonymous: boolean;
  state: PollState;
  createdBy: string;
  createdByAgent?: boolean;
  closesAt?: number;
  closedAt?: number;
  closedBy?: string;
  resultMessageId?: string;
  totalVoters: number;
  /** Present only for named polls (`anonymous: false`); omitted for anonymous polls so votes remain unlinked. */
  myVotes?: number[];
  hasVoted: boolean;
  createdAt: number;
}

export interface ChatSurveyQuestion {
  id: string;
  prompt: string;
  kind: SurveyQuestionKind;
  options?: string[];
  multiple?: boolean;
  required?: boolean;
}

export interface ChatSurveyChoiceTally {
  index: number;
  text: string;
  count: number;
  /** Present only for named surveys; always omitted for anonymous surveys. */
  voters?: string[];
}

export interface ChatSurveyQuestionSummary {
  questionId: string;
  prompt: string;
  kind: SurveyQuestionKind;
  responseCount: number;
  choices?: ChatSurveyChoiceTally[];
  /** Written answers in random/UUID order with no author metadata. */
  textAnswers?: string[];
  /** Present only for named surveys (`anonymous: false`); never present for anonymous surveys. */
  namedTextAnswers?: { respondent: string; text: string }[];
  /** Optional summary of written answers. */
  summary?: string;
}

export interface ChatSurveyView {
  id: string;
  conversation: string;
  thread?: string;
  messageId: string;
  title: string;
  description?: string;
  anonymous: boolean;
  state: PollState;
  questions: ChatSurveyQuestion[];
  responseCount: number;
  hasAnswered: boolean;
  createdBy: string;
  createdByAgent?: boolean;
  closesAt?: number;
  closedAt?: number;
  closedBy?: string;
  resultMessageId?: string;
  compiled?: ChatSurveyQuestionSummary[];
  overview?: string;
  createdAt: number;
}

export interface SpaceStandupConfigView {
  conversation: string;
  enabled: boolean;
  time: string;
  cutoffMinutes: number;
  remindAfterMinutes: number;
  questions: string[];
  /** Empty means all active non-guest members of the space. */
  participants: string[];
  businessCalendar?: string;
  timeZone?: string;
  updatedBy?: string;
  updatedAt?: number;
  version: number;
}

export interface StandupAnswerEntry {
  question: string;
  answer: string;
}

export interface StandupParticipantEntry {
  user: string;
  submittedAt: number;
  answers: StandupAnswerEntry[];
  blockers?: string;
}

export interface SpaceStandupRoundView {
  id: string;
  conversation: string;
  date: string;
  state: StandupRoundState;
  questions: string[];
  expected: string[];
  responded: string[];
  missing: string[];
  messageId?: string;
  askedAt: number;
  remindAt: number;
  cutoffAt: number;
  compiledAt?: number;
  myPrompt?: {
    promptedAt: number;
    remindedAt?: number;
    submittedAt?: number;
    answers?: StandupAnswerEntry[];
    blockers?: string;
  };
  /** Populated once compiled (or for the caller's own entry while collecting). */
  entries?: StandupParticipantEntry[];
  digest?: string;
}

// -----------------------------------------------------------------------------------------------------------------
// JSON schemas (flat object schemas, no top-level oneOf/anyOf/allOf).

export const chatPollOptionViewSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["index", "text", "count"],
  properties: {
    index: { type: "integer", minimum: 0 },
    text: { type: "string" },
    count: { type: "integer", minimum: 0 },
    voters: { type: "array", items: { type: "string" }, description: "Named polls only; omitted on anonymous polls." },
  },
};

export const chatPollViewSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["id", "conversation", "messageId", "question", "options", "multiple", "anonymous", "state", "createdBy", "totalVoters", "hasVoted", "createdAt"],
  properties: {
    id: { type: "string" },
    conversation: { type: "string" },
    thread: { type: "string" },
    messageId: { type: "string" },
    question: { type: "string" },
    options: { type: "array", items: chatPollOptionViewSchema },
    multiple: { type: "boolean" },
    anonymous: { type: "boolean" },
    state: { type: "string", enum: [...pollStates] },
    createdBy: { type: "string" },
    createdByAgent: { type: "boolean" },
    closesAt: { type: "integer" },
    closedAt: { type: "integer" },
    closedBy: { type: "string" },
    resultMessageId: { type: "string" },
    totalVoters: { type: "integer", minimum: 0 },
    myVotes: { type: "array", items: { type: "integer", minimum: 0 } },
    hasVoted: { type: "boolean" },
    createdAt: { type: "integer" },
  },
};

export const chatSurveyQuestionSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["id", "prompt", "kind"],
  properties: {
    id: { type: "string", minLength: 1, maxLength: 100 },
    prompt: { type: "string", minLength: 1, maxLength: 500 },
    kind: { type: "string", enum: [...surveyQuestionKinds] },
    options: { type: "array", minItems: POLL_OPTION_MIN, maxItems: POLL_OPTION_MAX, items: { type: "string", minLength: 1, maxLength: 200 } },
    multiple: { type: "boolean" },
    required: { type: "boolean" },
  },
};

export const chatSurveyQuestionSummarySchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["questionId", "prompt", "kind", "responseCount"],
  properties: {
    questionId: { type: "string" },
    prompt: { type: "string" },
    kind: { type: "string", enum: [...surveyQuestionKinds] },
    responseCount: { type: "integer", minimum: 0 },
    choices: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["index", "text", "count"],
        properties: {
          index: { type: "integer", minimum: 0 },
          text: { type: "string" },
          count: { type: "integer", minimum: 0 },
          voters: { type: "array", items: { type: "string" } },
        },
      },
    },
    textAnswers: { type: "array", items: { type: "string" } },
    namedTextAnswers: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["respondent", "text"],
        properties: { respondent: { type: "string" }, text: { type: "string" } },
      },
    },
    summary: { type: "string" },
  },
};

export const chatSurveyViewSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["id", "conversation", "messageId", "title", "anonymous", "state", "questions", "responseCount", "hasAnswered", "createdBy", "createdAt"],
  properties: {
    id: { type: "string" },
    conversation: { type: "string" },
    thread: { type: "string" },
    messageId: { type: "string" },
    title: { type: "string" },
    description: { type: "string" },
    anonymous: { type: "boolean" },
    state: { type: "string", enum: [...pollStates] },
    questions: { type: "array", items: chatSurveyQuestionSchema },
    responseCount: { type: "integer", minimum: 0 },
    hasAnswered: { type: "boolean" },
    createdBy: { type: "string" },
    createdByAgent: { type: "boolean" },
    closesAt: { type: "integer" },
    closedAt: { type: "integer" },
    closedBy: { type: "string" },
    resultMessageId: { type: "string" },
    compiled: { type: "array", items: chatSurveyQuestionSummarySchema },
    overview: { type: "string" },
    createdAt: { type: "integer" },
  },
};

export const spaceStandupConfigSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["conversation", "enabled", "time", "cutoffMinutes", "remindAfterMinutes", "questions", "participants", "version"],
  properties: {
    conversation: { type: "string" },
    enabled: { type: "boolean" },
    time: { type: "string", pattern: "^([01]\\d|2[0-3]):[0-5]\\d$" },
    cutoffMinutes: { type: "integer", minimum: 5, maximum: 480 },
    remindAfterMinutes: { type: "integer", minimum: 1, maximum: 479 },
    questions: { type: "array", items: { type: "string" } },
    participants: { type: "array", items: { type: "string" } },
    businessCalendar: { type: "string" },
    timeZone: { type: "string" },
    updatedBy: { type: "string" },
    updatedAt: { type: "integer" },
    version: { type: "integer", minimum: 0 },
  },
};

const standupAnswerEntrySchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["question", "answer"],
  properties: {
    question: { type: "string" },
    answer: { type: "string" },
  },
};

export const spaceStandupRoundSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["id", "conversation", "date", "state", "questions", "expected", "responded", "missing", "askedAt", "remindAt", "cutoffAt"],
  properties: {
    id: { type: "string" },
    conversation: { type: "string" },
    date: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" },
    state: { type: "string", enum: [...standupRoundStates] },
    questions: { type: "array", items: { type: "string" } },
    expected: { type: "array", items: { type: "string" } },
    responded: { type: "array", items: { type: "string" } },
    missing: { type: "array", items: { type: "string" } },
    messageId: { type: "string" },
    askedAt: { type: "integer" },
    remindAt: { type: "integer" },
    cutoffAt: { type: "integer" },
    compiledAt: { type: "integer" },
    myPrompt: {
      type: "object",
      additionalProperties: false,
      required: ["promptedAt"],
      properties: {
        promptedAt: { type: "integer" },
        remindedAt: { type: "integer" },
        submittedAt: { type: "integer" },
        answers: { type: "array", items: standupAnswerEntrySchema },
        blockers: { type: "string" },
      },
    },
    entries: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["user", "submittedAt", "answers"],
        properties: {
          user: { type: "string" },
          submittedAt: { type: "integer" },
          answers: { type: "array", items: standupAnswerEntrySchema },
          blockers: { type: "string" },
        },
      },
    },
    digest: { type: "string" },
  },
};

// -----------------------------------------------------------------------------------------------------------------
// Deterministic rule-first helpers (WSA-014, AGH-260, AGH-262).

/** Whether a message mentioning the space agent asks it to create a poll (AGH-260). */
export function asksToCreatePoll(text: string): boolean {
  const cleaned = text.trim();
  if (!cleaned) return false;
  if (/\b(create|make|start|run|post|open)\s+(a\s+)?(anonymous\s+)?(multi(?:ple)?[- ]choice\s+)?poll\b/i.test(cleaned)) return true;
  if (/\bpoll\s*[:：]/i.test(cleaned)) return true;
  if (/(发起|创建|新建|开一个|做一个|来一个).{0,8}(投票|民调)/u.test(cleaned)) return true;
  if (/投票\s*[:：]/u.test(cleaned)) return true;
  return false;
}

/** Whether a message mentioning the space agent asks it to close an open poll. */
export function asksToClosePoll(text: string): boolean {
  const cleaned = text.trim();
  if (!cleaned) return false;
  return /\b(close|end|finish)\s+(the\s+)?poll\b/i.test(cleaned) || /(结束|关闭)(这个|当前)?投票/u.test(cleaned);
}

export interface ParsedPollRequest {
  question: string;
  options: string[];
  multiple: boolean;
  anonymous: boolean;
  closeInMinutes?: number;
}

/**
 * Deterministically parses a member's poll request (e.g. `create a poll: "Lunch?" options: Pizza, Sushi, Tacos closes in 30 minutes`
 * or `poll: Deploy today? Yes / No`). Returns `undefined` if fewer than 2 distinct options can be extracted.
 */
export function parsePollRequest(text: string): ParsedPollRequest | undefined {
  let working = text.replace(/@[^\s,:：]+/g, "").trim();
  if (!working) return undefined;

  const anonymous = /\b(anonymous|anonymously|secret)\b/i.test(working) || /匿名/u.test(working);
  const multiple = /\b(multi(?:ple)?[- ]choice|multiple\s+answers|multiple\s+options|select\s+all)\b/i.test(working) || /多选/u.test(working);

  // Extract closing duration ("closes in 30 minutes", "for 2 hours", "30分钟后结束").
  let closeInMinutes: number | undefined;
  const durationMatch = working.match(/(?:\b(?:closes?\s+in|close\s+after|for|ends?\s+in)\s+(\d+)\s*(min(?:ute)?s?|hr?s?|hours?|days?)\b|(\d+)\s*(分钟|小时|天)(?:后)?(?:结束|截止|关闭)?)/iu);
  if (durationMatch) {
    const amount = Number(durationMatch[1] ?? durationMatch[3]);
    const unit = (durationMatch[2] ?? durationMatch[4] ?? "").toLowerCase();
    if (Number.isFinite(amount) && amount > 0) {
      if (unit.startsWith("h") || unit === "小时") closeInMinutes = amount * 60;
      else if (unit.startsWith("d") || unit === "天") closeInMinutes = amount * 1440;
      else closeInMinutes = amount;
      closeInMinutes = Math.min(43200, Math.max(1, closeInMinutes));
    }
    working = (working.slice(0, durationMatch.index) + " " + working.slice((durationMatch.index ?? 0) + durationMatch[0].length)).trim();
  }

  // Strip leading command verb phrase.
  working = working
    .replace(/^(?:please\s+)?(?:create|make|start|run|post|open)\s+(?:an?\s+)?(?:anonymous\s+)?(?:multi(?:ple)?[- ]choice\s+)?poll\s*(?:about|on|for)?\s*[:：-]?\s*/i, "")
    .replace(/^poll\s*[:：-]\s*/i, "")
    .replace(/^(?:请)?(?:发起|创建|新建|开一个|做一个|来一个)(?:匿名|多选)?(?:投票|民调)\s*[:：-]?\s*/u, "")
    .replace(/^投票\s*[:：-]\s*/u, "")
    .trim();

  // Look for explicit "options:" / "选项:" separator.
  let question = "";
  let rawOptions = "";
  const explicit = working.match(/^(.*?)\s*(?:options?|choices?|选项)\s*[:：]\s*(.+)$/is);
  if (explicit) {
    question = explicit[1].trim();
    rawOptions = explicit[2].trim();
  } else {
    // Look for a question mark separating question and options, or a quoted question.
    const quoted = working.match(/^[""「]([^""」]+)[""」]\s*[,，:：-]?\s*(.+)$/s);
    if (quoted) {
      question = quoted[1].trim();
      rawOptions = quoted[2].trim();
    } else {
      const qmark = working.match(/^(.+?[?？])\s+(.+)$/s);
      if (qmark) {
        question = qmark[1].trim();
        rawOptions = qmark[2].trim();
      } else {
        // Fallback: "A or B" / "A vs B" -> question is the whole prompt, options split by or / vs / | / /
        question = working;
        rawOptions = working;
      }
    }
  }

  question = question.replace(/^[""「]+|[""」]+$/g, "").replace(/\s*[,，;；-]\s*$/, "").trim();
  const splitParts = (raw: string): string[] => {
    const cleaned = raw.replace(/[。.!！]+$/, "").trim();
    if (/[|\n;；]/.test(cleaned)) return cleaned.split(/[|\n;；]+/);
    if (/[,，、]/.test(cleaned)) return cleaned.split(/[,，、]+/);
    if (/\s*\/\s*/.test(cleaned)) return cleaned.split(/\s*\/\s*/);
    if (/\s+(?:or|vs\.?)\s+/i.test(cleaned)) return cleaned.split(/\s+(?:or|vs\.?)\s+/i);
    if (/还是|或者/u.test(cleaned)) return cleaned.split(/还是|或者/u);
    return [];
  };

  const seen = new Set<string>();
  const options: string[] = [];
  for (const part of splitParts(rawOptions)) {
    const item = part
      .replace(/^\s*(?:\d+[.)、]|[-*•])\s*/, "")
      .replace(/^[""「]+|[""」]+$/g, "")
      .replace(/\s*\b(?:anonymous|multiple[- ]choice)\b\s*$/i, "")
      .trim();
    if (!item || seen.has(item.toLowerCase())) continue;
    seen.add(item.toLowerCase());
    options.push(item.slice(0, 200));
    if (options.length >= POLL_OPTION_MAX) break;
  }

  if (options.length < POLL_OPTION_MIN) return undefined;
  if (!question) question = options.join(" / ");
  return {
    question: question.slice(0, 300),
    options,
    multiple,
    anonymous,
    ...(closeInMinutes !== undefined ? { closeInMinutes } : {}),
  };
}

function parseMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(":").map(Number);
  return (h || 0) * 60 + (m || 0);
}

/**
 * Determines whether a participant is off / on leave on `date` (`YYYY-MM-DD`) using ONLY free/busy intervals and
 * working hours (AGH-262, HAT-98, AGP-025 — never reads event titles).
 *
 * Returns true if:
 * 1. Their personal `workingHours` excludes `date`'s weekday (e.g. a part-time schedule where that weekday is off), OR
 * 2. Their merged `busy` spans cover at least 95% of `[dayStartMs, dayEndMs]` (an all-day busy / leave event), OR
 * 3. A single merged busy span covers all of their working hours for that day (e.g. a full-working-day OOO block).
 */
export function isPersonOffOnDay(
  dayStartMs: number,
  dayEndMs: number,
  date: string,
  timeZone: TimeZoneId,
  busy: readonly { start: string | number; end: string | number }[],
  workingHours?: { timeZone: TimeZoneId; workingDays: readonly number[]; hours: readonly { start: string; end: string }[] },
): boolean {
  const zone = workingHours?.timeZone ?? timeZone;
  const noonMs = dayStartMs + Math.floor((dayEndMs - dayStartMs) / 2);
  const local = defaultWallClock(noonMs, zone);
  const workingDays = workingHours?.workingDays ?? DEFAULT_WORKING_DAYS;
  if (workingHours && !workingDays.includes(local.weekday)) return true;

  const spans = busy
    .map((entry) => ({
      start: typeof entry.start === "number" ? entry.start : Date.parse(entry.start),
      end: typeof entry.end === "number" ? entry.end : Date.parse(entry.end),
    }))
    .filter((entry) => Number.isFinite(entry.start) && Number.isFinite(entry.end) && entry.end > entry.start)
    .map((entry) => ({ start: Math.max(dayStartMs, entry.start), end: Math.min(dayEndMs, entry.end) }))
    .filter((entry) => entry.end > entry.start)
    .sort((a, b) => a.start - b.start);

  if (!spans.length) return false;

  // Merge overlapping spans.
  const merged: { start: number; end: number }[] = [];
  for (const span of spans) {
    const last = merged.at(-1);
    if (last && span.start <= last.end) last.end = Math.max(last.end, span.end);
    else merged.push({ ...span });
  }

  // All-day busy event covering >= 95% of the day.
  const dayLength = Math.max(1, dayEndMs - dayStartMs);
  const totalBusy = merged.reduce((sum, span) => sum + (span.end - span.start), 0);
  if (totalBusy / dayLength >= 0.95) return true;

  // Full working-hours block covered by busy spans (e.g. 09:00-17:00 OOO).
  const hours = workingHours?.hours?.length ? workingHours.hours : DEFAULT_WORKING_HOURS;
  const workIntervals: { startMin: number; endMin: number }[] = hours
    .map((slot) => ({ startMin: parseMinutes(slot.start), endMin: parseMinutes(slot.end) }))
    .filter((slot) => slot.endMin > slot.startMin);
  if (!workIntervals.length) return false;

  // Check if every working-hour minute is covered by merged busy spans (approximated on 15-minute grid).
  // Sample each 15-min step inside working hours and verify the local clock date matches `date` or noon's local date.
  const targetDate = local.date || date;
  let checkedPoints = 0;
  let busyPoints = 0;
  for (let ms = dayStartMs; ms < dayEndMs; ms += 15 * 60_000) {
    const wall = defaultWallClock(ms, zone);
    if (wall.date !== targetDate) continue;
    const min = parseMinutes(wall.time);
    const inWork = workIntervals.some((slot) => min >= slot.startMin && min < slot.endMin);
    if (!inWork) continue;
    checkedPoints++;
    if (merged.some((span) => ms >= span.start && ms < span.end)) busyPoints++;
  }
  return checkedPoints > 0 && busyPoints === checkedPoints;
}

/** Formats a poll's closing summary message (never includes voter names for anonymous polls). */
export function formatPollSummary(poll: Pick<ChatPollView, "question" | "options" | "totalVoters" | "anonymous">, locale?: string): string {
  const zh = locale?.toLowerCase().startsWith("zh");
  const lines: string[] = [
    zh ? `**投票已结束**：${poll.question}` : `**Poll closed**: ${poll.question}`,
  ];
  const sorted = [...poll.options].sort((a, b) => b.count - a.count || a.index - b.index);
  const top = sorted[0]?.count ?? 0;
  for (const option of poll.options) {
    const pct = poll.totalVoters > 0 ? Math.round((option.count / poll.totalVoters) * 100) : 0;
    const mark = top > 0 && option.count === top ? " ★" : "";
    lines.push(zh
      ? `- ${option.text}：${option.count} 票（${pct}%）${mark}`
      : `- ${option.text}: ${option.count} ${option.count === 1 ? "vote" : "votes"} (${pct}%)${mark}`);
  }
  lines.push(zh
    ? `共 ${poll.totalVoters} 人参与${poll.anonymous ? "（匿名投票）" : ""}。`
    : `${poll.totalVoters} ${poll.totalVoters === 1 ? "voter" : "voters"} total${poll.anonymous ? " (anonymous poll)" : ""}.`);
  return lines.join("\n");
}

/** Formats a survey's compiled result message (never includes respondent identities for anonymous surveys). */
export function formatSurveySummary(
  survey: Pick<ChatSurveyView, "title" | "anonymous" | "responseCount" | "compiled" | "overview">,
  locale?: string,
): string {
  const zh = locale?.toLowerCase().startsWith("zh");
  const lines: string[] = [
    zh
      ? `**问卷结果**：${survey.title}（${survey.responseCount} 份匿名回复）`.replace(survey.anonymous ? "" : "匿名", "")
      : `**Survey results**: ${survey.title} (${survey.responseCount} ${survey.responseCount === 1 ? "response" : "responses"}${survey.anonymous ? ", anonymous" : ""})`,
  ];
  if (survey.overview?.trim()) lines.push("", survey.overview.trim());
  for (const item of survey.compiled ?? []) {
    lines.push("", `**${item.prompt}**`);
    if (item.kind === "choice" && item.choices) {
      for (const choice of item.choices) {
        const pct = item.responseCount > 0 ? Math.round((choice.count / item.responseCount) * 100) : 0;
        lines.push(zh ? `- ${choice.text}：${choice.count}（${pct}%）` : `- ${choice.text}: ${choice.count} (${pct}%)`);
      }
    } else if (item.kind === "text") {
      if (item.summary?.trim()) lines.push(item.summary.trim());
      if (survey.anonymous) {
        for (const text of item.textAnswers ?? []) lines.push(`- ${text}`);
      } else if (item.namedTextAnswers?.length) {
        for (const entry of item.namedTextAnswers) lines.push(`- ${entry.respondent}: ${entry.text}`);
      } else {
        for (const text of item.textAnswers ?? []) lines.push(`- ${text}`);
      }
      if (!item.summary && !(item.textAnswers?.length) && !(item.namedTextAnswers?.length)) {
        lines.push(zh ? "- 暂无回复" : "- No written responses");
      }
    }
  }
  return lines.join("\n");
}

/** Formats a daily stand-up compiled digest (omits people who are on leave). */
export function formatStandupDigest(
  input: {
    date: string;
    entries: readonly { name: string; answers: readonly StandupAnswerEntry[]; blockers?: string }[];
    missing: readonly string[];
    overview?: string;
  },
  locale?: string,
): string {
  const zh = locale?.toLowerCase().startsWith("zh");
  const lines: string[] = [
    zh ? `**每日站会汇总 · ${input.date}**` : `**Daily stand-up · ${input.date}**`,
  ];
  if (input.overview?.trim()) lines.push("", input.overview.trim());

  const blockers: string[] = [];
  if (!input.entries.length) {
    lines.push("", zh ? "今天暂无人提交站会更新。" : "No stand-up updates were submitted today.");
  } else {
    for (const entry of input.entries) {
      lines.push("", `**${entry.name}**`);
      for (const item of entry.answers) {
        if (item.answer.trim()) lines.push(`- ${item.question}: ${item.answer.trim()}`);
      }
      if (entry.blockers?.trim() && !/^(none|no|n\/a|无|没有)$/i.test(entry.blockers.trim())) {
        blockers.push(`${entry.name}: ${entry.blockers.trim()}`);
      } else {
        // Also detect explicit blocker question answers.
        const blockerAnswer = entry.answers.find((item) => /\bblockers?\b|阻塞|卡点/i.test(item.question));
        if (blockerAnswer && blockerAnswer.answer.trim() && !/^(none|no|n\/a|nothing|无|没有|暂无)$/i.test(blockerAnswer.answer.trim())) {
          blockers.push(`${entry.name}: ${blockerAnswer.answer.trim()}`);
        }
      }
    }
  }

  if (blockers.length) {
    lines.push("", zh ? "**阻塞项**" : "**Blockers**");
    for (const blocker of blockers) lines.push(`- ${blocker}`);
  }
  if (input.missing.length) {
    lines.push("", zh ? `**未提交**：${input.missing.join("、")}` : `**Not checked in**: ${input.missing.join(", ")}`);
  }
  return lines.join("\n");
}
