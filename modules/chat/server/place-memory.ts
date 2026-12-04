import { CONVERSATION } from "@open-workspace/chat-contracts";
import { delegationInForce, namesAgent, personInPerson } from "@open-workspace/core/agent-delegation";
import type { ExecutionContext } from "@open-workspace/core/context";
import { administers } from "@open-workspace/core/organization";
import type { PlaceMemoryEntry } from "@open-workspace/core/place-memory";
import { appointmentMark, type AgentDelegations } from "@open-workspace/server-core/agent-delegations";
import type { PlaceMemoryAccess, PlaceMemoryPolicy } from "@open-workspace/server-core/place-memory";
import type { ChatRepository } from "./repository.ts";
import type { Chat } from "./service.ts";
import type { ChatSettings } from "./settings.ts";

/*
 * Access & retention policy for a Chat space's place memory (AX3; AGH-015, CHAT-004, CHAT-064, CHAT-071).
 *
 * - Non-members and guests who are not members of the space get `notFound` so org spaces cannot be discovered.
 * - Direct messages, group conversations and encrypted spaces have no space memory.
 * - Active space members (including admitted guests) may read space memory, since it holds only audience-safe facts.
 * - Human space managers (and workspace administrators who are active non-guest members) may add, edit, forget, clear.
 * - An appointed space agent with a live AX1 appointment for THIS space may read and add audience-safe notes for
 *   THIS space only (never edit/forget/clear, never another space).
 */

const DAY_MS = 24 * 60 * 60 * 1000;

export interface SpacePlaceMemoryPolicyDeps {
  chat: Pick<Chat, "rolesOf">;
  repository: ChatRepository;
  settings: Pick<ChatSettings, "retention">;
  delegations(): AgentDelegations | undefined;
  now?: () => number;
}

export function spacePlaceMemoryPolicy(deps: SpacePlaceMemoryPolicyDeps): PlaceMemoryPolicy {
  const { chat, repository, settings, now = Date.now } = deps;
  return {
    kind: "space",
    async authorize(context: ExecutionContext, placeId: string): Promise<PlaceMemoryAccess> {
      if (namesAgent(context)) {
        const mark = appointmentMark(context);
        if (!mark) {
          return { read: false, add: false, manage: false, reason: "An agent may access a space's memory only while appointed to that space." };
        }
        const delegation = await deps.delegations()?.get(context.workspace, mark);
        if (!delegation || !delegationInForce(delegation, now()) || delegation.place.type !== CONVERSATION || delegation.place.id !== placeId || delegation.role !== "spaceAgent") {
          return { read: false, add: false, manage: false, reason: "This agent has no active appointment for this space." };
        }
        const conversation = await repository.conversation(context.workspace, placeId);
        if (!conversation || conversation.deletedAt || conversation.kind !== "space" || conversation.encrypted) {
          return { read: false, add: false, manage: false, reason: "Only an unencrypted Chat space keeps shared space memory." };
        }
        const record = await repository.spaceAgent(context.workspace, placeId);
        if (!record?.delegation || record.delegation !== delegation.id || record.appointedBy !== delegation.appointedBy) {
          return { read: false, add: false, manage: false, reason: "This agent's appointment to this space is no longer active." };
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
        return {
          read: true,
          add: true,
          manage: false,
          appointment: { delegationId: delegation.id, agentId: delegation.agent.id },
          reason: "Only a human manager of the space edits, forgets or clears its memory.",
        };
      }

      const entry = await repository.conversationMembership(context.workspace, placeId, context.actor.id);
      if (!entry || entry.conversation.deletedAt || entry.member.state !== "active") {
        return { read: false, add: false, manage: false, notFound: true, reason: "There is no such space, or you are not a member of it." };
      }
      if (entry.conversation.kind !== "space" || entry.conversation.encrypted) {
        return { read: false, add: false, manage: false, reason: "Only an unencrypted Chat space keeps shared space memory." };
      }
      const roles = await chat.rolesOf(context.workspace, [context.actor.id]);
      const orgRole = roles.get(context.actor.id);
      if (!orgRole) {
        return { read: false, add: false, manage: false, notFound: true, reason: "You are not an active member of this organization." };
      }
      const inPerson = personInPerson(context);
      const isManager = inPerson && orgRole !== "guest" && (entry.member.role === "manager" || administers(orgRole));
      return {
        read: true,
        add: isManager,
        manage: isManager,
        ...(!isManager ? {
          reason: !inPerson
            ? "An app acting for a person cannot change a space's memory. A manager of this space does that in person."
            : "Only a manager of this space changes its memory.",
        } : {}),
      };
    },
    async filterVisible(context: ExecutionContext, placeId: string, entries: readonly PlaceMemoryEntry[]): Promise<PlaceMemoryEntry[]> {
      if (!entries.some((entry) => entry.provenance.sourceKind === "message")) return [...entries];
      let minPosition: number;
      if (namesAgent(context)) {
        const active = (await repository.members(context.workspace, placeId)).filter((member) => member.state === "active");
        if (!active.length) return entries.filter((entry) => entry.provenance.sourceKind !== "message");
        minPosition = Math.max(0, ...active.map((member) => member.firstPosition));
      } else {
        const membership = await repository.conversationMembership(context.workspace, placeId, context.actor.id);
        if (!membership || membership.member.state !== "active") {
          return entries.filter((entry) => entry.provenance.sourceKind !== "message");
        }
        minPosition = membership.member.firstPosition;
      }
      const messageIds = [...new Set(entries
        .filter((entry) => entry.provenance.sourceKind === "message" && Boolean(entry.provenance.sourceId))
        .map((entry) => entry.provenance.sourceId!))];
      const messages = messageIds.length
        ? new Map((await repository.messagesById(context.workspace, messageIds)).map((message) => [message.id, message]))
        : new Map();
      return entries.filter((entry) => {
        if (entry.provenance.sourceKind !== "message") return true;
        const sourceId = entry.provenance.sourceId;
        if (!sourceId) return false;
        const message = messages.get(sourceId);
        return Boolean(message && message.conversation === placeId && !message.removedAt && message.position >= minPosition);
      });
    },
    async retentionMs(workspace: string): Promise<number | undefined> {
      const { spaceDays } = await settings.retention(workspace);
      return spaceDays && spaceDays > 0 ? spaceDays * DAY_MS : undefined;
    },
  };
}
