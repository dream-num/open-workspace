import { createHash, randomUUID } from "node:crypto";
import { CONVERSATION, MESSAGE, sharedRoles, type ChatMessage, type SharedRole } from "@open-workspace/chat-contracts";
import { namesAgent, personInPerson } from "@open-workspace/core/agent-delegation";
import type { Availability, CapabilityDefinition, JsonSchema } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { EventDefinition, EventEnvelope } from "@open-workspace/core/event";
import { instantSchema, type Instant, type LocalizationContext, type TimeZoneId } from "@open-workspace/core/localization";
import type { ResourceRef } from "@open-workspace/core/resource";
import {
  DEFAULT_MEETING_DURATION_MINUTES, DEFAULT_MEETING_REMINDER_MINUTES, draftAgendaFromMessages, findCommonSlots,
  parseMeetingRequest, spaceMeetingStates, type PersonAvailability, type SpaceMeetingActionItem, type SpaceMeetingView,
} from "@open-workspace/core/space-meeting";
import { epochMilliseconds, instant, type ITimeService } from "@open-workspace/intl/time";
import { carryAppointment } from "@open-workspace/server-core/agent-delegations";
import type { Audiences } from "@open-workspace/server-core/audiences";
import type { MeetingMinutesSource } from "@open-workspace/server-core/call-permissions";
import type { Calls } from "@open-workspace/server-core/calls";
import type { Capability, CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import { callerOf, type Documents } from "@open-workspace/server-core/documents";
import type { Events } from "@open-workspace/server-core/events";
import type { SpaceMeetingPlanner } from "@open-workspace/server-core/space-meetings";
import { audienceReading } from "./everyone.ts";
import type { ChatRepository, StoredConversation, StoredSpaceAgent, StoredSpaceMeeting } from "./repository.ts";
import type { Chat } from "./service.ts";
import type { SpaceAgents } from "./space-agent.ts";

/*
 * Arranging meetings from a Chat space (CA6; requirements-agent-host, AGH-250 to AGH-253; HAT-92 to HAT-95).
 *
 * - Finding a time (AGH-250, HAT-92): reads members' free/busy intervals and working hours ONLY through
 *   `calendar.freebusy.query` — never `calendar.event.list` or `calendar.event.get` — so private event titles and
 *   details are never accessed (AGP-025). Proposes up to three non-overlapping candidate times inside every member's
 *   working hours and time zone as a poll in the thread.
 * - Confirming and creating the event (AGH-251, HAT-93): the asker confirms one proposed time in person (never an
 *   agent or app, AGP-031). The workspace creates one Meet meeting (without starting a call or ringing anyone) and
 *   one Calendar event as the asker with the Meet link, the guests, the agenda drafted from audience-checked thread
 *   messages, and links to the space and thread. Optionally appoints the organizer's agent to host (AGH-253).
 * - Reminders and start card (AGH-252, HAT-94): schedules a thread reminder before the meeting at Calendar's default
 *   notification lead (`calendar.defaultReminderMinutes`, default 10 minutes — Google Calendar's default) and a rich
 *   meeting card at start time, using the workspace's injectable clock. Rings nobody.
 * - Minutes back to the thread (AGH-253, AGH-180, HAT-95, HAT-61): posts decisions, action items, and a Drive file
 *   card granting the conversation's members viewer (default), commenter or editor access, once, labeled as the space's agent.
 *   Triggered automatically when `minutes.summary.ready` fires for the scheduled meeting (unless `reviewMinutesFirst`
 *   was chosen), or explicitly via `chat.meeting.minutes.post` (which MA9 can also invoke).
 */

export const MEETING_REMINDER_TASK = "chat.agent.meeting.remind";
export const MEETING_START_TASK = "chat.agent.meeting.start";
export const MEETING_MINUTES_TASK = "chat.agent.meeting.minutes";

export interface MeetingTask { conversation: string; meeting: string }
export interface MeetingMinutesTask { conversation: string; meeting: string; summary: string }

const DAY = 86_400_000;
const MINUTE = 60_000;
const CLAIM_LEASE_MS = 60_000;
const MAX_WINDOW_DAYS = 30;
const MAX_INVITEES = 20;
const dst = { skipped: "shiftForward", repeated: "earlier" } as const;

const meetingIdSchema = { type: "string", minLength: 1, maxLength: 200 } as const;
const slotViewSchema: JsonSchema = {
  type: "object", additionalProperties: false, required: ["index", "start", "end", "votes"],
  properties: {
    index: { type: "integer", minimum: 0 },
    start: instantSchema,
    end: instantSchema,
    votes: { type: "array", items: { type: "string" } },
  },
};
export const spaceMeetingViewSchema: JsonSchema = {
  type: "object", additionalProperties: false,
  required: ["id", "conversation", "thread", "state", "title", "durationMinutes", "askedBy", "invitees", "agenda", "slots", "createdAt", "updatedAt", "version"],
  properties: {
    id: meetingIdSchema, conversation: meetingIdSchema, thread: meetingIdSchema,
    state: { type: "string", enum: [...spaceMeetingStates] },
    title: { type: "string" }, durationMinutes: { type: "integer", minimum: 15, maximum: 480 },
    askedBy: meetingIdSchema, invitees: { type: "array", items: meetingIdSchema }, agenda: { type: "string" },
    slots: { type: "array", items: slotViewSchema },
    chosenSlot: { type: "integer", minimum: 0 },
    calendarEventId: meetingIdSchema, meetId: meetingIdSchema, meetCode: { type: "string" }, meetLink: { type: "string" },
    pollMessageId: meetingIdSchema, reminderMessageId: meetingIdSchema, startMessageId: meetingIdSchema,
    minutesMessageId: meetingIdSchema, minutesFileId: meetingIdSchema,
    minutesShare: { type: "string", enum: [...sharedRoles] },
    reviewMinutesFirst: { type: "boolean" }, hostAgentAppointed: { type: "boolean" },
    reminderMinutes: { type: "integer", minimum: 0 },
    createdAt: { type: "integer" }, updatedAt: { type: "integer" }, version: { type: "integer" },
  },
};

const phrases = {
  en: {
    defaultTitle: "Space meeting",
    noSlots: "I could not find a common free time inside everyone's working hours in that window. Try a wider window or shorter duration.",
    pollHeader: (title: string, minutes: number) => `Proposed times for "${title}" (${minutes} min) — vote for what works and the organizer can confirm:`,
    scheduled: (title: string, when: string, link?: string) => `Meeting confirmed: "${title}" on ${when}.${link ? ` Meet link: ${link}` : ""}`,
    reminder: (title: string, minutes: number, agenda: string) =>
      `Reminder: "${title}" starts ${minutes > 0 ? `in ${minutes} minutes` : "now"}.${agenda ? `\n\nAgenda:\n${agenda}` : ""}`,
    started: (title: string, agenda: string) => `"${title}" is starting now.${agenda ? `\n\nAgenda:\n${agenda}` : ""}`,
    minutesTitle: (title: string) => `Minutes · ${title}`,
    minutesHeader: (title: string) => `Meeting minutes for "${title}"`,
    decisions: "Decisions",
    actions: "Action items",
    noHighlights: "The meeting minutes are ready below.",
  },
  zh: {
    defaultTitle: "聊天室会议",
    noSlots: "在该时间范围内未找到所有人都空闲且处于工作时间的共同空档。请扩大时间范围或缩短时长。",
    pollHeader: (title: string, minutes: number) => `“${title}”（${minutes} 分钟）的候选时间——请投票选择合适的时间，由发起人确认：`,
    scheduled: (title: string, when: string, link?: string) => `会议已确认：“${title}”，时间：${when}。${link ? ` 会议链接：${link}` : ""}`,
    reminder: (title: string, minutes: number, agenda: string) =>
      `提醒：“${title}”${minutes > 0 ? `将在 ${minutes} 分钟后开始` : "即将开始"}。${agenda ? `\n\n议程：\n${agenda}` : ""}`,
    started: (title: string, agenda: string) => `“${title}”现在开始。${agenda ? `\n\n议程：\n${agenda}` : ""}`,
    minutesTitle: (title: string) => `会议纪要 · ${title}`,
    minutesHeader: (title: string) => `“${title}”的会议纪要`,
    decisions: "决定",
    actions: "待办事项",
    noHighlights: "会议纪要已生成，详见下方文档。",
  },
};
const phrasesFor = (locale: string | undefined) => locale?.toLowerCase().startsWith("zh") ? phrases.zh : phrases.en;

export function meetingViewOf(entry: StoredSpaceMeeting): SpaceMeetingView {
  return {
    id: entry.id,
    conversation: entry.conversation,
    thread: entry.thread,
    state: entry.state,
    title: entry.title,
    durationMinutes: entry.durationMinutes,
    askedBy: entry.askedBy,
    invitees: [...entry.invitees],
    agenda: entry.agenda,
    slots: entry.slots.map((slot, index) => ({
      index,
      start: slot.start,
      end: slot.end,
      votes: [...(entry.votes[String(index)] ?? [])],
    })),
    ...(entry.chosenSlot !== undefined ? { chosenSlot: entry.chosenSlot } : {}),
    ...(entry.calendarEventId ? { calendarEventId: entry.calendarEventId } : {}),
    ...(entry.meetId ? { meetId: entry.meetId } : {}),
    ...(entry.meetCode ? { meetCode: entry.meetCode } : {}),
    ...(entry.meetLink ? { meetLink: entry.meetLink } : {}),
    ...(entry.pollMessageId ? { pollMessageId: entry.pollMessageId } : {}),
    ...(entry.reminderMessageId ? { reminderMessageId: entry.reminderMessageId } : {}),
    ...(entry.startMessageId ? { startMessageId: entry.startMessageId } : {}),
    ...(entry.minutesMessageId ? { minutesMessageId: entry.minutesMessageId } : {}),
    ...(entry.minutesFileId ? { minutesFileId: entry.minutesFileId } : {}),
    ...(entry.minutesShare ? { minutesShare: entry.minutesShare } : {}),
    ...(entry.reviewMinutesFirst ? { reviewMinutesFirst: true } : {}),
    ...(entry.hostAgentAppointed ? { hostAgentAppointed: true } : {}),
    ...(entry.reminderMinutes !== undefined ? { reminderMinutes: entry.reminderMinutes } : {}),
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
    version: entry.version,
  };
}

export interface SpaceMeetingsDeps {
  chat: Pick<Chat, "within" | "messages" | "rolesOf" | "people">;
  repository: ChatRepository;
  agents: Pick<SpaceAgents, "standing" | "posting" | "post" | "underAppointment">;
  registry(): CapabilityRegistry | undefined;
  planner?(): SpaceMeetingPlanner | undefined;
  audiences(): Audiences | undefined;
  documents?: Documents;
  calls?(): Pick<Calls, "originOf"> | undefined;
  minutesSource?(): MeetingMinutesSource | undefined;
  time: ITimeService;
  localization?(workspace: string, user?: string): Promise<Pick<LocalizationContext, "uiLocale" | "timeZone">>;
  reminderDefault?(workspace: string): Promise<number>;
  schedule(kind: string, task: object, runAfter: number, key: string, workspace: string): Promise<void>;
  events?: Events;
  log?(error: unknown): void;
  now?: () => number;
}

type Input = Record<string, unknown>;
type Appointed = StoredSpaceAgent & Required<Pick<StoredSpaceAgent, "agent" | "delegation" | "appointedBy">>;
const appointedAgent = (record: StoredSpaceAgent | undefined): record is Appointed => Boolean(record?.delegation && record.agent && record.appointedBy);

interface FreeBusyCalendarAnswer {
  calendar: string;
  person?: string;
  busy?: { start: Instant; end: Instant }[];
  workingHours?: { calendar: string; version: number; timeZone: TimeZoneId; workingDays: number[]; hours: { start: string; end: string }[] };
  error?: string;
}

export function spaceMeetings(deps: SpaceMeetingsDeps) {
  const { chat, repository, events, time } = deps;
  const now = () => deps.now ? deps.now() : epochMilliseconds(time.now());
  const readingOf = audienceReading({ audiences: deps.audiences });

  async function localized(workspace: string, user?: string) {
    return await deps.localization?.(workspace, user).catch(() => undefined) ?? { uiLocale: "en-US", timeZone: "UTC" };
  }

  function formatSlot(slot: { start: Instant; end: Instant }, zone: TimeZoneId) {
    const startLocal = time.toLocal(slot.start, zone);
    const endLocal = time.toLocal(slot.end, zone);
    return `${startLocal.slice(0, 10)} ${startLocal.slice(11, 16)}–${endLocal.slice(11, 16)} (${zone})`;
  }

  function personContext(workspace: string, user: string, role: ExecutionContext["role"], scopes: ("read" | "write")[]): ExecutionContext {
    return {
      workspace,
      ...(role ? { role } : {}),
      actor: { id: user, name: user, kind: "person" },
      scopes,
      channel: "automation",
      requestId: randomUUID(),
    };
  }

  function callUnder(context: ExecutionContext): ExecutionContext {
    return carryAppointment(context, {
      workspace: context.workspace,
      ...(context.role ? { role: context.role } : {}),
      actor: context.actor,
      scopes: context.scopes,
      channel: "automation",
      requestId: randomUUID(),
      ...(context.correlationId ? { correlationId: context.correlationId } : {}),
      ...(context.causationId ? { causationId: context.causationId } : {}),
      ...(context.localization ? { localization: context.localization } : {}),
    });
  }

  /** Whether a member's history visibility covers the meeting's originating thread (CHAT-004). */
  async function threadVisible(store: ChatRepository, workspace: string, conversationId: string, threadId: string, firstPosition: number): Promise<boolean> {
    const root = await store.message(workspace, threadId);
    return Boolean(root && root.conversation === conversationId && !root.removedAt && root.position >= firstPosition);
  }

  /** Reads the audience-checked messages of a thread for drafting an agenda, returning their refs for AX2 re-check (AGH-010, AGH-011, AGH-251). */
  async function threadMessagesForAgenda(
    reader: ExecutionContext,
    conversation: StoredConversation,
    thread: string | undefined,
    everyone: (resources: readonly ResourceRef[]) => Promise<boolean[]>,
  ): Promise<{ messages: { author: string; text: string }[]; refs: ResourceRef[] }> {
    if (!thread) return { messages: [], refs: [] };
    const page = await chat.messages(reader, { conversation: conversation.id, thread, forAssistant: true, limit: 40 })
      .catch(() => ({ messages: [] as ChatMessage[], root: undefined as ChatMessage | undefined }));
    const rootView = (page as { root?: ChatMessage }).root;
    const all = [...(rootView ? [rootView] : []), ...page.messages]
      .filter((message) => message.sender.kind === "person" && !message.removed && !message.notice && !message.unavailable && message.text.trim());
    if (!all.length) return { messages: [], refs: [] };
    const refs: ResourceRef[] = all.map((message) => ({ workspace: reader.workspace, type: MESSAGE, id: message.id }));
    const verdicts = await everyone(refs);
    const messages: { author: string; text: string }[] = [];
    const checkedRefs: ResourceRef[] = [];
    for (let index = 0; index < all.length; index += 1) {
      if (verdicts[index]) {
        messages.push({ author: all[index]!.sender.name, text: all[index]!.text.trim() });
        checkedRefs.push(refs[index]!);
      }
    }
    return { messages, refs: checkedRefs };
  }

  /**
   * Core slot proposal shared by `chat.meeting.propose` and `@agent find us 30 minutes` mention wakes (AGH-250, HAT-92).
   * Calls ONLY `calendar.freebusy.query` — never `calendar.event.list` or `calendar.event.get` (AGP-025).
   */
  async function proposeInternal(options: {
    workspace: string;
    conversation: StoredConversation;
    askedBy: string;
    askedRole: ExecutionContext["role"];
    firstPosition?: number;
    thread?: string;
    title?: string;
    durationMinutes: number;
    people?: string[];
    from: number;
    to: number;
    agenda?: string;
    cause: Pick<EventEnvelope, "id" | "correlationid">;
    throwOnEmpty: boolean;
  }): Promise<{ meeting?: SpaceMeetingView; message: string }> {
    const { workspace, conversation, askedBy, askedRole, firstPosition, thread, durationMinutes, from, to, cause } = options;
    const record = await repository.spaceAgent(workspace, conversation.id);
    if (!appointedAgent(record) || !record.duties.includes("meetings")) {
      throw new WorkspaceError("precondition_failed", "This space has no agent appointed with the Meetings duty. A manager can enable it in About this agent.");
    }
    // Verify the appointment is still in force BEFORE querying any member's free/busy schedule (AGH-004).
    if (!await deps.agents.standing(workspace, record)) {
      throw new WorkspaceError("precondition_failed", "The space's agent appointment is no longer in force.");
    }
    const registry = deps.registry();
    if (!registry) throw new WorkspaceError("unavailable", "Arranging meetings needs Calendar, which this server cannot reach.");

    if (thread) {
      const root = await repository.message(workspace, thread);
      if (!root || root.conversation !== conversation.id || root.thread || root.notice || root.removedAt
        || (firstPosition !== undefined && root.position < firstPosition)) {
        throw new WorkspaceError("not_found", "There is no such thread in this space.");
      }
    }

    // Resolve invitees: active non-guest members of the space.
    const activeIds = await repository.activeMemberIds(workspace, conversation.id);
    const activeSet = new Set(activeIds);
    const roles = await chat.rolesOf(workspace, activeIds);
    const nonGuestActive = activeIds.filter((user) => roles.has(user) && roles.get(user) !== "guest");

    let invitees: string[];
    if (options.people && options.people.length > 0) {
      const unique = [...new Set([askedBy, ...options.people])];
      for (const person of unique) {
        if (!activeSet.has(person)) throw new WorkspaceError("invalid_input", "Every invited person must be an active member of this space.");
        if (!roles.has(person) || roles.get(person) === "guest") throw new WorkspaceError("invalid_input", "Only organization members in this space can be scheduled via free/busy.");
      }
      invitees = unique.slice(0, MAX_INVITEES);
    } else {
      invitees = [...new Set([askedBy, ...nonGuestActive])].slice(0, MAX_INVITEES);
    }

    const askerLoc = await localized(workspace, askedBy);
    const spaceLoc = await localized(workspace);
    const words = phrasesFor(spaceLoc.uiLocale);
    const fbContext = personContext(workspace, askedBy, askedRole, ["read"]);

    // Query free/busy ONLY (AGH-250, AGP-025): never read event titles or event details.
    let fbResult: { calendars: FreeBusyCalendarAnswer[] };
    try {
      fbResult = await registry.execute("calendar.freebusy.query", {
        people: invitees,
        from: instant(from),
        to: instant(to),
        timeZone: askerLoc.timeZone,
      }, fbContext) as { calendars: FreeBusyCalendarAnswer[] };
    } catch (error) {
      if (error instanceof WorkspaceError && (error.code === "not_found" || error.code === "not_enabled")) {
        throw new WorkspaceError("unavailable", "Arranging meetings needs Calendar to check free/busy time.");
      }
      throw error;
    }

    const byPerson = new Map<string, FreeBusyCalendarAnswer>();
    for (const cal of fbResult.calendars ?? []) {
      const person = cal.person ?? (cal.calendar.startsWith("primary:") ? cal.calendar.slice("primary:".length) : undefined);
      if (person) byPerson.set(person, cal);
    }

    const availability: PersonAvailability[] = [];
    for (const person of invitees) {
      const entry = byPerson.get(person);
      if (!entry || entry.error) {
        throw new WorkspaceError("precondition_failed", "Could not read free/busy time for every invited member. Make sure their calendars share free/busy with the organization.");
      }
      const busy = (entry.busy ?? []).map((span) => ({ start: epochMilliseconds(span.start), end: epochMilliseconds(span.end) }));
      if (entry.workingHours) {
        availability.push({
          person,
          busy,
          timeZone: entry.workingHours.timeZone,
          workingDays: entry.workingHours.workingDays,
          hours: entry.workingHours.hours,
        });
      } else {
        const personLoc = await localized(workspace, person);
        availability.push({ person, busy, timeZone: personLoc.timeZone });
      }
    }

    const planner = deps.planner?.();
    const slots = planner
      ? await planner.proposeSlots(fbContext, { from, to, durationMinutes, people: availability, maxSlots: 3, referenceZone: askerLoc.timeZone })
      : findCommonSlots({ from, to, durationMinutes, people: availability, maxSlots: 3, referenceZone: askerLoc.timeZone });

    const acting = await deps.agents.underAppointment(workspace, conversation.id, cause);
    if (!acting) throw new WorkspaceError("precondition_failed", "The space's agent appointment is no longer in force.");
    const under = await deps.agents.posting(acting.context, conversation.id, "chat.message.send");
    if (!under) throw new WorkspaceError("forbidden", "The space's agent cannot post under its current appointment.");

    // Pin the space's audience once before reading thread messages or posting (AGH-010, AGH-011).
    const everyone = await readingOf(workspace, conversation);
    const threadRef: ResourceRef | undefined = thread ? { workspace, type: MESSAGE, id: thread } : undefined;

    if (!slots.length) {
      if (options.throwOnEmpty) {
        throw new WorkspaceError("precondition_failed", words.noSlots);
      }
      const posted = await deps.agents.post(acting.context, {
        conversation: conversation.id,
        ...(thread ? { thread } : {}),
        text: words.noSlots,
        id: "agent-mtg-none-" + createHash("sha256").update(`${conversation.id}:${thread ?? ""}:${cause.id}`).digest("hex").slice(0, 40),
      }, under, threadRef ? async () => {
        if ((await everyone([threadRef])).some((readable) => !readable)) {
          throw new WorkspaceError("forbidden", "Someone in the space can no longer read this thread. Nothing is posted.");
        }
      } : undefined);
      return { message: posted.id };
    }

    // Draft the agenda from audience-checked thread messages and keep their refs for re-checking right before posting (AGH-010, AGH-011, AGH-251).
    let title = options.title?.trim() || "";
    let agenda = options.agenda?.trim() || "";
    const checkedMap = new Map<string, ResourceRef>();
    if (threadRef) checkedMap.set(threadRef.id, threadRef);
    if (!agenda || !title) {
      const { messages, refs } = await threadMessagesForAgenda(fbContext, conversation, thread, everyone);
      for (const ref of refs) checkedMap.set(ref.id, ref);
      const drafted = planner
        ? await planner.draftAgenda(fbContext, { ...(title ? { title } : {}), messages, language: spaceLoc.uiLocale })
        : { title: title || words.defaultTitle, agenda: draftAgendaFromMessages(messages, title || undefined) };
      if (!title) title = drafted.title || words.defaultTitle;
      if (!agenda) agenda = drafted.agenda;
    }
    const checkedRefs = [...checkedMap.values()];

    const meetingId = randomUUID();
    const lines = [
      words.pollHeader(title, durationMinutes),
      ...slots.map((slot, index) => `${index + 1}. ${formatSlot(slot, spaceLoc.timeZone)}`),
    ];
    const pollMessageId = "agent-mtg-poll-" + createHash("sha256").update(meetingId).digest("hex").slice(0, 40);
    const posted = await deps.agents.post(acting.context, {
      conversation: conversation.id,
      ...(thread ? { thread } : {}),
      text: lines.join("\n"),
      id: pollMessageId,
    }, under, checkedRefs.length ? async () => {
      if ((await everyone(checkedRefs)).some((readable) => !readable)) {
        throw new WorkspaceError("forbidden", "Someone in the space can no longer read the thread messages used to draft the agenda. Nothing is posted.");
      }
    } : undefined);

    const at = now();
    const stored: StoredSpaceMeeting = {
      workspace,
      id: meetingId,
      conversation: conversation.id,
      thread: thread || posted.id,
      state: "proposed",
      title,
      durationMinutes,
      askedBy,
      invitees,
      agenda,
      slots,
      votes: {},
      pollMessageId: posted.id,
      createdAt: at,
      updatedAt: at,
      version: 1,
    };
    await repository.putSpaceMeeting(stored);
    await events?.publish(acting.context, "chat.meeting.proposed", {
      conversation: conversation.id, thread: stored.thread, meeting: stored.id, askedBy, slots: stored.slots.length,
    }, { subject: conversation.id });
    return { meeting: meetingViewOf(stored), message: posted.id };
  }

  /** Called from `answers.ts` when a member mentions the space agent asking to arrange/find time for a meeting. */
  async function proposeFromMention(
    _context: ExecutionContext,
    record: Appointed,
    conversation: StoredConversation,
    asked: ChatMessage,
  ): Promise<{ message: string; kind: "meeting_proposal" } | undefined> {
    if (!record.duties.includes("meetings") || asked.sender.kind !== "person") return undefined;
    const role = (await chat.rolesOf(conversation.workspace, [asked.sender.id])).get(asked.sender.id);
    if (!role || role === "guest") return undefined;
    const parsed = parseMeetingRequest(asked.text, now());
    const mentionedPeople = asked.mentions.filter((mention) => mention.ref.kind === "person").map((mention) => mention.ref.id);
    const result = await proposeInternal({
      workspace: conversation.workspace,
      conversation,
      askedBy: asked.sender.id,
      askedRole: role,
      thread: asked.thread ?? asked.id,
      ...(parsed.title ? { title: parsed.title } : {}),
      durationMinutes: parsed.durationMinutes,
      ...(mentionedPeople.length ? { people: mentionedPeople } : {}),
      from: parsed.from,
      to: parsed.to,
      cause: { id: asked.id, correlationid: asked.id },
      throwOnEmpty: false,
    });
    return { message: result.message, kind: "meeting_proposal" };
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Capability handlers

  async function propose(input: Input, context: ExecutionContext) {
    const id = String(input.conversation);
    const { conversation, member, role } = await chat.within(context, id);
    if (conversation.kind !== "space" || conversation.encrypted) {
      throw new WorkspaceError("precondition_failed", "Meetings can only be arranged from an unencrypted Chat space.");
    }
    if (role === "guest") throw new WorkspaceError("forbidden", "Guests cannot arrange space meetings from members' free/busy schedules.");
    const durationMinutes = input.durationMinutes === undefined ? DEFAULT_MEETING_DURATION_MINUTES : Number(input.durationMinutes);
    if (!Number.isInteger(durationMinutes) || durationMinutes < 15 || durationMinutes > 480) {
      throw new WorkspaceError("invalid_input", "Choose a meeting duration between 15 and 480 minutes.");
    }
    const current = now();
    const from = typeof input.from === "string" ? epochMilliseconds(input.from) : current;
    const to = typeof input.to === "string" ? epochMilliseconds(input.to) : from + 7 * DAY;
    if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) {
      throw new WorkspaceError("invalid_input", "The search window must end after it starts.");
    }
    if (to - from > MAX_WINDOW_DAYS * DAY) {
      throw new WorkspaceError("invalid_input", `Search at most ${MAX_WINDOW_DAYS} days at a time.`);
    }
    const people = Array.isArray(input.people) ? input.people.map(String) : undefined;
    const result = await proposeInternal({
      workspace: context.workspace,
      conversation,
      askedBy: context.actor.id,
      askedRole: role,
      firstPosition: member.firstPosition,
      ...(typeof input.thread === "string" && input.thread ? { thread: input.thread } : {}),
      ...(typeof input.title === "string" && input.title.trim() ? { title: input.title.trim() } : {}),
      durationMinutes,
      ...(people ? { people } : {}),
      from: Math.max(from, current),
      to,
      ...(typeof input.agenda === "string" && input.agenda.trim() ? { agenda: input.agenda.trim() } : {}),
      cause: { id: context.requestId, correlationid: context.correlationId ?? context.requestId },
      throwOnEmpty: true,
    });
    return { meeting: result.meeting!, message: result.message };
  }

  async function vote(input: Input, context: ExecutionContext) {
    const id = String(input.conversation);
    const meetingId = String(input.meeting);
    const slot = Number(input.slot);
    const chosen = input.vote === undefined ? true : Boolean(input.vote);
    const { member } = await chat.within(context, id);
    const updated = await repository.atomically(context.workspace, async (store) => {
      const current = await store.spaceMeeting(context.workspace, meetingId);
      if (!current || current.conversation !== id || !await threadVisible(store, context.workspace, id, current.thread, member.firstPosition)) {
        throw new WorkspaceError("not_found", "There is no such meeting proposal in this space.");
      }
      if (current.state !== "proposed" || (current.confirmClaim && now() - current.confirmClaim.at < CLAIM_LEASE_MS)) {
        throw new WorkspaceError("conflict", "Voting is closed: this meeting has already been settled.");
      }
      if (!Number.isInteger(slot) || slot < 0 || slot >= current.slots.length) throw new WorkspaceError("invalid_input", "Choose one of the proposed time slots.");
      const key = String(slot);
      const before = current.votes[key] ?? [];
      const nextList = chosen
        ? [...new Set([...before, context.actor.id])]
        : before.filter((user) => user !== context.actor.id);
      const next: StoredSpaceMeeting = {
        ...current,
        votes: { ...current.votes, [key]: nextList },
        updatedAt: now(),
        version: current.version + 1,
      };
      if (!await store.swapSpaceMeeting(next, current.version)) {
        throw new WorkspaceError("conflict", "This meeting proposal changed concurrently. Try voting again.");
      }
      return next;
    });
    await events?.publish(context, "chat.meeting.voted", {
      conversation: id, thread: updated.thread, meeting: updated.id, user: context.actor.id, slot, voted: chosen,
    }, { subject: id });
    return { meeting: meetingViewOf(updated) };
  }

  async function confirm(input: Input, context: ExecutionContext) {
    // AGH-251, AGP-031: confirming creates a Calendar event and sends invitations to guests — only the asker in person.
    if (!personInPerson(context)) {
      throw new WorkspaceError("forbidden", "Only the person who asked for the meeting can confirm it in person. An agent or app never confirms calendar invitations on its own.");
    }
    const id = String(input.conversation);
    const meetingId = String(input.meeting);
    const slot = Number(input.slot);
    const { conversation, member } = await chat.within(context, id);
    const registry = deps.registry();
    if (!registry) throw new WorkspaceError("unavailable", "Confirming a meeting needs Calendar, which this server cannot reach.");

    // Atomic CAS claim prevents concurrent confirm() calls from creating duplicate Meet rooms or Calendar invitations.
    const claimToken = randomUUID();
    const claim = await repository.atomically(context.workspace, async (store) => {
      const current = await store.spaceMeeting(context.workspace, meetingId);
      if (!current || current.conversation !== id || !await threadVisible(store, context.workspace, id, current.thread, member.firstPosition)) {
        throw new WorkspaceError("not_found", "There is no such meeting proposal in this space.");
      }
      if (current.askedBy !== context.actor.id) {
        throw new WorkspaceError("forbidden", "Only the member who asked to arrange this meeting can confirm the time and send invitations.");
      }
      if (!Number.isInteger(slot) || slot < 0 || slot >= current.slots.length) {
        throw new WorkspaceError("invalid_input", "Choose one of the proposed time slots.");
      }
      // Idempotent confirmation: repeating confirm for the same slot returns the existing scheduled meeting and never sends duplicate invitations (HAT-93).
      if ((current.state === "scheduled" || current.state === "completed") && current.chosenSlot === slot) {
        return { kind: "done" as const, meeting: current };
      }
      if (current.state !== "proposed") {
        throw new WorkspaceError("conflict", "This meeting proposal is no longer open to confirm.");
      }
      const at = now();
      if (current.confirmClaim && at - current.confirmClaim.at < CLAIM_LEASE_MS) {
        throw new WorkspaceError("conflict", "This meeting is already being confirmed. Try again in a moment.");
      }
      const claimed: StoredSpaceMeeting = {
        ...current,
        confirmClaim: { token: claimToken, slot, at },
        updatedAt: at,
        version: current.version + 1,
      };
      if (!await store.swapSpaceMeeting(claimed, current.version)) {
        throw new WorkspaceError("conflict", "This meeting is already being confirmed. Try again in a moment.");
      }
      return { kind: "claimed" as const, meeting: claimed };
    });
    if (claim.kind === "done") return { meeting: meetingViewOf(claim.meeting) };

    let claimed = claim.meeting;
    let meetId = claimed.meetId;
    let meetCode = claimed.meetCode;
    let meetLink = claimed.meetLink;
    let hostAgentAppointed = Boolean(claimed.hostAgentAppointed);
    let calendarEventId = claimed.calendarEventId;

    const releaseConfirmClaim = async () => {
      await repository.atomically(context.workspace, async (store) => {
        const latest = await store.spaceMeeting(context.workspace, meetingId);
        if (!latest || latest.confirmClaim?.token !== claimToken) return;
        const { confirmClaim: _drop, ...rest } = latest;
        const released: StoredSpaceMeeting = {
          ...rest,
          ...(meetId ? { meetId } : {}),
          ...(meetCode ? { meetCode } : {}),
          ...(meetLink ? { meetLink } : {}),
          ...(hostAgentAppointed ? { hostAgentAppointed: true } : {}),
          ...(calendarEventId ? { calendarEventId } : {}),
          updatedAt: now(),
          version: latest.version + 1,
        };
        await store.swapSpaceMeeting(released, latest.version);
      }).catch((releaseError) => deps.log?.(releaseError));
    };

    try {
      const chosen = claimed.slots[slot]!;
      const startMs = epochMilliseconds(chosen.start);
      const endMs = epochMilliseconds(chosen.end);
      const title = typeof input.title === "string" && input.title.trim() ? input.title.trim().slice(0, 200) : claimed.title;
      const agenda = typeof input.agenda === "string" && input.agenda.trim() ? input.agenda.trim().slice(0, 4000) : claimed.agenda;
      const minutesShare: SharedRole = input.minutesShare === "editor" || input.minutesShare === "commenter" ? input.minutesShare : "viewer";
      const reviewMinutesFirst = Boolean(input.reviewMinutesFirst);
      const appointHostAgent = Boolean(input.appointHostAgent);
      const guests = claimed.invitees.filter((person) => person !== context.actor.id);
      const askerLoc = await localized(context.workspace, context.actor.id);
      const spaceLoc = await localized(context.workspace);
      const words = phrasesFor(spaceLoc.uiLocale);
      const defined = new Set(registry.definitions().map((entry) => entry.id));

      // 1. Create Meet meeting link without starting a call or ringing anyone (AGH-251, AGH-252).
      if (defined.has("meet.meeting.create")) {
        if (!meetId) {
          const created = await registry.execute("meet.meeting.create", {
            calendarEvent: false,
            title,
            start: startMs,
            end: endMs,
            timeZone: askerLoc.timeZone,
            invitees: guests,
            conversation: { id: conversation.id, thread: claimed.thread },
            postMinutes: { reviewBeforePost: reviewMinutesFirst, share: minutesShare },
          }, context) as { meeting: { id: string; code: string; link: string } };
          meetId = created.meeting.id;
          meetCode = created.meeting.code;
          meetLink = created.meeting.link;
          // Persist the created Meet room onto the claimed row so a retry after a transient Calendar failure reuses it.
          claimed = await repository.atomically(context.workspace, async (store) => {
            const latest = await store.spaceMeeting(context.workspace, meetingId);
            if (!latest || latest.confirmClaim?.token !== claimToken) return claimed;
            const next: StoredSpaceMeeting = { ...latest, meetId, meetCode, meetLink, updatedAt: now(), version: latest.version + 1 };
            await store.swapSpaceMeeting(next, latest.version);
            return next;
          });
        }
        // Optional hosting appointment at confirmation time (AGH-253).
        if (appointHostAgent && !hostAgentAppointed) {
          if (!defined.has("meet.agent.appoint")) {
            throw new WorkspaceError("not_enabled", "Appointing a hosting agent needs Meet's hosting agent feature.");
          }
          await registry.execute("meet.agent.appoint", { meeting: meetId }, context);
          hostAgentAppointed = true;
        }
      } else if (appointHostAgent) {
        throw new WorkspaceError("not_enabled", "Appointing a hosting agent requires the Meet module.");
      }

      // 2. Create Calendar event as the asker with Meet link, agenda, guests, and thread attachment (AGH-251, HAT-93).
      if (!calendarEventId) {
        const startLocal = time.toLocal(chosen.start, askerLoc.timeZone).slice(0, 16);
        const endLocal = time.toLocal(chosen.end, askerLoc.timeZone).slice(0, 16);
        const description = [agenda, meetLink ? `Meet: ${meetLink}` : ""].filter(Boolean).join("\n\n");
        const attachments = [
          ...(meetId ? [{ type: "meet.meeting", id: meetId }] : []),
          { type: CONVERSATION, id: conversation.id },
          { type: MESSAGE, id: claimed.thread },
        ];
        const createdEvent = await registry.execute("calendar.event.create", {
          title,
          time: { kind: "zoned", start: startLocal, end: endLocal, timeZone: askerLoc.timeZone, dst },
          description,
          ...(meetLink ? { location: meetLink } : {}),
          attendees: guests,
          attachments,
        }, context) as { id: string };
        calendarEventId = createdEvent.id;
      }

      const reminderMinutes = await deps.reminderDefault?.(context.workspace).catch(() => DEFAULT_MEETING_REMINDER_MINUTES) ?? DEFAULT_MEETING_REMINDER_MINUTES;
      const at = now();

      // Post confirmation reply in the thread as the space's agent if still appointed and audience-readable.
      let confirmMessageId: string | undefined;
      const acting = await deps.agents.underAppointment(context.workspace, conversation.id, { id: context.requestId, correlationid: context.correlationId ?? context.requestId });
      if (acting) {
        const under = await deps.agents.posting(acting.context, conversation.id, "chat.message.send").catch(() => undefined);
        if (under) {
          const everyone = await readingOf(context.workspace, conversation);
          const posted = await deps.agents.post(acting.context, {
            conversation: conversation.id,
            thread: claimed.thread,
            text: words.scheduled(title, formatSlot(chosen, spaceLoc.timeZone), meetLink),
            id: "agent-mtg-ok-" + createHash("sha256").update(claimed.id).digest("hex").slice(0, 40),
          }, under, async () => {
            const [readable] = await everyone([{ workspace: context.workspace, type: MESSAGE, id: claimed.thread }]);
            if (!readable) throw new WorkspaceError("forbidden", "Not every member can read this thread.");
          }).catch(() => undefined);
          confirmMessageId = posted?.id;
        }
      }

      const scheduled = await repository.atomically(context.workspace, async (store) => {
        const latest = await store.spaceMeeting(context.workspace, meetingId);
        const base = latest ?? claimed;
        const { confirmClaim: _drop, ...rest } = base;
        const next: StoredSpaceMeeting = {
          ...rest,
          state: "scheduled",
          title,
          agenda,
          chosenSlot: slot,
          calendarEventId,
          ...(meetId ? { meetId } : {}),
          ...(meetCode ? { meetCode } : {}),
          ...(meetLink ? { meetLink } : {}),
          ...(confirmMessageId ? { confirmMessageId } : {}),
          minutesShare,
          ...(reviewMinutesFirst ? { reviewMinutesFirst: true } : {}),
          ...(hostAgentAppointed ? { hostAgentAppointed: true } : {}),
          reminderMinutes,
          updatedAt: at,
          version: base.version + 1,
        };
        await store.swapSpaceMeeting(next, base.version);
        return next;
      });

      // 3. Schedule deterministic thread reminder and start-time meeting card (AGH-252, HAT-94).
      const remindAt = Math.max(at, startMs - reminderMinutes * MINUTE);
      await deps.schedule(MEETING_REMINDER_TASK, { conversation: conversation.id, meeting: scheduled.id } satisfies MeetingTask,
        remindAt, `chat-meeting-remind:${context.workspace}:${scheduled.id}`, context.workspace);
      await deps.schedule(MEETING_START_TASK, { conversation: conversation.id, meeting: scheduled.id } satisfies MeetingTask,
        Math.max(at, startMs), `chat-meeting-start:${context.workspace}:${scheduled.id}`, context.workspace);

      await events?.publish(context, "chat.meeting.scheduled", {
        conversation: conversation.id, thread: scheduled.thread, meeting: scheduled.id,
        calendarEventId, ...(meetId ? { meetId } : {}), start: chosen.start, end: chosen.end,
      }, { subject: conversation.id });
      return { meeting: meetingViewOf(scheduled) };
    } catch (error) {
      await releaseConfirmClaim();
      throw error;
    }
  }

  async function get(input: Input, context: ExecutionContext) {
    const id = String(input.conversation);
    const meetingId = String(input.meeting);
    const { member } = await chat.within(context, id);
    const found = await repository.spaceMeeting(context.workspace, meetingId);
    if (!found || found.conversation !== id || !await threadVisible(repository, context.workspace, id, found.thread, member.firstPosition)) {
      throw new WorkspaceError("not_found", "There is no such meeting in this space.");
    }
    return { meeting: meetingViewOf(found) };
  }

  async function list(input: Input, context: ExecutionContext) {
    const id = String(input.conversation);
    const thread = typeof input.thread === "string" && input.thread ? input.thread : undefined;
    const limit = typeof input.limit === "number" ? Math.max(1, Math.min(100, Math.floor(input.limit))) : 50;
    const { member } = await chat.within(context, id);
    if (thread && !await threadVisible(repository, context.workspace, id, thread, member.firstPosition)) {
      return { meetings: [] };
    }
    const found = await repository.spaceMeetings(context.workspace, id, thread, limit);
    if (!found.length) return { meetings: [] };
    const roots = new Map((await repository.messagesById(context.workspace, [...new Set(found.map((entry) => entry.thread))]))
      .map((root) => [root.id, root]));
    const visible = found.filter((entry) => {
      const root = roots.get(entry.thread);
      return Boolean(root && root.conversation === id && !root.removedAt && root.position >= member.firstPosition);
    });
    return { meetings: visible.map(meetingViewOf) };
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Worker tasks: reminder before start, meeting card at start (AGH-252, HAT-94).

  async function remindDue(workspace: string, task: MeetingTask, cause: Pick<EventEnvelope, "id" | "correlationid">) {
    const stored = await repository.spaceMeeting(workspace, task.meeting);
    if (!stored || stored.conversation !== task.conversation || stored.state !== "scheduled" || stored.reminderMessageId) {
      return { reminded: false };
    }
    const conv = await repository.conversation(workspace, stored.conversation);
    if (!conv || conv.deletedAt) return { reminded: false };
    const acting = await deps.agents.underAppointment(workspace, stored.conversation, cause);
    if (!acting) return { reminded: false, reason: "appointment" };
    const under = await deps.agents.posting(acting.context, stored.conversation, "chat.message.send").catch(() => undefined);
    if (!under) return { reminded: false, reason: "delegation" };
    const everyone = await readingOf(workspace, conv);
    const spaceLoc = await localized(workspace);
    const words = phrasesFor(spaceLoc.uiLocale);
    let posted: { id: string };
    try {
      posted = await deps.agents.post(acting.context, {
        conversation: stored.conversation,
        thread: stored.thread,
        text: words.reminder(stored.title, stored.reminderMinutes ?? DEFAULT_MEETING_REMINDER_MINUTES, stored.agenda),
        id: "agent-mtg-rem-" + createHash("sha256").update(stored.id).digest("hex").slice(0, 40),
      }, under, async () => {
        const root = await repository.message(workspace, stored.thread);
        if (!root || root.conversation !== stored.conversation || root.removedAt) {
          throw new WorkspaceError("not_found", "The meeting's thread is no longer available.");
        }
        const [readable] = await everyone([{ workspace, type: MESSAGE, id: stored.thread }]);
        if (!readable) throw new WorkspaceError("forbidden", "Not every member of this space can read the meeting's thread. Nothing is posted.");
      });
    } catch (error) {
      if (error instanceof WorkspaceError && (error.code === "forbidden" || error.code === "not_found")) {
        return { reminded: false, reason: "audience" };
      }
      throw error;
    }
    const next: StoredSpaceMeeting = { ...stored, reminderMessageId: posted.id, updatedAt: now(), version: stored.version + 1 };
    await repository.putSpaceMeeting(next);
    await events?.publish(acting.context, "chat.meeting.reminded", {
      conversation: stored.conversation, thread: stored.thread, meeting: stored.id, message: posted.id,
    }, { subject: stored.conversation });
    return { reminded: true, message: posted.id };
  }

  async function startDue(workspace: string, task: MeetingTask, cause: Pick<EventEnvelope, "id" | "correlationid">) {
    const stored = await repository.spaceMeeting(workspace, task.meeting);
    if (!stored || stored.conversation !== task.conversation || stored.state !== "scheduled" || stored.startMessageId) {
      return { started: false };
    }
    const conv = await repository.conversation(workspace, stored.conversation);
    if (!conv || conv.deletedAt) return { started: false };
    const acting = await deps.agents.underAppointment(workspace, stored.conversation, cause);
    if (!acting) return { started: false, reason: "appointment" };
    const under = await deps.agents.posting(acting.context, stored.conversation, "chat.message.send").catch(() => undefined);
    if (!under) return { started: false, reason: "delegation" };
    const everyone = await readingOf(workspace, conv);
    const chosen = stored.chosenSlot !== undefined ? stored.slots[stored.chosenSlot] : undefined;
    const spaceLoc = await localized(workspace);
    const words = phrasesFor(spaceLoc.uiLocale);
    let posted: { id: string };
    try {
      posted = await deps.agents.post(acting.context, {
        conversation: stored.conversation,
        thread: stored.thread,
        text: words.started(stored.title, stored.agenda),
        meeting: {
          title: stored.title,
          ...(stored.meetLink ? { link: stored.meetLink } : {}),
          ...(stored.meetCode ? { code: stored.meetCode } : {}),
          ...(chosen ? { start: chosen.start, end: chosen.end } : {}),
          ...(stored.agenda ? { agenda: stored.agenda } : {}),
        },
        id: "agent-mtg-start-" + createHash("sha256").update(stored.id).digest("hex").slice(0, 40),
      }, under, async () => {
        const root = await repository.message(workspace, stored.thread);
        if (!root || root.conversation !== stored.conversation || root.removedAt) {
          throw new WorkspaceError("not_found", "The meeting's thread is no longer available.");
        }
        const [readable] = await everyone([{ workspace, type: MESSAGE, id: stored.thread }]);
        if (!readable) throw new WorkspaceError("forbidden", "Not every member of this space can read the meeting's thread. Nothing is posted.");
      });
    } catch (error) {
      if (error instanceof WorkspaceError && (error.code === "forbidden" || error.code === "not_found")) {
        return { started: false, reason: "audience" };
      }
      throw error;
    }
    const next: StoredSpaceMeeting = { ...stored, startMessageId: posted.id, updatedAt: now(), version: stored.version + 1 };
    await repository.putSpaceMeeting(next);
    await events?.publish(acting.context, "chat.meeting.started", {
      conversation: stored.conversation, thread: stored.thread, meeting: stored.id, message: posted.id,
      ...(stored.meetId ? { meetId: stored.meetId } : {}),
    }, { subject: stored.conversation });
    return { started: true, message: posted.id };
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Posting minutes back to the originating thread (AGH-253, AGH-180, HAT-95, HAT-61).

  async function postMinutesInternal(options: {
    workspace: string;
    conversation: string;
    meetingId: string;
    file?: string;
    summary?: string;
    decisions: string[];
    actionItems: SpaceMeetingActionItem[];
    share?: SharedRole;
    sharer?: ExecutionContext;
    extraCheck?: (everyone: (resources: readonly ResourceRef[]) => Promise<boolean[]>) => Promise<void>;
    cause: Pick<EventEnvelope, "id" | "correlationid">;
  }) {
    const { workspace, conversation, meetingId, decisions, actionItems, cause } = options;
    const conv = await repository.conversation(workspace, conversation);
    if (!conv || conv.deletedAt) throw new WorkspaceError("not_found", "There is no such conversation.");

    // Atomic CAS claim prevents concurrent postMinutes / minutesDue calls from creating duplicate Office docs or posting twice.
    const claimToken = randomUUID();
    const claim = await repository.atomically(workspace, async (store) => {
      const current = await store.spaceMeeting(workspace, meetingId);
      if (!current || current.conversation !== conversation) {
        throw new WorkspaceError("not_found", "There is no such meeting in this space.");
      }
      if (current.state === "proposed" || current.state === "cancelled") {
        throw new WorkspaceError("precondition_failed", "Minutes can only be posted for a scheduled meeting.");
      }
      // Idempotent: once minutes are posted to the thread, delivering the event or calling again posts nothing twice (HAT-61, HAT-95).
      if (current.minutesMessageId) {
        return { kind: "done" as const, meeting: current };
      }
      const at = now();
      if (current.minutesClaim && at - current.minutesClaim.at < CLAIM_LEASE_MS) {
        throw new WorkspaceError("conflict", "Meeting minutes are already being posted. Try again in a moment.");
      }
      const claimed: StoredSpaceMeeting = {
        ...current,
        minutesClaim: { token: claimToken, at },
        updatedAt: at,
        version: current.version + 1,
      };
      if (!await store.swapSpaceMeeting(claimed, current.version)) {
        throw new WorkspaceError("conflict", "Meeting minutes are already being posted. Try again in a moment.");
      }
      return { kind: "claimed" as const, meeting: claimed };
    });
    if (claim.kind === "done") {
      return { meeting: meetingViewOf(claim.meeting), message: claim.meeting.minutesMessageId!, ...(claim.meeting.minutesFileId ? { file: claim.meeting.minutesFileId } : {}) };
    }

    let claimed = claim.meeting;
    let fileId = options.file ?? claimed.minutesFileId;

    const releaseMinutesClaim = async () => {
      await repository.atomically(workspace, async (store) => {
        const latest = await store.spaceMeeting(workspace, meetingId);
        if (!latest || latest.minutesClaim?.token !== claimToken) return;
        const { minutesClaim: _drop, ...rest } = latest;
        const released: StoredSpaceMeeting = {
          ...rest,
          ...(fileId ? { minutesFileId: fileId } : {}),
          updatedAt: now(),
          version: latest.version + 1,
        };
        await store.swapSpaceMeeting(released, latest.version);
      }).catch((releaseError) => deps.log?.(releaseError));
    };

    try {
      const acting = await deps.agents.underAppointment(workspace, conversation, cause);
      if (!acting) throw new WorkspaceError("precondition_failed", "The space's agent appointment is no longer in force.");
      const under = await deps.agents.posting(acting.context, conversation, "chat.message.send");
      if (!under) throw new WorkspaceError("forbidden", "The space's agent cannot post under its current appointment.");

      const everyone = await readingOf(workspace, conv);
      const verifyAudience = async () => {
        const root = await repository.message(workspace, claimed.thread);
        if (!root || root.conversation !== conversation || root.removedAt) {
          throw new WorkspaceError("not_found", "The meeting's thread is no longer available.");
        }
        const [threadReadable] = await everyone([{ workspace, type: MESSAGE, id: claimed.thread }]);
        if (!threadReadable) {
          throw new WorkspaceError("forbidden", "Not every member of this space can read the meeting's thread. Nothing is posted.");
        }
        await options.extraCheck?.(everyone);
      };
      // Check audience readability BEFORE creating any Office document so a refusal leaves no orphan file.
      await verifyAudience();

      const spaceLoc = await localized(workspace);
      const words = phrasesFor(spaceLoc.uiLocale);
      const share: SharedRole = options.share ?? claimed.minutesShare ?? "viewer";

      const lines: string[] = [words.minutesHeader(claimed.title)];
      if (options.summary?.trim()) lines.push("", options.summary.trim());
      if (decisions.length) lines.push("", `${words.decisions}:`, ...decisions.map((decision) => `• ${decision}`));
      if (actionItems.length) {
        lines.push("", `${words.actions}:`, ...actionItems.map((item) => {
          const meta = [item.owner, item.dueDate].filter(Boolean).join(", ");
          return `• ${item.text}${meta ? ` (${meta})` : ""}`;
        }));
      }
      if (lines.length === 1) lines.push("", words.noHighlights);
      const text = lines.join("\n");

      let sharer = options.sharer;
      const registry = deps.registry();
      const defined = new Set(registry?.definitions().map((entry) => entry.id) ?? []);
      // If no existing Drive document was supplied and Office is available, create the minutes Smart Doc owned by the organizer/sharer.
      if (!fileId && registry && defined.has("office.document.create") && defined.has("office.doc.write")) {
        const organizerRole = (await chat.rolesOf(workspace, [claimed.askedBy])).get(claimed.askedBy);
        const docOwner = sharer ?? (organizerRole ? personContext(workspace, claimed.askedBy, organizerRole, ["read", "write"]) : callUnder(acting.context));
        const made = await registry.execute("office.document.create", { kind: "doc", name: words.minutesTitle(claimed.title).slice(0, 200) }, docOwner) as { id: string };
        await registry.execute("office.doc.write", { id: made.id, text, mode: "replace" }, docOwner);
        fileId = made.id;
        sharer = docOwner;
        claimed = await repository.atomically(workspace, async (store) => {
          const latest = await store.spaceMeeting(workspace, meetingId);
          if (!latest || latest.minutesClaim?.token !== claimToken) return claimed;
          const next: StoredSpaceMeeting = { ...latest, minutesFileId: fileId, updatedAt: now(), version: latest.version + 1 };
          await store.swapSpaceMeeting(next, latest.version);
          return next;
        });
      }

      // Re-verify audience readability right before posting (AGH-011).
      const posted = await deps.agents.post(acting.context, {
        conversation,
        thread: claimed.thread,
        text,
        ...(fileId ? { files: [fileId], share } : {}),
        id: "agent-mtg-min-" + createHash("sha256").update(claimed.id).digest("hex").slice(0, 40),
      }, under, verifyAudience, false, sharer);

      const next = await repository.atomically(workspace, async (store) => {
        const latest = await store.spaceMeeting(workspace, meetingId);
        const base = latest ?? claimed;
        const { minutesClaim: _drop, ...rest } = base;
        const completed: StoredSpaceMeeting = {
          ...rest,
          state: "completed",
          minutesMessageId: posted.id,
          ...(fileId ? { minutesFileId: fileId } : {}),
          minutesShare: share,
          updatedAt: now(),
          version: base.version + 1,
        };
        await store.swapSpaceMeeting(completed, base.version);
        return completed;
      });
      await events?.publish(acting.context, "chat.meeting.minutes.posted", {
        conversation, thread: claimed.thread, meeting: claimed.id, message: posted.id, ...(fileId ? { file: fileId } : {}), share,
      }, { subject: conversation });
      return { meeting: meetingViewOf(next), message: posted.id, ...(fileId ? { file: fileId } : {}) };
    } catch (error) {
      await releaseMinutesClaim();
      throw error;
    }
  }

  async function postMinutes(input: Input, context: ExecutionContext) {
    const id = String(input.conversation);
    const meetingId = String(input.meeting);
    const { member, role } = await chat.within(context, id);
    const stored = await repository.spaceMeeting(context.workspace, meetingId);
    if (!stored || stored.conversation !== id || !await threadVisible(repository, context.workspace, id, stored.thread, member.firstPosition)) {
      throw new WorkspaceError("not_found", "There is no such meeting in this space.");
    }
    // Agents may only post minutes under a valid active space appointment — never via organizer/manager identity bypass.
    const person = !namesAgent(context);
    const isOrganizer = person && context.actor.id === stored.askedBy;
    const isManager = person && member.role === "manager" && role !== "guest";
    const under = await deps.agents.posting(context, id, "chat.message.send").catch(() => undefined);
    if (!isOrganizer && !isManager && !under) {
      throw new WorkspaceError("forbidden", "Only the meeting organizer, a space manager, or the space's agent can post minutes back to the thread.");
    }
    const decisions = Array.isArray(input.decisions) ? input.decisions.map(String).map((value) => value.trim()).filter(Boolean).slice(0, 30) : [];
    const actionItems: SpaceMeetingActionItem[] = Array.isArray(input.actionItems)
      ? input.actionItems.map((raw) => {
        const entry = raw as Record<string, unknown>;
        return {
          text: String(entry.text ?? "").trim(),
          ...(typeof entry.owner === "string" && entry.owner.trim() ? { owner: entry.owner.trim() } : {}),
          ...(typeof entry.dueDate === "string" && entry.dueDate.trim() ? { dueDate: entry.dueDate.trim() } : {}),
        };
      }).filter((item) => item.text).slice(0, 30)
      : [];
    const share: SharedRole | undefined = input.share === "editor" || input.share === "commenter" || input.share === "viewer" ? input.share : undefined;
    const file = typeof input.file === "string" && input.file.trim() ? input.file.trim() : undefined;
    const summary = typeof input.summary === "string" && input.summary.trim() ? input.summary.trim().slice(0, 4000) : undefined;

    if (file) {
      // Restrict non-organizer managers and agents from sharing arbitrary Drive files under the space agent's name.
      const organizerInPerson = personInPerson(context) && context.actor.id === stored.askedBy;
      const alreadyLinked = stored.minutesFileId === file;
      if (!organizerInPerson && !alreadyLinked) {
        throw new WorkspaceError("forbidden", "Only the meeting organizer in person can attach an external minutes document.");
      }
      if (deps.documents) {
        const doc = await deps.documents.find(callerOf(context), file);
        if (!doc) throw new WorkspaceError("not_found", "The minutes document was not found or you do not have access to it.");
        if (doc.kind !== "doc") throw new WorkspaceError("invalid_input", "Meeting minutes must be a Drive document.");
        if (!await deps.documents.allowed(callerOf(context), file, "share").catch(() => false)) {
          throw new WorkspaceError("forbidden", "You do not have permission to share this document with the space.");
        }
      }
    }

    return postMinutesInternal({
      workspace: context.workspace,
      conversation: id,
      meetingId,
      ...(file ? { file } : {}),
      ...(summary ? { summary } : {}),
      decisions,
      actionItems,
      ...(share ? { share } : {}),
      sharer: context,
      cause: { id: context.requestId, correlationid: context.correlationId ?? context.requestId },
    });
  }

  /** Automatic hook when `minutes.summary.ready` fires for a call belonging to a scheduled space meeting (AGH-253, AGH-180). */
  async function onMinutesReady(event: EventEnvelope) {
    const summaryId = (event.data as { summary?: string }).summary;
    if (!summaryId) return;
    const source = deps.minutesSource?.();
    const calls = deps.calls?.();
    if (!source?.describe || !calls?.originOf) return;
    const described = await source.describe(event.workspace, summaryId).catch(() => undefined);
    if (!described) return;
    const origin = await calls.originOf(event.workspace, described.call).catch(() => undefined);
    if (!origin || origin.type !== "meet.meeting") return;
    const meeting = await repository.spaceMeetingByMeet(event.workspace, origin.id);
    if (!meeting || meeting.minutesMessageId || meeting.reviewMinutesFirst) return;
    await deps.schedule(
      MEETING_MINUTES_TASK,
      { conversation: meeting.conversation, meeting: meeting.id, summary: summaryId } satisfies MeetingMinutesTask,
      now(),
      `chat-meeting-minutes:${event.workspace}:${meeting.id}`,
      event.workspace,
    );
  }

  async function minutesDue(workspace: string, task: MeetingMinutesTask, cause: Pick<EventEnvelope, "id" | "correlationid">) {
    const stored = await repository.spaceMeeting(workspace, task.meeting);
    if (!stored || stored.conversation !== task.conversation || stored.minutesMessageId || stored.reviewMinutesFirst) {
      return { posted: false };
    }
    const source = deps.minutesSource?.();
    const described = await source?.describe?.(workspace, task.summary).catch(() => undefined);
    if (!described) return { posted: false, reason: "summary" };
    const decisions = described.items.filter((item) => item.kind === "decision").map((item) => item.text);
    const peopleIds = [...new Set(described.items.map((item) => item.assigneeId).filter((id): id is string => Boolean(id)))];
    const people = peopleIds.length ? await chat.people(workspace, peopleIds) : new Map();
    const actionItems: SpaceMeetingActionItem[] = described.items.filter((item) => item.kind === "action").map((item) => ({
      text: item.text,
      ...(item.assigneeId ? { owner: people.get(item.assigneeId)?.name ?? item.assigneeId } : {}),
      ...(item.dueDate ? { dueDate: item.dueDate } : {}),
    }));
    const ownerRole = (await chat.rolesOf(workspace, [described.owner])).get(described.owner);
    const sharer = ownerRole ? personContext(workspace, described.owner, ownerRole, ["read", "write"]) : undefined;
    try {
      const result = await postMinutesInternal({
        workspace,
        conversation: task.conversation,
        meetingId: task.meeting,
        ...(described.document ? { file: described.document } : {}),
        decisions,
        actionItems,
        ...(sharer ? { sharer } : {}),
        // AGH-010, AGH-180: verify every current member of the space was invited or can read the minutes before posting transcript highlights in public.
        extraCheck: async (everyone) => {
          const currentAudience = await deps.audiences()?.of({ workspace, type: CONVERSATION, id: task.conversation });
          if (!currentAudience) throw new WorkspaceError("forbidden", "Space audience cannot be verified for automatic minutes posting.");
          const inviteeSet = new Set(stored.invitees);
          const hasUninvited = currentAudience.principals.some((principal) => !inviteeSet.has(principal.id));
          if (hasUninvited) {
            if (!described.document) {
              throw new WorkspaceError("forbidden", "Not every current member of the space was invited to the meeting. Automatic minutes were withheld.");
            }
            const [docReadable] = await everyone([{ workspace, type: "drive.file", id: described.document }]);
            if (!docReadable) {
              throw new WorkspaceError("forbidden", "Not every current member of the space may read the meeting's minutes. Automatic minutes were withheld.");
            }
          }
        },
        cause,
      });
      return { posted: true, ...result };
    } catch (error) {
      if (error instanceof WorkspaceError && (error.code === "forbidden" || error.code === "not_found")) {
        return { posted: false, reason: "audience" };
      }
      throw error;
    }
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Schemas & Capability Definitions

  const idSchema = meetingIdSchema;
  const meetingViewSchema = spaceMeetingViewSchema;

  const base = { module: "chat", version: 1, execution: "inline", openWorld: false } as const;
  const allChannels = { ...base, channels: ["http", "mcp", "cli", "automation"] } as const;

  const definitions: Record<string, CapabilityDefinition> = {
    propose: {
      ...allChannels, id: "chat.meeting.propose", kind: "command", effect: "write", idempotent: false, requires: { scopes: ["read", "write"] },
      acts: [{ act: "post", resource: CONVERSATION, target: "conversation", reaches: ["people"] }, { act: "read_freebusy", resource: "calendar.calendar" }],
      description: "Finds up to three common free meeting times for members of a Chat space inside every participant's working hours and time zone, reading free/busy intervals only and never event titles, drafts an agenda from audience-checked thread messages, and posts a time-slot poll in the thread without booking any calendar until confirmed. Answers with the meeting proposal and poll message id.",
      input: {
        type: "object", additionalProperties: false, required: ["conversation"],
        properties: {
          conversation: { ...idSchema, description: "The Chat space id." },
          thread: { ...idSchema, description: "Optional thread root message id; when omitted, the poll starts a new thread." },
          title: { type: "string", minLength: 1, maxLength: 200, description: "Optional meeting title." },
          durationMinutes: { type: "integer", minimum: 15, maximum: 480, description: "Meeting length in minutes (default 30)." },
          people: { type: "array", maxItems: MAX_INVITEES, items: idSchema, description: "Space member user ids to include; defaults to all active non-guest members of the space." },
          from: { ...instantSchema, description: "Start of the search window (default now)." },
          to: { ...instantSchema, description: "End of the search window (default 7 days after from)." },
          agenda: { type: "string", maxLength: 4000, description: "Optional agenda; when omitted, drafted from audience-checked thread messages." },
        },
      },
      output: { type: "object", additionalProperties: false, required: ["meeting", "message"], properties: { meeting: meetingViewSchema, message: idSchema } },
    },
    vote: {
      ...allChannels, id: "chat.meeting.vote", kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] },
      acts: [{ act: "post", resource: CONVERSATION, target: "conversation", reaches: ["people"] }],
      description: "Records or withdraws the caller's availability vote on one proposed time slot of a Chat space meeting poll while the proposal is open. Answers with the updated meeting proposal and current vote counts.",
      input: {
        type: "object", additionalProperties: false, required: ["conversation", "meeting", "slot"],
        properties: {
          conversation: { ...idSchema, description: "The Chat space id." },
          meeting: { ...idSchema, description: "The meeting proposal id from chat.meeting.propose or chat.meeting.list." },
          slot: { type: "integer", minimum: 0, maximum: 9, description: "Zero-based index of the proposed slot to vote on." },
          vote: { type: "boolean", description: "True to vote for the slot (default), false to withdraw the vote." },
        },
      },
      output: { type: "object", additionalProperties: false, required: ["meeting"], properties: { meeting: meetingViewSchema } },
    },
    confirm: {
      ...base, channels: ["http", "mcp", "automation"],
      leftOut: { cli: "Confirming a space meeting creates a Calendar event and sends invitations to guests as the asker in person; the command line signs in as an app and never confirms invitations for a person." },
      id: "chat.meeting.confirm", kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] },
      acts: [
        { act: "post", resource: CONVERSATION, target: "conversation", reaches: ["people"] },
        { act: "create", resource: "calendar.event", reaches: ["people"] },
        { act: "send_invitation", resource: "calendar.invitation", reaches: ["people", "outside"] },
        { act: "create", resource: "meet.meeting", reaches: ["people"] },
      ],
      description: "Confirms one proposed time slot as the asker in person, creating one Calendar event with the invited guests, a Meet link, the agreed agenda, and links back to the Chat space and thread, and scheduling a thread reminder and start-time meeting card without ringing anyone. Optionally appoints the asker's agent to host the meeting. Repeating with the same slot is idempotent and sends invitations only once.",
      input: {
        type: "object", additionalProperties: false, required: ["conversation", "meeting", "slot"],
        properties: {
          conversation: { ...idSchema, description: "The Chat space id." },
          meeting: { ...idSchema, description: "The meeting proposal id." },
          slot: { type: "integer", minimum: 0, maximum: 9, description: "Zero-based index of the chosen slot." },
          title: { type: "string", minLength: 1, maxLength: 200, description: "Optional updated meeting title." },
          agenda: { type: "string", maxLength: 4000, description: "Optional updated meeting agenda." },
          appointHostAgent: { type: "boolean", description: "When true, appoints the organizer's Workspace Agent to host the Meet meeting." },
          minutesShare: { type: "string", enum: [...sharedRoles], description: "Access granted to space members when minutes are posted back: viewer (default), commenter or editor." },
          reviewMinutesFirst: { type: "boolean", description: "When true, waits for the organizer to post minutes instead of posting automatically." },
        },
      },
      output: { type: "object", additionalProperties: false, required: ["meeting"], properties: { meeting: meetingViewSchema } },
    },
    get: {
      ...allChannels, id: "chat.meeting.get", kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] },
      acts: [{ act: "read", resource: CONVERSATION, target: "conversation" }],
      description: "Reads one meeting proposed or scheduled from a Chat space, including its candidate time slots, votes, confirmed Calendar event, Meet link, and any posted minutes card.",
      input: {
        type: "object", additionalProperties: false, required: ["conversation", "meeting"],
        properties: { conversation: idSchema, meeting: idSchema },
      },
      output: { type: "object", additionalProperties: false, required: ["meeting"], properties: { meeting: meetingViewSchema } },
    },
    list: {
      ...allChannels, id: "chat.meeting.list", kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] },
      acts: [{ act: "read", resource: CONVERSATION, target: "conversation" }],
      description: "Lists meetings proposed or scheduled from a Chat space, newest first, optionally filtered to one thread, with candidate slots, votes, Meet links, and minutes state.",
      input: {
        type: "object", additionalProperties: false, required: ["conversation"],
        properties: {
          conversation: idSchema,
          thread: { ...idSchema, description: "Optional thread root message id to filter by." },
          limit: { type: "integer", minimum: 1, maximum: 100, description: "Maximum number of meetings to return (default 50)." },
        },
      },
      output: { type: "object", additionalProperties: false, required: ["meetings"], properties: { meetings: { type: "array", items: meetingViewSchema } } },
    },
    postMinutes: {
      ...allChannels, id: "chat.meeting.minutes.post", kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] },
      acts: [
        { act: "post", resource: CONVERSATION, target: "conversation", reaches: ["people"] },
        { act: "share", resource: "drive.file", reaches: ["people"] },
        { act: "create", resource: "drive.file", unless: "file" },
      ],
      description: "Posts the decisions, action items, and a shared Drive minutes card back into the originating thread of a scheduled space meeting, labeled as the space's agent, granting the space's members viewer, commenter or editor access following membership. Idempotent: calling again for a meeting whose minutes were already posted posts nothing a second time.",
      input: {
        type: "object", additionalProperties: false, required: ["conversation", "meeting"],
        properties: {
          conversation: idSchema,
          meeting: idSchema,
          file: { ...idSchema, description: "Optional existing Drive document id for the minutes; when omitted and Office is installed, a Drive document is created from the highlights." },
          summary: { type: "string", maxLength: 4000, description: "Optional short summary text." },
          decisions: { type: "array", maxItems: 30, items: { type: "string", minLength: 1, maxLength: 500 }, description: "Decisions made in the meeting." },
          actionItems: {
            type: "array", maxItems: 30, description: "Action items from the meeting.",
            items: {
              type: "object", additionalProperties: false, required: ["text"],
              properties: { text: { type: "string", minLength: 1, maxLength: 500 }, owner: { type: "string", maxLength: 200 }, dueDate: { type: "string", maxLength: 40 } },
            },
          },
          share: { type: "string", enum: [...sharedRoles], description: "Access granted to the space's members on the minutes card: viewer (default), commenter or editor." },
        },
      },
      output: { type: "object", additionalProperties: false, required: ["meeting", "message"], properties: { meeting: meetingViewSchema, message: idSchema, file: idSchema } },
    },
  };

  function capabilities(availability: (context: ExecutionContext) => Promise<Availability>): Capability<Input>[] {
    return [
      { definition: definitions.propose, availability, run: propose },
      { definition: definitions.vote, availability, run: vote },
      { definition: definitions.confirm, availability, run: confirm },
      { definition: definitions.get, availability, run: get },
      { definition: definitions.list, availability, run: list },
      { definition: definitions.postMinutes, availability, run: postMinutes },
    ];
  }

  return { capabilities, proposeFromMention, remindDue, startDue, onMinutesReady, minutesDue };
}

const event = (type: string, description: string, properties: Record<string, unknown>, required: string[] = []): EventDefinition => ({
  type, version: 1, description, resource: CONVERSATION,
  data: {
    type: "object",
    required: ["conversation", "thread", "meeting", ...required],
    properties: {
      conversation: { type: "string", description: "The space's conversation id." },
      thread: { type: "string", description: "The thread root message id." },
      meeting: { type: "string", description: "The space meeting id." },
      ...properties,
    },
  },
});

export const meetingEvents: EventDefinition[] = [
  event("chat.meeting.proposed", "A space's agent proposed candidate meeting times from members' free/busy schedules.", {
    askedBy: { type: "string", description: "The member who asked to arrange the meeting." },
    slots: { type: "integer", description: "How many candidate time slots were proposed." },
  }, ["askedBy", "slots"]),
  event("chat.meeting.voted", "A member recorded or withdrew a vote on a proposed meeting time slot.", {
    user: { type: "string", description: "The member who voted." },
    slot: { type: "integer", description: "Zero-based slot index." },
    voted: { type: "boolean", description: "Whether the vote is now cast." },
  }, ["user", "slot", "voted"]),
  event("chat.meeting.scheduled", "The asker confirmed a proposed time slot, creating the Calendar event and Meet link.", {
    calendarEventId: { type: "string", description: "The created Calendar event id." },
    meetId: { type: "string", description: "The created Meet meeting id, when Meet is installed." },
    start: instantSchema, end: instantSchema,
  }, ["calendarEventId", "start", "end"]),
  event("chat.meeting.reminded", "A space's agent posted a meeting reminder in the originating thread before start time.", {
    message: { type: "string", description: "The posted reminder message id." },
  }, ["message"]),
  event("chat.meeting.started", "A space's agent posted the meeting card in the originating thread at start time.", {
    message: { type: "string", description: "The posted meeting card message id." },
    meetId: { type: "string", description: "The Meet meeting id, when Meet is installed." },
  }, ["message"]),
  event("chat.meeting.minutes.posted", "A space's agent posted meeting minutes back to the originating thread as a shared Drive card.", {
    message: { type: "string", description: "The posted minutes message id." },
    file: { type: "string", description: "The shared Drive minutes document id." },
    share: { type: "string", enum: [...sharedRoles], description: "Access granted to the space's members." },
  }, ["message", "share"]),
];
