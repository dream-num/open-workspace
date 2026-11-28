import type { CatalogEntry } from "@open-workspace/core/capability";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { MailAction, ResolvedContext } from "@open-workspace/copilot-contracts";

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
