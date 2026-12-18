import { visual, visualText } from "./visual.ts";

/** Optional, text-only Markdown extensions. The client owns the controls and all their actions. */
export const draftFence = "workspace-draft";
export const choicesFence = "workspace-choices";
export const maxReplyLength = 80;

export function answerBlock(source: string) {
  // Markdown also makes a code node for an unfinished fence. Only upgrade an explicitly closed block.
  const lines = source.split(/\r?\n/);
  if (lines.length < 3 || lines.at(-1)?.trim() !== "```") return;
  const start = lines[0].trimEnd();
  const body = lines.slice(1, -1).join("\n");
  if (!body.trim() || /^ *```/m.test(body)) return;
  const form = start === "```workspace-form";
  if (start === "```workspace-view" || form) {
    const view = visual(body, form ? "form" : undefined);
    return view && { kind: "visual" as const, view };
  }
  if (start === "```workspace-html" && body.length <= 48_000) return { kind: "page" as const, html: body };
  if (start === "```" + draftFence) {
    // Some models bold a standalone subject even when asked for plain text.
    const text = body.replace(/^\*\*([^*\n]+)\*\*(?=\n\n)/, "$1");
    return { kind: "draft", text } as const;
  }
  if (start !== "```" + choicesFence) return;
  const options = body.split("\n").map(line => line.trim()).filter(Boolean);
  if (options.length < 2 || options.length > 3 || new Set(options).size !== options.length) return;
  if (options.some(option => option.length > maxReplyLength)) return;
  return { kind: "choices", options } as const;
}

/** Some compatible providers put a reasoning preface in the text channel.
 * An orphan closing marker must be on a line of its own. Preserve code examples. */
export function answerBody(source: string): string {
  if (!source.includes("<think>") && !source.includes("</think>")) return source;
  const start = source.trimStart();
  if (start.startsWith("<think>")) {
    const end = start.indexOf("</think>");
    return end < 0 ? "" : start.slice(end + "</think>".length).trimStart();
  }
  const marker = /^[ \t]*<\/think>[ \t]*\r?$/m.exec(source);
  if (!marker || /^[ \t]*(?:```|~~~)/m.test(source.slice(0, marker.index))) return source;
  return source.slice(marker.index + marker[0].length).trimStart();
}

/** Keep ordinary code intact when copying, but omit it when speaking. Neither needs the local control tags. */
export function answerText(markdown: string, omitCode = false): string {
  return answerBody(markdown).replace(/^[ \t]*(```|~~~)[^\n]*\n[\s\S]*?(?:^[ \t]*\1[ \t]*(?=\r?$)|(?![\s\S]))/gm, source => {
    const block = answerBlock(source);
    if (block?.kind === "visual") return visualText(block.view);
    if (block?.kind === "page") return omitCode ? "" : block.html;
    if (block?.kind === "draft") return block.text;
    if (block?.kind === "choices") return block.options.join("\n");
    return omitCode ? "" : source;
  });
}
