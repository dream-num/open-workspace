import { chatConversationAvatarUrl, type ChatPerson } from "@open-workspace/chat-contracts";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { peopleCapabilities, type DirectoryEntry, type PeopleSearchResult } from "@open-workspace/core/people";
import {
  offersMe, RECIPIENT_SEARCH_LIMIT, recipientSection, recipientSections, targetName, type ChatTarget, type Recipient, type RecipientKind, type RecipientRefusal,
  type RecipientSearchInput, type RecipientSearchResult,
} from "@open-workspace/core/recipient";
import type { CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { ChatTargets, ChatTargetUse } from "@open-workspace/server-core/chat-targets";
import { outsideAudience } from "./forward-policy.ts";
import type { Chat } from "./service.ts";
import type { ChatSettings } from "./settings.ts";

/*
 * Where the caller may send a message (BRG-011): the recipient picker's one question, which Chat's Forward, a
 * conversation's rules and Flows' "Send message" ask alike (chat.recipient.search). Only what the caller may send to
 * is answered:
 *
 * - Me, always first: their conversation with themselves (BRG-012), and their own account on a platform that allows
 *   direct messages, as the identity module knows it through the CHAT_TARGETS port;
 * - people and conversations: the caller's group conversations and spaces, a direct message as its other person, and
 *   members of the organization the caller may start a direct message with. People come from the directory, which
 *   decides whom a guest finds (organization.people.search); Chat's guest rules decide whom they may write to;
 * - outside conversations and outside people, through the same port, never to a guest (BRG-006); an encrypted
 *   conversation's message is offered them disabled, with the reason (BRG-014). Without the port they are empty.
 *
 * A rule's recipients are asked for only by someone who manages the conversation the rule is for (`from`), since
 * only they make its rules (BRG-032); only a rule is offered the targets an administrator keeps for rules (BRG-006).
 * The purpose a client names is believed no further: a rule's sends are checked again as the rule (`ruleActor`).
 */

const PAGE = 20;

export interface RecipientDeps {
  chat: Chat;
  settings: ChatSettings;
  registry?: CapabilityRegistry;
  /** Looked up when used: the identity module provides it once connections have targets (BR2). */
  targets?: () => ChatTargets | undefined;
}

/** Whether a name answers what was typed: from its start, the start of one of its words, or an address's start. */
export function matchesName(query: string, ...names: (string | undefined)[]) {
  const wanted = query.trim().toLocaleLowerCase();
  if (!wanted) return true;
  return names.some((name) => {
    const text = name?.toLocaleLowerCase();
    return Boolean(text && (text.startsWith(wanted) || text.split(/[\s@._-]+/).some((word) => word.startsWith(wanted))));
  });
}

const encrypted: RecipientRefusal = { why: "encrypted", reason: "This conversation is encrypted: its messages go only to people and conversations in the workspace." };

export function chatRecipients(deps: RecipientDeps) {
  const { chat, settings } = deps;

  /** The members the caller finds in the directory, as it decides for a member or a guest. */
  async function directory(context: ExecutionContext, query: string, limit: number): Promise<DirectoryEntry[]> {
    // Without the directory (a server that runs no organization module) only the caller's own conversations are offered.
    if (!deps.registry?.definitions().some((definition) => definition.id === peopleCapabilities.search.id)) return [];
    const found = await deps.registry.execute(peopleCapabilities.search.id, { query, kinds: ["person"], limit }, context) as PeopleSearchResult;
    return found.results.filter((entry) => entry.kind === "person");
  }

  return async function search(context: ExecutionContext, input: RecipientSearchInput): Promise<RecipientSearchResult> {
    const { workspace } = context;
    const limit = Math.min(Math.max(input.limit ?? PAGE, 1), RECIPIENT_SEARCH_LIMIT);
    const query = (input.query ?? "").trim();
    const wants = (kind: RecipientKind) => !input.kinds || input.kinds.includes(kind);
    const purpose = input.purpose ?? "forward";
    const guest = context.role === "guest";
    // Chat's own places are offered where the organization has a message server and Chat admits the caller; the
    // outside ones do not depend on it, so the search answers either way (a flow may send outside without Chat).
    const inside = await settings.configured(workspace) && (!guest || await settings.guestsAllowed(workspace));
    if (purpose === "rule" && !input.from) throw new WorkspaceError("invalid_input", "A rule's recipients are found for the conversation it forwards: name it in from.");
    // The source is one the caller reads; an encrypted one's messages stay in the workspace (BRG-014).
    const within = input.from ? await chat.within(context, input.from) : undefined;
    const source = within?.conversation;
    if (purpose === "rule" && !(source?.kind === "space" && within?.member.role === "manager" && !guest)) {
      throw new WorkspaceError("forbidden", "Only the space's managers set its automatic forwarding.");
    }
    const outside = source?.encrypted ? { unavailable: encrypted } : {};
    const use: ChatTargetUse = { purpose, ...(input.from ? { from: input.from } : {}), ...(input.message ? { message: input.message } : {}) };
    const targets = guest ? undefined : deps.targets?.();
    const found: Recipient[] = [];

    // Me: a forward's and a personal flow's, never a rule's or a shared flow's (BRG-041).
    if (wants("me") && offersMe(purpose, input.shared)) {
      const names = [context.actor.name, "me", input.meName];
      if (inside && matchesName(query, ...names)) found.push({ kind: "me", name: context.actor.name });
      for (const target of await targets?.mine(context, use) ?? []) {
        if (!target.can.directMessages || !matchesName(query, ...names, target.display.platform)) continue;
        found.push({ kind: "me", id: target.id, name: context.actor.name, detail: targetName(target.display), target, ...outside });
      }
    }

    // People and conversations: the caller's own places from the index, never a message read, then the directory.
    const offered = new Set<string>();
    let insideCount = 0;
    if (inside && (wants("conversation") || wants("member"))) {
      const places = await chat.places(context);
      const members = new Map<string, string[]>();
      const previews: { entry: Recipient; members: string[]; avatarPeople: ChatPerson[] }[] = [];
      for (const place of places) {
        if (place.kind === "direct" || place.kind === "group") members.set(place.id, await chat.repository.activeMemberIds(workspace, place.id, true));
      }
      const people = await chat.people(workspace, [...new Set([...members.values()].flat())]);
      for (const place of places) {
        // Enough to say there are more: what is not read is not needed.
        if (insideCount > limit) break;
        if (place.kind === "self" || place.kind === "ephemeral") continue;
        const others = (members.get(place.id) ?? []).filter((user) => user !== context.actor.id).map((user) => people.get(user)).filter((person) => person !== undefined);
        if (place.kind === "direct") {
          const other = others[0];
          if (!other || !wants("member") || !matchesName(query, other.name, other.email)) continue;
          offered.add(other.id);
          insideCount++;
          found.push({ kind: "member", id: other.id, name: other.name, ...(other.email ? { detail: other.email } : {}), ...(other.picture ? { picture: other.picture } : {}), ...(other.external ? { external: true } : {}) });
          continue;
        }
        if (!wants("conversation")) continue;
        const name = place.kind === "space" ? place.name : others.map((person) => person.name).join(", ");
        if (!matchesName(query, name, ...(place.kind === "group" ? others.map((person) => person.name) : []))) continue;
        const ids = members.get(place.id) ?? await chat.repository.activeMemberIds(workspace, place.id, true);
        const roles = await chat.rolesOf(workspace, ids);
        const active = ids.filter(user => roles.has(user));
        const entry: Recipient = {
          kind: "conversation", id: place.id, name, conversationKind: place.kind, memberCount: active.length,
          ...(place.avatarKey ? { picture: chatConversationAvatarUrl(place.id, place.avatarKey) } : {}),
          ...([...roles.values()].includes("guest") ? { external: true } : {}),
        };
        if (!place.avatarKey && found.length < limit) previews.push({ entry, members: active, avatarPeople: [] });
        insideCount++;
        found.push(entry);
      }

      await chat.fillCollages(workspace, previews, people);
      for (const { entry, avatarPeople } of previews) {
        entry.avatarPeople = avatarPeople.map(({ id, name, picture }) => ({ id, name, ...(picture ? { picture } : {}) }));
      }
    }

    if (inside && wants("member") && insideCount <= limit) {
      const guests = await settings.guests(workspace);
      for (const entry of await directory(context, query, limit + 1)) {
        if (entry.id === context.actor.id || offered.has(entry.id)) continue;
        // Whom a direct message may be started with, as chat.conversation.create decides it (CHAT-062, CHAT-064).
        if (entry.guest && (guest || !guests.allowed)) continue;
        if (guest && !guests.directMessages) continue;
        offered.add(entry.id);
        found.push({ kind: "member", id: entry.id, name: entry.name, ...(entry.email ? { detail: entry.email } : {}), ...(entry.picture ? { picture: entry.picture } : {}), ...(entry.guest ? { external: true } : {}) });
      }
    }

    const asked = { text: query, limit: limit + 1, ...use };
    if (targets && wants("target")) {
      for (const target of await targets.conversations(context, asked)) found.push(targetRecipient(target, outside));
    }
    if (targets && wants("outsidePerson")) {
      for (const person of await targets.people(context, asked)) {
        found.push({ kind: "outsidePerson", id: person.id, name: person.name, account: person.account, detail: `${person.account} · ${person.target.display.platform}`,
          ...(person.picture ? { picture: person.picture } : {}), target: person.target, ...outside });
      }
    }

    const mayForward = source && found.some(recipient => recipient.target) ? await outsideAudience(chat, settings, workspace, source.id) : undefined;
    if (source && input.message) {
      const message = await chat.message(context, { conversation: source.id, message: input.message });
      const platform = (message.sender.kind === "app" && message.sender.platform) || message.forwarded?.platform;
      for (const recipient of found) {
        if (platform && recipient.target && recipient.target.platform !== platform && !recipient.unavailable)
          recipient.unavailable = { why: "platform", reason: "This message can only return to its original platform." };
      }
    }
    const permitted = found.filter(recipient => !recipient.target || !mayForward?.(recipient.target.id));
    const ordered = recipientSections.flatMap((section) => permitted.filter((recipient) => recipientSection(recipient) === section));
    return { results: ordered.slice(0, limit), more: ordered.length > limit };
  };
}

function targetRecipient(target: ChatTarget, outside: { unavailable?: RecipientRefusal }): Recipient {
  return { kind: "target", id: target.id, name: targetName(target.display), detail: target.display.platform, target, ...outside };
}
