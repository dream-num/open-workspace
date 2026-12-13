// AC11 guardrail (U8, decision 0107): verifies that no runtime file under modules/, platform/client-core/src/,
// apps/web/src/main.tsx, or apps/web/src/embed.tsx branches on an interface pack id or imports @open-workspace/interface-*.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));

function discoverPackIds() {
  const dir = join(root, "interfaces");
  if (!existsSync(dir)) return [];
  const ids = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const pkg = join(dir, entry.name, "package.json");
    if (!existsSync(pkg)) continue;
    const meta = JSON.parse(readFileSync(pkg, "utf8")).openWorkspace?.interface;
    if (meta?.id) ids.push(meta.id);
  }
  return ids;
}

function walkRuntime(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist") continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walkRuntime(full, out);
    else if (/\.(ts|tsx)$/.test(entry.name) && !/\.(test|spec)\.(ts|tsx)$/.test(entry.name)) out.push(full);
  }
  return out;
}

const packIds = discoverPackIds();
const packUnion = packIds.length ? packIds.join("|") : "google|slack";
const directPackImport = /@open-workspace\/interface-[a-z0-9-]+/;
const packBranchPattern = new RegExp(`currentPack\\(\\)(?:\\?\\.)?id\\s*[!=]==?\\s*["'](?:${packUnion})["']|pack\\.id\\s*[!=]==?\\s*["'](?:${packUnion})["']`);

const targets = [
  ...walkRuntime(join(root, "modules")),
  ...walkRuntime(join(root, "platform/client-core/src")),
  join(root, "apps/web/src/main.tsx"),
  join(root, "apps/web/src/embed.tsx"),
];

const problems = [];
for (const file of targets) {
  if (!existsSync(file)) continue;
  const src = readFileSync(file, "utf8");
  if (directPackImport.test(src)) {
    problems.push(`${relative(root, file)}: imports an @open-workspace/interface-* package directly`);
  }
  if (packBranchPattern.test(src)) {
    problems.push(`${relative(root, file)}: branches on a hardcoded interface pack id`);
  }
}

if (problems.length) {
  console.error(`Interface pack isolation (AC11) failed:\n  ${problems.join("\n  ")}`);
  process.exit(1);
}
console.log(`Interface isolation holds (${packIds.length} registered pack${packIds.length === 1 ? "" : "s"}, ${targets.length} runtime files checked).`);
