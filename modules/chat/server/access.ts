import { CONVERSATION, CONVERSATION_SUBJECT, INBOX, MESSAGE } from "@open-workspace/chat-contracts";
import { rank, roles, type Role } from "@open-workspace/core/access";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { WorkspaceRole } from "@open-workspace/core/organization";
import type { Authorization, Placement } from "@open-workspace/server-core/authorization";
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
  rolesOf: (workspace: string, users: string[]) => Promise<Map<string, WorkspaceRole>>) {
  if (!authorization) return;
  const hidden = (id: string): Placement => ({ owner: "", parents: [], boundary: { id, hidden: true } });
  function inConversation(room: StoredConversation, role?: WorkspaceRole, member?: StoredMember["role"]): Placement {
    if (!member || !role || (role === "guest" && !admitsGuests(room))) return hidden(room.id);
    return { owner: room.createdBy, parents: [], boundary: { id: room.id, role: member === "manager" ? "manager" : "editor" } };
  }

  authorization.register({
    type: CONVERSATION,
    async resolve(workspace, ids, context) {
      const user = context.actor.id;
      const role = (await rolesOf(workspace, [user])).get(user);
      const placements = new Map<string, Placement>();
      for (const id of ids) {
        const conversation = await repository.conversation(workspace, id);
        if (!conversation || conversation.deletedAt) continue;
        const member = await repository.member(workspace, id, user);
        placements.set(id, inConversation(conversation, role, member?.state === "active" ? member.role : undefined));
      }
      return placements;
    },
    async resolveReaders(workspace, id, readers) {
      const placements = new Map<ExecutionContext, Placement>();
      const users = [...new Set(readers.map(context => context.actor.id))];
      const [room, members] = await Promise.all([repository.conversation(workspace, id), repository.readerRoles(workspace, id, users)]);
      if (!room || room.deletedAt || !members.size) return placements;
      const roles = await rolesOf(workspace, [...members.keys()]);
      for (const context of readers) {
        const user = context.actor.id;
        placements.set(context, inConversation(room, roles.get(user), members.get(user)));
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
        if (!entry || entry.conversation.deletedAt || entry.member.state !== "active" || message.position < entry.member.firstPosition) {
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
      return new Map(ids.map((id) => [id, id === context.actor.id && context.actor.kind !== "system"
        ? { owner: id, parents: [], boundary: { id, role: "viewer" as Role } } : hidden(id)]));
    },
  });

  authorization.registerSearchTokens?.(MESSAGE, async ({ workspace, id }) => {
    const message = await repository.message(workspace, id);
    if (message && !message.removedAt && !message.notice) return { allow: ["space:" + message.conversation], labels: [] };
  });
  authorization.registerSubjects?.({
    kind: CONVERSATION_SUBJECT,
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
