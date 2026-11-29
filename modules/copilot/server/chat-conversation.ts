import type { CatalogEntry } from "@open-workspace/core/capability";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { ResolvedContext } from "@open-workspace/copilot-contracts";

/** Both shortcuts only read the selected timeline. The browser owns the person's unsent draft. */
export function chatConversation(context?: ResolvedContext) {
  const [source] = context?.contentRefs ?? [];
  const conversation = source?.resource.id;
  const thread = source?.input.thread;
  if (context?.moduleId !== "chat" || context.providerId !== "chat.conversation" || context.contentRefs.length !== 1 ||
      context.resources.length !== 1 || source?.resource.type !== "chat.conversation" || source.capability !== "chat.message.list" ||
      !conversation || source.input.conversation !== conversation || (thread !== undefined && (typeof thread !== "string" || !thread))) {
    throw new WorkspaceError("forbidden", "Open a readable Chat conversation before using this action.");
  }
  return {
    allows(entry: CatalogEntry) { return entry.id === "chat.message.list"; },
    check(id: string, input: Record<string, unknown>) {
      if (id !== "chat.message.list" || input.conversation !== conversation || input.thread !== thread) {
        throw new WorkspaceError("forbidden", "Only the open Chat conversation or thread can be read for this action.");
      }
      return { ...input, forAssistant: true };
    },
  };
}
