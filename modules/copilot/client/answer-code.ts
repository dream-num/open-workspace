/** Keep unescaped prices from consuming the next math delimiter. Never rewrite a code example. */
function prices(line: string) {
  return line.replace(/`+[^`]*`+|(?<![\\$])\$(?=\d)/g, (token, offset) => {
    if (token !== "$") return token;
    const end = line.indexOf("$", offset + 1);
    if (end < 0 || /\d/.test(line[end + 1]) || /\s/.test(line[end - 1])) return "\\$";
    return token;
  });
}

/** Some models use plain disclosure tags despite the prompt. Accept just this exact text-only pair. */
function disclosures(text: string) {
  return text.replace(/^[ \t]*(?:[-*] +)?<details>\s*<summary>([^<\n]{1,100})<\/summary>([^<]{1,1600})<\/details>[ \t]*$/gim,
    (match, label: string, body: string) => {
      if (!body.trim() || !label.trim()) return match;
      const item = { label: label.trim(), text: body.trim() };
      return ["", "```workspace-view", JSON.stringify({ kind: "details", title: item.label, items: [item] }), "```", ""].join("\n");
    });
}

export function answerMarkdown(source: string, cited = false) {
  // An isolated notebook citation such as [1] is also a valid JSON array.
  const text = fenceJson(source, cited);
  if (!text.includes("$") && !text.includes("<details>")) return text;
  const lines = text.split("\n");
  let fence = "";
  let start = 0;
  const parts: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(lines[i])?.[1];
    if (!fence && marker) {
      if (start < i) parts.push(disclosures(lines.slice(start, i).join("\n")));
      fence = marker;
      start = i;
    } else if (fence && marker?.startsWith(fence) && lines[i].trim() === marker) {
      parts.push(lines.slice(start, i + 1).join("\n"));
      fence = "";
      start = i + 1;
    } else if (!fence && !/^ {4}/.test(lines[i])) {
      lines[i] = prices(lines[i]);
    }
  }
  if (start < lines.length) {
    const tail = lines.slice(start).join("\n");
    parts.push(fence ? tail : disclosures(tail));
  }
  return parts.join("\n");
}

/** Only a whole JSON object or array can turn prose into a code block. */
export function isJsonContainer(source: string): boolean {
  const text = source.trim();
  if (!(text.startsWith("{") && text.endsWith("}")) && !(text.startsWith("[") && text.endsWith("]"))) return false;
  try { JSON.parse(text); return true; }
  catch { return false; }
}

/** Recognize data before Markdown can turn its strings into links, emphasis or inline code. */
export function fenceJson(markdown: string, cited = false): string {
  const start = /^ {0,3}(?:\{|\[)/;
  if (!markdown.includes("{") && !markdown.includes("[")) return markdown;
  const lines = markdown.split("\n");
  let fence = "";
  let depth = 0;
  let first = 0;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) {
      if (marker?.startsWith(fence) && line.trim() === marker) fence = "";
      continue;
    }
    if (marker) { fence = marker; depth = 0; continue; }
    if (!depth) {
      if (!start.test(line) || (cited && /^\s*\[\d+\]\s*$/.test(line))) continue;
      first = index;
    }
    // Count structure outside quoted strings, then validate each complete candidate only once.
    for (const token of line.match(/"(?:\\.|[^"\\])*"|[{}[\]]/g) ?? []) {
      if (token === "{" || token === "[") depth++;
      if (token === "}" || token === "]") depth--;
    }
    if (depth > 0) continue;
    depth = 0;
    if (!isJsonContainer(lines.slice(first, index + 1).join("\n"))) continue;
    lines[first] = "```json\n" + lines[first];
    lines[index] += "\n```";
  }
  return lines.join("\n");
}

/** Change whitespace only. Parsing and serializing could round identifiers or discard duplicate keys. */
export function indentJson(source: string): string {
  if (source.length > 32_000 || !isJsonContainer(source)) return source;
  const tokens = source.match(/"(?:\\.|[^"\\])*"|[{}[\],:]|[^\s{}[\],:"]+/g) ?? [];
  let output = "";
  let depth = 0;
  const indent = () => "\n" + "  ".repeat(depth);
  for (const [index, token] of tokens.entries()) {
    if (token === "{" || token === "[") {
      output += token;
      if (++depth > 32) return source;
      if (tokens[index + 1] !== "}" && tokens[index + 1] !== "]") output += indent();
    } else if (token === "}" || token === "]") {
      depth--;
      if (tokens[index - 1] !== "{" && tokens[index - 1] !== "[") output += indent();
      output += token;
    } else if (token === ",") output += "," + indent();
    else if (token === ":") output += ": ";
    else output += token;
  }
  return output;
}
