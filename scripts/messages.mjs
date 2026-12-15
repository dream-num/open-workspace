// Checks the page's messages (docs/design/globalization.md, section 5): every message id the code names is in its
// module's English catalog or is one whose English stays beside it in code, every message in a catalog is used,
// and no text is written into the page without an id. The translations themselves are checked by the catalogs'
// unit tests and, as the page shows them, by tests/languages.spec.ts.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join, relative } from "node:path";

const root = fileURLToPath(new URL("..", import.meta.url));
function files(directory, out = []) {
  for (const name of readdirSync(directory)) {
    if (name === "node_modules") continue;
    const path = join(directory, name);
    if (statSync(path).isDirectory()) files(path, out);
    else if (/\.tsx?$/.test(name) && !/\.test\.ts$/.test(name)) out.push(path);
  }
  return out;
}
const client = [join(root, "platform/client-core/src"), join(root, "apps/web/src"),
  ...readdirSync(join(root, "interfaces")).filter((name) => name !== "tools").map((name) => join(root, "interfaces", name)),
  ...readdirSync(join(root, "modules")).map((module) => join(root, "modules", module, "client"))].filter((path) => {
  try { return statSync(path).isDirectory(); } catch { return false; }
}).flatMap((path) => files(path));

// A catalog holds one message per line: `"id": "text",`.
// Paths come from node:path, which joins with a backslash on Windows, so a separator is either slash.
const isCatalog = (path) => /(^|[\\/])(messages|menus)(\.[a-z]{2}(-[A-Z]{2})?)?\.ts$/.test(path) || /[\\/]i18n[\\/][a-z]{2}-[A-Z]{2}\.ts$/.test(path);
const read = (path) => Object.fromEntries([...readFileSync(path, "utf8").matchAll(/^\s+("(?:[^"\\]|\\.)*"): ("(?:[^"\\]|\\.)*"),$/gm)]
  .map(([, id, text]) => [JSON.parse(id), JSON.parse(text)]));
const english = new Map();
for (const path of client.filter((path) => /(^|[\\/])(i18n[\\/])?messages\.ts$/.test(path))) {
  for (const [id, text] of Object.entries(read(path))) english.set(id, { text, path });
}
const namespaces = new Set([...english.keys()].map((id) => id.split(".")[0]));

const problems = [];
const where = (path, text, index) => `${relative(root, path)}:${text.slice(0, index).split("\n").length}`;
const named = new Set();
const prefixes = new Set();
const id = new RegExp(`["\`]((?:${[...namespaces].join("|")})\\.[A-Za-z0-9_.]+)["\`]`, "g");
const prefix = new RegExp(`\`((?:${[...namespaces].join("|")})\\.[A-Za-z0-9_.]*)\\$\\{`, "g");
// Messages whose English is kept beside them in code, as `translateText` takes it: names of apps, kinds of file and
// templates, template content, menus, samples. Their catalogs hold translations only.
const inline = (name) => /^\w+\.(app|template|menu|sample|watermark)\./.test(name) || (/^\w+\.kind\./.test(name) && !name.startsWith("workspace."));
// Texts that are the same in every language: the product's name.
const brand = new Set(["Open"]);

// Literal date options for instants need a zone. A device fallback after the shared formatter is intentional.
for (const path of client) {
  const text = readFileSync(path, "utf8");
  if (isCatalog(path)) {
    for (const [key, message] of Object.entries(read(path))) {
      if (/\$\{\w+[},]/.test(message)) problems.push(`${relative(root, path)}: format the currency before passing it to ${key}`);
    }
    continue;
  }
  for (const match of text.matchAll(/new Intl\.DateTimeFormat\([^,()\n]+,\s*\{([^{}]*)\}\s*\)/g)) {
    if (/\btimeZone\b|\.\.\./.test(match[1]) || /\?\?\s*$/.test(text.slice(Math.max(0, match.index - 12), match.index))) continue;
    problems.push(`${where(path, text, match.index)}: use displayDate or supply an explicit time zone`);
  }
  for (const match of text.matchAll(/\.toLocale(?:Date|Time)String\(\)|\.toLocaleString\([^)]*style:\s*["']currency["']|\$\$\{/g)) {
    problems.push(`${where(path, text, match.index)}: use the workspace date or money formatter`);
  }
}

for (const path of client.filter((path) => !isCatalog(path))) {
  const text = readFileSync(path, "utf8");
  // A capability's id, such as admin.setting.list, looks like a message id and is not one. Pages name it to
  // `capability(...)`, `callCapability(...)` or to the hooks that call one, `useAnswer(...)`, possibly under a condition.
  // Pages also compare a request's capability to its id. An Admin page's id is not a message either.
  const messages = text.replace(/\b(capability|capabilityAvailability|callCapability|useAnswer)(<[^>]*(?:<[^>]*>[^>]*)?>)?\(\s*(?:[\w.!]+\s*\?\s*)?"[^"]*"/g, "$1(")
    .replace(/\bcapability\s*===\s*"[^"]*"/g, "capability ===")
    .replace(/\bid: "[^"]*"(?=, section: )/g, "id: ");
  for (const match of messages.matchAll(id)) {
    // A namespace of its own, such as the menus' `office.menu`, is not a message.
    if (/^\w+\.menu$/.test(match[1])) continue;
    named.add(match[1]);
    if (!english.has(match[1]) && !inline(match[1])) problems.push(`${where(path, messages, match.index)}: "${match[1]}" is in no English catalog`);
  }
  for (const match of text.matchAll(prefix)) prefixes.add(match[1]);
  if (!path.endsWith(".tsx")) continue;
  // Words between tags, and words in the attributes people read, belong in messages.
  for (const match of text.matchAll(/(?<![=-])>\s*([A-Za-z][A-Za-z ,.'’!?-]*[a-z][A-Za-z ,.'’!?-]*)\s*</g)) {
    // A host name, such as a link's address, reads the same in every language.
    if (!brand.has(match[1].trim()) && !/^[\w-]+(\.[\w-]+)+$/.test(match[1].trim())) problems.push(`${where(path, text, match.index)}: "${match[1].trim()}" is shown without a message id`);
  }
  for (const match of text.matchAll(/\b(aria-label|title|placeholder|alt)="([^"]*[A-Za-z][^"]*)"/g)) {
    problems.push(`${where(path, text, match.index)}: ${match[1]}="${match[2]}" is shown without a message id`);
  }
}
for (const [name, { path }] of english) {
  if (!named.has(name) && ![...prefixes].some((start) => name.startsWith(start))) problems.push(`${relative(root, path)}: "${name}" is not used`);
}

if (problems.length) {
  console.error(`${problems.length} problem${problems.length === 1 ? "" : "s"} with the page's messages:\n  ${problems.join("\n  ")}`);
  process.exit(1);
}
console.log(`Messages hold: ${english.size} in English, ${named.size} named in code.`);
