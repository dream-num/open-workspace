import { createHash } from "node:crypto";
import { MESSAGE_LIMIT } from "@open-workspace/chat-contracts/text";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError, isWorkspaceError } from "@open-workspace/core/errors";
import type { ChatPrivateInbox, PrivateChannelAddress } from "@open-workspace/server-core/chat-targets";
import type { ChatProvider } from "./provider.ts";
import type { chatForwarding } from "./forward.ts";
import type { Chat } from "./service.ts";

/** A platform user writes as a labelled app post. They are never added to Chat or resolved to a workspace account. */
export function privateChannelInbox(chat: Chat, forward: ReturnType<typeof chatForwarding>, provider: ChatProvider,
  isOn: (workspace: string) => Promise<boolean>): ChatPrivateInbox {
  async function active(workspace: string, address: PrivateChannelAddress, at: number) {
    const row = await chat.repository.incomingRule(workspace, address);
    if (!row || row.removed || row.flow || row.rule.state !== "active" || row.activeSince >= at || !row.routingVersion) return;
    const target = row.rule.recipients[0];
    if (target.kind !== "target") return;
    const source = row.rule.source.conversation;
    const actor = row.rule.createdBy;
    const membership = await chat.repository.conversationMembership(workspace, source, actor);
    if (!membership || membership.member.state !== "active" || membership.member.role !== "manager" || membership.conversation.kind !== "space" ||
        membership.conversation.deletedAt || membership.conversation.encrypted || !membership.conversation.room) return;
    const role = (await chat.rolesOf(workspace, [actor])).get(actor);
    if (!role || role === "guest" || !await isOn(workspace)) return;
    const context: ExecutionContext = { workspace, actor: { id: actor, kind: "person", name: actor }, scopes: ["read", "write"], role,
      channel: "automation", requestId: row.rule.id };
    if (await forward.outsideRefusal(workspace, source, target.id)) return;
    return { row, target, room: membership.conversation, context, route: row.routingVersion };
  }

  return {
    async binding(workspace, address, at, textLength) {
      if (textLength > MESSAGE_LIMIT) return;
      const row = await chat.repository.incomingRule(workspace, address);
      if (row && !row.removed && !row.flow && row.rule.state === "active" && row.activeSince < at) return { rule: row.rule.id, version: row.version };
    },
    async receive(workspace, address, binding, message, nativeRoot) {
      if (message.text.length > MESSAGE_LIMIT) return;
      const selected = await active(workspace, address, message.sentAt);
      if (!selected || selected.row.rule.id !== binding.rule || selected.row.version !== binding.version) return;
      const { row, room, target, context, route } = selected;
      const privateChannel = forward.targets()?.privateChannel;
      if (!privateChannel) return;
      const messageId = (outside: string) => "bridge-" + createHash("sha256").update(JSON.stringify([workspace, address.installation, address.conversation, outside])).digest("hex");
      const id = messageId(message.message);
      async function parent() {
        if (!message.thread) return;
        const found = await chat.repository.message(workspace, nativeRoot ?? messageId(message.thread));
        if (!found || found.conversation !== room.id || found.removedAt || found.thread || found.notice) return;
        // An older incoming root may predate the pair table. Only this rule's genuine Slack projection can supply it.
        if (!nativeRoot && (found.sender !== "rule:" + row.rule.id || found.app?.platform !== "slack")) return;
        return found.eventId;
      }
      const root = await parent();
      if (message.thread && !root) return;
      const authorize = async () => {
        const live = await active(workspace, address, message.sentAt);
        if (live?.row.rule.id !== row.rule.id || live.row.version !== row.version || live.route !== route || root && await parent() !== root) throw new WorkspaceError("forbidden", "The incoming channel pairing changed.");
      };
      async function display() {
        const found = await privateChannel!(context, target.id, route, authorize, {
          speaker: message.speaker.user, installationRevision: binding.installationRevision, text: message.text, textLimit: MESSAGE_LIMIT,
        });
        if (!found?.name || found.text === undefined || found.installation !== address.installation || found.conversation !== address.conversation)
          throw new WorkspaceError("forbidden", "The incoming channel or its author is no longer authorized.");
        return { name: found.name, text: found.text };
      }
      try {
        const shown = await display();
        if (shown.text.length > MESSAGE_LIMIT) return;
        const sent = await provider.send(workspace, room.room!, "rule:" + row.rule.id, {
          id, ...(root && { root }), text: shown.text, mentions: [], everyone: false, files: [],
          app: { connector: "rule:" + row.rule.id, requester: row.rule.createdBy, name: shown.name + " (Slack)", platform: "slack" },
        }, id, async () => {
          const current = await display();
          if (current.name !== shown.name || current.text !== shown.text) throw new WorkspaceError("forbidden", "The private message presentation changed before delivery.");
        });
        if (sent.message.id !== id || sent.message.root !== root || sent.message.app?.platform !== "slack" || sent.message.app.connector !== "rule:" + row.rule.id) {
          throw new WorkspaceError("conflict", "The private channel delivery does not match its original receipt.");
        }
        await chat.projectSent(context, room, sent);
        return id;
      } catch (error) {
        if (!isWorkspaceError(error) || !["forbidden", "not_found", "precondition_failed"].includes(error.code)) throw error;
      }
    },
  };
}
