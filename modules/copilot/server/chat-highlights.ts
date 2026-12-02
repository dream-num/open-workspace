import { createHash } from "node:crypto";
import type { ExecutionContext } from "@open-workspace/core/context";
import { isWorkspaceError } from "@open-workspace/core/errors";
import { conversationRoute } from "@open-workspace/core/navigation";
import { highlightSources, type ChatHighlight, type HighlightPreferences, type HighlightFormat, type HighlightSource } from "@open-workspace/copilot-contracts";
import type { CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { StoredWork } from "./repository.ts";

export const chatNotification = "chat.notification.created";
export const highlightIntervals = [1, 5, 15, 60];
export function highlightPreferences(state?: StoredWork["chatHighlights"]): HighlightPreferences {
  return { sources: highlightSources.filter(source => state?.since[source] !== undefined), minutes: state?.minutes ?? 5, version: state?.version ?? 0 };
}
export const windowEnd = (at: number, minutes: number) => (Math.floor(at / (minutes * 60_000)) + 1) * minutes * 60_000;

interface Message {
  id: string; conversation: string; thread?: string; text: string; edited?: number; sentAt: number; removed?: unknown; unavailable?: boolean;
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
    return { conversation: source.conversation, message: message.id, thread: message.thread, root, display, text: message.text.trim(), revision: message.edited ?? message.sentAt };
  } catch (error) {
    if (!isWorkspaceError(error) || !["not_found", "forbidden", "not_enabled", "not_configured"].includes(error.code)) throw error;
  }
}
type CurrentHighlight = NonNullable<Awaited<ReturnType<typeof currentHighlight>>>;
export const highlightRevision = (sources: CurrentHighlight[]) => createHash("sha256").update(JSON.stringify(
  sources.map(({ message, text, revision, display }) => [message, text, revision, display]),
)).digest("hex");

const outputTexts = {
  en: { name: "Chat highlights", author: "Sender", message: "Message", source: "Original message" },
  zh: { name: "聊天重点", author: "发言人", message: "消息", source: "原消息" },
};
export function highlightDraft(format: HighlightFormat, sources: CurrentHighlight[], locale?: string) {
  const words = locale === "zh-CN" ? outputTexts.zh : outputTexts.en;
  const rows = sources.map(({ display, text }) => [display.author, text, "#" + display.route]);
  const name = words.name + " — " + rows[0][0];
  const notes = rows.map(([author, message, route]) => author + "\n" + message + "\n" + route).join("\n\n");
  if (format === "todo") return { title: sources[0].display.excerpt.replace(/\s+/g, " "), notes: notes.slice(0, 8192), source: { type: "chat.conversation", id: sources[0].conversation, anchor: { kind: "message", id: sources[0].message, ...(sources[0].thread && { thread: sources[0].thread }) } } };
  if (format === "doc") return { kind: format, name, text: notes };
  if (format === "sheet") {
    // Wrap imported text as literal cell content even when a chat message starts with the formula marker.
    return { kind: format, name, rows: [[words.author, words.message, words.source], ...rows.map(row => row.map(value => value.startsWith("=") ? "'" + value : value))] };
  }
  return { kind: format, name, slides: rows.map(([author, message, route]) => ({ title: author, body: message, notes: words.source + " " + route })) };
}

export const highlightId = (context: ExecutionContext, conversation: string, root: string, until: number) =>
  "chat-" + createHash("sha256").update(JSON.stringify([context.workspace, context.actor.id, conversation, root, until])).digest("hex");
