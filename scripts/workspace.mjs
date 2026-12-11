// The workspace's packages, as pnpm-workspace.yaml lists them: a path, or a pattern with `*` for one directory. A
// directory without a package.json is not a package yet: a part that has only its plan is skipped, as pnpm skips it.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, posix } from "node:path";

/** pnpm stores its own dependencies before the project in a separate YAML document. */
export function projectLockfileDocument(text) {
  return text.replace(/\r\n/g, "\n").split(/^---[ \t]*\n/m).at(-1);
}

export function workspacePatterns(root) {
  const yaml = readFileSync(join(root, "pnpm-workspace.yaml"), "utf8");
  const patterns = [];
  // The list under `packages:`, up to the next key of the file.
  for (const line of (yaml.split(/^packages:\s*$/m)[1] ?? "").split("\n")) {
    if (/^\S/.test(line)) break;
    const pattern = /^\s+-\s+["']?([^"'\s]+)/.exec(line)?.[1];
    if (pattern && !patterns.includes(pattern)) patterns.push(pattern);
  }
  return patterns;
}

function expand(root, pattern) {
  let dirs = [""];
  for (const part of pattern.split("/")) {
    dirs = dirs.flatMap((dir) => {
      if (part !== "*") return [dir ? `${dir}/${part}` : part];
      const at = join(root, dir);
      if (!existsSync(at)) return [];
      return readdirSync(at).filter((name) => !name.startsWith(".") && name !== "node_modules" && statSync(join(at, name)).isDirectory())
        .sort().map((name) => dir ? `${dir}/${name}` : name);
    });
  }
  return dirs.filter((dir) => existsSync(join(root, dir, "package.json")));
}

/** The directories of the workspace's packages, each once, in the order the patterns give. */
export function workspacePackages(root) {
  const found = [];
  for (const pattern of workspacePatterns(root)) for (const dir of expand(root, pattern)) if (!found.includes(dir)) found.push(dir);
  return found;
}

export const readManifest = (root, dir) => JSON.parse(readFileSync(join(root, dir, "package.json"), "utf8"));

/** Use the first matching export condition in declaration order, as an ESM import does. */
function exportTarget(value, conditions) {
  if (typeof value === "string" || value === null) return value;
  if (Array.isArray(value)) {
    for (const alternative of value) {
      const found = exportTarget(alternative, conditions);
      if (found !== undefined) return found;
    }
  } else if (value && typeof value === "object") {
    for (const [condition, branch] of Object.entries(value)) {
      if (condition !== "default" && !conditions.includes(condition)) continue;
      const found = exportTarget(branch, conditions);
      if (found !== undefined) return found;
    }
  }
}

/** Resolve an ESM contribution's exported implementation for its consuming side. */
export function contributionSource(dir, manifest, item, side, mode = buildMode()) {
  const subpath = item.from ?? ".";
  const exports = manifest.exports;
  const mapped = exports && typeof exports === "object" && Object.keys(exports).some(key => key.startsWith("."));
  const value = mapped ? exports[subpath] : subpath === "." ? exports : undefined;
  const conditions = side === "server" ? ["node", "node-addons", "import", "module-sync"] : ["browser", "module", "import", mode];
  const target = exportTarget(value, conditions);
  if (typeof target !== "string" || !target.startsWith("./")) return undefined;
  let parts;
  try { parts = target.slice(2).split("/").map(decodeURIComponent); } catch { return undefined; }
  if (parts.some(part => !part || part === "." || part === ".." || part.toLowerCase() === "node_modules" || /[\\/]/.test(part))) return undefined;
  return posix.join(dir, target);
}

export const buildMode = () => process.env.NODE_ENV ?? "production";
