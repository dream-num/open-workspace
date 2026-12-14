import { createHash } from "node:crypto";
import { MESSAGE_LIMIT } from "@open-workspace/chat-contracts/text";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError, isWorkspaceError } from "@open-workspace/core/errors";
import type { ChatPrivateInbox, PrivateChannelAddress } from "@open-workspace/server-core/chat-targets";
import { trackAppEdit } from "./app-posts.ts";
import type { ChatProvider } from "./provider.ts";
import type { chatForwarding } from "./forward.ts";
import type { StoredForwardRule } from "./repository.ts";
import type { Chat } from "./service.ts";
import type { ChatSettings } from "./settings.ts";

const RECALL_PLATFORMS = new Set(["feishu", "lark", "dingtalk", "wecom"]);

/** A platform user writes as a labelled app post. They are never added to Chat or resolved to a workspace account. */
export function privateChannelInbox(chat: Chat, forward: ReturnType<typeof chatForwarding>, provider: ChatProvider,
  isOn: (workspace: string) => Promise<boolean>, settings?: Pick<ChatSettings, "takeBack">): ChatPrivateInbox & { consentSince(row: StoredForwardRule): Promise<number | undefined> } {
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
    async mayRefresh(workspace, address, grant, original, native) {
      if (original.change || !native.startsWith("bridge-")) return false;
      const select = () => active(workspace, address, original.sentAt);
      const selected = await select();
      if (!selected || selected.row.rule.id !== grant.rule || selected.row.version !== grant.version) return false;
      const confirm = async () => {
        const live = await select();
        const copy = await chat.repository.message(workspace, native);
        if (!live || live.row.rule.id !== grant.rule || live.row.version !== grant.version || live.route !== selected.route ||
            !copy || copy.conversation !== live.room.id || copy.removedAt || copy.sender !== "rule:" + grant.rule || copy.app?.platform !== original.speaker.platform)
          throw new WorkspaceError("forbidden", "The original private message can no longer be refreshed.");
      };
      await confirm();
      const place = await forward.targets()?.privateChannel?.(selected.context, selected.target.id, selected.route, confirm,
        { installationRevision: grant.installationRevision, speaker: original.speaker.user, text: "", textLimit: MESSAGE_LIMIT });
      return place?.installation === address.installation && place.conversation === address.conversation && Boolean(place.name);
    },
    async pollAuthority(workspace, address, checkProvider = false) {
      const selected = await active(workspace, address, Infinity);
      if (!selected) return;
      const port = forward.targets();
      const { row, route, context, target } = selected;
      const grant = await port?.privateChannelGrant?.(context, target.id, route);
      if (!grant || grant.installation !== address.installation || grant.conversation !== address.conversation) return;
      if (checkProvider) {
        const confirm = async () => {
          const live = await active(workspace, address, Infinity);
          if (live?.row.rule.id !== row.rule.id || live.row.version !== row.version || live.route !== route) throw new WorkspaceError("forbidden", "The source pairing changed.");
        };
        const verified = await port?.privateChannel?.(context, target.id, route, confirm);
        if (verified?.installation !== address.installation || verified.conversation !== address.conversation) return;
      }
      return { rule: row.rule.id, version: row.version, since: Math.max(row.activeSince, grant.since) };
    },
    async consentSince(row) {
      if (!row.incoming) return;
      const live = await active(row.workspace, row.incoming, Infinity);
      if (!live || live.row.rule.id !== row.rule.id || live.row.version !== row.version) return;
      const grant = await forward.targets()?.privateChannelGrant?.(live.context, live.target.id, live.route);
      if (grant?.installation === row.incoming.installation && grant.conversation === row.incoming.conversation)
        return Math.max(row.activeSince, grant.since);
    },
    async binding(workspace, address, at, textLength) {
      if (textLength > MESSAGE_LIMIT) return;
      const row = await chat.repository.incomingRule(workspace, address);
      if (row && !row.removed && !row.flow && row.rule.state === "active" && row.activeSince < at) return { rule: row.rule.id, version: row.version };
    },
    async receive(workspace, address, binding, message, nativeRoot) {
      if (message.text.length > MESSAGE_LIMIT) return;
      const selected = await active(workspace, address, message.sentAt);
      if (!selected || selected.row.rule.id !== binding.rule || selected.row.version !== binding.version) return;
      const { row, room, target, route } = selected;
      const { platform, platformName } = binding;
      const privateChannel = forward.targets()?.privateChannel;
      if (!privateChannel) return;
      const messageId = (outside: string) => "bridge-" + createHash("sha256").update(JSON.stringify([workspace, address.installation, address.conversation, outside])).digest("hex");
      const id = messageId(message.message);
      // Separate Outside posts start separate event chains. Retries of the same original keep their identity.
      const requestId = message.change ? id + ":" + message.change + ":" + message.sequence : id;
      const context = { ...selected.context, requestId, correlationId: requestId };
      async function parent() {
        if (!message.thread) return;
        const found = await chat.repository.message(workspace, nativeRoot ?? messageId(message.thread));
        if (!found || found.conversation !== room.id || found.removedAt || found.notice) return;
        // An older incoming root may predate the pair table. Only this rule's original bridge projection can supply it.
        if (!nativeRoot && (found.sender !== "rule:" + row.rule.id || found.app?.platform !== platform)) return;
        if (!found.thread) return found.eventId;
        // A platform may reply to another reply. Only an exact mapped parent can select its native thread.
        if (!nativeRoot) return;
        const root = await chat.repository.message(workspace, found.thread);
        if (root?.conversation === room.id && !root.removedAt && !root.notice && !root.thread) return root.eventId;
      }
      const root = message.change ? undefined : await parent();
      if (!message.change && message.thread && !root) return;
      const authorize = async () => {
        const live = await active(workspace, address, message.sentAt);
        if (live?.row.rule.id !== row.rule.id || live.row.version !== row.version || live.route !== route || root && await parent() !== root)
          throw new WorkspaceError("forbidden", "The incoming channel pairing changed.");
      };
      const connector = "rule:" + row.rule.id;
      const installationRevision = binding.installationRevision;
      async function display() {
        if (message.change === "remove") throw new WorkspaceError("invalid_input", "A removal has no message text.");
        const found = await privateChannel!(context, target.id, route, authorize, {
          speaker: message.speaker.user, message: message.message, installationRevision, text: message.text, textLimit: MESSAGE_LIMIT,
        });
        if (!found?.name || found.text === undefined || found.installation !== address.installation || found.conversation !== address.conversation)
          throw new WorkspaceError("forbidden", "The incoming channel or its author is no longer authorized.");
        return { name: found.name, text: found.text };
      }
      try {
        const original = message.change && nativeRoot === id ? await chat.repository.message(workspace, id) : undefined;
        if (message.change && (!original || original.conversation !== room.id || original.sender !== connector ||
            original.app?.platform !== platform || original.removedAt)) return;
        if (message.change === "remove" && original) {
          const recheck = async () => {
            const found = await privateChannel(context, target.id, route, authorize, { installationRevision });
            if (found?.installation !== address.installation || found.conversation !== address.conversation)
              throw new WorkspaceError("forbidden", "The incoming channel is no longer authorized.");
          };
          const takeBack = settings ? await settings.takeBack(workspace) : { mode: "remove" as const };
          const kind = takeBack.mode === "recall" && RECALL_PLATFORMS.has(platform) ? "recall" : "remove";
          await provider.redact(workspace, room.room!, original.eventId, undefined, recheck, { by: "author", kind, mode: takeBack.mode });
          await chat.projectSent(context, room, { room: room.room!, eventId: "redaction:" + original.eventId,
            at: message.sentAt, type: "redaction", target: original.eventId, sender: connector }, "author", kind, takeBack.mode);
          return;
        }
        if (message.change === "edit" && original?.stateSequence !== undefined && message.sequence <= original.stateSequence) return;
        const shown = await display();
        if (shown.text.length > MESSAGE_LIMIT) return;
        const draft = { id, ...(root && { root }), text: shown.text, mentions: [], everyone: false, files: [],
          app: { connector, requester: row.rule.createdBy, name: shown.name + " (" + platformName + ")", platform,
            ...(message.change === "edit" && { sequence: message.sequence }) } };
        const recheck = async () => {
          const current = await display();
          if (current.name !== shown.name || current.text !== shown.text) throw new WorkspaceError("forbidden", "The private message presentation changed before delivery.");
        };
        if (message.change === "edit" && original) {
          const transaction = "app-edit-" + createHash("sha256").update(JSON.stringify([id, message.sequence])).digest("hex");
          await trackAppEdit(chat.repository, workspace, id, transaction, true);
          const receipt = await provider.edit(workspace, room.room!, connector, original.eventId, draft, transaction, recheck);
          const edit = (await provider.read(workspace, room.room!, [receipt.eventId])).get(receipt.eventId);
          if (edit?.type !== "edit" || edit.target !== original.eventId || edit.message.app?.connector !== connector ||
              edit.message.app.sequence !== message.sequence || edit.message.app.platform !== platform)
            throw new WorkspaceError("conflict", "The private channel edit does not match its receipt.");
          await chat.projectSent(context, room, edit);
          await trackAppEdit(chat.repository, workspace, id, transaction, false);
          return;
        }
        const sent = await provider.send(workspace, room.room!, connector, draft, id, recheck);
        if (sent.message.id !== id || sent.message.root !== root || sent.message.app?.platform !== platform || sent.message.app.connector !== "rule:" + row.rule.id) {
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
