import { rankTools } from "@open-workspace/server-core/agent-access";
import type { AgentTool } from "./agent.ts";

export { CONVERSATION_TOOLS, FIND_TOOLS } from "@open-workspace/server-core/agent-access";

/** Lock an explicit filename literal without narrowing a filtered or ambiguous search. */
export function filenameQuery(prompt: string) {
  const match = /(?:\bfile\s*name\s+contains?\s+["\u201c]([^"\u201d]+)["\u201d]|\u6587\u4ef6\u540d\u5305\u542b["\u201c]?([^\s\u3002\uff0c"\u201d]{1,100}?)["\u201d]?\u7684\u6587\u4ef6)(?:[.!?\u3002]|[\uff0c,]\s*(?:\u544a\u8bc9\u6211|\u5217\u51fa)(?:\u5b8c\u6574\u7684?)?\u6587\u4ef6\u540d[\u3002\uff01]?)?$/iu.exec(prompt.trim());
  if (!match || /\b(?:before|after|type|folder|shared|owner|modified)\b|\u6587\u4ef6\u5939|\u4fee\u6539|\u521b\u5efa|\u6240\u6709\u8005|\u7c7b\u578b|\u5171\u4eab/iu.test(prompt)) return;
  return match[1] ?? match[2];
}

/** An explicit audit source in an unattended run must not fall back to unrelated files. */
export function requiresAdminAudit(prompt: string) {
  if (/\b(?:files?|documents?|drive|attachments?|csv|pdf|spreadsheets?)\b|\u6587\u4ef6|\u9644\u4ef6|\u8868\u683c/iu.test(prompt)) return false;
  return /\b(?:admin_audit_list|audit (?:logs?|trails?))\b|\u5ba1\u8ba1\u65e5\u5fd7|\u5be9\u8a08\u65e5\u8a8c/iu.test(prompt);
}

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
