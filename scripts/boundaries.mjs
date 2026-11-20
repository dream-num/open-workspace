// Checks who imports whom. The workspace stays easy to extend, and its parts stay separate pieces of work,
// only while these hold:
//   - the core (platform/core) knows neither the page nor the server;
//   - the client core (platform/client-core) knows no module, and a module's client side
//     (modules/<name>/client) uses the client core and never another module;
//   - only the web app (apps/web) names the installed apps;
//   - a module's server side (modules/<name>/server) uses the server core and never another module, and a
//     protocol adapter (protocols/<name>) does the same;
//   - a module holds no SQL: the database layer (platform/database) answers the repository interface a module
//     declares, so it may read the modules, and nothing but the server's entry (apps/api) reads the database layer;
//   - only the server's entry names the server's modules;
//   - no client code imports server code, and no server code imports client code.
// What two modules both need belongs one level down, in the client core or the server core.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { posix } from "node:path";

const root = fileURLToPath(new URL("..", import.meta.url));

/** The part a file belongs to, and which side of the product it is on. */
function area(file) {
  const [top, second, third] = file.split("/");
  if (top === "platform") {
    if (second === "core") return { name: "the core", side: "both" };
    if (second === "client-core") return { name: "the client core", side: "client" };
    if (second === "server-core") return { name: "the server core", side: "server" };
    if (second === "database") return { name: "the database layer", side: "server" };
  }
  if (top === "modules" && third === "client") return { name: `the client of module ${second}`, side: "client", module: second };
  if (top === "modules" && third === "server") return { name: `the server of module ${second}`, side: "server", module: second };
  if (top === "protocols") return { name: `the protocol adapter ${second}`, side: "server", adapter: true };
  if (top === "apps" && second === "web") return { name: "the web app", side: "client", entry: true };
  if (top === "apps") return { name: `the entry ${second}`, side: "server", entry: true };
  return undefined;
}

function allowed(from, to) {
  if (from.name === to.name) return true;
  if (to.name === "the core") return true;
  if (from.name === "the core") return false;
  if (from.side !== to.side) return false;
  // An entry puts together whatever it starts.
  if (from.entry) return !to.entry;
  if (from.name === "the client core" || from.name === "the server core") return false;
  if (from.name === "the database layer") return to.name === "the server core" || Boolean(to.module);
  if (from.module && from.side === "client") return to.name === "the client core";
  if (from.module || from.adapter) return to.name === "the server core";
  return false;
}

function walk(directory, out = []) {
  for (const name of readdirSync(root + directory)) {
    const path = posix.join(directory, name);
    if (statSync(root + path).isDirectory()) { if (name !== "icons" && name !== "node_modules") walk(path, out); }
    else if (/\.(ts|tsx)$/.test(name)) out.push(path);
  }
  return out;
}

const problems = [];
for (const file of ["platform", "modules", "protocols", "apps"].flatMap((directory) => walk(directory))) {
  const from = area(file);
  if (!from) continue;
  const text = readFileSync(root + file, "utf8");
  for (const [, specifier] of text.matchAll(/(?:from\s+|import\s*\(\s*|import\s+)["'](\.{1,2}\/[^"']+)["']/g)) {
    const target = posix.normalize(posix.join(posix.dirname(file), specifier));
    const to = area(target);
    if (to && !allowed(from, to)) problems.push(`${file} (${from.name}) imports ${target} (${to.name})`);
  }
}
if (problems.length) {
  console.error(`${problems.length} import${problems.length === 1 ? "" : "s"} cross a boundary:\n  ${problems.join("\n  ")}`);
  process.exit(1);
}
console.log("Boundaries hold.");
