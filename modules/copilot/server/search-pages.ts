import { incompleteEvidence } from "./search-evidence.ts";

/** An exact page lookup needs a publisher and a subject from the user, independent of the model's query. */
export function pageIntent(prompt: string) {
  const request = /^(?:please\s+)?(?:find|search for|look up|fetch) (?:the )?official ([a-z0-9.-]+) (?:web)?page (?:about|for|on) (.+?)(?: (?:in ([\w-]+) search results|(?:using|via) ([\w-]+)))?[.!]?\s+(?:return|give|reply with) only (?:its |the )?(?:exact )?url[.!]?$/iu.exec(prompt.trim())
    ?? /^(?:\u8bf7)?(?:\u67e5\u627e|\u641c\u7d22|\u627e\u5230)\s*([a-z0-9.-]+)\s*\u5b98\u65b9(?:\u5173\u4e8e)?(.+?)\u7684?\u9875\u9762[\uff0c\u3002, ]+\u53ea\u8fd4\u56de(?:\u51c6\u786e)?(?:URL|\u94fe\u63a5|\u7f51\u5740)[\u3002.]?$/iu.exec(prompt.trim());
  if (!request) return;
  const [, publisher, subject, provider, via] = request;
  const title = words(subject);
  if (!title) return;
  return { publisher: publisher.toLowerCase().replace(/^www\./, ""), title, provider: (provider ?? via)?.toLowerCase() };
}

function words(text: string) {
  return text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

type Page = { url: string; title: string; excerpts?: unknown };
type Row = Record<string, unknown>;

// Read record headers, not links embedded in snippets, query echoes or metadata.
function pages(data: unknown): Page[] {
  if (typeof data === "string") {
    if (/^\s*[[{]/.test(data)) {
      try { return pages(JSON.parse(data)); } catch { return []; }
    }
    return data.split(/\r?\n\r?\n---\r?\n\r?\n/).flatMap(block => {
      const match = /^Title: ([^\r\n]+)\r?\nURL: (\S+)(?:\r?\n|$)/.exec(block.trim());
      return match ? [{ title: match[1], url: match[2], excerpts: [block] }] : [];
    });
  }
  if (!data || typeof data !== "object") return [];
  const record = data as Row;
  if (incompleteEvidence(record)) return [];
  const web = record.web as Row | undefined;
  const results = Array.isArray(data) ? data : record.results ?? (web && !incompleteEvidence(web) && web.results);
  if (!Array.isArray(results)) return [];
  return results.filter((item): item is Page => typeof item?.title === "string" && typeof item.url === "string"
    && !incompleteEvidence(item));
}

/** A single dedicated result wins. Never construct, shorten or follow an untrusted URL. */
export function matchingPage(intent: NonNullable<ReturnType<typeof pageIntent>>, source: unknown) {
  const row = source as Row;
  if (!row?.outsideOrg || incompleteEvidence(row)) return;
  const hosts = new Set<string>();
  const matches = new Set<string>();
  const specific = new Set<string>();
  for (const page of pages(row.data)) {
    const url = URL.parse(page.url);
    if (!url || !page.url.startsWith("https://") || page.url.length > 2048 || url.protocol !== "https:" || url.username || url.password || url.port || /[\s\\<>]/.test(page.url)) continue;
    const host = url.hostname.replace(/^www\./, "");
    const [label, suffix, extra] = host.split(".");
    if (host !== intent.publisher && !(label === intent.publisher && suffix && !extra)) continue;
    const title = words(page.title);
    const publisher = words(intent.publisher);
    if (title !== intent.title && title !== publisher + " " + intent.title && title !== intent.title + " " + publisher) continue;
    if (Array.isArray(page.excerpts) && page.excerpts.some(text => {
      if (typeof text !== "string") return false;
      for (const [, heading] of text.matchAll(/^#\s+(.+)$/gm)) {
        if (words(heading) !== intent.title && words(heading) !== title) return true;
      }
      return false;
    })) continue;
    hosts.add(host);
    matches.add(page.url);
    if (words(url.pathname.split("/").filter(Boolean).at(-1) ?? "") === intent.title) specific.add(page.url);
  }
  const best = specific.size ? specific : matches;
  if (hosts.size === 1 && best.size === 1) return [...best][0];
}
