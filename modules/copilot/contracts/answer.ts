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
  if (start === "```workspace-view") {
    const view = visual(body);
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

/** Keep ordinary code intact when copying, but omit it when speaking. Neither needs the local control tags. */
export function answerText(markdown: string, omitCode = false): string {
  return markdown.replace(/^[ \t]*(```|~~~)[^\n]*\n[\s\S]*?(?:^[ \t]*\1[ \t]*(?=\r?$)|(?![\s\S]))/gm, source => {
    const block = answerBlock(source);
    if (block?.kind === "visual") return visualText(block.view);
    if (block?.kind === "page") return omitCode ? "" : block.html;
    if (block?.kind === "draft") return block.text;
    if (block?.kind === "choices") return block.options.join("\n");
    return omitCode ? "" : source;
  });
}
