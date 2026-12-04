import { delegationInForce, namesAgent, personInPerson } from "@open-workspace/core/agent-delegation";
import { CALL_RESOURCE, callOver } from "@open-workspace/core/call";
import type { ExecutionContext } from "@open-workspace/core/context";
import { administers } from "@open-workspace/core/organization";
import { appointmentMark, type AgentDelegations } from "@open-workspace/server-core/agent-delegations";
import type { CallAgents } from "@open-workspace/server-core/call-agents";
import type { Calls } from "@open-workspace/server-core/calls";
import type { PlaceMemoryAccess, PlaceMemoryPolicy } from "@open-workspace/server-core/place-memory";
import { MEETING_CALLS } from "./agent.ts";
import type { MeetRepository } from "./repository.ts";

/*
 * Access policy for a meeting series's place memory (AX3; AGH-015, AGH-016).
 *
 * - Human host, co-hosts, and workspace administrators may read, add, edit, forget and clear.
 * - Human invitees and admitted participants of a running call of the series may read (never edit/forget/clear).
 * - Outsiders get `notFound` so they cannot discover private meetings.
 * - An appointed hosting agent with a live, unheld AX1 appointment bound to a running call of THIS meeting series
 *   may read and add audience-safe notes for THIS series only (never edit/forget/clear, never another series).
 */

export interface MeetPlaceMemoryPolicyDeps {
  repository: MeetRepository;
  calls: Calls;
  delegations(): AgentDelegations | undefined;
  callAgents(): CallAgents | undefined;
  now?: () => number;
}

export function meetPlaceMemoryPolicy(deps: MeetPlaceMemoryPolicyDeps): PlaceMemoryPolicy {
  const { repository, calls, now = Date.now } = deps;
  return {
    kind: "meeting_series",
    async authorize(context: ExecutionContext, placeId: string): Promise<PlaceMemoryAccess> {
      const meeting = await repository.meeting(context.workspace, placeId);
      if (!meeting) {
        return { read: false, add: false, manage: false, notFound: true, reason: "This meeting series is unavailable to you." };
      }

      if (namesAgent(context)) {
        const mark = appointmentMark(context);
        if (!mark) {
          return { read: false, add: false, manage: false, reason: "An agent may access a meeting series's memory only while appointed to host a running call of that series." };
        }
        const delegation = await deps.delegations()?.get(context.workspace, mark);
        if (!delegation || !delegationInForce(delegation, now()) || delegation.place.type !== CALL_RESOURCE || delegation.role !== "host") {
          return { read: false, add: false, manage: false, reason: "This agent's appointment to host the meeting is no longer in force." };
        }
        const row = await repository.agentAppointmentOfCall(context.workspace, delegation.place.id);
        if (!row || row.meeting !== meeting.id || row.delegation !== delegation.id) {
          return { read: false, add: false, manage: false, reason: "This agent is appointed to a different call and cannot access this meeting series's memory." };
        }
        const running = await calls.running(context.workspace, { type: MEETING_CALLS, id: meeting.id }).catch(() => undefined);
        if (!running || running.id !== delegation.place.id || callOver(running.state)) {
          return { read: false, add: false, manage: false, reason: "The call for this meeting series is no longer running." };
        }
        const own = delegation.agent.kind === "personal"
          ? context.actor.kind === "person"
            && context.actor.id === delegation.agent.person
            && context.actor.id === delegation.appointedBy
            && context.actor.agent?.id === delegation.agent.id
          : context.actor.kind === "service" && context.actor.id === delegation.agent.id;
        if (!own) {
          return { read: false, add: false, manage: false, reason: "This appointment belongs to another agent." };
        }
        const place = await deps.callAgents()?.get(context.workspace, delegation.place.id, delegation.id).catch(() => undefined);
        if (!place || place.held) {
          return {
            read: false,
            add: false,
            manage: false,
            reason: place?.held
              ? "This hosting agent is currently held and cannot read or update meeting series memory."
              : "This hosting agent is not currently active in the call.",
          };
        }
        return {
          read: true,
          add: true,
          manage: false,
          appointment: { delegationId: delegation.id, agentId: delegation.agent.id },
          reason: "Only a human host, co-host or administrator edits, forgets or clears meeting series memory.",
        };
      }

      const user = context.actor.id;
      const administrator = administers(context.role);
      const isHost = meeting.host === user || meeting.cohosts.includes(user);
      const isInvitee = meeting.invitees.includes(user);
      let isAdmitted = false;
      if (!administrator && !isHost && !isInvitee) {
        const running = await calls.running(context.workspace, { type: MEETING_CALLS, id: meeting.id }).catch(() => undefined);
        if (running) {
          const participant = await calls.participant(context, running.id).catch(() => undefined);
          isAdmitted = participant?.admission === "admitted";
        }
      }
      if (!(administrator || isHost || isInvitee || isAdmitted)) {
        return { read: false, add: false, manage: false, notFound: true, reason: "This meeting series is unavailable to you." };
      }
      const inPerson = personInPerson(context);
      const canManage = inPerson && (isHost || administrator) && context.role !== "guest";
      return {
        read: true,
        add: canManage,
        manage: canManage,
        ...(!canManage ? {
          reason: !inPerson
            ? "An app acting for a person cannot change a meeting series's memory. A host, co-host or administrator does that in person."
            : "Only the meeting's host, a co-host or an administrator changes this meeting series's memory.",
        } : {}),
      };
    },
  };
}
