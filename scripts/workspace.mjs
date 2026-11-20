// The workspace's packages, as pnpm-workspace.yaml lists them: a path, or a pattern with `*` for one directory. A
// directory without a package.json is not a package yet: a part that has only its plan is skipped, as pnpm skips it.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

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
