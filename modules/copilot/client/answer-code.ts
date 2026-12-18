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

/** A model may refer to images by position instead of writing Markdown links. Only
 * pair a complete sequence of explicit image headings with an image-only turn. */
export function illustrateSections(text: string, count: number) {
  if (count < 2 || count > 4 || /!\[|#attachment-|^[ \t]*(?:~~~|```)/m.test(text)) return text;
  const lines = text.split("\n");
  const numerals = "\u4e00\u4e8c\u4e09\u56db";
  let next = 1;
  for (const [index, line] of lines.entries()) {
    const heading = /^(?:#{1,6} +(?:\*\*)?|\*\*)(.+)$/.exec(line)?.[1];
    if (!heading) continue;
    const marker = /^(?:\u7b2c([1-4\u4e00\u4e8c\u4e09\u56db])[\u5f20\u5f35](?:\u622a?\u56fe|\u622a?\u5716|\u7167\u7247)|(?:image|screenshot|photo) +([1-4]))(?=[\s:*\uff1a.-]|$)/i.exec(heading);
    if (!marker) continue;
    const ordinal = marker[1] ?? marker[2];
    if ((Number(ordinal) || numerals.indexOf(ordinal) + 1) !== next) return text;
    lines[index] += "\n\n![](#attachment-" + next++ + ")\n";
  }
  return next === count + 1 ? lines.join("\n") : text;
}

/** Recover only a single, closed block with evidence of its intended use.
 * Leave source requests and ordinary code examples alone. */
export function recoverControl(text: string, prompt: string) {
  if (!prompt || !text.includes("```") || /\b(?:code|source|raw|json|html|css|javascript|markdown)\b|\u4ee3\u7801|\u6e90\u7801|\u539f\u6587|\u7eaf\u6587\u672c/i.test(prompt)) return text;
  const parts = text.split("```");
  if (parts.length !== 3 || !/(?:^|\n)$/.test(parts[0]) || !/^(?:\r?\n|$)/.test(parts[2])) return text;

  // An unlabeled greeting is a draft only when the person asked to write back.
  const block = parts[1];
  if (/^\r?\n/.test(block)) {
    const reply = /\b(?:reply|respond|draft)\b|\u56de(?:\u590d|\u4fe1|\u4ed6|\u5979|\u5ba2\u6237)|\u8349\u7a3f/i.test(prompt);
    const greeting = /^(?:dear |hi\b|hello\b|thanks\b|thank you\b|\u60a8\u597d|\u4f60\u597d|\u611f\u8c22|\u8c22\u8c22|\u5c0a\u656c)/i.test(block.trimStart());
    if (!reply || !greeting || /[{}<>\x60]|^ {4}/m.test(block) || !/[.!?\u3002\uff01\uff1f]\s*$/.test(block)) return text;
    return parts[0] + "```workspace-draft" + block + "```" + parts[2];
  }

  if (!/\bpreview\b|\u9884\u89c8|\u9810\u89bd/i.test(parts[0] + "\n" + parts[2])) return text;
  if (!/^html\r?\n/.test(block) || !/<style\b/i.test(block) || !/<main\b/i.test(block) ||
    !/<details\b/i.test(block) || !/<summary\b/i.test(block) || !/<\/(?:main|html)>\s*\n$/i.test(block)) return text;
  return parts[0] + "```workspace-" + block + "```" + parts[2];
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
