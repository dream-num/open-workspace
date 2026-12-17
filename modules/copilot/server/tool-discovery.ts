import { rankTools } from "@open-workspace/server-core/agent-access";
import type { AgentTool } from "./agent.ts";

export { CONVERSATION_TOOLS, FIND_TOOLS } from "@open-workspace/server-core/agent-access";

/** Use the same bilingual search intents for catalog priority and model lookups. */
export function requestedSearches(query: string) {
  const searches = new Set<string>();
  const searching = /\b(?:find|search|locate|look\s+(?:up|for))\b|[\u627e\u67e5\u641c]|[\u68c0\u6aa2]\u7d22/iu.test(query);
  const searchFiles = searching && /\b(?:drive|files?|documents?)\b|\u6587[\u4ef6\u6863\u6a94]|\u6a94\u6848/iu.test(query);
  const searchChat = searching && /\b(?:chats?|messages?|threads?|conversations?)\b|\u804a\u5929|[\u5bf9\u5c0d][\u8bdd\u8a71]|\u6d88\u606f|\u8a0a\u606f/iu.test(query);
  if (searchFiles) searches.add("drive.file.search");
  if (searchChat) searches.add("chat.message.search");
  if (searching && /\b(?:mail|emails?)\b|[\u90ae\u90f5]\u4ef6/iu.test(query)) searches.add("mail.message.search");
  if (searching && /\bknowledge\b|\u77e5[\u8bc6\u8b58]/iu.test(query)) searches.add("knowledge.search");
  return searches;
}

export function matchingTools(tools: readonly AgentTool[], query: string, descriptions = true) {
  // A recognized search needs only its own schemas. Generic words such as "file" match many unrelated tools.
  if (descriptions) {
    const searches = requestedSearches(query);
    if (searches.size) return tools.filter(tool => searches.has(tool.capability)).map(tool => tool.name);
  }
  if (descriptions && query === "*") return tools.map(tool => tool.name);
  return rankTools(tools, query, descriptions);
}
