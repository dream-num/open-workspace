import { WorkspaceError } from "@open-workspace/core/errors";

interface ConversationText { subject: string; messages: { from: string; text: string }[] }

export function selectedConversationSummary(project: (result: unknown) => ConversationText) {
  let read: { thread: ConversationText; limit: number } | undefined;
  return {
    capture(result: unknown, limit: number) {
      read = { thread: project(result), limit };
      // Ordinary tool events are persisted in run history. Keep private bodies in this run's memory.
      return { text: "Read the selected conversation.", isError: false };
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
