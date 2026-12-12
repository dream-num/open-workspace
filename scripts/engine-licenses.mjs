// Regenerate with `node scripts/engine-licenses.mjs` when the Cargo lockfile changes.
// Only regeneration and CI need Cargo. Installation, the license check and the SBOM stay offline.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const read = path => readFileSync(path, "utf8").replaceAll("\r\n", "\n");
const key = pkg => pkg.name + "@" + pkg.version;
const inventory = root => join(root, "engines/crates.json");
const lockfile = root => read(join(root, "engines/Cargo.lock"));
const digest = text => createHash("sha256").update(text).digest("hex");

export function engineCrates(root) {
  if (!existsSync(join(root, "engines/Cargo.toml")) && !existsSync(inventory(root))) return [];
  const lock = lockfile(root);
  const { sha256, packages, texts } = JSON.parse(read(inventory(root)));
  if (digest(lock) !== sha256 || packages.length !== lock.match(/^\[\[package\]\]$/gm)?.length) {
    throw new Error("Rust dependencies changed. Regenerate the inventory with node scripts/engine-licenses.mjs.");
  }
  return packages.map(pkg => ({ ...pkg, texts: pkg.notices.map(index => texts[index]) }));
}

function notices(root, pkg, packages) {
  if (!pkg.source) return [];
  const path = dirname(pkg.manifest_path);
  // Several workspace subcrates omit the license from their own published archive.
  if (pkg.repository === "https://github.com/napi-rs/napi-rs") {
    // https://github.com/napi-rs/napi-rs/blob/3aec61ffbbb72d9da45dbd2a7b84dfb8aef3836b/LICENSE
    return [read(join(root, "engines/napi-rs-LICENSE.txt"))];
  }
  // htmlescape declares Apache-2.0 as a licensing option and ships no license file.
  if (pkg.name === "htmlescape") return [read(join(root, "engines/Apache-2.0.txt"))];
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
  throw new Error("Missing license text for " + key(pkg));
}

function generate(root) {
  const lock = lockfile(root);
  const metadata = JSON.parse(execFileSync("cargo", ["metadata", "--locked", "--format-version", "1"], {
    cwd: join(root, "engines"), encoding: "utf8", maxBuffer: 16 * 1024 * 1024,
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
    if (!pkg.license || pkg.source && (pkg.source !== "registry+https://github.com/rust-lang/crates.io-index"
      || !checksums.get(key(pkg)) || pkg.version.split("+")[0].includes("-"))) {
      throw new Error("Expected a licensed release from crates.io for " + key(pkg));
    }
    const indices = notices(root, pkg, metadata.packages).map(raw => {
      const text = raw.trim();
      if (!text) throw new Error("Empty notice for " + key(pkg));
      if (!texts.includes(text)) texts.push(text);
      return texts.indexOf(text);
    });
    return {
      name: pkg.name, version: pkg.version, license: pkg.license.replace(/\s*\/\s*/g, " OR "),
      ...(pkg.source ? { checksum: checksums.get(key(pkg)) } : { engine: relative(root, dirname(pkg.manifest_path)).replaceAll("\\", "/") }),
      dependencies: edges.get(pkg.id), notices: indices,
    };
  });
  // One entry per line keeps a lockfile update reviewable and shares repeated notices.
  const rows = items => items.map(item => "    " + JSON.stringify(item)).join(",\n");
  return `{\n  "sha256": "${digest(lock)}",\n  "packages": [\n${rows(packages)}\n  ],\n  "texts": [\n${rows(texts)}\n  ]\n}\n`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const actual = generate(root);
  if (process.argv.includes("--check")) {
    if (actual !== read(inventory(root))) throw new Error("Run node scripts/engine-licenses.mjs and commit engines/crates.json.");
  } else writeFileSync(inventory(root), actual);
  console.log("Verified " + engineCrates(root).length + " Cargo packages.");
}
