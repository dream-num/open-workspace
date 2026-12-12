export interface Json1Leaf {
  path: (string | number)[];
  op: Record<string, unknown>;
}

/** Flattens a JSON1 operation tree into leaf path+component entries; returns false if malformed so callers fail closed. */
export function collectJson1Leaves(node: unknown, prefix: (string | number)[], out: Json1Leaf[]): boolean {
  if (!Array.isArray(node) || node.length === 0) return false;
  const currentPath = [...prefix];
  let i = 0;
  while (i < node.length && (typeof node[i] === "string" || typeof node[i] === "number")) {
    currentPath.push(node[i] as string | number);
    i += 1;
  }
  if (i >= node.length) return false;
  for (; i < node.length; i += 1) {
    const item = node[i];
    if (Array.isArray(item)) {
      if (!collectJson1Leaves(item, currentPath, out)) return false;
    } else if (item !== null && typeof item === "object") {
      out.push({ path: currentPath, op: item as Record<string, unknown> });
    } else {
      return false;
    }
  }
  return true;
}
