// Regenerate with `node scripts/engine-licenses.mjs` when any Cargo lockfile changes.
// Only regeneration and CI need Cargo. Installation, the license check and the SBOM stay offline.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const read = path => readFileSync(path, "utf8").replaceAll("\r\n", "\n");
const key = pkg => pkg.name + "@" + pkg.version;
const inventory = (root, workspace = "engines") => join(root, workspace, "crates.json");
const lockfile = (root, workspace = "engines") => read(join(root, workspace, "Cargo.lock"));
const digest = text => createHash("sha256").update(text).digest("hex");

// Public crates.io releases required by services/mail for RFC 7162 CONDSTORE/QRESYNC, RFC 2971 ID,
// RFC 2342 NAMESPACE, and RFC 5258 LIST-EXTENDED (decision 0105). Pinned by exact version and SHA-256.
const allowedPrereleases = new Set([
  "imap-codec@2.0.0-alpha.10",
  "imap-types@2.0.0-alpha.8",
]);

export function cargoWorkspaces(root) {
  const candidates = ["engines", "services/mail"];
  return candidates.filter(dir => existsSync(join(root, dir, "Cargo.toml")) || existsSync(inventory(root, dir)));
}

export function workspaceCrates(root, workspace = "engines") {
  if (!existsSync(join(root, workspace, "Cargo.toml")) && !existsSync(inventory(root, workspace))) return [];
  const lock = lockfile(root, workspace);
  const { sha256, packages, texts } = JSON.parse(read(inventory(root, workspace)));
  if (digest(lock) !== sha256 || packages.length !== lock.match(/^\[\[package\]\]$/gm)?.length) {
    throw new Error(`Rust dependencies in ${workspace} changed. Regenerate the inventory with node scripts/engine-licenses.mjs.`);
  }
  return packages.map(pkg => ({ ...pkg, texts: pkg.notices.map(index => texts[index]) }));
}

export function engineCrates(root) {
  const seen = new Map();
  for (const workspace of cargoWorkspaces(root)) {
    for (const pkg of workspaceCrates(root, workspace)) {
      const id = key(pkg);
      if (!seen.has(id)) seen.set(id, pkg);
    }
  }
  return [...seen.values()].sort((a, b) => key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0);
}

function notices(root, pkg, packages) {
  if (!pkg.source) return [];
  const path = dirname(pkg.manifest_path);
  // Several workspace subcrates omit the license from their own published archive.
  if (pkg.repository === "https://github.com/napi-rs/napi-rs") {
    // https://github.com/napi-rs/napi-rs/blob/3aec61ffbbb72d9da45dbd2a7b84dfb8aef3836b/LICENSE
    return [read(join(root, "engines/napi-rs-LICENSE.txt"))];
  }
  if (pkg.name === "valuable") {
    // https://github.com/tokio-rs/valuable/blob/master/LICENSE
    return [read(join(root, "services/mail/valuable-LICENSE.txt"))];
  }
  if (pkg.name === "htmlescape") return [read(join(root, "LICENSE"))];
  if (pkg.name === "r-efi") {
    const authors = read(join(path, "AUTHORS"));
    return [authors.slice(authors.indexOf("COPYRIGHT:"), authors.indexOf("AUTHORS:")),
      authors.slice(authors.indexOf("AUTHORS-MIT:"), authors.indexOf("AUTHORS-ASL:"))];
  }
  const files = readdirSync(path).filter(name => /^(?:licen[cs]e|mit-license|notice|copying|copyright)\b/i.test(name));
  const selected = files.filter(name => !/^license-(apache|bsd)/i.test(name) || !pkg.license.includes("MIT"));
  if (pkg.name === "tantivy") selected.push("AUTHORS");
  if (selected.length) return selected.sort().map(name => read(join(path, name)));
  const parent = packages.find(other => other.repository === pkg.repository && ["tantivy", "winapi"].includes(other.name));
  if (parent && parent !== pkg) return notices(root, parent, packages);
  // Published crates that omit a license file in their .crate tarball while offering Apache-2.0 as an elective option
  // are redistributed under Apache-2.0 (matching root LICENSE, same rule as htmlescape).
  if (!/\bAND\b/i.test(pkg.license) && /\bApache-2\.0\b/.test(pkg.license)) {
    return [read(join(root, "LICENSE"))];
  }
  throw new Error("Missing license text for " + key(pkg));
}

function generate(root, workspace = "engines") {
  const lock = lockfile(root, workspace);
  const metadata = JSON.parse(execFileSync("cargo", ["metadata", "--locked", "--format-version", "1"], {
    cwd: join(root, workspace), encoding: "utf8", maxBuffer: 64 * 1024 * 1024,
  }));
  const byId = new Map(metadata.packages.map(pkg => [pkg.id, key(pkg)]));
  const edges = new Map(metadata.resolve.nodes.map(node => [node.id, node.dependencies.map(id => byId.get(id)).sort()]));
  const checksums = new Map();
  for (const section of lock.split("[[package]]").slice(1)) {
    const field = name => section.match(new RegExp('^' + name + ' = "([^"]+)"$', "m"))?.[1];
    checksums.set(field("name") + "@" + field("version"), field("checksum"));
  }
  const texts = [];
  const packages = metadata.packages.sort((a, b) => key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0).map(pkg => {
    const id = key(pkg);
    const isPrerelease = pkg.version.split("+")[0].includes("-");
    if (!pkg.license || pkg.source && (pkg.source !== "registry+https://github.com/rust-lang/crates.io-index"
      || !checksums.get(id) || (isPrerelease && !allowedPrereleases.has(id)))) {
      throw new Error("Expected a licensed release from crates.io for " + id);
    }
    const indices = notices(root, pkg, metadata.packages).map(raw => {
      const text = raw.trim();
      if (!text) throw new Error("Empty notice for " + id);
      if (!texts.includes(text)) texts.push(text);
      return texts.indexOf(text);
    });
    return {
      name: pkg.name, version: pkg.version, license: pkg.license.replace(/\s*\/\s*/g, " OR "),
      ...(pkg.source ? { checksum: checksums.get(id) } : { engine: relative(root, dirname(pkg.manifest_path)).replaceAll("\\", "/") }),
      dependencies: edges.get(pkg.id), notices: indices,
    };
  });
  // One entry per line keeps a lockfile update reviewable and shares repeated notices.
  const rows = items => items.map(item => "    " + JSON.stringify(item)).join(",\n");
  return `{\n  "sha256": "${digest(lock)}",\n  "packages": [\n${rows(packages)}\n  ],\n  "texts": [\n${rows(texts)}\n  ]\n}\n`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const check = process.argv.includes("--check");
  const wsIndex = process.argv.indexOf("--workspace");
  const targets = wsIndex > 0 && process.argv[wsIndex + 1]
    ? [process.argv[wsIndex + 1]]
    : cargoWorkspaces(root);
  let total = 0;
  for (const workspace of targets) {
    const actual = generate(root, workspace);
    const targetPath = inventory(root, workspace);
    if (check) {
      if (!existsSync(targetPath) || actual !== read(targetPath)) {
        throw new Error(`Run node scripts/engine-licenses.mjs and commit ${workspace}/crates.json.`);
      }
    } else {
      writeFileSync(targetPath, actual);
    }
    const count = workspaceCrates(root, workspace).length;
    total += count;
    console.log(`Verified ${count} Cargo packages in ${workspace}.`);
  }
  if (targets.length > 1) {
    console.log(`Verified ${total} Cargo package entries across ${targets.length} workspaces (${engineCrates(root).length} unique).`);
  }
}
