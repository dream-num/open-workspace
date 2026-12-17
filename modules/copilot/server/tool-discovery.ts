import type { AgentTool } from "./agent.ts";
import { words } from "./skills.ts";

/** Keep the same small tool budget as a conversation about a named flow, including the lookup itself. */
export const CONVERSATION_TOOLS = 12;
export const FIND_TOOLS = "find_workspace_tools";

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

/** Only search the tools already admitted to this run. Equal matches keep the catalog's priority order. */
export function matchingTools(tools: readonly AgentTool[], query: string, descriptions = true) {
  const name = query.trim().toLowerCase().replace(/[.\s]+/g, "_");
  if (!name) return [];
  // A capability ID is unambiguous. Never suggest a similarly worded action for an unavailable ID.
  if (/^[a-z][\w-]*[._][\w.-]+$/i.test(query.trim())) {
    const exact = tools.find(tool => tool.name.toLowerCase() === name);
    return exact ? [exact.name] : [];
  }
  // A recognized search needs only its own schemas. Generic words such as "file" match many unrelated tools.
  if (descriptions) {
    const searches = requestedSearches(query);
    if (searches.size) return tools.filter(tool => searches.has(tool.capability)).map(tool => tool.name);
  }
  const terms = words(query.replace(/[._]/g, " "));
  const acronyms = query.match(/\b[A-Z]{2,3}\b/g)?.map(word => word.toLowerCase());
  const score = (tool: AgentTool) => {
    const id = tool.name.toLowerCase();
    if (id === name) return Infinity;
    if (name.length >= 3 && id.includes(name)) return 1 + terms.size * 2;
    const parts = words(id.replaceAll("_", " "));
    const description = descriptions ? words(tool.description) : undefined;
    let matches = acronyms?.some(word => id.split("_").includes(word)) ? 3 : 0;
    for (const term of terms) {
      if (parts.has(term)) matches += 2;
      else if (description?.has(term)) matches++;
    }
    return matches;
  };
  return tools.map(tool => ({ tool, score: score(tool) }))
    .filter(item => item.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, CONVERSATION_TOOLS - 1)
    .map(item => item.tool.name);
}
