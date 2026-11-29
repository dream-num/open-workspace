import type { CatalogEntry } from "@open-workspace/core/capability";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { MailAction, ResolvedContext } from "@open-workspace/copilot-contracts";

/** Keep only the selected thread's oldest-first message bodies and authors for its summary. */
function threadSource(result: unknown) {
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
  return { subject: result.subject, messages };
}

export function selectedMailSummary() {
  let read: { thread: ReturnType<typeof threadSource>; limit: number } | undefined;
  return {
    capture(result: unknown, limit: number) {
      read = { thread: threadSource(result), limit };
      // Ordinary tool events are persisted in run history. Keep private bodies in this run's memory.
      return { text: "Read the selected mail conversation.", isError: false };
    },
    clear() { read = undefined; },
    parts(available: number) {
      if (!read) throw new WorkspaceError("forbidden", "The selected conversation was not read.");
      const { thread, limit } = read;
      read = undefined;
      const fail = () => new WorkspaceError("invalid_input", "This conversation is too long to summarize in full with the remaining model calls. Open a shorter conversation to use this action.");
      if (available < 1) throw fail();
      if (thread.messages.reduce((sum, row) => sum + row.text.length + row.from.length, thread.subject.length) <= limit) {
        const whole = JSON.stringify(thread);
        if (whole.length <= limit) return { parts: [whole], limit };
      }
      const parts: string[] = [];
      const prefix = JSON.stringify({ subject: thread.subject, messages: [] }).slice(0, -2);
      const space = limit - prefix.length - 2;
      let rows: string[] = [], used = 0;
      const finish = () => {
        if (parts.length >= available) throw fail();
        parts.push(prefix + rows.join(",") + "]}");
        rows = [];
        used = 0;
      };
      const append = (row: string) => {
        if (rows.length && used + 1 + row.length > space) finish();
        if (row.length > space) throw fail();
        used += (rows.length ? 1 : 0) + row.length;
        rows.push(row);
      };
      for (const [index, message] of thread.messages.entries()) {
        const encode = (text: string) => JSON.stringify({ message: index + 1, from: message.from, text });
        const row = encode(message.text);
        if (row.length <= space) {
          append(row);
          continue;
        }
        if (rows.length) finish();
        // Count the encoded characters of each scalar. Quotes, control characters and surrogate pairs must survive.
        const room = space - encode("").length;
        if (room < 1) throw fail();
        let slice = "", length = 0;
        for (const scalar of message.text) {
          const encoded = JSON.stringify(scalar).length - 2;
          if (encoded > room) throw fail();
          if (length + encoded > room) {
            append(encode(slice));
            finish();
            slice = "";
            length = 0;
          }
          slice += scalar;
          length += encoded;
        }
        append(encode(slice));
      }
      if (rows.length) finish();
      return { parts, limit };
    },
  };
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
    ...(!draft && { summary: selectedMailSummary() }),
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
