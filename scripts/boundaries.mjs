// Checks who imports whom. The workspace stays easy to extend only while these hold:
//   - the platform (src/platform) knows no app, and shared/ knows neither side;
//   - an app (src/apps/<name>) uses the platform and never another app;
//   - only src/apps/index.ts and its neighbors name the installed apps;
//   - a server module (server/modules/<name>) uses server/core and never another module;
//   - a module holds no SQL: server/db answers the repository interface a module declares, so it may read
//     the modules, and nothing but server/main.ts reads server/db;
//   - only server/main.ts names the server's modules.
// What two apps or two modules both need belongs one level down, in the platform or the core.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { posix } from "node:path";

const root = fileURLToPath(new URL("..", import.meta.url));

const isDirectory = (path) => existsSync(root + path) && statSync(root + path).isDirectory();

function area(file) {
  const [top, second, third, ...rest] = file.split("/");
  if (top === "shared") return "shared";
  if (top === "src") {
    if (second === "platform") return "platform";
    if (second === "apps") return third && isDirectory(`src/apps/${third}`) ? `app ${third}` : "the app list";
    return "the page entry";
  }
  if (top === "server") {
    if (second === "core") return "the server core";
    if (second === "db") return "the database layer";
    if (second === "modules") return `module ${third.replace(/\.ts$/, "")}`;
    return "the server entry";
  }
}

function allowed(from, to) {
  if (from === to) return true;
  if (to === "shared") return from !== "shared";
  if (from === "platform" || from === "shared" || from === "the server core") return false;
  if (from.startsWith("app ")) return to === "platform";
  if (from === "the app list") return to === "platform" || to.startsWith("app ");
  if (from === "the page entry") return to === "platform" || to === "the app list";
  if (from.startsWith("module ")) return to === "the server core";
  if (from === "the database layer") return to === "the server core" || to.startsWith("module ");
  if (from === "the server entry") return to === "the server core" || to === "the database layer" || to.startsWith("module ");
  return false;
}

function walk(directory, out = []) {
  for (const name of readdirSync(root + directory)) {
    const path = posix.join(directory, name);
    if (statSync(root + path).isDirectory()) { if (name !== "icons") walk(path, out); }
    else if (/\.(ts|tsx)$/.test(name)) out.push(path);
  }
  return out;
}

const problems = [];
for (const file of ["src", "server", "shared"].flatMap((directory) => walk(directory))) {
  const text = readFileSync(root + file, "utf8");
  for (const [, specifier] of text.matchAll(/(?:from\s+|import\s*\(\s*|import\s+)["'](\.{1,2}\/[^"']+)["']/g)) {
    const target = posix.normalize(posix.join(posix.dirname(file), specifier));
    const from = area(file);
    const to = area(target);
    if (to && !allowed(from, to)) problems.push(`${file} (${from}) imports ${target} (${to})`);
  }
}
if (problems.length) {
  console.error(`${problems.length} import${problems.length === 1 ? "" : "s"} cross a boundary:\n  ${problems.join("\n  ")}`);
  process.exit(1);
}
console.log("Boundaries hold.");
