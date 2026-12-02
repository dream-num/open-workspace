import { createHash } from "node:crypto";
import type { ExecutionContext } from "@open-workspace/core/context";
import { isWorkspaceError } from "@open-workspace/core/errors";
import { conversationRoute } from "@open-workspace/core/navigation";
import { highlightSources, type ChatHighlight, type HighlightPreferences, type HighlightSource } from "@open-workspace/copilot-contracts";
import type { CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { StoredWork } from "./repository.ts";

export const chatNotification = "chat.notification.created";
export const highlightIntervals = [1, 5, 15, 60];
export function highlightPreferences(state?: StoredWork["chatHighlights"]): HighlightPreferences {
  return { sources: highlightSources.filter(source => state?.since[source] !== undefined), minutes: state?.minutes ?? 5, version: state?.version ?? 0 };
}
export const windowEnd = (at: number, minutes: number) => (Math.floor(at / (minutes * 60_000)) + 1) * minutes * 60_000;

interface Message {
  id: string; conversation: string; thread?: string; text: string; removed?: unknown; unavailable?: boolean;
  sender: { kind: string; id: string; name: string }; assistantRelation?: { kind: HighlightSource; answered: boolean };
}
export async function currentHighlight(registry: Pick<CapabilityRegistry, "check" | "execute">, context: ExecutionContext, notification: string, state?: StoredWork["chatHighlights"]) {
  if (!state || !Object.keys(state.since).length) return;
  try {
    if ((await registry.check("chat.notification.get", { notification }, context)).refusal) return;
    const source = await registry.execute("chat.notification.get", { notification }, context) as { conversation: string; message: string; at: number };
    const query = { conversation: source.conversation, message: source.message, forAssistant: true };
    if ((await registry.check("chat.message.get", query, context)).refusal) return;
    const message = await registry.execute("chat.message.get", query, context) as Message;
    const relation = message.assistantRelation;
    if (!relation || relation.answered || message.removed || message.unavailable || !message.text.trim()) return;
    const since = state.since[relation.kind];
    if (since === undefined || source.at < since) return;
    const root = message.thread ?? (relation.kind === "direct" ? "" : message.id);
    const route = conversationRoute(source.conversation) + (message.thread ? "/t/" + encodeURIComponent(message.thread) : "") + "/m/" + encodeURIComponent(message.id);
    const display: ChatHighlight = { author: message.sender.name, excerpt: Array.from(message.text.trim()).slice(0, 240).join(""), route, reason: relation.kind };
    return { conversation: source.conversation, root, display };
  } catch (error) {
    if (!isWorkspaceError(error) || !["not_found", "forbidden", "not_enabled", "not_configured"].includes(error.code)) throw error;
  }
}
export const highlightId = (context: ExecutionContext, conversation: string, root: string, until: number) =>
  "chat-" + createHash("sha256").update(JSON.stringify([context.workspace, context.actor.id, conversation, root, until])).digest("hex");
