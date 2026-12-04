import type { ParticipantView } from "./call.ts";
import type { CapabilityAct, CapabilityDefinition, JsonSchema } from "./capability.ts";
import type { EventDefinition } from "./event.ts";
import { resourceRefSchema, type ResourceRef } from "./resource.ts";

/*
 * Meeting agendas and structured hosting (MA5; requirements-agent-host, AGH-140 to AGH-147, HAT-42 to HAT-46;
 * docs/design/agent-host.md, section 15).
 *
 * - An agenda gives a meeting or live call a goal, ordered items (each with owner, minutes budget, status,
 *   optional materials, decisions and action items), parked off-topic points and open items recalled from
 *   previous occurrences (AGH-016, AGH-140, AGH-145, AGH-146).
 * - Timekeeping is computed deterministically from an injectable clock: warnings at 80% and 100% of an item's
 *   budget, closing 5 minutes before the meeting's end, and parking offered after 2 minutes off topic (section 8).
 * - Raised hands are taken strictly in the order raised (`hand` timestamp ascending), lowering each hand as called.
 * - Decisions and action items keep unnamed owners or dates open (RTC-046): nothing is fabricated. A spoken yes
 *   marks an item confirmed in the meeting minutes without confirming a personal to-do by itself.
 * - All capability input schemas are flat objects with no top-level oneOf/anyOf/allOf so MCP tools stay portable.
 */

export const agendaItemStatuses = ["upcoming", "current", "done", "parked"] as const;
export type AgendaItemStatus = (typeof agendaItemStatuses)[number];

export const agendaPhases = ["planned", "opening", "active", "closing", "closed"] as const;
export type MeetingAgendaPhase = (typeof agendaPhases)[number];

/** Defaults from docs/requirements-agent-host.md section 8, each changeable by administrators. */
export const AGENDA_DEFAULTS = {
  /** Percentage of an item's time budget at which the agent gives a time warning (AGH-143). */
  warningPercent: 80,
  /** Minutes before a scheduled meeting's end when closing begins (AGH-143, AGH-147). */
  closingMinutes: 5,
  /** Seconds off topic before the agent offers to park the point (AGH-145). */
  offTopicSeconds: 120,
  /** Default budget for a new agenda item when minutes are omitted. */
  defaultItemMinutes: 10,
  maxItems: 50,
  maxParked: 100,
  maxDecisionsPerItem: 50,
  maxActionsPerItem: 50,
  maxInstructionLength: 2000,
} as const;

export interface AgendaDecision {
  id: string;
  text: string;
  /** True once said aloud and confirmed in the meeting (AGH-146). */
  confirmed: boolean;
  confirmedAt?: number;
  recordedAt: number;
  recordedBy: string;
}

export interface AgendaActionItem {
  id: string;
  text: string;
  /** User id of the owner when explicitly named; omitted when nobody named an owner (RTC-046, HAT-46). */
  owner?: string;
  ownerName?: string;
  /** ISO calendar date (YYYY-MM-DD) when explicitly named; omitted when nobody named a date. */
  dueDate?: string;
  /** Marked confirmed aloud in the meeting; does NOT confirm a personal to-do by itself (AGH-146, AGH-182). */
  confirmed: boolean;
  /** True when the owner themselves accepted this action item aloud in the meeting; still waits for confirmation (AGH-182). */
  acceptedInMeeting?: boolean;
  confirmedAt?: number;
  recordedAt: number;
  recordedBy: string;
}

export interface AgendaItem {
  id: string;
  title: string;
  /** Time budget in minutes (positive integer). */
  minutes: number;
  /** Presenter/owner user id, if named. */
  owner?: string;
  ownerName?: string;
  /** Optional files or resources associated with this item. */
  materials?: ResourceRef[];
  notes?: string;
  status: AgendaItemStatus;
  startedAt?: number;
  endedAt?: number;
  warnedAt?: number;
  overrunWarnedAt?: number;
  decisions: AgendaDecision[];
  actions: AgendaActionItem[];
}

export interface ParkedItem {
  id: string;
  text: string;
  /** User id of the participant who raised the off-topic point (AGH-145, HAT-45). */
  raisedBy?: string;
  raisedByName?: string;
  /** The agenda item active when this point was parked, if any. */
  itemId?: string;
  at: number;
}

export interface PreviousOpenSummary {
  decisions: string[];
  actions: { text: string; owner?: string; ownerName?: string; dueDate?: string; todoId?: string; status?: "pending" | "open" | "done" | "overdue" | "dismissed" }[];
  parked: { text: string; raisedByName?: string }[];
}

/** Structured agenda attached to a Calendar event (AGH-140). */
export interface CalendarEventAgendaItem {
  title: string;
  minutes: number;
  owner?: string;
  ownerName?: string;
  notes?: string;
  materials?: ResourceRef[];
}
export interface CalendarEventAgenda {
  goal?: string;
  items: CalendarEventAgendaItem[];
}

export interface MeetingAgenda {
  workspace: string;
  meeting: string;
  call?: string;
  goal?: string;
  phase: MeetingAgendaPhase;
  currentItemId?: string;
  items: AgendaItem[];
  parked: ParkedItem[];
  previousOpen?: PreviousOpenSummary;
  /** When true, the hosting agent may move on automatically once an item's time ends (AGH-142). */
  autoAdvance: boolean;
  openedAt?: number;
  closedAt?: number;
  closingWarnedAt?: number;
  /** Timestamp when off-topic discussion was detected on the active item (AGH-145). */
  offTopicSince?: number;
  offTopicSuggestedAt?: number;
  revision: number;
  updatedAt: number;
}

export interface RaisedHandEntry {
  participant: string;
  user: { id: string; name: string };
  raisedAt: number;
  handRevision: number;
  /** 1-based queue position (1 is next to be called). */
  position: number;
}

export interface MissingInvitee {
  id: string;
  name: string;
}

export interface AgendaTimekeeping {
  now: number;
  currentItemId?: string;
  elapsedSeconds?: number;
  budgetSeconds?: number;
  /** Remaining seconds for the current item; negative when overrun. */
  remainingSeconds?: number;
  /** Percentage of the current item's budget used (0..Infinity). */
  percentUsed?: number;
  warningReached: boolean;
  overrun: boolean;
  closingSoon: boolean;
  meetingRemainingSeconds?: number;
}

export interface MeetingAgendaView {
  agenda: MeetingAgenda;
  timekeeping: AgendaTimekeeping;
  hands: RaisedHandEntry[];
  missing: MissingInvitee[];
}

/**
 * Computes deterministic timekeeping state for an agenda at `now` (AGH-143, HAT-43).
 */
export function computeTimekeeping(
  agenda: Pick<MeetingAgenda, "phase" | "currentItemId" | "items">,
  now: number,
  options: { warningPercent?: number; closingMinutes?: number; meetingEnd?: number } = {},
): AgendaTimekeeping {
  const warningPercent = options.warningPercent ?? AGENDA_DEFAULTS.warningPercent;
  const closingMinutes = options.closingMinutes ?? AGENDA_DEFAULTS.closingMinutes;
  const meetingRemainingSeconds = options.meetingEnd !== undefined ? Math.floor((options.meetingEnd - now) / 1000) : undefined;
  const closingSoon = meetingRemainingSeconds !== undefined && meetingRemainingSeconds <= closingMinutes * 60 && agenda.phase === "active";
  const current = agenda.currentItemId ? agenda.items.find((item) => item.id === agenda.currentItemId && item.status === "current") : undefined;
  if (!current || current.startedAt === undefined) {
    return { now, warningReached: false, overrun: false, closingSoon, ...(meetingRemainingSeconds !== undefined ? { meetingRemainingSeconds } : {}) };
  }
  const elapsedSeconds = Math.max(0, Math.floor((now - current.startedAt) / 1000));
  const budgetSeconds = Math.max(1, current.minutes * 60);
  const remainingSeconds = budgetSeconds - elapsedSeconds;
  const percentUsed = Math.round((elapsedSeconds / budgetSeconds) * 1000) / 10;
  return {
    now,
    currentItemId: current.id,
    elapsedSeconds,
    budgetSeconds,
    remainingSeconds,
    percentUsed,
    warningReached: percentUsed >= warningPercent,
    overrun: elapsedSeconds >= budgetSeconds,
    closingSoon,
    ...(meetingRemainingSeconds !== undefined ? { meetingRemainingSeconds } : {}),
  };
}

/**
 * Returns admitted human participants with raised hands, strictly ordered by when each hand was raised (AGH-144, HAT-44).
 */
export function raisedHandQueue(participants: readonly ParticipantView[]): RaisedHandEntry[] {
  return participants
    .filter((p) => p.admission === "admitted" && p.kind !== "agent" && p.hand !== undefined)
    .slice()
    .sort((left, right) => (left.hand! - right.hand!) || left.id.localeCompare(right.id))
    .map((p, index) => ({
      participant: p.id,
      user: { id: p.user.id, name: p.user.name },
      raisedAt: p.hand!,
      handRevision: p.handRevision ?? 1,
      position: index + 1,
    }));
}

/**
 * Returns invited/expected user ids who are not currently admitted in the call (AGH-141, HAT-42).
 */
export function missingInviteeIds(
  expected: { host?: string; cohosts?: readonly string[]; invitees?: readonly string[] },
  participants: readonly ParticipantView[],
): string[] {
  const present = new Set(participants.filter((p) => p.admission === "admitted" && p.kind !== "agent").map((p) => p.user.id));
  const all = new Set<string>();
  if (expected.host) all.add(expected.host);
  for (const id of expected.cohosts ?? []) all.add(id);
  for (const id of expected.invitees ?? []) all.add(id);
  return [...all].filter((id) => !present.has(id));
}

/**
 * Parses a plain-text Calendar event description into a goal and agenda items when no structured agenda is set.
 * Supports lines such as:
 *   Goal: Decide Q4 roadmap
 *   1. Budget review (10 min) - Bob
 *   - Launch timeline (15m)
 */
export function parseCalendarAgenda(description: string | undefined): CalendarEventAgenda | undefined {
  if (!description || !description.trim()) return undefined;
  let goal: string | undefined;
  const items: CalendarEventAgendaItem[] = [];
  for (const raw of description.split(/\r?\n/u)) {
    const line = raw.trim();
    if (!line) continue;
    const goalMatch = /^goal\s*[:\-]\s*(.+)$/i.exec(line);
    if (goalMatch && !goal) {
      goal = goalMatch[1].trim();
      continue;
    }
    const bulletMatch = /^(?:[-*•]|\d+[.)])\s+(.+)$/u.exec(line);
    if (!bulletMatch) continue;
    let body = bulletMatch[1].trim();
    let minutes: number = AGENDA_DEFAULTS.defaultItemMinutes;
    const minMatch = /\((\d{1,3})\s*(?:min(?:utes?)?|m)\)\s*$/i.exec(body) ?? /\((\d{1,3})\s*(?:min(?:utes?)?|m)\)/i.exec(body);
    if (minMatch) {
      const parsed = Number.parseInt(minMatch[1], 10);
      if (parsed >= 1 && parsed <= 480) minutes = parsed;
      body = body.replace(minMatch[0], " ").replace(/\s+/gu, " ").trim();
    }
    let ownerName: string | undefined;
    const ownerMatch = /^(.*?)\s+[-–—]\s+([A-Za-z0-9 _.'\u4e00-\u9fff]{1,60})$/u.exec(body);
    if (ownerMatch && ownerMatch[1].trim()) {
      body = ownerMatch[1].trim();
      ownerName = ownerMatch[2].trim();
    }
    if (body) items.push({ title: body, minutes, ...(ownerName ? { ownerName } : {}) });
    if (items.length >= AGENDA_DEFAULTS.maxItems) break;
  }
  if (!goal && !items.length) return undefined;
  return { ...(goal ? { goal } : {}), items };
}

/**
 * Checks deterministically whether a spoken utterance shares topic words with the active agenda item (AGH-145, AGH-306).
 * Short filler utterances (< 4 words) are treated as on-topic so small acknowledgements never start an off-topic timer.
 */
const STOP_WORDS = new Set([
  "the", "and", "for", "that", "this", "with", "from", "about", "what", "have", "will", "your", "they", "them",
  "been", "were", "when", "then", "into", "just", "like", "also", "some", "more", "very", "here", "there", "let",
  "lets", "okay", "sure", "yeah", "yes", "right", "thanks", "thank", "please", "could", "would", "should",
]);
function contentTokens(text: string): Set<string> {
  const tokens = text.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff\s]/gu, " ").split(/\s+/u)
    .filter((word) => word.length >= 3 && !STOP_WORDS.has(word));
  return new Set(tokens);
}
export function isUtteranceOffTopic(utterance: string, item: Pick<AgendaItem, "title" | "notes">, goal?: string): boolean {
  const words = utterance.trim().split(/\s+/u).filter(Boolean);
  if (words.length < 4) return false;
  const topic = contentTokens([item.title, item.notes ?? "", goal ?? ""].join(" "));
  if (topic.size === 0) return false;
  const said = contentTokens(utterance);
  if (said.size === 0) return false;
  for (const word of said) {
    if (topic.has(word)) return false;
  }
  return true;
}

/** Formats a concise spoken confirmation sentence for a decision or action item (AGH-146, HAT-46). */
export function formatDecisionAnnouncement(
  itemTitle: string,
  entry: { kind: "decision"; text: string } | { kind: "action"; text: string; ownerName?: string; dueDate?: string; corrected?: boolean },
): string {
  if (entry.kind === "decision") {
    return `For ${itemTitle}, I noted the decision: ${entry.text}. Is that right?`;
  }
  const ownerPart = entry.ownerName ? `owned by ${entry.ownerName}` : "with no owner assigned yet";
  const datePart = entry.dueDate ? `due ${entry.dueDate}` : "with no due date yet";
  const prefix = entry.corrected ? `Updated for ${itemTitle}: action item ` : `For ${itemTitle}, action item `;
  return `${prefix}"${entry.text}", ${ownerPart}, ${datePart}. Is that right?`;
}

/** Formats a deterministic closing summary across all decisions, action items, parked items and next occurrence (AGH-147, HAT-46). */
export function formatClosingSummary(agenda: MeetingAgenda, nextMeetingText?: string): string {
  const decisions = agenda.items.flatMap((item) => item.decisions.map((d) => ({ item: item.title, ...d })));
  const actions = agenda.items.flatMap((item) => item.actions.map((a) => ({ item: item.title, ...a })));
  const parts: string[] = [];
  if (decisions.length) {
    parts.push(`Decisions: ${decisions.map((d) => `${d.text}${d.confirmed ? " (confirmed)" : ""}`).join("; ")}.`);
  } else {
    parts.push("No formal decisions were recorded.");
  }
  if (actions.length) {
    parts.push(`Action items: ${actions.map((a) => `${a.text} (${a.ownerName ?? "owner open"}${a.dueDate ? `, due ${a.dueDate}` : ", date open"})`).join("; ")}.`);
  } else {
    parts.push("No action items were recorded.");
  }
  if (agenda.parked.length) {
    parts.push(`Parked for follow-up: ${agenda.parked.map((p) => `${p.text}${p.raisedByName ? ` (raised by ${p.raisedByName})` : ""}`).join("; ")}.`);
  }
  if (nextMeetingText) parts.push(`Next meeting: ${nextMeetingText}.`);
  return parts.join(" ");
}

/*
 * Schemas & capability definitions (AGH-045, AGH-046).
 * Every input schema is a flat object without top-level oneOf/anyOf/allOf for MCP compatibility.
 */

const id = { type: "string", minLength: 1, maxLength: 64 } as const;
const time = { type: "integer", minimum: 0 } as const;
const callField = { type: "string", minLength: 1, maxLength: 64, description: "The running call's id, from meet.session.join, rtc.call.list or an rtc event." } as const;
const meetingField = { type: "string", minLength: 1, maxLength: 64, description: "The meeting's id, for reading or editing an agenda before or during a call." } as const;

export const calendarEventAgendaItemSchema = {
  type: "object", required: ["title", "minutes"], additionalProperties: false,
  properties: {
    title: { type: "string", minLength: 1, maxLength: 200, description: "Agenda item title." },
    minutes: { type: "integer", minimum: 1, maximum: 480, description: "Allocated time budget in minutes." },
    owner: { type: "string", minLength: 1, maxLength: 64, description: "Presenter or owner user id, if named." },
    ownerName: { type: "string", minLength: 1, maxLength: 120, description: "Presenter or owner display name, if known." },
    notes: { type: "string", maxLength: 1000, description: "Optional notes or sub-goal for this item." },
    materials: { type: "array", maxItems: 20, items: resourceRefSchema, description: "Optional files or documents for this item." },
  },
} as const satisfies JsonSchema;

export const calendarEventAgendaSchema = {
  type: "object", required: ["items"], additionalProperties: false,
  properties: {
    goal: { type: "string", maxLength: 500, description: "The meeting's overall goal." },
    items: { type: "array", maxItems: AGENDA_DEFAULTS.maxItems, items: calendarEventAgendaItemSchema },
  },
} as const satisfies JsonSchema;

export const agendaDecisionSchema = {
  type: "object", required: ["id", "text", "confirmed", "recordedAt", "recordedBy"], additionalProperties: false,
  properties: {
    id, text: { type: "string", minLength: 1, maxLength: 1000 },
    confirmed: { type: "boolean" }, acceptedInMeeting: { type: "boolean" }, confirmedAt: time, recordedAt: time, recordedBy: id,
  },
} as const satisfies JsonSchema;

export const agendaActionItemSchema = {
  type: "object", required: ["id", "text", "confirmed", "recordedAt", "recordedBy"], additionalProperties: false,
  properties: {
    id, text: { type: "string", minLength: 1, maxLength: 1000 },
    owner: id, ownerName: { type: "string", maxLength: 120 },
    dueDate: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$", description: "ISO calendar date YYYY-MM-DD when named." },
    confirmed: { type: "boolean" }, acceptedInMeeting: { type: "boolean" }, confirmedAt: time, recordedAt: time, recordedBy: id,
  },
} as const satisfies JsonSchema;

export const agendaItemSchema = {
  type: "object", required: ["id", "title", "minutes", "status", "decisions", "actions"], additionalProperties: false,
  properties: {
    id, title: { type: "string", minLength: 1, maxLength: 200 },
    minutes: { type: "integer", minimum: 1, maximum: 480 },
    owner: id, ownerName: { type: "string", maxLength: 120 },
    materials: { type: "array", maxItems: 20, items: resourceRefSchema },
    notes: { type: "string", maxLength: 1000 },
    status: { enum: [...agendaItemStatuses] },
    startedAt: time, endedAt: time, warnedAt: time, overrunWarnedAt: time,
    decisions: { type: "array", items: agendaDecisionSchema },
    actions: { type: "array", items: agendaActionItemSchema },
  },
} as const satisfies JsonSchema;

export const parkedItemSchema = {
  type: "object", required: ["id", "text", "at"], additionalProperties: false,
  properties: {
    id, text: { type: "string", minLength: 1, maxLength: 1000 },
    raisedBy: id, raisedByName: { type: "string", maxLength: 120 },
    itemId: id, at: time,
  },
} as const satisfies JsonSchema;

export const meetingAgendaSchema = {
  type: "object", required: ["workspace", "meeting", "phase", "items", "parked", "autoAdvance", "revision", "updatedAt"], additionalProperties: false,
  properties: {
    workspace: id, meeting: id, call: id, goal: { type: "string", maxLength: 500 },
    phase: { enum: [...agendaPhases] }, currentItemId: id,
    items: { type: "array", items: agendaItemSchema },
    parked: { type: "array", items: parkedItemSchema },
    previousOpen: {
      type: "object",
      properties: {
        decisions: { type: "array", items: { type: "string" } },
        actions: { type: "array", items: { type: "object", properties: { text: { type: "string" }, owner: { type: "string" }, ownerName: { type: "string" }, dueDate: { type: "string" }, todoId: { type: "string" }, status: { type: "string", enum: ["pending", "open", "done", "overdue", "dismissed"] } } } },
        parked: { type: "array", items: { type: "object", properties: { text: { type: "string" }, raisedByName: { type: "string" } } } },
      },
    },
    autoAdvance: { type: "boolean" },
    openedAt: time, closedAt: time, closingWarnedAt: time, offTopicSince: time, offTopicSuggestedAt: time,
    revision: { type: "integer", minimum: 0 }, updatedAt: time,
  },
} as const satisfies JsonSchema;

export const agendaTimekeepingSchema = {
  type: "object", required: ["now", "warningReached", "overrun", "closingSoon"], additionalProperties: false,
  properties: {
    now: time, currentItemId: id, elapsedSeconds: { type: "integer", minimum: 0 },
    budgetSeconds: { type: "integer", minimum: 1 }, remainingSeconds: { type: "integer" },
    percentUsed: { type: "number", minimum: 0 },
    warningReached: { type: "boolean" }, overrun: { type: "boolean" }, closingSoon: { type: "boolean" },
    meetingRemainingSeconds: { type: "integer" },
  },
} as const satisfies JsonSchema;

export const raisedHandEntrySchema = {
  type: "object", required: ["participant", "user", "raisedAt", "handRevision", "position"], additionalProperties: false,
  properties: {
    participant: id,
    user: { type: "object", required: ["id", "name"], properties: { id, name: { type: "string" } } },
    raisedAt: time, handRevision: { type: "integer", minimum: 1 }, position: { type: "integer", minimum: 1 },
  },
} as const satisfies JsonSchema;

export const meetingAgendaViewSchema = {
  type: "object", required: ["agenda", "timekeeping", "hands", "missing"], additionalProperties: false,
  properties: {
    agenda: meetingAgendaSchema,
    timekeeping: agendaTimekeepingSchema,
    hands: { type: "array", items: raisedHandEntrySchema },
    missing: { type: "array", items: { type: "object", required: ["id", "name"], properties: { id, name: { type: "string" } } } },
  },
} as const satisfies JsonSchema;

const allChannels = { channels: ["http", "mcp", "cli", "automation"], openWorld: false, module: "meet", version: 1, execution: "inline" } as const;
const inPersonChannels = {
  channels: ["http", "mcp", "automation"],
  leftOut: { cli: "An app never instructs a call's hosting agent, and the command line signs in as an app. A host does it in person, on the page or through a flow." },
} as const;
const callOrMeetingHostActs: CapabilityAct[] = [
  { act: "host", resource: "rtc.call", target: "call", reaches: ["people"], when: "call" },
  { act: "host", resource: "meet.meeting", target: "meeting", reaches: ["people"], when: "meeting" },
];
const callOrMeetingReadActs: CapabilityAct[] = [
  { act: "read", resource: "rtc.call", target: "call", when: "call" },
  { act: "read", resource: "meet.meeting", target: "meeting", when: "meeting" },
];

export const callAgendaCapabilities = {
  get: {
    ...allChannels, id: "meet.agenda.get", kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] },
    acts: callOrMeetingReadActs,
    description: "Reads a meeting's or running call's agenda, live item timekeeping (time left, warning, overrun), raised-hand queue in strict order, missing invitees, and open items from the previous occurrence. Name either call or meeting; everyone in the call may read it.",
    input: {
      type: "object", additionalProperties: false,
      properties: { call: callField, meeting: meetingField },
    },
    output: meetingAgendaViewSchema,
  },
  update: {
    ...allChannels, id: "meet.agenda.update", kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] },
    acts: callOrMeetingHostActs,
    description: "Sets or updates a meeting's or call's agenda: its goal, ordered items (title, minutes budget, owner, materials, notes), auto-advance setting, extending an item's time budget, or seeding from a linked Calendar event. Allowed only for a host, co-host, or the call's appointed hosting agent. Answers the updated agenda view.",
    input: {
      type: "object", additionalProperties: false,
      properties: {
        call: callField, meeting: meetingField,
        goal: { type: "string", maxLength: 500, description: "The meeting's overall goal." },
        items: {
          type: "array", maxItems: AGENDA_DEFAULTS.maxItems,
          description: "Ordered agenda items. Matching an existing item id preserves its recorded decisions and action items.",
          items: {
            type: "object", required: ["title"], additionalProperties: false,
            properties: {
              id: { type: "string", minLength: 1, maxLength: 64, description: "Existing item id to preserve status/decisions, or omitted for a new item." },
              title: { type: "string", minLength: 1, maxLength: 200, description: "Item title." },
              minutes: { type: "integer", minimum: 1, maximum: 480, description: "Time budget in minutes (defaults to 10)." },
              owner: { type: "string", minLength: 1, maxLength: 64, description: "Presenter/owner user id." },
              ownerName: { type: "string", minLength: 1, maxLength: 120, description: "Presenter/owner display name." },
              notes: { type: "string", maxLength: 1000, description: "Optional notes or sub-goal." },
              materials: { type: "array", maxItems: 20, items: resourceRefSchema, description: "Optional Drive files or resources." },
            },
          },
        },
        extend: {
          type: "object", required: ["addMinutes"], additionalProperties: false,
          description: "Extend the current item's (or named itemId's) time budget by addMinutes.",
          properties: {
            itemId: { type: "string", minLength: 1, maxLength: 64, description: "Item id to extend; defaults to the current active item." },
            addMinutes: { type: "integer", minimum: 1, maximum: 120, description: "Minutes to add to the item's budget." },
          },
        },
        autoAdvance: { type: "boolean", description: "Whether the hosting agent moves on automatically when an item's time ends." },
        fromCalendar: { type: "boolean", description: "True to seed the goal and items from the linked Calendar event when available." },
        offTopic: { type: "boolean", description: "Explicitly marks off-topic discussion started (true) or back on topic (false) for time-based parking." },
        expectedRevision: { type: "integer", minimum: 0, description: "Optional optimistic concurrency check against the last read revision." },
      },
    },
    output: meetingAgendaViewSchema,
  },
  advance: {
    ...allChannels, id: "meet.agenda.advance", kind: "command", effect: "write", idempotent: false, requires: { scopes: ["write"] },
    acts: callOrMeetingHostActs,
    description: "Advances a meeting's or call's agenda: opens the agenda, moves to the next upcoming item or a named itemId, or moves to closing or closed, updating item statuses and timestamps. Allowed only for a host, co-host, or the call's appointed hosting agent. Answers the updated agenda view and closing summary when closing.",
    input: {
      type: "object", additionalProperties: false,
      properties: {
        call: callField, meeting: meetingField,
        action: { type: "string", enum: ["open", "next", "closing", "close"], description: "Transition to perform (defaults to 'open' if planned, else 'next')." },
        itemId: { type: "string", minLength: 1, maxLength: 64, description: "Jump directly to a specific agenda item id." },
      },
    },
    output: {
      type: "object", required: ["agenda", "timekeeping", "hands", "missing"], additionalProperties: false,
      properties: {
        agenda: meetingAgendaSchema, timekeeping: agendaTimekeepingSchema,
        hands: { type: "array", items: raisedHandEntrySchema },
        missing: { type: "array", items: { type: "object", required: ["id", "name"], properties: { id, name: { type: "string" } } } },
        closingSummary: { type: "string", description: "Compiled summary of decisions, action items, parked items and next meeting when closing." },
      },
    },
  },
  park: {
    ...allChannels, id: "meet.agenda.park", kind: "command", effect: "write", idempotent: false, requires: { scopes: ["write"] },
    acts: callOrMeetingHostActs,
    description: "Parks an off-topic point on the meeting's or call's agenda with who raised it so it stays visible to everyone and flows into the meeting minutes. Allowed only for a host, co-host, or the call's appointed hosting agent. Answers the parked entry and updated agenda view.",
    input: {
      type: "object", required: ["text"], additionalProperties: false,
      properties: {
        call: callField, meeting: meetingField,
        text: { type: "string", minLength: 1, maxLength: 1000, description: "The off-topic point to park for follow-up." },
        raisedBy: { type: "string", minLength: 1, maxLength: 64, description: "User id of who raised the point, when known." },
        raisedByName: { type: "string", minLength: 1, maxLength: 120, description: "Display name of who raised the point, when known." },
        itemId: { type: "string", minLength: 1, maxLength: 64, description: "Agenda item active when parked; defaults to current item." },
      },
    },
    output: {
      type: "object", required: ["parked", "agenda"], additionalProperties: false,
      properties: { parked: parkedItemSchema, agenda: meetingAgendaSchema },
    },
  },
  decide: {
    ...allChannels, id: "meet.agenda.decide", kind: "command", effect: "write", idempotent: false, requires: { scopes: ["write"] },
    acts: callOrMeetingHostActs,
    description: "Records, corrects, or marks confirmed-in-meeting a decision or action item on an agenda item, keeping unnamed owners or due dates open, and optionally states it aloud via meet.agent.say for confirmation. Allowed only for a host, co-host, or the call's appointed hosting agent. Answers the entry, updated agenda and optional spoken announcement.",
    input: {
      type: "object", required: ["kind"], additionalProperties: false,
      properties: {
        call: callField, meeting: meetingField,
        itemId: { type: "string", minLength: 1, maxLength: 64, description: "Target agenda item id; defaults to current active or most recent item." },
        kind: { type: "string", enum: ["decision", "action"], description: "Whether recording or updating a decision or an action item." },
        entryId: { type: "string", minLength: 1, maxLength: 64, description: "Existing decision or action item id to correct or confirm." },
        text: { type: "string", minLength: 1, maxLength: 1000, description: "Decision or action item text (required when creating a new entry)." },
        owner: { type: "string", minLength: 1, maxLength: 64, description: "Explicitly named owner user id for an action item; omit when nobody named one." },
        clearOwner: { type: "boolean", description: "True to clear a previously set owner and leave the action item unassigned." },
        dueDate: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$", description: "Explicitly named due date (YYYY-MM-DD); omit when nobody named a date." },
        clearDueDate: { type: "boolean", description: "True to clear a previously set due date and leave it open." },
        confirmed: { type: "boolean", description: "True when confirmed aloud in the meeting (marks confirmed in minutes; does not confirm a personal to-do by itself)." },
        acceptedInMeeting: { type: "boolean", description: "True when the named owner accepted this action item aloud in the meeting; still waits for their confirmation as a pending to-do (AGH-182)." },
        announce: { type: "boolean", description: "True to have the appointed hosting agent state this decision or action item aloud via meet.agent.say for confirmation." },
      },
    },
    output: {
      type: "object", required: ["kind", "entry", "agenda"], additionalProperties: false,
      properties: {
        kind: { type: "string", enum: ["decision", "action"] },
        entry: { type: "object", properties: { id, text: { type: "string" }, confirmed: { type: "boolean" }, acceptedInMeeting: { type: "boolean" }, owner: id, ownerName: { type: "string" }, dueDate: { type: "string" } } },
        agenda: meetingAgendaSchema,
        announced: { type: "string", description: "Utterance id when stated aloud via meet.agent.say." },
      },
    },
  },
  handNext: {
    ...allChannels, id: "meet.hand.next", kind: "command", effect: "write", idempotent: false, requires: { scopes: ["write"] },
    acts: [{ act: "host", resource: "rtc.call", target: "call", reaches: ["people"] }],
    description: "Calls on the next participant strictly in raised-hand order and lowers their hand through RTC. Allowed only for a host, co-host, or the call's appointed hosting agent. Answers who was called and the remaining queue.",
    input: {
      type: "object", required: ["call"], additionalProperties: false,
      properties: { call: callField },
    },
    output: {
      type: "object", required: ["remaining"], additionalProperties: false,
      properties: {
        called: raisedHandEntrySchema,
        remaining: { type: "array", items: raisedHandEntrySchema },
      },
    },
  },
  instruct: {
    ...allChannels, ...inPersonChannels, id: "meet.agent.instruct", kind: "command", effect: "write", idempotent: false, requires: { scopes: ["write"] },
    acts: [{ act: "host", resource: "rtc.call", target: "call", reaches: ["people"] }],
    description: "Sends a hosting instruction from the host in person to the call's appointed hosting agent (for example, extending the current item by five minutes or moving to closing). Refused for agents, OAuth apps, non-hosts, or while the agent is held. Answers the queued instruction id.",
    input: {
      type: "object", required: ["call", "instruction"], additionalProperties: false,
      properties: {
        call: callField,
        instruction: { type: "string", minLength: 1, maxLength: AGENDA_DEFAULTS.maxInstructionLength, description: "The host's directive for the appointed hosting agent." },
      },
    },
    output: {
      type: "object", required: ["accepted", "instructionId"], additionalProperties: false,
      properties: {
        accepted: { type: "boolean" },
        instructionId: id,
      },
    },
  },
} satisfies Record<string, CapabilityDefinition>;

const event = (type: string, description: string, resource: string, required: string[], properties: Record<string, unknown>): EventDefinition =>
  ({ type, version: 1, description, resource, data: { type: "object", required, properties } });

export const callAgendaEvents: EventDefinition[] = [
  event("meet.agenda.updated", "A meeting's or call's agenda goal, items, time budget, or settings changed.", "meet.meeting", ["meeting", "revision"], {
    meeting: { type: "string", description: "The meeting's id." },
    call: { type: "string", description: "The running call's id, when updated in a live call." },
    revision: { type: "integer", description: "The agenda's revision now." },
  }),
  event("meet.agenda.advanced", "A meeting's or call's agenda moved to a new phase or current item.", "meet.meeting", ["meeting", "phase", "revision"], {
    meeting: { type: "string", description: "The meeting's id." },
    call: { type: "string", description: "The running call's id, when advanced in a live call." },
    phase: { type: "string", enum: [...agendaPhases], description: "The agenda's phase now." },
    itemId: { type: "string", description: "The active agenda item id, if any." },
    previousItemId: { type: "string", description: "The previously active item id, if any." },
    revision: { type: "integer", description: "The agenda's revision now." },
  }),
  event("meet.agenda.parked", "An off-topic point was parked on the agenda for follow-up and minutes.", "meet.meeting", ["meeting", "parkedId", "revision"], {
    meeting: { type: "string", description: "The meeting's id." },
    call: { type: "string", description: "The running call's id, when parked in a live call." },
    parkedId: { type: "string", description: "The parked item's id." },
    raisedBy: { type: "string", description: "User id of who raised the point, when known." },
    revision: { type: "integer", description: "The agenda's revision now." },
  }),
  event("meet.agenda.decided", "A decision or action item was recorded, corrected, or confirmed on an agenda item.", "meet.meeting", ["meeting", "itemId", "kind", "entryId", "confirmed", "revision"], {
    meeting: { type: "string", description: "The meeting's id." },
    call: { type: "string", description: "The running call's id, when recorded in a live call." },
    itemId: { type: "string", description: "The agenda item's id." },
    kind: { type: "string", enum: ["decision", "action"], description: "Whether a decision or action item changed." },
    entryId: { type: "string", description: "The decision or action item's id." },
    confirmed: { type: "boolean", description: "True when confirmed aloud in the meeting." },
    revision: { type: "integer", description: "The agenda's revision now." },
  }),
  event("meet.hand.called", "The next participant in the raised-hand queue was called on and their hand was lowered.", "rtc.call", ["call", "participant", "user", "remaining"], {
    call: { type: "string", description: "The call's id." },
    participant: { type: "string", description: "The called participant's id." },
    user: { type: "string", description: "The called participant's user id." },
    remaining: { type: "integer", description: "Number of raised hands still waiting in queue." },
  }),
];
