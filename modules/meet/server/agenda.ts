import { randomUUID } from "node:crypto";
import { namesAgent, personInPerson, type AgentDelegation } from "@open-workspace/core/agent-delegation";
import { CALL_RESOURCE, callOver, hosts, type CallView, type ParticipantView } from "@open-workspace/core/call";
import {
  AGENDA_DEFAULTS, callAgendaCapabilities, computeTimekeeping, formatClosingSummary, formatDecisionAnnouncement,
  missingInviteeIds, parseCalendarAgenda, raisedHandQueue,
  type AgendaActionItem, type AgendaDecision, type AgendaItem, type MeetingAgenda, type MeetingAgendaView,
  type MissingInvitee, type ParkedItem, type PreviousOpenSummary, type RaisedHandEntry,
} from "@open-workspace/core/call-agenda";
import type { ConfigScope } from "@open-workspace/core/configuration";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { ResourceRef } from "@open-workspace/core/resource";
import { isPlainDate } from "@open-workspace/intl/time";
import { appointmentMark, carryAppointment } from "@open-workspace/server-core/agent-delegations";
import { readableNow, type Audiences } from "@open-workspace/server-core/audiences";
import type { CallAgendaNotes, CallAgents, CallPromptSource } from "@open-workspace/server-core/call-agents";
import type { Calls, OriginEvents } from "@open-workspace/server-core/calls";
import type { Capability, CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { ServerConfigDefinition } from "@open-workspace/server-core/config/values";
import type { Events } from "@open-workspace/server-core/events";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type { AgentAppointmentRecord, MeetingRecord, MeetRepository } from "./repository.ts";
import { MEETING_ORIGIN } from "./service.ts";

/*
 * Agenda-driven meeting hosting (MA5; requirements-agent-host, AGH-140 to AGH-147, HAT-42 to HAT-46;
 * docs/design/agent-host.md, section 15).
 *
 * - Stores planned agendas per meeting (`meeting:<id>`) and active/historical agendas per call (`call:<id>`).
 * - Seeds a call's agenda from the meeting's planned agenda or a linked Calendar event (structured `agenda` or
 *   parsed `description`), and recalls open decisions, action items and parked points from the previous call (AGH-016).
 * - Computes deterministic timekeeping from an injectable `now` clock (80% warning, 100% overrun, 5-min closing,
 *   2-min off-topic parking threshold), serves structured capabilities over HTTP/MCP/CLI/flows, and registers the
 *   `meet.agenda` prompt source on `CALL_VOICE_SESSIONS` for autonomous hosting turns.
 * - Strictly enforces host/co-host authorization, AX1 `appointmentMark` for appointed hosting agents (refusing
 *   unappointed/held agents), and `personInPerson` on `meet.agent.instruct`.
 */

const orgScope = { scopes: ["organization"] as ConfigScope[], version: 1, effect: "live" as const };
export const meetAgendaSettings: ServerConfigDefinition[] = [
  {
    ...orgScope, key: "meet.agendaWarningPercent", type: "integer", default: AGENDA_DEFAULTS.warningPercent, minimum: 50, maximum: 95,
    label: "Agenda item time warning (%)",
    description: "Percentage of an agenda item's time budget at which the hosting agent gives a time warning (default 80%).",
  },
  {
    ...orgScope, key: "meet.agendaClosingMinutes", type: "integer", default: AGENDA_DEFAULTS.closingMinutes, minimum: 1, maximum: 30,
    label: "Minutes before end to begin closing",
    description: "How many minutes before a meeting's scheduled end the hosting agent moves to closing (default 5 minutes).",
  },
  {
    ...orgScope, key: "meet.agendaOffTopicSeconds", type: "integer", default: AGENDA_DEFAULTS.offTopicSeconds, minimum: 30, maximum: 600,
    label: "Off-topic duration before parking (s)",
    description: "Seconds of off-topic discussion before the hosting agent offers to park the point (default 120 seconds).",
  },
];

export interface MeetAgendaOptions {
  repository: MeetRepository;
  calls: Calls;
  events?: Pick<Events, "publish">;
  memberships?: Pick<Memberships, "people">;
  calendarEvents?(): OriginEvents | undefined;
  agents?(): CallAgents | undefined;
  audiences?(): Audiences | undefined;
  capabilities?(): Pick<CapabilityRegistry, "execute"> | undefined;
  inForce(workspace: string, call: string): Promise<{ row: AgentAppointmentRecord; delegation: AgentDelegation; meeting?: MeetingRecord } | undefined>;
  followupStatuses?(workspace: string, meeting: string): Promise<Map<string, { todoId: string; status: "pending" | "open" | "done" | "overdue" | "dismissed" }>>;
  settings(workspace: string): Promise<{ warningPercent: number; closingMinutes: number; offTopicSeconds: number }>;
  log(error: unknown, message: string): void;
  now?: () => number;
  pollMs?: number;
}

type WhichInput = { call?: string; meeting?: string };
type UpdateItemInput = { id?: string; title: string; minutes?: number; owner?: string; ownerName?: string; notes?: string; materials?: ResourceRef[] };
type UpdateInput = WhichInput & {
  goal?: string;
  items?: UpdateItemInput[];
  extend?: { itemId?: string; addMinutes: number };
  autoAdvance?: boolean;
  fromCalendar?: boolean;
  offTopic?: boolean;
  expectedRevision?: number;
};
type AdvanceInput = WhichInput & { action?: "open" | "next" | "closing" | "close"; itemId?: string };
type ParkInput = WhichInput & { text: string; raisedBy?: string; raisedByName?: string; itemId?: string };
type DecideInput = WhichInput & {
  itemId?: string;
  kind: "decision" | "action";
  entryId?: string;
  text?: string;
  owner?: string;
  clearOwner?: boolean;
  dueDate?: string;
  clearDueDate?: boolean;
  confirmed?: boolean;
  acceptedInMeeting?: boolean;
  announce?: boolean;
};

interface QueuedPrompt {
  id: string;
  prompt: string;
  kind: "agenda" | "instruct";
  instructs: boolean;
}

const meetingScope = (meetingId: string) => `meeting:${meetingId}`;
const callScope = (callId: string) => `call:${callId}`;

function summarizePrevious(
  previous: MeetingAgenda | undefined,
  statuses?: Map<string, { todoId: string; status: "pending" | "open" | "done" | "overdue" | "dismissed" }>,
): PreviousOpenSummary | undefined {
  if (!previous) return undefined;
  const decisions = previous.items.flatMap((item) => item.decisions.map((d) => d.text));
  const actions = previous.items.flatMap((item) => item.actions.map((a) => {
    const live = statuses?.get(a.text.trim().toLowerCase());
    return {
      text: a.text,
      ...(a.owner ? { owner: a.owner } : {}),
      ...(a.ownerName ? { ownerName: a.ownerName } : {}),
      ...(a.dueDate ? { dueDate: a.dueDate } : {}),
      ...(live ? { todoId: live.todoId, status: live.status } : {}),
    };
  }));
  const parked = previous.parked.map((p) => ({
    text: p.text,
    ...(p.raisedByName ? { raisedByName: p.raisedByName } : {}),
  }));
  if (!decisions.length && !actions.length && !parked.length) return undefined;
  return { decisions, actions, parked };
}

export function meetAgenda(options: MeetAgendaOptions) {
  const { repository, calls, events, memberships, log } = options;
  const now = () => (options.now ? options.now() : Date.now());
  const pollMs = options.pollMs ?? 1000;

  // Per-call prompt queues and wake callbacks so host instructions and timer ticks wake the loop immediately.
  const queues = new Map<string, QueuedPrompt[]>();
  const waiters = new Map<string, Set<() => void>>();
  const keyOf = (workspace: string, callId: string) => `${workspace}:${callId}`;

  function wake(workspace: string, callId: string) {
    const set = waiters.get(keyOf(workspace, callId));
    if (!set) return;
    for (const resolve of [...set]) resolve();
  }

  const MAX_QUEUED_PROMPTS = 32;

  function enqueue(workspace: string, callId: string, item: QueuedPrompt) {
    const key = keyOf(workspace, callId);
    const list = queues.get(key) ?? [];
    if (list.length >= MAX_QUEUED_PROMPTS) {
      list.splice(0, list.length - MAX_QUEUED_PROMPTS + 1);
    }
    list.push(item);
    queues.set(key, list);
    wake(workspace, callId);
  }

  async function resolveNames(workspace: string, ids: readonly string[]): Promise<Map<string, string>> {
    const unique = [...new Set(ids.filter(Boolean))];
    if (!unique.length || !memberships) return new Map();
    const people = await memberships.people(workspace, unique).catch(() => []);
    return new Map(people.map((person) => [person.id, person.name]));
  }

  async function resolvePlace(context: ExecutionContext, which: WhichInput): Promise<{ meeting: MeetingRecord; call?: CallView }> {
    if (!which.call && !which.meeting) {
      throw new WorkspaceError("invalid_input", "Name either a call or a meeting.");
    }
    if (which.call) {
      let call = await calls.get(context, which.call);
      if (!call && namesAgent(context)) {
        // Appointed agent context: only allow when this caller's AX1 mark and identity match the call's active appointment.
        const current = await options.inForce(context.workspace, which.call);
        if (
          current?.meeting &&
          appointmentMark(context) === current.delegation.id &&
          context.actor.agent?.id === current.delegation.agent.id &&
          context.actor.id === current.delegation.appointedBy
        ) {
          const running = await calls.running(context.workspace, { type: MEETING_ORIGIN, id: current.meeting.id });
          if (running?.id === which.call) call = running;
        }
      }
      if (!call) throw new WorkspaceError("not_found", "This call is unavailable to you.");
      if (call.origin.type !== MEETING_ORIGIN) {
        throw new WorkspaceError("invalid_input", "Only a meeting's call has a meeting agenda.");
      }
      const meeting = await repository.meeting(context.workspace, call.origin.id);
      if (!meeting) throw new WorkspaceError("not_found", "This meeting is unavailable to you.");
      return { meeting, call };
    }
    const meeting = await repository.meeting(context.workspace, which.meeting!);
    const user = context.actor.id;
    const isAdmin = context.role === "owner" || context.role === "admin";
    if (!meeting || !(isAdmin || meeting.host === user || meeting.cohosts.includes(user) || meeting.invitees.includes(user))) {
      throw new WorkspaceError("not_found", "This meeting is unavailable to you.");
    }
    const running = await calls.running(context.workspace, { type: MEETING_ORIGIN, id: meeting.id });
    return { meeting, ...(running && !callOver(running.state) ? { call: running } : {}) };
  }

  /**
   * Authorizes agenda mutations: allowed for a meeting host/co-host (person) OR the call's appointed, non-held
   * hosting agent with a matching AX1 appointmentMark. Never allows non-hosts, guests, or unappointed/held agents.
   */
  async function requireEditor(context: ExecutionContext, meeting: MeetingRecord, call?: CallView): Promise<{ isAgent: boolean; delegation?: AgentDelegation }> {
    if (namesAgent(context)) {
      if (!call) throw new WorkspaceError("forbidden", "An agent may only manage an agenda inside a live call it is appointed to host.");
      const current = await options.inForce(context.workspace, call.id);
      if (!current) throw new WorkspaceError("forbidden", "No hosting agent is appointed to this call.");
      const { delegation } = current;
      const marked =
        appointmentMark(context) === delegation.id &&
        context.actor.agent?.id === delegation.agent.id &&
        context.actor.id === delegation.appointedBy;
      if (!marked) {
        throw new WorkspaceError("forbidden", "Only the call's appointed hosting agent may manage this agenda.");
      }
      const place = await options.agents?.()?.get(context.workspace, call.id, delegation.id);
      if (place?.held) {
        throw new WorkspaceError("conflict", "A host took over from the agent, so it is held and cannot change the agenda.");
      }
      return { isAgent: true, delegation };
    }
    const user = context.actor.id;
    if (meeting.host === user || meeting.cohosts.includes(user)) {
      return { isAgent: false };
    }
    if (call) {
      const participant = await calls.participant(context, call.id);
      if (participant && participant.admission === "admitted" && hosts(participant.role)) {
        return { isAgent: false };
      }
    }
    throw new WorkspaceError("forbidden", "Only a host, co-host, or the call's appointed hosting agent may change the agenda.");
  }

  async function seedFromCalendar(workspace: string, meeting: MeetingRecord, at?: number): Promise<{ goal?: string; items: AgendaItem[]; meetingEnd?: number } | undefined> {
    const linked = await options.calendarEvents?.()?.agenda?.(workspace, meeting.host, { type: MEETING_ORIGIN, id: meeting.id }, at ?? meeting.start ?? now()).catch(() => undefined);
    if (!linked) return undefined;
    const raw = linked.agenda ?? parseCalendarAgenda(linked.description);
    if (!raw) return undefined;
    const ownerIds = raw.items.map((item) => item.owner).filter((id): id is string => Boolean(id));
    const names = await resolveNames(workspace, ownerIds);
    const items: AgendaItem[] = raw.items.slice(0, AGENDA_DEFAULTS.maxItems).map((item) => ({
      id: randomUUID(),
      title: item.title.trim(),
      minutes: Math.max(1, Math.min(480, Math.round(item.minutes || AGENDA_DEFAULTS.defaultItemMinutes))),
      ...(item.owner ? { owner: item.owner, ownerName: item.ownerName ?? names.get(item.owner) } : item.ownerName ? { ownerName: item.ownerName } : {}),
      ...(item.notes ? { notes: item.notes } : {}),
      ...(item.materials?.length ? { materials: item.materials } : {}),
      status: "upcoming",
      decisions: [],
      actions: [],
    }));
    return { ...(raw.goal ? { goal: raw.goal } : {}), items, ...(linked.end !== undefined ? { meetingEnd: linked.end } : {}) };
  }

  /** Loads the current agenda for `call` or `meeting`, seeding cleanly from planned agenda / Calendar / prior call. */
  async function loadAgenda(workspace: string, meeting: MeetingRecord, call?: CallView): Promise<{ agenda: MeetingAgenda; scopeKey: string; persisted: boolean }> {
    const liveStatuses = await options.followupStatuses?.(workspace, meeting.id).catch(() => undefined);
    const refreshPrevious = (agenda: MeetingAgenda): MeetingAgenda => {
      if (!agenda.previousOpen?.actions.length || !liveStatuses?.size) return agenda;
      return {
        ...agenda,
        previousOpen: {
          ...agenda.previousOpen,
          actions: agenda.previousOpen.actions.map((action) => {
            const live = liveStatuses.get(action.text.trim().toLowerCase());
            return live ? { ...action, todoId: live.todoId, status: live.status } : action;
          }),
        },
      };
    };
    if (call) {
      const existing = await repository.agendaByCall(workspace, call.id);
      if (existing) return { agenda: refreshPrevious(existing), scopeKey: callScope(call.id), persisted: true };
      const planned = await repository.agenda(workspace, meetingScope(meeting.id));
      const previous = await repository.previousCallAgenda(workspace, meeting.id, call.id);
      const previousOpen = summarizePrevious(previous, liveStatuses);
      if (planned) {
        const seeded: MeetingAgenda = {
          ...planned,
          call: call.id,
          phase: "planned",
          currentItemId: undefined,
          items: planned.items.map((item) => ({
            ...item,
            status: "upcoming",
            startedAt: undefined,
            endedAt: undefined,
            warnedAt: undefined,
            overrunWarnedAt: undefined,
            decisions: [],
            actions: [],
          })),
          parked: [],
          ...(previousOpen ? { previousOpen } : {}),
          revision: 0,
          updatedAt: now(),
        };
        return { agenda: seeded, scopeKey: callScope(call.id), persisted: false };
      }
      const cal = await seedFromCalendar(workspace, meeting, call.startedAt ?? now());
      const seeded: MeetingAgenda = {
        workspace,
        meeting: meeting.id,
        call: call.id,
        ...(cal?.goal ? { goal: cal.goal } : {}),
        phase: "planned",
        items: cal?.items ?? [],
        parked: [],
        ...(previousOpen ? { previousOpen } : {}),
        autoAdvance: false,
        revision: 0,
        updatedAt: now(),
      };
      return { agenda: seeded, scopeKey: callScope(call.id), persisted: false };
    }
    const existing = await repository.agenda(workspace, meetingScope(meeting.id));
    if (existing) return { agenda: refreshPrevious(existing), scopeKey: meetingScope(meeting.id), persisted: true };
    const cal = await seedFromCalendar(workspace, meeting, meeting.start);
    const previous = await repository.previousCallAgenda(workspace, meeting.id);
    const previousOpen = summarizePrevious(previous, liveStatuses);
    const seeded: MeetingAgenda = {
      workspace,
      meeting: meeting.id,
      ...(cal?.goal ? { goal: cal.goal } : {}),
      phase: "planned",
      items: cal?.items ?? [],
      parked: [],
      ...(previousOpen ? { previousOpen } : {}),
      autoAdvance: false,
      revision: 0,
      updatedAt: now(),
    };
    return { agenda: seeded, scopeKey: meetingScope(meeting.id), persisted: false };
  }

  async function buildView(workspace: string, meeting: MeetingRecord, agenda: MeetingAgenda, call?: CallView): Promise<MeetingAgendaView> {
    const cfg = await options.settings(workspace);
    const participants: ParticipantView[] = call && calls.participants ? await calls.participants(workspace, call.id).catch(() => []) : [];
    const hands: RaisedHandEntry[] = call ? raisedHandQueue(participants) : [];
    const missingIds = call ? missingInviteeIds(meeting, participants) : [];
    const missingNames = await resolveNames(workspace, missingIds);
    const missing: MissingInvitee[] = missingIds.map((id) => ({ id, name: missingNames.get(id) ?? id }));
    const timekeeping = computeTimekeeping(agenda, now(), {
      warningPercent: cfg.warningPercent,
      closingMinutes: cfg.closingMinutes,
      ...(meeting.end !== undefined ? { meetingEnd: meeting.end } : {}),
    });
    return { agenda, timekeeping, hands, missing };
  }

  async function saveAgenda(scopeKey: string, agenda: MeetingAgenda): Promise<MeetingAgenda> {
    const next: MeetingAgenda = { ...agenda, revision: agenda.revision + 1, updatedAt: now() };
    await repository.putAgenda(scopeKey, next);
    return next;
  }

  function nextOccurrenceLabel(meeting: MeetingRecord): string | undefined {
    if (!meeting.recurrence) return undefined;
    return `Recurring meeting (${meeting.recurrence}) in ${meeting.timeZone}`;
  }

  /* ---- Capabilities ---- */

  const getCap: Capability<WhichInput, MeetingAgendaView> = {
    definition: callAgendaCapabilities.get,
    async run(input, context) {
      const { meeting, call } = await resolvePlace(context, input);
      const { agenda } = await loadAgenda(context.workspace, meeting, call);
      return buildView(context.workspace, meeting, agenda, call);
    },
  };

  const updateCap: Capability<UpdateInput, MeetingAgendaView> = {
    definition: callAgendaCapabilities.update,
    async run(input, context) {
      const { meeting, call } = await resolvePlace(context, input);
      await requireEditor(context, meeting, call);
      const { agenda: current, scopeKey } = await loadAgenda(context.workspace, meeting, call);
      if (input.expectedRevision !== undefined && current.revision !== input.expectedRevision) {
        throw new WorkspaceError("conflict", `The agenda is at revision ${current.revision}. Read it again before updating.`);
      }
      const cfg = await options.settings(context.workspace);
      let next: MeetingAgenda = { ...current, items: current.items.map((item) => ({ ...item })) };

      if (input.fromCalendar) {
        const cal = await seedFromCalendar(context.workspace, meeting, call?.startedAt ?? now());
        if (cal) {
          if (cal.goal !== undefined && input.goal === undefined) next.goal = cal.goal;
          if (cal.items.length && input.items === undefined) next.items = cal.items;
        }
      }
      if (input.goal !== undefined) {
        const trimmed = input.goal.trim();
        if (trimmed) next.goal = trimmed; else delete next.goal;
      }
      if (input.autoAdvance !== undefined) next.autoAdvance = input.autoAdvance;

      if (input.items !== undefined) {
        const byId = new Map(current.items.map((item) => [item.id, item]));
        const ownerIds = input.items.map((item) => item.owner).filter((id): id is string => Boolean(id));
        const names = await resolveNames(context.workspace, ownerIds);
        next.items = input.items.slice(0, AGENDA_DEFAULTS.maxItems).map((item) => {
          const prev = item.id ? byId.get(item.id) : undefined;
          const minutes = Math.max(1, Math.min(480, Math.round(item.minutes ?? prev?.minutes ?? AGENDA_DEFAULTS.defaultItemMinutes)));
          return {
            id: prev?.id ?? item.id ?? randomUUID(),
            title: item.title.trim(),
            minutes,
            ...(item.owner ? { owner: item.owner, ownerName: item.ownerName ?? names.get(item.owner) ?? prev?.ownerName } : item.ownerName ? { ownerName: item.ownerName } : {}),
            ...(item.notes !== undefined ? (item.notes.trim() ? { notes: item.notes.trim() } : {}) : prev?.notes ? { notes: prev.notes } : {}),
            ...(item.materials !== undefined ? (item.materials.length ? { materials: item.materials } : {}) : prev?.materials ? { materials: prev.materials } : {}),
            status: prev?.status ?? "upcoming",
            ...(prev?.startedAt !== undefined ? { startedAt: prev.startedAt } : {}),
            ...(prev?.endedAt !== undefined ? { endedAt: prev.endedAt } : {}),
            ...(prev?.warnedAt !== undefined ? { warnedAt: prev.warnedAt } : {}),
            ...(prev?.overrunWarnedAt !== undefined ? { overrunWarnedAt: prev.overrunWarnedAt } : {}),
            decisions: prev?.decisions ?? [],
            actions: prev?.actions ?? [],
          };
        });
        if (next.currentItemId && !next.items.some((item) => item.id === next.currentItemId)) {
          delete next.currentItemId;
        }
      }

      if (input.extend) {
        const targetId = input.extend.itemId ?? next.currentItemId;
        const idx = next.items.findIndex((item) => item.id === targetId);
        if (idx < 0) throw new WorkspaceError("not_found", "No active or matching agenda item to extend.");
        const item = { ...next.items[idx] };
        item.minutes = Math.min(480, item.minutes + input.extend.addMinutes);
        // Reset warnings if the extended budget restores time remaining below the thresholds (HAT-43).
        if (item.startedAt !== undefined) {
          const elapsed = Math.max(0, Math.floor((now() - item.startedAt) / 1000));
          const budget = item.minutes * 60;
          if (elapsed < budget) delete item.overrunWarnedAt;
          if ((elapsed / budget) * 100 < cfg.warningPercent) delete item.warnedAt;
        }
        next.items[idx] = item;
      }

      if (input.offTopic !== undefined) {
        if (input.offTopic) {
          next.offTopicSince ??= now();
        } else {
          delete next.offTopicSince;
          delete next.offTopicSuggestedAt;
        }
      }

      const saved = await saveAgenda(scopeKey, next);
      await events?.publish(context, "meet.agenda.updated", {
        meeting: meeting.id,
        ...(call ? { call: call.id } : {}),
        revision: saved.revision,
      }, { subject: call?.id ?? meeting.id });
      if (call) wake(context.workspace, call.id);
      return buildView(context.workspace, meeting, saved, call);
    },
  };

  const advanceCap: Capability<AdvanceInput, MeetingAgendaView & { closingSummary?: string }> = {
    definition: callAgendaCapabilities.advance,
    async run(input, context) {
      const { meeting, call } = await resolvePlace(context, input);
      await requireEditor(context, meeting, call);
      const { agenda: current, scopeKey } = await loadAgenda(context.workspace, meeting, call);
      const at = now();
      const next: MeetingAgenda = { ...current, items: current.items.map((item) => ({ ...item })) };
      const previousItemId = next.currentItemId;
      delete next.offTopicSince;
      delete next.offTopicSuggestedAt;

      const action = input.action ?? (input.itemId ? "next" : next.phase === "planned" ? "open" : "next");

      if (action === "closing" || action === "close") {
        if (next.currentItemId) {
          const cur = next.items.find((item) => item.id === next.currentItemId);
          if (cur && cur.status === "current") { cur.status = "done"; cur.endedAt = at; }
          delete next.currentItemId;
        }
        next.phase = action === "close" ? "closed" : "closing";
        if (action === "close") next.closedAt = at;
      } else {
        if (next.phase === "planned") next.openedAt = at;
        if (next.currentItemId) {
          const cur = next.items.find((item) => item.id === next.currentItemId);
          if (cur && cur.status === "current" && cur.id !== input.itemId) {
            cur.status = "done";
            cur.endedAt = at;
          }
        }
        const target = input.itemId
          ? next.items.find((item) => item.id === input.itemId)
          : next.items.find((item) => item.status === "upcoming");
        if (input.itemId && !target) {
          throw new WorkspaceError("not_found", "That agenda item does not exist.");
        }
        if (target) {
          target.status = "current";
          target.startedAt = at;
          delete target.endedAt;
          delete target.warnedAt;
          delete target.overrunWarnedAt;
          next.currentItemId = target.id;
          next.phase = "active";
        } else {
          delete next.currentItemId;
          next.phase = next.items.length ? "closing" : "active";
        }
      }

      const saved = await saveAgenda(scopeKey, next);
      await events?.publish(context, "meet.agenda.advanced", {
        meeting: meeting.id,
        ...(call ? { call: call.id } : {}),
        phase: saved.phase,
        ...(saved.currentItemId ? { itemId: saved.currentItemId } : {}),
        ...(previousItemId ? { previousItemId } : {}),
        revision: saved.revision,
      }, { subject: call?.id ?? meeting.id });
      if (call) wake(context.workspace, call.id);
      const view = await buildView(context.workspace, meeting, saved, call);
      const closingSummary = saved.phase === "closing" || saved.phase === "closed"
        ? formatClosingSummary(saved, nextOccurrenceLabel(meeting))
        : undefined;
      return { ...view, ...(closingSummary ? { closingSummary } : {}) };
    },
  };

  const parkCap: Capability<ParkInput, { parked: ParkedItem; agenda: MeetingAgenda }> = {
    definition: callAgendaCapabilities.park,
    async run(input, context) {
      const { meeting, call } = await resolvePlace(context, input);
      await requireEditor(context, meeting, call);
      const text = input.text.trim();
      if (!text) throw new WorkspaceError("invalid_input", "Enter the off-topic point to park.");
      const { agenda: current, scopeKey } = await loadAgenda(context.workspace, meeting, call);
      if (current.parked.length >= AGENDA_DEFAULTS.maxParked) {
        throw new WorkspaceError("conflict", `At most ${AGENDA_DEFAULTS.maxParked} parked items can be kept on one agenda.`);
      }
      let raisedByName = input.raisedByName?.trim();
      if (input.raisedBy && !raisedByName) {
        const names = await resolveNames(context.workspace, [input.raisedBy]);
        raisedByName = names.get(input.raisedBy);
        if (!raisedByName && call && calls.participants) {
          const found = (await calls.participants(context.workspace, call.id).catch(() => [])).find((p) => p.user.id === input.raisedBy);
          raisedByName = found?.user.name;
        }
      }
      const parked: ParkedItem = {
        id: randomUUID(),
        text,
        ...(input.raisedBy ? { raisedBy: input.raisedBy } : {}),
        ...(raisedByName ? { raisedByName } : {}),
        ...((input.itemId ?? current.currentItemId) ? { itemId: input.itemId ?? current.currentItemId } : {}),
        at: now(),
      };
      const next: MeetingAgenda = {
        ...current,
        parked: [...current.parked, parked],
      };
      delete next.offTopicSince;
      delete next.offTopicSuggestedAt;
      const saved = await saveAgenda(scopeKey, next);
      await events?.publish(context, "meet.agenda.parked", {
        meeting: meeting.id,
        ...(call ? { call: call.id } : {}),
        parkedId: parked.id,
        ...(parked.raisedBy ? { raisedBy: parked.raisedBy } : {}),
        revision: saved.revision,
      }, { subject: call?.id ?? meeting.id });
      if (call) wake(context.workspace, call.id);
      return { parked, agenda: saved };
    },
  };

  const decideCap: Capability<DecideInput, { kind: "decision" | "action"; entry: AgendaDecision | AgendaActionItem; agenda: MeetingAgenda; announced?: string }> = {
    definition: callAgendaCapabilities.decide,
    async run(input, context) {
      const { meeting, call } = await resolvePlace(context, input);
      await requireEditor(context, meeting, call);
      if (input.dueDate !== undefined && !isPlainDate(input.dueDate)) {
        throw new WorkspaceError("invalid_input", "Choose a valid calendar date (YYYY-MM-DD).");
      }
      const { agenda: current, scopeKey } = await loadAgenda(context.workspace, meeting, call);
      const next: MeetingAgenda = {
        ...current,
        items: current.items.map((item) => ({ ...item, decisions: item.decisions.map((d) => ({ ...d })), actions: item.actions.map((a) => ({ ...a })) })),
      };
      const targetId = input.itemId ?? next.currentItemId ?? [...next.items].reverse().find((item) => item.status === "done")?.id ?? next.items[0]?.id;
      const item = next.items.find((entry) => entry.id === targetId);
      if (!item) throw new WorkspaceError("not_found", "No agenda item exists to attach this decision or action item to.");

      const at = now();
      let resultEntry: AgendaDecision | AgendaActionItem;
      let corrected = false;

      if (input.kind === "decision") {
        if (input.entryId) {
          const found = item.decisions.find((d) => d.id === input.entryId);
          if (!found) throw new WorkspaceError("not_found", "That decision does not exist on this agenda item.");
          if (input.text !== undefined) {
            const trimmed = input.text.trim();
            if (!trimmed) throw new WorkspaceError("invalid_input", "Decision text cannot be empty.");
            if (trimmed !== found.text) corrected = true;
            found.text = trimmed;
          }
          if (input.confirmed !== undefined) {
            found.confirmed = input.confirmed;
            if (input.confirmed) found.confirmedAt = at; else delete found.confirmedAt;
          }
          resultEntry = found;
        } else {
          const text = input.text?.trim();
          if (!text) throw new WorkspaceError("invalid_input", "Enter the decision text.");
          if (item.decisions.length >= AGENDA_DEFAULTS.maxDecisionsPerItem) {
            throw new WorkspaceError("conflict", "Too many decisions on this agenda item.");
          }
          const created: AgendaDecision = {
            id: randomUUID(),
            text,
            confirmed: Boolean(input.confirmed),
            ...(input.confirmed ? { confirmedAt: at } : {}),
            recordedAt: at,
            recordedBy: context.actor.id,
          };
          item.decisions.push(created);
          resultEntry = created;
        }
      } else {
        const ownerNames = input.owner ? await resolveNames(context.workspace, [input.owner]) : new Map<string, string>();
        if (input.entryId) {
          const found = item.actions.find((a) => a.id === input.entryId);
          if (!found) throw new WorkspaceError("not_found", "That action item does not exist on this agenda item.");
          if (input.text !== undefined) {
            const trimmed = input.text.trim();
            if (!trimmed) throw new WorkspaceError("invalid_input", "Action item text cannot be empty.");
            if (trimmed !== found.text) corrected = true;
            found.text = trimmed;
          }
          if (input.clearOwner) {
            if (found.owner !== undefined) corrected = true;
            delete found.owner;
            delete found.ownerName;
          } else if (input.owner !== undefined) {
            if (found.owner !== input.owner) corrected = true;
            found.owner = input.owner;
            found.ownerName = ownerNames.get(input.owner) ?? input.owner;
          }
          if (input.clearDueDate) {
            if (found.dueDate !== undefined) corrected = true;
            delete found.dueDate;
          } else if (input.dueDate !== undefined) {
            if (found.dueDate !== input.dueDate) corrected = true;
            found.dueDate = input.dueDate;
          }
          if (input.confirmed !== undefined) {
            found.confirmed = input.confirmed;
            if (input.confirmed) found.confirmedAt = at; else delete found.confirmedAt;
          }
          if (input.acceptedInMeeting !== undefined) {
            if (input.acceptedInMeeting && !found.owner) {
              throw new WorkspaceError("invalid_input", "An action item marked accepted in the meeting must name its owner.");
            }
            if (input.acceptedInMeeting) found.acceptedInMeeting = true; else delete found.acceptedInMeeting;
          }
          resultEntry = found;
        } else {
          const text = input.text?.trim();
          if (!text) throw new WorkspaceError("invalid_input", "Enter the action item text.");
          if (input.acceptedInMeeting && !input.owner) {
            throw new WorkspaceError("invalid_input", "An action item marked accepted in the meeting must name its owner.");
          }
          if (item.actions.length >= AGENDA_DEFAULTS.maxActionsPerItem) {
            throw new WorkspaceError("conflict", "Too many action items on this agenda item.");
          }
          const created: AgendaActionItem = {
            id: randomUUID(),
            text,
            ...(input.owner ? { owner: input.owner, ownerName: ownerNames.get(input.owner) ?? input.owner } : {}),
            ...(input.dueDate ? { dueDate: input.dueDate } : {}),
            confirmed: Boolean(input.confirmed),
            ...(input.acceptedInMeeting ? { acceptedInMeeting: true } : {}),
            ...(input.confirmed ? { confirmedAt: at } : {}),
            recordedAt: at,
            recordedBy: context.actor.id,
          };
          item.actions.push(created);
          resultEntry = created;
        }
      }

      // Enforce AX2 audience safety before persisting or emitting the decision so a refusal leaves state untouched.
      if (input.announce && call && item.materials?.length) {
        const audiences = options.audiences?.();
        if (!audiences) {
          throw new WorkspaceError("forbidden", "The audience service is unavailable, so sources cannot be checked for everyone in the call.");
        }
        const check = await readableNow(
          audiences,
          { workspace: context.workspace, type: CALL_RESOURCE, id: call.id },
          item.materials,
        );
        if (!check.all) {
          throw new WorkspaceError("forbidden", "Not everyone present in this call may read all named sources.");
        }
      }

      const saved = await saveAgenda(scopeKey, next);
      await events?.publish(context, "meet.agenda.decided", {
        meeting: meeting.id,
        ...(call ? { call: call.id } : {}),
        itemId: item.id,
        kind: input.kind,
        entryId: resultEntry.id,
        confirmed: resultEntry.confirmed,
        revision: saved.revision,
      }, { subject: call?.id ?? meeting.id });

      let announced: string | undefined;
      if (input.announce && call) {
        const cap = options.capabilities?.();
        if (cap) {
          const spokenText = input.kind === "decision"
            ? formatDecisionAnnouncement(item.title, { kind: "decision", text: resultEntry.text })
            : formatDecisionAnnouncement(item.title, {
              kind: "action",
              text: resultEntry.text,
              ownerName: (resultEntry as AgendaActionItem).ownerName,
              dueDate: (resultEntry as AgendaActionItem).dueDate,
              corrected,
            });
          const res = await cap.execute("meet.agent.say", {
            call: call.id,
            text: spokenText,
            interrupt: true,
            ...(item.materials?.length ? { sources: item.materials } : {}),
          }, carryAppointment(context, { ...context, requestId: randomUUID() })) as { utterance?: string };
          announced = res?.utterance;
        }
      }
      if (call) wake(context.workspace, call.id);
      return { kind: input.kind, entry: resultEntry, agenda: saved, ...(announced ? { announced } : {}) };
    },
  };

  const handNextCap: Capability<{ call: string }, { called?: RaisedHandEntry; remaining: RaisedHandEntry[] }> = {
    definition: callAgendaCapabilities.handNext,
    async run(input, context) {
      const { meeting, call } = await resolvePlace(context, { call: input.call });
      await requireEditor(context, meeting, call);
      if (!call) throw new WorkspaceError("not_found", "This call is unavailable.");
      const participants = calls.participants ? await calls.participants(context.workspace, call.id) : [];
      const queue = raisedHandQueue(participants);
      if (!queue.length) return { remaining: [] };
      const called = queue[0];
      const cap = options.capabilities?.();
      if (!cap) throw new WorkspaceError("not_configured", "Capability registry unavailable to lower raised hand.");
      await cap.execute("rtc.hand.lower", {
        call: call.id,
        hands: [{ user: called.user.id, revision: called.handRevision }],
      }, carryAppointment(context, { ...context, requestId: randomUUID() }));
      const remaining = queue.slice(1).map((entry, index) => ({ ...entry, position: index + 1 }));
      await events?.publish(context, "meet.hand.called", {
        call: call.id,
        participant: called.participant,
        user: called.user.id,
        remaining: remaining.length,
      }, { subject: call.id });
      wake(context.workspace, call.id);
      return { called, remaining };
    },
  };

  const instructCap: Capability<{ call: string; instruction: string }, { accepted: boolean; instructionId: string }> = {
    definition: callAgendaCapabilities.instruct,
    async run(input, context) {
      if (namesAgent(context)) {
        throw new WorkspaceError("forbidden", "An agent cannot send hosting instructions to itself.");
      }
      if (!personInPerson(context)) {
        throw new WorkspaceError("forbidden", "Only a host acting in person may instruct the hosting agent.");
      }
      const { meeting, call } = await resolvePlace(context, { call: input.call });
      if (!call) throw new WorkspaceError("not_found", "This call is unavailable.");
      const current = await options.inForce(context.workspace, call.id);
      if (!current) throw new WorkspaceError("not_found", "No hosting agent is appointed to this call.");
      if (current.delegation.appointedBy !== context.actor.id && meeting.host !== context.actor.id) {
        throw new WorkspaceError("forbidden", "Only the meeting's host or the person who appointed the agent may instruct it.");
      }
      const place = await options.agents?.()?.get(context.workspace, call.id, current.delegation.id);
      if (place?.held) {
        throw new WorkspaceError("conflict", "The hosting agent is held. Resume it before sending instructions.");
      }
      const text = input.instruction.trim();
      if (!text) throw new WorkspaceError("invalid_input", "Enter an instruction for the hosting agent.");
      const instructionId = randomUUID();
      enqueue(context.workspace, call.id, {
        id: instructionId,
        prompt: `Host instruction from ${context.actor.name}: ${text}`,
        kind: "instruct",
        instructs: true,
      });
      return { accepted: true, instructionId };
    },
  };

  /* ---- Prompt source registered with CALL_VOICE_SESSIONS (AGH-140 to AGH-147) ---- */

  async function evaluatePrompts(workspace: string, call: CallView, seenHands: Set<string>, openedNotified: { value: boolean }): Promise<QueuedPrompt[]> {
    if (call.origin.type !== MEETING_ORIGIN) return [];
    const meeting = await repository.meeting(workspace, call.origin.id);
    if (!meeting) return [];
    const { agenda, scopeKey, persisted } = await loadAgenda(workspace, meeting, call);
    const cfg = await options.settings(workspace);
    const participants = calls.participants ? await calls.participants(workspace, call.id).catch(() => []) : [];
    const generated: QueuedPrompt[] = [];
    let dirty = false;
    let seedIfMissing = false;
    const itemWarned = new Map<string, number>();
    const itemOverrunWarned = new Map<string, number>();
    let setClosingWarnedAt: number | undefined;
    let setOffTopicSuggestedAt: { since: number; at: number } | undefined;
    const next: MeetingAgenda = { ...agenda, items: agenda.items.map((item) => ({ ...item })) };

    // 1. Opening prompt (AGH-140, AGH-141, HAT-42) when agenda starts in `planned` phase.
    if (next.phase === "planned" && !openedNotified.value && (next.items.length > 0 || next.goal || next.previousOpen)) {
      openedNotified.value = true;
      if (!persisted) {
        dirty = true;
        seedIfMissing = true;
      }
      const missingIds = missingInviteeIds(meeting, participants);
      const missingNames = await resolveNames(workspace, missingIds);
      const missingList = missingIds.map((id) => missingNames.get(id) ?? id);
      const itemsSummary = next.items.length
        ? next.items.map((item, i) => `${i + 1}. ${item.title} (${item.minutes} min${item.ownerName ? `, owner: ${item.ownerName}` : ""})`).join("; ")
        : "No items set yet — propose a brief agenda from the goal for the host to approve.";
      const prevParts: string[] = [];
      if (next.previousOpen?.decisions.length) prevParts.push(`Last decisions: ${next.previousOpen.decisions.join("; ")}`);
      if (next.previousOpen?.actions.length) prevParts.push(`Action items from last time: ${next.previousOpen.actions.map((a) => {
        const meta = [a.ownerName, a.status ? `status: ${a.status}` : undefined].filter(Boolean).join(", ");
        return `${a.text}${meta ? ` (${meta})` : ""}`;
      }).join("; ")}`);
      if (next.previousOpen?.parked.length) prevParts.push(`Previously parked: ${next.previousOpen.parked.map((p) => p.text).join("; ")}`);
      const prompt = [
        `Open the meeting "${meeting.title ?? meeting.code}".`,
        next.goal ? `Goal: ${next.goal}.` : "",
        `Agenda: ${itemsSummary}.`,
        missingList.length ? `Missing invitees: ${missingList.join(", ")}.` : "All invited participants are present.",
        prevParts.length ? `From last time: ${prevParts.join(". ")}.` : "",
        `Greet everyone, confirm you are listening, state the goal, items, allocated times, who is missing, and any open items from last time, then call meet.agenda.advance with action "open" to start the first item.`,
      ].filter(Boolean).join(" ");
      generated.push({ id: `open:${call.id}`, prompt, kind: "agenda", instructs: true });
    }

    // 2. Timekeeping warnings (80%, 100% overrun, 5-min closing — AGH-143, HAT-43).
    const tk = computeTimekeeping(next, now(), {
      warningPercent: cfg.warningPercent,
      closingMinutes: cfg.closingMinutes,
      ...(meeting.end !== undefined ? { meetingEnd: meeting.end } : {}),
    });
    const currentItem = next.currentItemId ? next.items.find((item) => item.id === next.currentItemId && item.status === "current") : undefined;
    if (currentItem) {
      if (tk.overrun && currentItem.overrunWarnedAt === undefined) {
        const at = now();
        currentItem.overrunWarnedAt = at;
        itemOverrunWarned.set(currentItem.id, at);
        dirty = true;
        generated.push({
          id: `overrun:${currentItem.id}:${currentItem.minutes}`,
          prompt: `Agenda item "${currentItem.title}" has reached the end of its ${currentItem.minutes}-minute time budget. ${next.autoAdvance ? "Summarize the decision/action items aloud and advance to the next item using meet.agenda.advance." : "Tell the room the item's time is up and offer to extend it, park remaining points, or move on to the next item."}`,
          kind: "agenda",
          instructs: true,
        });
      } else if (tk.warningReached && !tk.overrun && currentItem.warnedAt === undefined) {
        const at = now();
        currentItem.warnedAt = at;
        itemWarned.set(currentItem.id, at);
        dirty = true;
        const leftMin = Math.max(1, Math.ceil((tk.remainingSeconds ?? 0) / 60));
        generated.push({
          id: `warn:${currentItem.id}:${currentItem.minutes}`,
          prompt: `Agenda item "${currentItem.title}" has reached ${cfg.warningPercent}% of its ${currentItem.minutes}-minute budget (about ${leftMin} minute${leftMin === 1 ? "" : "s"} left). Briefly warn the room and offer to wrap up, extend, park, or move on.`,
          kind: "agenda",
          instructs: true,
        });
      }
    }
    if (tk.closingSoon && next.closingWarnedAt === undefined && next.phase === "active") {
      const at = now();
      next.closingWarnedAt = at;
      setClosingWarnedAt = at;
      dirty = true;
      const summary = formatClosingSummary(next, nextOccurrenceLabel(meeting));
      generated.push({
        id: `closing:${call.id}`,
        prompt: `The meeting is within ${cfg.closingMinutes} minutes of its scheduled end. Move to closing via meet.agenda.advance (action "closing"), summarize the decisions, action items (leaving unnamed owners/dates open), parked items, and next meeting (${summary}), and do not end the call for everyone without asking the host.`,
        kind: "agenda",
        instructs: true,
      });
    }

    // 3. Off-topic parking offer after configured threshold (default 2 minutes — AGH-145, HAT-45).
    if (next.phase === "active" && next.offTopicSince !== undefined && next.offTopicSuggestedAt === undefined) {
      const elapsedSec = Math.floor((now() - next.offTopicSince) / 1000);
      if (elapsedSec >= cfg.offTopicSeconds) {
        const at = now();
        next.offTopicSuggestedAt = at;
        setOffTopicSuggestedAt = { since: next.offTopicSince, at };
        dirty = true;
        generated.push({
          id: `offtopic:${next.offTopicSince}`,
          prompt: `The discussion has been off topic from "${currentItem?.title ?? "the current item"}" for over ${Math.round(cfg.offTopicSeconds / 60)} minutes. Politely offer to park this point using meet.agenda.park (recording who raised it) and return to the agenda.`,
          kind: "agenda",
          instructs: true,
        });
      }
    }

    // 4. Raised-hand queue notification in strict order (AGH-144, HAT-44).
    const queue = raisedHandQueue(participants);
    const activeHandKeys = new Set(queue.map((entry) => `${entry.participant}:${entry.raisedAt}`));
    for (const old of [...seenHands]) {
      if (!activeHandKeys.has(old)) seenHands.delete(old);
    }
    const newlyRaised = queue.filter((entry) => !seenHands.has(`${entry.participant}:${entry.raisedAt}`));
    if (newlyRaised.length > 0 && next.phase === "active") {
      for (const entry of newlyRaised) seenHands.add(`${entry.participant}:${entry.raisedAt}`);
      const orderText = queue.map((entry) => `${entry.position}. ${entry.user.name}`).join(", ");
      generated.push({
        id: `hands:${queue.map((e) => `${e.participant}@${e.raisedAt}`).join(",")}`,
        prompt: `Raised hands in strict order: ${orderText}. Call on ${queue[0].user.name} next and lower their hand with meet.hand.next.`,
        kind: "agenda",
        instructs: true,
      });
    }

    if (dirty) {
      // Reload and merge only the timer flag fields atomically so concurrent host edits are never overwritten.
      await repository.atomically(async (store) => {
        const live = await store.agenda(workspace, scopeKey);
        if (!live) {
          if (seedIfMissing || itemWarned.size || itemOverrunWarned.size || setClosingWarnedAt !== undefined || setOffTopicSuggestedAt !== undefined) {
            await store.putAgenda(scopeKey, { ...next, revision: Math.max(1, next.revision), updatedAt: now() });
          }
          return;
        }
        let changed = false;
        const mergedItems = live.items.map((item) => {
          const warnedAt = itemWarned.get(item.id);
          const overrunWarnedAt = itemOverrunWarned.get(item.id);
          if ((warnedAt !== undefined && item.warnedAt === undefined) || (overrunWarnedAt !== undefined && item.overrunWarnedAt === undefined)) {
            changed = true;
            return {
              ...item,
              ...(warnedAt !== undefined && item.warnedAt === undefined ? { warnedAt } : {}),
              ...(overrunWarnedAt !== undefined && item.overrunWarnedAt === undefined ? { overrunWarnedAt } : {}),
            };
          }
          return item;
        });
        const merged: MeetingAgenda = { ...live, items: mergedItems };
        if (setClosingWarnedAt !== undefined && merged.closingWarnedAt === undefined) {
          merged.closingWarnedAt = setClosingWarnedAt;
          changed = true;
        }
        if (
          setOffTopicSuggestedAt !== undefined &&
          merged.offTopicSince === setOffTopicSuggestedAt.since &&
          merged.offTopicSuggestedAt === undefined
        ) {
          merged.offTopicSuggestedAt = setOffTopicSuggestedAt.at;
          changed = true;
        }
        if (changed) {
          merged.revision = live.revision + 1;
          merged.updatedAt = now();
          await store.putAgenda(scopeKey, merged);
        }
      });
    }
    return generated;
  }

  const promptSource: CallPromptSource = {
    name: "meet.agenda",
    async *prompts(session, signal) {
      if (session.delegation.role !== "host") return;
      const key = keyOf(session.workspace, session.call.id);
      const seenHands = new Set<string>();
      const openedNotified = { value: false };

      const waitNext = () => new Promise<void>((resolve) => {
        if (signal.aborted) return resolve();
        let set = waiters.get(key);
        if (!set) { set = new Set(); waiters.set(key, set); }
        const onWake = () => {
          clearTimeout(timer);
          signal.removeEventListener("abort", onWake);
          set!.delete(onWake);
          resolve();
        };
        set.add(onWake);
        const timer = setTimeout(onWake, pollMs);
        timer.unref?.();
        signal.addEventListener("abort", onWake, { once: true });
      });

      try {
        while (!signal.aborted) {
          // 1. Drain any explicit host instructions first.
          const queued = queues.get(key);
          if (queued?.length) {
            const nextItem = queued.shift()!;
            yield nextItem;
            continue;
          }
          // 2. Evaluate agenda opening, timekeeping, off-topic and hand queue.
          try {
            const autoPrompts = await evaluatePrompts(session.workspace, session.call, seenHands, openedNotified);
            for (const item of autoPrompts) {
              if (signal.aborted) return;
              yield item;
            }
          } catch (error) {
            if (!signal.aborted) log(error, "Evaluating agenda hosting prompts failed");
          }
          if (signal.aborted) return;
          if (queues.get(key)?.length) continue;
          await waitNext();
        }
      } finally {
        queues.delete(key);
        waiters.delete(key);
      }
    },
  };

  const notes: CallAgendaNotes = {
    async forCall(workspace, call) {
      const agenda = await repository.agendaByCall(workspace, call);
      if (!agenda) return undefined;
      return {
        ...(agenda.goal ? { goal: agenda.goal } : {}),
        decisions: agenda.items.flatMap((item) => item.decisions.map((d) => ({ ...d, itemTitle: item.title }))),
        actions: agenda.items.flatMap((item) => item.actions.map((a) => ({ ...a, itemTitle: item.title }))),
        parked: agenda.parked,
      };
    },
  };

  return {
    capabilities: [getCap, updateCap, advanceCap, parkCap, decideCap, handNextCap, instructCap] as Capability[],
    promptSource,
    notes,
    wake,
  };
}
