import { CONVERSATION, type Mention } from "@open-workspace/chat-contracts";
import { mentionsFit } from "@open-workspace/chat-contracts/text";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { MentionRef } from "@open-workspace/core/mention";
import { GET_LIMIT, peopleCapabilities, type DirectoryEntry } from "@open-workspace/core/people";
import type { CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { Mentionable } from "@open-workspace/server-core/mentionable";
import type { StoredConversation } from "./repository.ts";

export const personWriting = (context: ExecutionContext) => context.actor.kind === "person" && !context.actor.agent;
export const offersApps = (context: ExecutionContext, conversation: StoredConversation) =>
  personWriting(context) && context.role !== "guest" && !conversation.encrypted && conversation.kind !== "ephemeral";

export const offersGoals = (context: ExecutionContext, conversation: StoredConversation) => offersApps(context, conversation)
  && conversation.kind === "space" && !context.delegation && !context.taskId && (context.channel === "page" || context.channel === "http");

const key = (ref: Pick<MentionRef, "kind" | "id">) => ref.kind + ":" + ref.id;

/** Resolve groups and agents through the caller's directory, and connectors through current admission. */
export async function referenceNames(context: ExecutionContext, mentions: Mention[], registry?: CapabilityRegistry, connectors?: Mentionable, draft = false, names = new Map<string, string>()) {
  const ids = new Set<string>();
  const apps = new Set<string>();
  for (const { ref } of mentions) {
    // A name already known, as the space's own agent's is, is not asked of the directory.
    if ((ref.kind === "group" || ref.kind === "agent") && !names.has(key(ref))) ids.add(ref.id);
    if (ref.kind === "connector") apps.add(ref.id);
  }
  if (registry) {
    const asked = [...ids];
    for (let start = 0; start < asked.length; start += GET_LIMIT) {
      const found = await registry.execute(peopleCapabilities.get.id, { ids: asked.slice(start, start + GET_LIMIT) }, context) as { people: DirectoryEntry[] };
      for (const entry of found.people) names.set(key(entry), entry.name);
    }
  }
  if (connectors) {
    let modelReady: boolean | undefined;
    for (const id of apps) {
      const entry = await connectors.get(context.workspace, context.actor.id, "chat", id);
      if (draft && entry?.kind === "mcp") {
        modelReady ??= (await registry?.catalog(context))?.find(item => item.id === "copilot.run.start")?.availability.state === "ready";
        if (!modelReady) continue;
      }
      if (entry) names.set(key({ kind: "connector", id }), entry.name);
    }
  }
  return names;
}

/**
 * The space's own agent is mentioned by its account (CA1, AGH-202), whether or not the directory lists it for the
 * reader: an organization's agent is a service account, which the directory does not hold.
 */
export async function nameSpaceAgent(mentions: Mention[], spaceAgent?: () => Promise<{ id: string; name: string } | undefined>) {
  const names = new Map<string, string>();
  if (!spaceAgent || !mentions.some(({ ref }) => ref.kind === "agent")) return names;
  const agent = await spaceAgent();
  if (agent) names.set(key({ kind: "agent", id: agent.id }), agent.name);
  return names;
}

/** A picked reference acquires its message anchor here. Copying an earlier anchor sends ordinary text. */
export async function draftMentions(context: ExecutionContext, conversation: StoredConversation, id: string, text: string,
  mentions: Mention[], registry?: CapabilityRegistry, connectors?: Mentionable, agents?: () => Promise<{ id: string; name: string }[]>,
  spaceAgent?: () => Promise<{ id: string; name: string } | undefined>) {
  if (!mentionsFit(text, mentions)) throw new WorkspaceError("invalid_input", "A mention must point at its name in the text.");
  if (mentions.some(({ ref }) => ref.kind === "connector")) {
    if (context.role === "guest") throw new WorkspaceError("forbidden", "Guests cannot mention an app.");
    if (conversation.encrypted) throw new WorkspaceError("forbidden", "Apps cannot receive mentions in an encrypted conversation.");
    if (!personWriting(context) || !connectors) throw new WorkspaceError("invalid_input", "Connector mentions are unavailable here.");
  }
  const picked: Mention[] = [];
  let end = 0;
  for (const mention of [...mentions].sort((a, b) => a.start - b.start)) {
    if (mention.start < end) throw new WorkspaceError("invalid_input", "Mention ranges cannot overlap.");
    end = mention.start + mention.length;
    const { ref } = mention;
    if (ref.anchor && (ref.anchor.kind !== "message" || ref.anchor.id !== id || ref.resource.id !== conversation.id)) continue;
    if (ref.resource.workspace !== context.workspace || ref.resource.type !== CONVERSATION || ref.resource.id !== conversation.id || ref.resource.source !== undefined) {
      throw new WorkspaceError("invalid_input", "Choose a mention in this conversation.");
    }
    picked.push({ ...mention, ref: { ...ref, anchor: { kind: "message", id } } });
  }
  const names = await referenceNames(context, picked, registry, connectors, true, await nameSpaceAgent(picked, spaceAgent));
  const addressed = picked.filter(({ ref }) => ref.kind === "organizationAgent");
  if (addressed.length) {
    const [choice] = addressed;
    if (!offersGoals(context, conversation) || addressed.length !== 1) throw new WorkspaceError("forbidden", "An employee may select one organization agent in its internal space.");
    const recipient = (await agents?.())?.find(entry => entry.id === choice.ref.id);
    if (!recipient || text.slice(choice.start, choice.start + choice.length) !== "@" + recipient.name) throw new WorkspaceError("invalid_input", "Select an available organization agent in this space.");
    names.set(key(choice.ref), recipient.name);
  }
  for (const { ref } of picked) {
    if (ref.kind !== "person" && !names.has(key(ref))) {
      const reason = ref.kind === "connector" ? "This connector is not admitted for you in Chat." : "Choose an entry from your directory.";
      throw new WorkspaceError("invalid_input", reason);
    }
  }
  return picked;
}

/** Replacing a name can move every later UTF-16 range, including another occurrence of the same name. */
export function displayMentions(text: string, mentions: Mention[], people: Map<string, { name: string }>, names: Map<string, string>) {
  const placed: Mention[] = [];
  let displayed = "";
  let end = 0;
  for (const mention of [...mentions].sort((a, b) => a.start - b.start)) {
    if (mention.start < end || !mentionsFit(text, [mention])) continue;
    const { ref } = mention;
    const name = ref.kind === "organizationAgent" ? text.slice(mention.start + 1, mention.start + mention.length)
      : (ref.kind === "person" ? people.get(ref.id)?.name : names.get(key(ref))) ?? ref.id;
    displayed += text.slice(end, mention.start);
    placed.push({ ref, start: displayed.length, length: name.length + 1 });
    displayed += "@" + name;
    end = mention.start + mention.length;
  }
  return { text: displayed + text.slice(end), mentions: placed };
}
