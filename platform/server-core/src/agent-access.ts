export { createResultStore, RESULT_LIMIT, textOf } from "./agent-results.ts";
export { READ_CONTEXT, contextRecords, readPage, type ContextPage, type ContextSources } from "./context-pages.ts";

/** Keep the same small tool budget as a conversation about a named flow, including the lookup itself. */
export const CONVERSATION_TOOLS = 12;
export const FIND_TOOLS = "find_workspace_tools";

/** Words that say nothing of what a skill is for, left out when a prompt is matched against its line. */
const COMMON = new Set([
  "when", "asked", "what", "with", "that", "this", "from", "about", "into", "your", "their", "have", "will", "would", "should", "there", "which", "them",
  "they", "then", "than", "been", "were", "each", "other", "some", "more", "most", "such", "only", "also", "just", "like", "make", "made", "please",
]);
/** Common CJK stop-bigrams (encoded with \u escapes per RU.1) ignored when matching prompts against skills. */
const COMMON_CJK = new Set([
  "\u5e2e\u6211", "\u4e00\u4e0b", "\u8fd9\u4e2a", "\u4ec0\u4e48", "\u9700\u8981", "\u53ef\u4ee5",
  "\u8bf7\u5e2e", "\u7ed9\u6211", "\u6211\u4eec", "\u5173\u4e8e", "\u6216\u8005", "\u4ee5\u53ca",
  "\u4e00\u4e2a", "\u8fd9\u91cc", "\u90a3\u4e2a", "\u600e\u4e48", "\u5982\u4f55", "\u8fdb\u884c",
  "\u5904\u7406", "\u5f53\u88ab", "\u8981\u6c42", "\u5f53\u9700",
]);
const CJK_RUN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]{2,}/gu;
const CJK_CHAR = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu;

/**
 * Extracts matching tokens from both Latin/non-CJK scripts (4+ letter words stemmed to 5 letters, excluding COMMON)
 * and CJK scripts (sliding 2-character bigrams over Han, Hiragana, Katakana, and Hangul runs, excluding COMMON_CJK).
 */
export function words(text: string): Set<string> {
  const tokens = new Set<string>();
  const lower = text.toLowerCase();
  for (const word of lower.replace(CJK_CHAR, " ").match(/\p{L}{4,}/gu) ?? []) {
    if (!COMMON.has(word)) tokens.add(word.slice(0, 5));
  }
  for (const run of lower.match(CJK_RUN) ?? []) {
    const chars = [...run];
    for (let i = 0; i < chars.length - 1; i += 1) {
      const bigram = chars[i] + chars[i + 1];
      if (!COMMON_CJK.has(bigram)) tokens.add(bigram);
    }
  }
  return tokens;
}

interface SearchTool { name: string; description: string }

/** Only search the tools already admitted to this run. Equal matches keep the catalog's priority order. */
export function rankTools(tools: readonly SearchTool[], query: string, descriptions = true) {
  const name = query.trim().toLowerCase().replace(/[.\s]+/g, "_");
  if (!name) return [];
  // A capability ID is unambiguous. Never suggest a similarly worded action for an unavailable ID.
  if (/^[a-z][\w-]*[._][\w.-]+$/i.test(query.trim())) {
    const exact = tools.find(tool => tool.name.toLowerCase() === name);
    return exact ? [exact.name] : [];
  }
  const terms = words(query.replace(/[._]/g, " "));
  const acronyms = query.match(/\b[A-Z]{2,3}\b/g)?.map(word => word.toLowerCase());
  const score = (tool: SearchTool) => {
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
    .map(item => item.tool.name);
}
