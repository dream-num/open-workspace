import { CELL_ADDRESS, CELL_INPUT_TYPES, cellReference } from "@open-workspace/sites-contracts";
import { parse, type DefaultTreeAdapterMap } from "parse5";
import { WorkspaceError } from "@open-workspace/core/errors";

const tags = new Set("main header footer nav article section aside h1 h2 h3 h4 h5 h6 p li figure figcaption img table form details summary blockquote pre a button ul ol div span strong em td th tr caption label input textarea select video hr".split(" "));
const bindings = new Set(["data-workspace-list", "data-workspace-form", "data-workspace-download", "data-univer-cell-text", "data-univer-cell-model"]);

interface Part { start: number; end: number; tag: string; binding?: string; cellMode?: "read" | "readwrite" }

/** Offsets refer to the authored UTF-16 string, before the bridge, localization or bound rows are added. */
export function pageParts(html: string): Part[] {
  const root = parse(html, { sourceCodeLocationInfo: true });
  const stack: DefaultTreeAdapterMap["node"][] = [root];
  const parts: Part[] = [];
  while (stack.length) {
    const node = stack.pop()!;
    if ("tagName" in node) {
      const tag = node.tagName;
      if (["head", "script", "style", "template", "noscript"].includes(tag)) continue;
      // Imported workspace notices are removed from the frame after authored offsets are marked.
      if (tag === "div" && node.attrs.some(attr => attr.name === "data-open-workspace-ai-banner" && attr.value === "true")
        && node.attrs.some(attr => attr.name === "data-testid" && attr.value === "published-ai-disclosure-banner")) continue;
      const location = node.sourceCodeLocation;
      const binding = node.attrs.find(attr => attr.name === "data-univer-cell-model")
        ?? node.attrs.find(attr => attr.name === "data-univer-cell-text") ?? node.attrs.find(attr => bindings.has(attr.name));
      if (location?.startTag && node.namespaceURI === "http://www.w3.org/1999/xhtml" && (tags.has(tag) || binding)) {
        let cellMode: Part["cellMode"];
        if (binding?.name === "data-univer-cell-text") cellMode = "read";
        if (binding?.name === "data-univer-cell-model") {
          const type = node.attrs.find(attr => attr.name === "type")?.value.toLowerCase() || "text";
          const supported = tag === "textarea" || (tag === "select" && !node.attrs.some(attr => attr.name === "multiple"))
            || (tag === "input" && CELL_INPUT_TYPES.includes(type));
          if (supported) cellMode = node.attrs.some(attr => attr.name === "disabled" || attr.name === "readonly") ? "read" : "readwrite";
        }
        parts.push({ start: location.startOffset, end: location.endOffset, tag, ...(binding && { binding: binding.value }), ...(cellMode && { cellMode }) });
      }
      if (binding) continue;
    }
    if ("childNodes" in node) for (let i = node.childNodes.length - 1; i >= 0; i--) stack.push(node.childNodes[i]);
  }
  return parts.sort((a, b) => a.start - b.start);
}

/** Extract only structured cell declarations; the page's scripts and text never supply tool instructions. */
export function declaredCells(html: string) {
  const cells = [];
  if (!html.toLowerCase().includes("data-univer-cell-")) return [];
  for (const part of pageParts(html)) {
    if (!part.cellMode || !part.binding) continue;
    const [unit, tab, cell, ...extra] = part.binding.split(":");
    if (!unit || !tab || !CELL_ADDRESS.test(cell ?? "") || extra.length || part.binding.length > 1200) continue;
    try {
      const source = decodeURIComponent(unit);
      const sheet = decodeURIComponent(tab);
      if (cellReference(source, sheet, cell) === part.binding) cells.push({ source, sheet, cell, direction: part.cellMode });
    } catch { /* An invalid percent-encoded reference cannot identify a binding. */ }
  }
  return cells;
}

export function selectedPart(html: string, start: number) {
  const part = pageParts(html).find(part => part.start === start);
  if (!part) throw new WorkspaceError("invalid_input", "Select an authored element in this version of the page.");
  return part;
}

/** Mark only the private picking view. The stored and published HTML stay byte for byte as authored. */
export function markPageParts(html: string) {
  let previous = 0;
  const chunks: string[] = [];
  for (const { start, tag } of pageParts(html)) {
    const at = start + 1 + tag.length;
    chunks.push(html.slice(previous, at), ` data-ow-site-part="${start}"`);
    previous = at;
  }
  chunks.push(html.slice(previous));
  return chunks.join("");
}
