import { createHash } from "node:crypto";
import type { CatalogEntry } from "@open-workspace/core/capability";
import { WorkspaceError } from "@open-workspace/core/errors";
import { selectedConversationSummary } from "./conversation-summary.ts";
import type { ChatAction, ResolvedContext } from "@open-workspace/copilot-contracts";

/** Chat lists the readable root first, then its replies in conversation order. */
function chatSource(result: unknown, withDocuments = false) {
  if (!result || typeof result !== "object" || !("messages" in result) || !Array.isArray(result.messages)) {
    throw new WorkspaceError("invalid_input", "The selected Chat conversation could not be read.");
  }
  if (("older" in result && result.older) || ("newer" in result && result.newer)) {
    throw new WorkspaceError("invalid_input", "The selected conversation has more messages. Open a shorter thread to summarize it in full.");
  }
  const timeline = "root" in result ? [result.root, ...result.messages] : result.messages;
  const documents = new Map<string, string>();
  const messages = timeline.flatMap((message: unknown) => {
    if (!message || typeof message !== "object" || ("unavailable" in message && message.unavailable)) {
      throw new WorkspaceError("invalid_input", "A message in this Chat conversation is unavailable.");
    }
    if (("removed" in message && message.removed) || ("notice" in message && message.notice)) return [];
    if (!("text" in message) || typeof message.text !== "string" || !("sender" in message) ||
        !message.sender || typeof message.sender !== "object" || !("name" in message.sender) || typeof message.sender.name !== "string") {
      throw new WorkspaceError("invalid_input", "A message in this Chat conversation is unreadable.");
    }
    if (withDocuments && "files" in message && Array.isArray(message.files)) {
      for (const file of message.files) {
        if (file?.state !== "ok" || (file.kind !== "doc" && file.kind !== "smartdoc")) continue;
        if (typeof file.id === "string" && typeof file.name === "string") documents.set(file.id, file.name);
      }
    }
    return message.text.trim() ? [{ from: message.sender.name, text: message.text }] : [];
  });
  if (!messages.length && !documents.size) throw new WorkspaceError("invalid_input", "There are no readable text messages in this Chat conversation.");
  return { messages, documents };
}

export function chatText(result: unknown) {
  return { subject: "", messages: chatSource(result).messages };
}

/** Keep private text in the active run. Only the approved Chat timeline establishes which documents it may read. */
function attachedDocuments() {
  let selected: ReturnType<typeof chatSource> | undefined;
  let fingerprint: string | undefined;
  let textLimit = 0;
  const contents = new Map<string, string>();
  const fingerprintOf = (source: ReturnType<typeof chatSource>) => createHash("sha256").update(JSON.stringify([source.messages, [...source.documents]])).digest("hex");
  function clear() { selected = undefined; fingerprint = undefined; contents.clear(); }
  return {
    inputs: () => selected ? [...selected.documents.keys()].map(id => ({ id })) : [],
    permits: (id: unknown) => typeof id === "string" && selected?.documents.has(id),
    confirm(result: unknown) {
      if (!fingerprint || fingerprintOf(chatSource(result, true)) !== fingerprint) throw new WorkspaceError("forbidden", "The selected Chat messages or attachments changed. Request a new summary.");
    },
    document(id: string, output: unknown) {
      if (!selected?.documents.has(id) || typeof output !== "string") throw new WorkspaceError("forbidden", "An attached document is no longer readable.");
      contents.set(id, output);
      return { text: "Read the attached document.", isError: false };
    },
    summary: {
      clear,
      capture(result: unknown, limit: number) {
        clear();
        selected = chatSource(result, true);
        // Keep the existing context envelope’s maximum of twenty source resources.
        if (selected.documents.size > 20) throw new WorkspaceError("invalid_input", "Open a shorter thread to read its attached documents together.");
        textLimit = limit;
        fingerprint = fingerprintOf(selected);
        return { text: "Read the selected Chat messages.", isError: false };
      },
      parts(available: number) {
        if (!selected || contents.size !== selected.documents.size) throw new WorkspaceError("forbidden", "The selected documents could not all be read.");
        if (!selected.documents.size) throw new WorkspaceError("invalid_input", "There are no readable Docs or Smart Docs attached to this selection.");
        const source = selected;
        const combined = selectedConversationSummary(() => ({ subject: "", messages: [...source.messages,
          ...[...source.documents].map(([id, name]) => ({ from: `Attached document: ${name}`, text: contents.get(id)! }))] }));
        combined.capture(undefined, textLimit);
        return combined.parts(available);
      },
    },
  };
}

/** Each conversation shortcut starts with the selected timeline. The browser owns the person's unsent draft. */
export function chatConversation(action: ChatAction, context?: ResolvedContext) {
  const [source] = context?.contentRefs ?? [];
  const conversation = source?.resource.id;
  const thread = source?.input.thread;
  const unread = action === "summarizeUnreadChat";
  const provider = unread ? "chat.unread" : "chat.conversation";
  if (context?.moduleId !== "chat" || context.providerId !== provider || context.contentRefs.length !== 1 ||
      context.resources.length !== 1 || source?.resource.type !== "chat.conversation" || source.capability !== "chat.message.list" ||
      !conversation || source.input.conversation !== conversation || (unread && (context.surfaceId !== "chat:home" || source.input.unreadOnly !== true || thread !== undefined)) || (thread !== undefined && (typeof thread !== "string" || !thread))) {
    throw new WorkspaceError("forbidden", "Open a readable Chat conversation before using this action.");
  }
  const summarize = action !== "draftChatReply";
  const attachments = action === "summarizeChatWithDocuments" ? attachedDocuments() : undefined;
  return {
    ...(summarize && { summary: attachments?.summary ?? selectedConversationSummary(chatText) }),
    ...(attachments && { attachments }),
    allows(entry: CatalogEntry) { return entry.id === "chat.message.list" || Boolean(attachments && entry.id === "office.doc.read"); },
    check(id: string, input: Record<string, unknown>) {
      if (id === "office.doc.read" && attachments?.permits(input.id) && Object.keys(input).length === 1) return { id: input.id };
      if (id !== "chat.message.list" || input.conversation !== conversation || input.thread !== thread) {
        throw new WorkspaceError("forbidden", "Only the open Chat conversation or thread can be read for this action.");
      }
      if (unread) return { conversation, unreadOnly: true, forAssistant: true, limit: 200 };
      if (summarize) return { conversation, ...(thread && { thread }), limit: 200, forAssistant: true };
      return { ...input, forAssistant: true };
    },
  };
}
