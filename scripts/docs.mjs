// Checks that every relative link in the guides points at a file that exists. The guides name source files
// throughout, and a move or a rename would otherwise leave them pointing at nothing without anyone noticing.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";

const root = fileURLToPath(new URL("..", import.meta.url));
function guides(directory, out = []) {
  for (const name of readdirSync(join(root, directory))) {
    if (name === "node_modules" || name === "dist") continue;
    const path = join(directory, name);
    if (statSync(join(root, path)).isDirectory()) guides(path, out);
    else if (name.endsWith(".md")) out.push(path);
  }
  return out;
}

const broken = [];
// The parts keep their plans beside their code, so those directories are read as well.
const places = ["docs", "platform", "modules", "protocols", "connectors", "engines", "interfaces", "apps"].filter((path) => existsSync(join(root, path)));
for (const file of [...places.flatMap((path) => guides(path)), "README.md", "AGENTS.md", "CLAUDE.md"].filter((path) => existsSync(join(root, path)))) {
  // Code samples show links that are not meant to resolve.
  const text = readFileSync(join(root, file), "utf8").replace(/```[\s\S]*?```/g, "");
  for (const [, target] of text.matchAll(/\]\(([^)\s]+)\)/g)) {
    if (/^[a-z][a-z0-9+.-]*:|^#/i.test(target)) continue;
    const path = resolve(root, dirname(file), decodeURI(target.split("#")[0]));
    if (!existsSync(path)) broken.push(`${file}: ${target}`);
  }
}
if (broken.length) {
  console.error(`${broken.length} link${broken.length === 1 ? "" : "s"} in the guides point at nothing:\n  ${broken.join("\n  ")}`);
  process.exit(1);
}
console.log("Guide links resolve.");
