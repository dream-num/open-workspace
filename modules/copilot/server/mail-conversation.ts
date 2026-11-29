import type { CatalogEntry } from "@open-workspace/core/capability";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { MailAction, ResolvedContext } from "@open-workspace/copilot-contracts";

/** Keep only the selected thread's oldest-first message bodies and authors for its summary. */
export function summarySource(result: unknown, limit: number) {
  if (!result || typeof result !== "object" || !("subject" in result) || typeof result.subject !== "string" ||
      !("messages" in result) || !Array.isArray(result.messages) || !result.messages.length) {
    throw new WorkspaceError("invalid_input", "The selected conversation has no readable messages.");
  }
  const earlier = new Set<string>();
  const messages = result.messages.map((message: unknown) => {
    if (!message || typeof message !== "object" || !("text" in message) || typeof message.text !== "string" ||
        !("from" in message) || typeof message.from !== "string") {
      throw new WorkspaceError("invalid_input", "The selected conversation contains an unreadable message.");
    }
    const full = message.text.replaceAll("\r\n", "\n");
    // The native reply quotes an earlier body verbatim. Keep any quote whose original is absent or differs.
    const quote = /\n\nOn [^\n]+ wrote:\n(>[\s\S]*)$/.exec(full);
    let text = full;
    if (quote && quote.index > 0) {
      const lines = quote[1].split("\n");
      if (lines.every(line => line.startsWith(">")) && earlier.has(lines.map(line => line.replace(/^> ?/, "")).join("\n"))) {
        text = full.slice(0, quote.index);
      }
    }
    earlier.add(full);
    return { from: message.from, text };
  });
  const text = JSON.stringify({ subject: result.subject, messages });
  if (text.length > limit) {
    return { isError: true, terminal: true, text: "This conversation is too long to summarize in full. Open a shorter conversation to use this action." };
  }
  return { text, isError: false };
}

/** The two shortcuts act only on the open thread. Each tool still runs as the caller through ordinary Mail authorization. */
export function mailConversation(action: MailAction, context?: ResolvedContext) {
  const [source] = context?.contentRefs ?? [];
  const mailbox = source?.resource.id;
  const message = source?.input.message;
  if (context?.moduleId !== "mail" || context.providerId !== "mail.thread" || context.contentRefs.length !== 1 || context.resources.length !== 1 || source?.capability !== "mail.thread.get" ||
      source.resource.type !== "mail.mailbox" || source.input.mailbox !== mailbox || typeof message !== "string" || !message) {
    throw new WorkspaceError("forbidden", "Open a readable mail conversation before using this action.");
  }
  const draft = action === "draftReply";
  return {
    ...(!draft && { summarySource }),
    allows(entry: CatalogEntry) { return entry.id === "mail.thread.get" || draft && entry.id === "mail.draft.save"; },
    check(id: string, input: Record<string, unknown>) {
      const sameThread = id === "mail.thread.get" ? input.message === message
        : draft && id === "mail.draft.save" && input.reply === message && input.draft === undefined &&
          input.attachments === undefined && input.keep === undefined;
      if (!sameThread || input.mailbox !== mailbox) throw new WorkspaceError("forbidden", "This action works only on the selected mail conversation.");
      return input;
    },
  };
}
