// Checks the license of every third-party package installed, by decision 0019: nothing under terms that forbid
// commercial use or that are only "source available", and no copyleft that would reach the workspace's own code.
// Univer's packages are under Univer's own terms and are left out of the check. A license the lists below do not
// know fails, so that a person reads it before it comes in.
//
//   node scripts/licenses.mjs                      checks every package installed, development tools included
//   node scripts/licenses.mjs --notices <file>     also writes the notices of the packages a deployment runs with
//   node scripts/licenses.mjs --service <folder>   checks what an optional service under services/ installs on its own,
//                                                  from its own lockfile, after its `pnpm install`
import { execSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { engineCrates } from "./engine-licenses.mjs";

/** Licenses that may come in, by SPDX id, with the kind each is. Add one only with the decision's reasons. */
export const allowed = new Map([
  ["MIT", "permissive"],
  ["MIT-0", "permissive"],
  ["ISC", "permissive"],
  ["0BSD", "permissive"],
  ["BSD-2-Clause", "permissive"],
  ["BSD-3-Clause", "permissive"],
  ["Apache-2.0", "permissive"],
  ["BlueOak-1.0.0", "permissive"],
  ["Zlib", "permissive"],
  ["BSL-1.0", "permissive"],
  ["PostgreSQL", "permissive"],
  ["Python-2.0", "permissive"],
  ["Unlicense", "permissive"],
  ["CC0-1.0", "permissive"],
  // Copyleft per file: the files stay as published, and nothing of the workspace's goes into them.
  ["MPL-2.0", "file copyleft, unmodified"],
  // Fonts may be used and bundled in anything; only the fonts themselves may not be sold.
  ["OFL-1.1", "fonts"],
  // Data such as browser tables, with attribution in the notices.
  ["CC-BY-3.0", "data with attribution"],
  ["CC-BY-4.0", "data with attribution"],
]);

/** Packages let in by name although their license is not in the list above, each with its reason. */
export const exceptions = new Map([]);

/** Univer's packages come under Univer's own terms, which the project has (decision 0007). */
export const exempt = (name) => /^@(univerjs|univerjs-pro|univer-cli)\//.test(name);

/** Whether an SPDX expression may come in: OR needs one side allowed, AND both, WITH the license before it. */
export function permitted(expression, licenses = allowed) {
  if (typeof expression !== "string" || !expression.trim()) return false;
  const tokens = expression.match(/\(|\)|[^\s()]+/g) ?? [];
  let at = 0;
  const peek = () => tokens[at]?.toUpperCase();
  function term() {
    if (tokens[at] === "(") {
      at += 1;
      const value = or();
      if (tokens[at] !== ")") throw new Error(`unbalanced: ${expression}`);
      at += 1;
      return value;
    }
    const id = tokens[at++];
    if (id === undefined) throw new Error(`incomplete: ${expression}`);
    // An exception such as LLVM-exception only loosens the license it follows.
    if (peek() === "WITH") at += 2;
    return licenses.has(id.replace(/\+$/, ""));
  }
  function and() {
    let value = term();
    while (peek() === "AND") { at += 1; value = term() && value; }
    return value;
  }
  function or() {
    let value = and();
    while (peek() === "OR") { at += 1; value = and() || value; }
    return value;
  }
  try {
    const value = or();
    return at === tokens.length && value;
  } catch {
    return false;
  }
}

/** The packages that break the rule, from pnpm's listing: `{ license: [{ name, versions }] }`. */
export function audit(listing) {
  const refused = [];
  for (const [license, packages] of Object.entries(listing)) {
    for (const { name, versions } of packages) {
      if (exempt(name) || exceptions.has(name) || permitted(license)) continue;
      refused.push(`${name}@${versions.join(", ")}: ${license}`);
    }
  }
  return refused.sort();
}

// The embedded engines and native Rust services have a narrower list than npm.
// CI also checks them with engines/deny.toml and services/mail/deny.toml.
const rustLicenses = new Set(["MIT", "Apache-2.0", "BSD-2-Clause", "BSD-3-Clause", "ISC", "Zlib", "Unicode-3.0", "CDLA-Permissive-2.0"]);

export function auditCrates(crates) {
  return crates.filter(crate => !permitted(crate.license, rustLicenses))
    .map(crate => `cargo:${crate.name}@${crate.version}: ${crate.license}`);
}

export function list(root, production) {
  // The shell resolves the pnpm executable or npm command shim on Windows.
  const text = execSync(`pnpm licenses list --json${production ? " --prod" : ""}`, { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return JSON.parse(text);
}

const noticeFiles = /^(licen[cs]e|copying|notice)(\.[a-z]+)?$/i;

/** The notices of every package a deployment runs with: name, version, license, and the package's own texts. */
export function notices(listing, crates = []) {
  const entries = crates.filter(crate => !crate.engine).map(({ name, version, license, texts }) => ({
    title: `cargo:${name} ${version}: ${license}`, texts,
  }));
  // The Office comparison viewer ships from source, outside the installed dependency graph.
  entries.push({
    title: "@univerkit/unit-comparison-viewer (adapted from 0cd6e02) and Univer Workspace comparison adapters (a4e6419): Apache-2.0",
    texts: [readFileSync(new URL("../modules/office/client/comparison/viewer/LICENSE", import.meta.url), "utf8").trim()],
  });
  for (const [license, packages] of Object.entries(listing)) {
    for (const { name, versions, paths = [] } of packages) {
      versions.forEach((version, index) => {
        const path = paths[index] ?? paths[0];
        const texts = path && existsSync(path)
          ? readdirSync(path).filter((file) => noticeFiles.test(file)).sort().map((file) => readFileSync(join(path, file), "utf8").trim())
          : [];
        entries.push({ title: `${name} ${version}: ${license}`, texts });
      });
    }
  }
  // Packages that carry the same texts, as one publisher's do, share one copy of them.
  const groups = new Map();
  for (const { title, texts } of entries) {
    const body = texts.join("\n\n");
    groups.set(body, [...(groups.get(body) ?? []), title]);
  }
  const sections = [...groups].map(([body, titles]) => ({ titles: titles.sort((a, b) => a.localeCompare(b)), body }));
  sections.sort((a, b) => a.titles[0].localeCompare(b.titles[0]));
  const head = "Third-party software in Open Workspace, with the license each is used under and the notices it comes with.\n";
  return head + sections.map(({ titles, body }) => `\n${"=".repeat(78)}\n${titles.join("\n")}\n${body ? `\n${body}\n` : ""}`).join("");
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const service = process.argv.indexOf("--service");
  if (service > 0) {
    const folder = resolve(root, process.argv[service + 1] ?? "");
    const refused = audit(list(folder, false));
    if (refused.length) {
      console.error(`Licenses of ${process.argv[service + 1]} not allowed by decision 0019 (docs/decisions/0019-licenses.md):\n  ${refused.join("\n  ")}`);
      process.exit(1);
    }
    console.log(`Every package ${process.argv[service + 1]} installs has an allowed license.`);
    process.exit(0);
  }
  const crates = engineCrates(root);
  const refused = [...audit(list(root, false)), ...auditCrates(crates)];
  if (refused.length) {
    console.error(`Licenses not allowed by decision 0019 (docs/decisions/0019-licenses.md):\n  ${refused.join("\n  ")}`);
    process.exit(1);
  }
  const at = process.argv.indexOf("--notices");
  if (at > 0) {
    const file = resolve(root, process.argv[at + 1] ?? "dist/third-party-licenses.txt");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, notices(list(root, true), crates));
    console.log(`Third-party notices written to ${file}.`);
  } else {
    console.log("Every installed package's license is allowed.");
  }
}
