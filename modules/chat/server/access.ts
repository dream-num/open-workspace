import { CONVERSATION, CONVERSATION_SUBJECT, INBOX, MESSAGE } from "@open-workspace/chat-contracts";
import { rank, roles, type Role } from "@open-workspace/core/access";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { WorkspaceRole } from "@open-workspace/core/organization";
import { appointmentPlace, type AgentDelegations } from "@open-workspace/server-core/agent-delegations";
import type { Authorization, Placement } from "@open-workspace/server-core/authorization";
import { spaceReaderDelegation } from "./space-reader.ts";
import { readableFloor } from "./lifecycle.ts";
import type { ChatRepository, StoredConversation, StoredMember } from "./repository.ts";
import { admitsGuests, permissionsOf } from "./rules.ts";
import type { ChatSettings } from "./settings.ts";

/*
 * Chat's resources as the authorization service knows them (CHAT-002, AUTH-13), which is what the live channel asks
 * before it sends anyone an event (K2):
 *
 * - a conversation is read by its active members, and by a guest only where guests may be while the organization
 *   lets guests use Chat; nobody else learns it exists;
 * - a person's inbox, their read positions, notifications and preferences, is theirs alone (CHAT-081);
 * - a conversation is a subject of grants (decision 0026): a file granted to it reaches its members, a guest no
 *   further than the organization's guest policy, and stops reaching whoever leaves (CHAT-041, CHAT-065).
 */

export function registerChatAccess(authorization: Authorization | undefined, repository: ChatRepository, settings: ChatSettings,
  rolesOf: (workspace: string, users: string[]) => Promise<Map<string, WorkspaceRole>>, delegations?: () => AgentDelegations | undefined) {
  if (!authorization) return;
  const hidden = (id: string): Placement => ({ owner: "", parents: [], boundary: { id, hidden: true } });
  function inConversation(room: StoredConversation, role?: WorkspaceRole, member?: StoredMember["role"]): Placement {
    if (!member || !role || (role === "guest" && !admitsGuests(room))) return hidden(room.id);
    return { owner: room.ownerId ?? (room.kind === "group" || room.kind === "space" ? "" : room.createdBy), parents: [], boundary: { id: room.id, reviewSource: "membership", role: member === "manager" ? "manager" : "editor" } };
  }
  function inbox(id: string, context: ExecutionContext): Placement {
    return id === context.actor.id && context.actor.kind !== "system"
      ? { owner: id, parents: [], boundary: { id, role: "viewer" } } : hidden(id);
  }

  authorization.register({
    type: CONVERSATION,
    reviewActions: ["read"],
    async reviewResources(context, id) {
      const rooms = await repository.activeConversationMemberships(context.workspace, context.actor.id, id ? [id] : undefined);
      return new Map(rooms.map(({ conversation }) => [conversation.id, conversation.name || conversation.id]));
    },
    directReaderRules: true,
    async resolve(workspace, ids, context) {
      const user = context.actor.id;
      const [roles, entries] = await Promise.all([
        rolesOf(workspace, [user]), repository.activeConversationMemberships(workspace, user, ids),
      ]);
      const role = roles.get(user);
      const active = new Map(entries.map(entry => [entry.conversation.id, entry]));
      const placements = new Map<string, Placement>();
      for (const id of ids) {
        const entry = active.get(id);
        // Existing rooms still need a hidden boundary for non-members.
        const conversation = entry?.conversation ?? await repository.conversation(workspace, id);
        if (!conversation || conversation.deletedAt) continue;
        placements.set(id, inConversation(conversation, role, entry?.member.role));
      }
      return placements;
    },
    async resolveReaders(workspace, id, readers) {
      const placements = new Map<ExecutionContext, Placement>();
      const users = [...new Set(readers.map(context => context.actor.id))];
      // A sharded DM often has only one local reader. Fetch the room and
      // membership together, including on the final check after hydration.
      if (users.length === 1) {
        const [entry, roles] = await Promise.all([
          repository.conversationMembership(workspace, id, users[0]), rolesOf(workspace, users),
        ]);
        if (!entry || entry.conversation.deletedAt !== undefined || entry.member.state !== "active") return placements;
        const placement = inConversation(entry.conversation, roles.get(users[0]), entry.member.role);
        for (const context of readers) placements.set(context, placement);
        return placements;
      }
      // Neither current membership proof depends on the other. Only their
      // intersection can authorize a reader, even on a cached resource.
      const [room, members, roles] = await Promise.all([
        repository.conversation(workspace, id), repository.readerRoles(workspace, id, users), rolesOf(workspace, users),
      ]);
      if (!room || room.deletedAt || !members.size) return placements;
      // Only a few role combinations exist even for a large room. Reuse immutable
      // placements within this lookup, never a decision or a previous membership.
      const variants = new Map<string, Placement>();
      for (const context of readers) {
        const user = context.actor.id;
        const role = roles.get(user);
        const member = members.get(user);
        const key = role + "/" + member;
        let placement = variants.get(key);
        if (!placement) {
          placement = inConversation(room, role, member);
          variants.set(key, placement);
        }
        placements.set(context, placement);
      }
      return placements;
    },
  });

  authorization.register({
    type: "chat.thread",
    async resolve(workspace, ids, context) {
      const placements = new Map<string, Placement>();
      if (context.workspace !== workspace) return placements;
      const user = context.actor.id;
      const role = (await rolesOf(workspace, [user])).get(user);
      if (!role) return placements;
      const guests = await settings.guests(workspace);
      for (const id of ids) {
        const root = await repository.message(workspace, id);
        if (!root || root.thread || root.notice || root.removedAt) continue;
        const entry = await repository.conversationMembership(workspace, root.conversation, user);
        if (!entry || entry.conversation.deletedAt || entry.member.state !== "active" || root.position < readableFloor(entry.member)) continue;
        if (role === "guest" && !admitsGuests(entry.conversation)) continue;
        const { post } = permissionsOf(entry.conversation, entry.member, role, guests);
        placements.set(id, { owner: "", parents: [root.conversation], boundary: { id: root.conversation, role: post.allowed ? "commenter" : "viewer" } });
      }
      return placements;
    },
  });

  authorization.register({
    type: MESSAGE,
    async resolve(workspace, ids, context) {
      const placements = new Map<string, Placement>();
      if (context.workspace !== workspace) return placements;
      const user = context.actor.id;
      const role = (await rolesOf(workspace, [user])).get(user);
      if (!role) return placements;
      for (const id of ids) {
        const message = await repository.message(workspace, id);
        if (!message || message.removedAt || message.notice) { placements.set(id, hidden(id)); continue; }
        const entry = await repository.conversationMembership(workspace, message.conversation, user);
        if (!entry || entry.conversation.deletedAt || entry.member.state !== "active" || message.position < readableFloor(entry.member)) {
          placements.set(id, hidden(id));
          continue;
        }
        if (role === "guest" && !admitsGuests(entry.conversation)) { placements.set(id, hidden(id)); continue; }
        placements.set(id, { owner: message.sender, parents: [message.conversation], boundary: { id: message.conversation, role: entry.member.role === "manager" ? "manager" : "viewer" } });
      }
      return placements;
    },
  });

  authorization.register({
    type: INBOX,
    async resolve(_workspace, ids, context) {
      return new Map(ids.map(id => [id, inbox(id, context)]));
    },
    async resolveReaders(_workspace, id, readers) {
      return new Map(readers.map(context => [context, inbox(id, context)]));
    },
  });

  authorization.registerSearchTokens?.(MESSAGE, async ({ workspace, id }) => {
    const message = await repository.message(workspace, id);
    if (message && !message.removedAt && !message.notice) return { allow: ["space:" + message.conversation], labels: [] };
  });
  authorization.registerSubjects?.({
    kind: CONVERSATION_SUBJECT,
    async appointedReader(context) {
      const place = appointmentPlace(context);
      if (place?.type !== CONVERSATION) return undefined;
      const id = spaceReaderDelegation(context, place.id);
      if (!id) return undefined;
      const active = await delegations?.()?.of(context.workspace, context.actor.id);
      return active?.some(entry => entry.id === id && entry.agent.kind !== "personal" && entry.agent.id === context.actor.id && entry.place.id === place.id) ? place.id : undefined;
    },
    async of(workspace, user) {
      const role = (await rolesOf(workspace, [user])).get(user);
      if (!role) return [];
      const ceiling = role === "guest" ? (await settings.guests(workspace)).fileRole : undefined;
      const conversations = await repository.activeConversations(workspace, user);
      const out: { id: string; ceiling?: Role }[] = [];
      for (const conversation of conversations) {
        if (role === "guest" && !admitsGuests(conversation)) continue;
        out.push({ id: conversation.id, ...(ceiling && rank(ceiling) < rank(roles[roles.length - 1]) ? { ceiling } : {}) });
      }
      return out;
    },
    async exists(workspace, id) {
      const conversation = await repository.conversation(workspace, id);
      return Boolean(conversation && !conversation.deletedAt);
    },
  });
}
