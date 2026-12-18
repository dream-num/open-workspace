/** Parse a small Mermaid grammar. Labels are always text. Graph IDs never index an object by user input. */
export function diagramData(source: string) {
  if (source.length > 5000) return;
  const lines = source.replaceAll("\r", "").split(/[;\n]/).filter(line => line.trim() && !line.trim().startsWith("%%"));
  const header = lines.shift()?.trim();
  const tree = header === "mindmap";
  const direction = /^(?:flowchart|graph)\s+(LR|RL|TD|TB|BT)$/.exec(header ?? "")?.[1];
  if ((!tree && !direction) || (tree && lines.length < 2) || lines.length > 36) return;
  const nodes = new Map<string, { id: string; label: string; decision: boolean }>();
  const edges: { from: string; to: string; label: string }[] = [];
  const add = (id: string, name?: string, decision = false) => {
    const key = "node-" + id;
    if (name || !nodes.has(key)) nodes.set(key, { id: key, label: (name || id).replace(/^"(.*)"$/, "$1"), decision });
    return key;
  };
  const stack: { depth: number; id: string }[] = [];
  for (const line of lines) {
    if (tree) {
      const depth = line.length - line.trimStart().length;
      const label = line.trim().replace(/^(?:root)?(?:\(\((.+)\)\)|\[(.+)\]|\((.+)\))$/, "$1$2$3");
      const id = add(String(nodes.size), label);
      while (stack.length && stack.at(-1)!.depth >= depth) stack.pop();
      if (stack.length) edges.push({ from: stack.at(-1)!.id, to: id, label: "" });
      else if (nodes.size > 1) return;
      stack.push({ depth, id });
      continue;
    }
    // The interface owns all colors. Discard standalone style declarations without applying any CSS.
    if (/^\s*style\s+[\w-]+\s+/.test(line)) continue;
    let rest = line.trim();
    let from = "";
    let label = "";
    while (rest) {
      const node = /^([\w-]+?)(?:\[([^\]]+)\]|\{([^}]+)\}|\(([^)]+)\))?(?=\s*(?:--[>\s]|$))/.exec(rest);
      if (!node) return;
      const to = add(node[1], node[2] ?? node[3] ?? node[4], Boolean(node[3]));
      if (from) edges.push({ from, to, label });
      from = to;
      rest = rest.slice(node[0].length).trim();
      if (!rest) break;
      const arrow = /^(?:-->\s*(?:\|([^|]{1,24})\|\s*)?|--\s+([^|]{1,24}?)\s+-->\s*)/.exec(rest);
      if (!arrow) return;
      rest = rest.slice(arrow[0].length).trim();
      if (!rest) return;
      label = arrow[1] ?? arrow[2] ?? "";
    }
  }
  if (nodes.size > 24 || !edges.length || edges.length > 36 || [...nodes.values()].some(n => n.label.length > 64)) return;
  return { nodes: [...nodes.values()], edges, direction: direction === "TD" ? "TB" : direction ?? "LR", tree };
}
