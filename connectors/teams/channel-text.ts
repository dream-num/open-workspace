import { textOfHtml } from "@open-workspace/core/html-text";
import { guid } from "./channel-graph.ts";
import { record } from "./json.ts";

// A provider mention becomes a span of plain text whose name the current channel roster must resolve.
const anchor = "\uFFF9", end = "\uFFFB";
export function channelText(body: Record<string, unknown>, mentions: unknown, tenant: string) {
  if (typeof body.content !== "string") return;
  if (body.contentType === "text") return body.content.replaceAll(anchor, "");
  if (body.contentType !== "html") return;
  const plain = textOfHtml(body.content);
  if (!/<at\b/i.test(body.content)) return plain.replaceAll(anchor, "");
  const users = new Map<number, string>(), seen = new Set<number>();
  if (Array.isArray(mentions) && !plain.includes(anchor)) for (const mention of mentions) {
    if (!record(mention) || typeof mention.id !== "number" || !Number.isSafeInteger(mention.id)) continue;
    if (seen.has(mention.id)) { users.delete(mention.id); continue; }
    seen.add(mention.id);
    const identity = record(mention.mentioned) && mention.mentioned.user;
    if (record(identity) && guid(identity.id) && (!identity.userIdentityType || identity.userIdentityType === "aadUser") &&
        (!identity.tenantId || guid(identity.tenantId) && identity.tenantId.toLowerCase() === tenant)) users.set(mention.id, identity.id.toLowerCase());
  }
  const rendered = textOfHtml(body.content.replace(/<at\b([^>]*)>[\s\S]*?<\/at\s*>/gi, (_text, attributes: string) => {
    const id = /(?:^|\s)id\s*=\s*["'](\d+)["']/i.exec(attributes)?.[1];
    const user = id === undefined ? undefined : users.get(Number(id));
    return user ? anchor + user + end : "@…";
  }));
  // Literal anchors (including HTML character references) cannot impersonate a provider mention.
  return plain.includes(anchor) ? rendered.replaceAll(anchor, "") : rendered;
}

export function personReferences(text: string) {
  return [...text.matchAll(/\uFFF9([\da-f-]{36})\uFFFB/g)].map(match => ({ user: match[1]!, start: match.index, end: match.index + match[0].length }));
}
