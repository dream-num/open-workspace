// Generates a deterministic, machine-readable CycloneDX 1.5 JSON SBOM from package.json, workspace manifests,
// pnpm-lock.yaml, and installed package metadata without requiring any external tooling or network access (RD.2).
//
//   node scripts/sbom.mjs                                  writes CycloneDX 1.5 JSON to stdout
//   node scripts/sbom.mjs --out dist/open-workspace.sbom.cdx.json
//   node scripts/sbom.mjs --prod                           includes production dependencies only
//   node scripts/sbom.mjs --version v1.0.0                 overrides the root application version
//   node scripts/sbom.mjs --timestamp 2026-12-08T00:00:00Z sets metadata.timestamp (or uses SOURCE_DATE_EPOCH)
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, posix, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { engineCrates } from "./engine-licenses.mjs";
import { projectLockfileDocument, workspacePackages } from "./workspace.mjs";

const REPOSITORY_URL = "https://github.com/dream-num/open-workspace";
const CYCLONEDX_SCHEMA = "http://cyclonedx.org/schema/bom-1.5.schema.json";
const UNIVER_PACKAGE_RE = /^@(univerjs|univerjs-pro|univer-cli)\//;
const UNIVER_DEFAULT_LICENSE = "Univer Office SDK Licensing";

/**
 * Deterministic license fallbacks for OS-exclusive optional lockfile packages not installed on other hosts
 * (for example, macOS-only `fsevents` on Linux/Windows CI), keeping SBOM components and serialNumber identical across OSes.
 */
const OS_OPTIONAL_LICENSES = new Map([
  ["fsevents", "MIT"],
  ["libsql", "MIT"],
]);

/** Last-resort fallback for platform-specific native binding families when no host sibling is installed. */
const PLATFORM_FAMILY_FALLBACK_LICENSES = new Map([
  ["@embedded-postgres/*", "MIT"],
  ["@esbuild/*", "MIT"],
  ["@libsql/*", "MIT"],
  ["@rollup/rollup-*", "MIT"],
  ["@tailwindcss/oxide-*", "MIT"],
  ["lightningcss-*", "MPL-2.0"],
  ["sqlite-vec-*", "MIT OR Apache"],
]);

/** Known single SPDX license identifiers used to distinguish SPDX IDs / expressions from free-text license names. */
const KNOWN_SPDX_IDS = new Set([
  "0BSD",
  "AFL-2.1",
  "AGPL-3.0-only",
  "AGPL-3.0-or-later",
  "Apache-1.1",
  "Apache-2.0",
  "Artistic-2.0",
  "BlueOak-1.0.0",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "BSD-3-Clause-Clear",
  "BSL-1.0",
  "CC-BY-3.0",
  "CC-BY-4.0",
  "CC-BY-SA-4.0",
  "CC0-1.0",
  "EPL-1.0",
  "EPL-2.0",
  "GPL-2.0-only",
  "GPL-2.0-or-later",
  "GPL-3.0-only",
  "GPL-3.0-or-later",
  "ISC",
  "LGPL-2.1-only",
  "LGPL-2.1-or-later",
  "LGPL-3.0-only",
  "LGPL-3.0-or-later",
  "MIT",
  "MIT-0",
  "MPL-2.0",
  "OFL-1.1",
  "PostgreSQL",
  "Python-2.0",
  "Unicode-3.0",
  "Unlicense",
  "WTFPL",
  "Zlib",
  "zlib-acknowledgement",
]);

const KNOWN_SPDX_EXCEPTIONS = new Set([
  "Classpath-exception-2.0",
  "GCC-exception-3.1",
  "LLVM-exception",
]);

const HASH_ALGORITHMS = new Map([
  ["sha512", "SHA-512"],
  ["sha384", "SHA-384"],
  ["sha256", "SHA-256"],
  ["sha1", "SHA-1"],
]);

const compareStrings = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

const unquote = (value) => {
  const trimmed = value.trim();
  if ((trimmed.startsWith("'") && trimmed.endsWith("'")) || (trimmed.startsWith("\"") && trimmed.endsWith("\""))) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
};

/** Canonical Package URL (purl) for an npm package, percent-encoding '@' in the scope namespace per purl-spec. */
export function packageUrl(name, version) {
  const encodedVersion = encodeURIComponent(version);
  if (name.startsWith("@")) {
    const slash = name.indexOf("/");
    const scope = name.slice(0, slash);
    const pkg = name.slice(slash + 1);
    return `pkg:npm/${encodeURIComponent(scope)}/${encodeURIComponent(pkg)}@${encodedVersion}`;
  }
  return `pkg:npm/${encodeURIComponent(name)}@${encodedVersion}`;
}

/** Splits an npm package name into optional CycloneDX group (@scope) and name. */
function splitPackageName(fullName) {
  if (fullName.startsWith("@")) {
    const slash = fullName.indexOf("/");
    if (slash > 1) return { group: fullName.slice(0, slash), name: fullName.slice(slash + 1) };
  }
  return { name: fullName };
}

/** Checks whether a value is a strict single SPDX license identifier (never spaces, '*', 'SEE LICENSE', or 'UNLICENSED'). */
export function isValidSpdxId(value) {
  return typeof value === "string"
    && value !== "UNLICENSED"
    && /^[A-Za-z0-9.-]+$/.test(value)
    && KNOWN_SPDX_IDS.has(value);
}

/** Checks whether a string is a valid compound SPDX license expression using OR/AND/WITH over valid SPDX tokens. */
export function isValidSpdxExpression(expression) {
  if (typeof expression !== "string") return false;
  const trimmed = expression.trim();
  if (!trimmed || /[*]|SEE LICENSE|\bUNLICENSED\b/i.test(trimmed)) return false;
  const tokens = trimmed.match(/\(|\)|[^\s()]+/g) ?? [];
  if (tokens.length < 3) return false;
  let at = 0;
  let hasOperator = false;
  const peek = () => tokens[at];
  function term() {
    if (tokens[at] === "(") {
      at += 1;
      if (!or()) return false;
      if (tokens[at] !== ")") return false;
      at += 1;
      return true;
    }
    const id = tokens[at++];
    if (!id || !isValidSpdxId(id.replace(/\+$/, ""))) return false;
    if (peek() === "WITH") {
      hasOperator = true;
      at += 1;
      const exception = tokens[at++];
      if (!exception || !KNOWN_SPDX_EXCEPTIONS.has(exception)) return false;
    }
    return true;
  }
  function and() {
    if (!term()) return false;
    while (peek() === "AND") {
      hasOperator = true;
      at += 1;
      if (!term()) return false;
    }
    return true;
  }
  function or() {
    if (!and()) return false;
    while (peek() === "OR") {
      hasOperator = true;
      at += 1;
      if (!and()) return false;
    }
    return true;
  }
  return or() && at === tokens.length && hasOperator;
}

/** Converts a package.json license / licenses value into a strict CycloneDX 1.5 licenses array. */
export function toCycloneDxLicenses(rawLicense, packageName = "") {
  if (Array.isArray(rawLicense)) {
    const items = [];
    const seen = new Set();
    for (const entry of rawLicense) {
      const value = typeof entry === "string" ? entry : entry?.type ?? entry?.name;
      const mapped = toCycloneDxLicenses(value, packageName);
      if (!mapped) continue;
      for (const item of mapped) {
        const key = JSON.stringify(item);
        if (!seen.has(key)) {
          seen.add(key);
          items.push(item);
        }
      }
    }
    if (!items.length) return undefined;
    // CycloneDX 1.5 forbids mixing `expression` with `license` or emitting multiple `expression` entries.
    if (items.length > 1 && items.some((item) => "expression" in item)) {
      return items.map((item) => ("expression" in item ? { license: { name: item.expression } } : item));
    }
    return items;
  }
  if (rawLicense && typeof rawLicense === "object") {
    return toCycloneDxLicenses(rawLicense.type ?? rawLicense.name, packageName);
  }
  if (typeof rawLicense === "string") {
    const trimmed = rawLicense.trim();
    if (trimmed) {
      if (isValidSpdxId(trimmed)) return [{ license: { id: trimmed } }];
      if (isValidSpdxExpression(trimmed)) return [{ expression: trimmed }];
      return [{ license: { name: trimmed } }];
    }
  }
  if (UNIVER_PACKAGE_RE.test(packageName)) {
    return [{ license: { name: UNIVER_DEFAULT_LICENSE } }];
  }
  return undefined;
}

/** Converts an SRI integrity string (e.g. `sha512-<base64>`) into CycloneDX 1.5 hashes. */
function integrityToHashes(integrity) {
  if (!integrity) return undefined;
  const dash = integrity.indexOf("-");
  if (dash <= 0) return undefined;
  const alg = HASH_ALGORITHMS.get(integrity.slice(0, dash).toLowerCase());
  if (!alg) return undefined;
  const content = Buffer.from(integrity.slice(dash + 1), "base64").toString("hex");
  if (!content) return undefined;
  return [{ alg, content }];
}

/** Normalizes a platform-specific native package name to its OS-independent family prefix (without version). */
function platformFamilyPrefix(name) {
  const osPattern = "(?:aix|android|darwin|freebsd|linux|netbsd|openbsd|openharmony|sunos|win32|windows)";
  const scopedOs = new RegExp(`^(@[^/]+)/${osPattern}(?:-[a-z0-9]+)*$`);
  const suffixedOs = new RegExp(`^(.+)-${osPattern}(?:-[a-z0-9]+)*$`);
  const mScoped = scopedOs.exec(name);
  if (mScoped) return `${mScoped[1]}/*`;
  const mSuffixed = suffixedOs.exec(name);
  if (mSuffixed) return `${mSuffixed[1]}-*`;
  return undefined;
}

/** Normalizes a platform-specific native package name to its OS-independent family key for cross-OS license lookup. */
function platformFamilyKey(name, version) {
  const prefix = platformFamilyPrefix(name);
  return prefix ? `${prefix}@${version}` : undefined;
}

/** Reads installed package.json license metadata from node_modules/.pnpm (and node_modules fallback). */
function collectInstalledLicenses(root) {
  const exact = new Map();
  const byFamily = new Map();

  const record = (pkgFile) => {
    try {
      const pkg = JSON.parse(readFileSync(pkgFile, "utf8"));
      if (!pkg?.name || !pkg?.version) return;
      const raw = pkg.license ?? pkg.licenses;
      if (raw === undefined || raw === null || raw === "") return;
      const key = `${pkg.name}@${pkg.version}`;
      if (!exact.has(key)) exact.set(key, raw);
      const family = platformFamilyKey(pkg.name, pkg.version);
      if (family && !byFamily.has(family)) byFamily.set(family, raw);
    } catch {
      // Ignore unreadable package manifests in optional directories.
    }
  };

  const scanNodeModules = (nmDir) => {
    if (!existsSync(nmDir)) return;
    for (const entry of readdirSync(nmDir).sort(compareStrings)) {
      if (entry.startsWith(".")) continue;
      const full = join(nmDir, entry);
      let stat;
      try { stat = lstatSync(full); } catch { continue; }
      if (stat.isSymbolicLink() || !stat.isDirectory()) continue;
      if (entry.startsWith("@")) {
        for (const sub of readdirSync(full).sort(compareStrings)) {
          const subDir = join(full, sub);
          let subStat;
          try { subStat = lstatSync(subDir); } catch { continue; }
          if (subStat.isSymbolicLink() || !subStat.isDirectory()) continue;
          const pkgFile = join(subDir, "package.json");
          if (existsSync(pkgFile)) record(pkgFile);
        }
      } else {
        const pkgFile = join(full, "package.json");
        if (existsSync(pkgFile)) record(pkgFile);
      }
    }
  };

  const pnpmDir = join(root, "node_modules", ".pnpm");
  if (existsSync(pnpmDir)) {
    for (const storeEntry of readdirSync(pnpmDir).sort(compareStrings)) {
      if (storeEntry === "node_modules" || storeEntry === "lock.yaml") continue;
      scanNodeModules(join(pnpmDir, storeEntry, "node_modules"));
    }
  }
  scanNodeModules(join(root, "node_modules"));
  return { exact, byFamily };
}

/** Splits a pnpm-lock.yaml v9 text into top-level sections by column-0 key. */
function extractTopLevelSection(lockfileText, sectionName) {
  const lines = projectLockfileDocument(lockfileText).split("\n");
  const header = `${sectionName}:`;
  let start = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i] === header) { start = i + 1; break; }
  }
  if (start < 0) return [];
  const out = [];
  for (let i = start; i < lines.length; i += 1) {
    if (/^\S/.test(lines[i])) break;
    out.push(lines[i]);
  }
  return out;
}

/** Parses pnpm-lock.yaml v9 `packages:` entries into resolved package descriptors. */
export function parseLockfilePackages(lockfileText) {
  const lines = extractTopLevelSection(lockfileText, "packages");
  const packages = new Map();
  let current = null;

  for (const line of lines) {
    if (!line.trim() || line.trim().startsWith("#")) continue;
    const entryMatch = /^  ([^\s:][^:]*):$/.exec(line);
    if (entryMatch) {
      const cleanKey = unquote(entryMatch[1]);
      const lastAt = cleanKey.lastIndexOf("@");
      if (lastAt <= 0) { current = null; continue; }
      const name = cleanKey.slice(0, lastAt);
      const version = cleanKey.slice(lastAt + 1);
      current = { key: `${name}@${version}`, name, version, integrity: undefined, platformSpecific: false };
      packages.set(current.key, current);
      continue;
    }
    if (!current) continue;
    const resMatch = /^    resolution:\s*\{([^}]*)\}/.exec(line);
    if (resMatch) {
      const intMatch = /integrity:\s*([^\s,}]+)/.exec(resMatch[1]);
      if (intMatch) current.integrity = unquote(intMatch[1]);
      continue;
    }
    const intLineMatch = /^      integrity:\s*(.+)$/.exec(line);
    if (intLineMatch) {
      current.integrity = unquote(intLineMatch[1]);
      continue;
    }
    if (/^    (os|cpu):/.test(line)) {
      current.platformSpecific = true;
    }
  }
  return packages;
}

/** Strips peer-dependency suffixes `(peer@ver)` from a lockfile v9 version or snapshot key. */
function stripPeerSuffix(value) {
  const idx = value.indexOf("(");
  return idx >= 0 ? value.slice(0, idx) : value;
}

/** Resolves a dependency key + lockfile value into a canonical `name@version` or `link:...` reference. */
function resolveDepRef(depName, rawVersion) {
  const clean = unquote(rawVersion);
  if (clean.startsWith("link:")) return { kind: "link", target: clean.slice(5) };
  const base = stripPeerSuffix(clean);
  const lastAt = base.lastIndexOf("@");
  if (lastAt > 0) {
    return { kind: "package", key: `${base.slice(0, lastAt)}@${base.slice(lastAt + 1)}` };
  }
  return { kind: "package", key: `${depName}@${base}` };
}

/** Parses `importers:` from pnpm-lock.yaml v9 into direct dependency lists per workspace directory. */
function parseLockfileImporters(lockfileText) {
  const lines = extractTopLevelSection(lockfileText, "importers");
  const importers = new Map();
  let currentImporter = null;
  let currentGroup = null;
  let currentDep = null;

  for (const line of lines) {
    if (!line.trim() || line.trim().startsWith("#")) continue;
    const impMatch = /^  ([^\s:][^:]*):$/.exec(line);
    if (impMatch) {
      currentImporter = unquote(impMatch[1]);
      currentGroup = null;
      currentDep = null;
      importers.set(currentImporter, { dependencies: [], devDependencies: [], optionalDependencies: [] });
      continue;
    }
    if (!currentImporter) continue;
    const grpMatch = /^    (dependencies|devDependencies|optionalDependencies):$/.exec(line);
    if (grpMatch) {
      currentGroup = grpMatch[1];
      currentDep = null;
      continue;
    }
    if (/^    [^\s]/.test(line)) {
      currentGroup = null;
      currentDep = null;
      continue;
    }
    if (!currentGroup) continue;
    const depMatch = /^      ([^\s:][^:]*):$/.exec(line);
    if (depMatch) {
      currentDep = unquote(depMatch[1]);
      continue;
    }
    if (!currentDep) continue;
    const verMatch = /^        version:\s*(.+)$/.exec(line);
    if (verMatch) {
      importers.get(currentImporter)[currentGroup].push(resolveDepRef(currentDep, verMatch[1]));
    }
  }
  return importers;
}

/** Parses `snapshots:` from pnpm-lock.yaml v9 into package-to-package dependency edges. */
function parseLockfileSnapshots(lockfileText) {
  const lines = extractTopLevelSection(lockfileText, "snapshots");
  const edges = new Map();
  let currentPkgKey = null;
  let inDeps = false;

  for (const line of lines) {
    if (!line.trim() || line.trim().startsWith("#")) continue;
    const snapMatch = /^  ([^\s:][^:]*):(?:\s*\{\s*\})?$/.exec(line);
    if (snapMatch) {
      const clean = stripPeerSuffix(unquote(snapMatch[1]));
      const lastAt = clean.lastIndexOf("@");
      currentPkgKey = lastAt > 0 ? `${clean.slice(0, lastAt)}@${clean.slice(lastAt + 1)}` : null;
      inDeps = false;
      if (currentPkgKey && !edges.has(currentPkgKey)) edges.set(currentPkgKey, new Set());
      continue;
    }
    if (!currentPkgKey) continue;
    if (/^    (dependencies|optionalDependencies):$/.test(line)) {
      inDeps = true;
      continue;
    }
    if (/^    [^\s]/.test(line)) {
      inDeps = false;
      continue;
    }
    if (!inDeps) continue;
    const depLine = /^      ([^\s:][^:]*):\s*(.+)$/.exec(line);
    if (depLine) {
      const ref = resolveDepRef(unquote(depLine[1]), depLine[2]);
      if (ref.kind === "package") edges.get(currentPkgKey).add(ref.key);
    }
  }
  return edges;
}

/** Produces a deterministic RFC 4122 UUID v5 URN from canonical BOM content. */
function deterministicSerialNumber(payload) {
  const hash = createHash("sha256").update(JSON.stringify(payload)).digest();
  const bytes = Buffer.from(hash.subarray(0, 16));
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `urn:uuid:${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/** Computes the transitive set of production package keys when `--prod` is requested. */
function collectProductionPackageKeys(importers, snapshotEdges) {
  const reachable = new Set();
  const queue = [];
  for (const imp of importers.values()) {
    for (const ref of [...imp.dependencies, ...imp.optionalDependencies]) {
      if (ref.kind === "package" && !reachable.has(ref.key)) {
        reachable.add(ref.key);
        queue.push(ref.key);
      }
    }
  }
  while (queue.length) {
    const key = queue.shift();
    for (const dep of snapshotEdges.get(key) ?? []) {
      if (!reachable.has(dep)) {
        reachable.add(dep);
        queue.push(dep);
      }
    }
  }
  return reachable;
}

/** Generates a deterministic CycloneDX 1.5 JSON SBOM object for the Open Workspace repository. */
export function generateSbom({ root, version, timestamp, prod = false } = {}) {
  const repoRoot = resolve(root ?? fileURLToPath(new URL("..", import.meta.url)));
  const rootManifest = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"));
  const rootName = rootManifest.name ?? "open-workspace";
  const rootVersion = version ?? rootManifest.version ?? "0.0.0";
  const rootPurl = packageUrl(rootName, rootVersion);
  const rootLicenses = toCycloneDxLicenses(rootManifest.license ?? "Apache-2.0", rootName);

  const lockfilePath = join(repoRoot, "pnpm-lock.yaml");
  const lockfileText = existsSync(lockfilePath) ? readFileSync(lockfilePath, "utf8") : "";
  const lockPackages = parseLockfilePackages(lockfileText);
  const importers = parseLockfileImporters(lockfileText);
  const snapshotEdges = parseLockfileSnapshots(lockfileText);
  const installedLicenses = collectInstalledLicenses(repoRoot);

  const prodKeys = prod ? collectProductionPackageKeys(importers, snapshotEdges) : null;

  const componentsByPurl = new Map();
  const workspaceDirToPurl = new Map();

  // 1. Workspace packages declared in pnpm-workspace.yaml.
  const wsDirs = existsSync(join(repoRoot, "pnpm-workspace.yaml")) ? workspacePackages(repoRoot) : [];
  for (const dir of wsDirs) {
    const manifest = JSON.parse(readFileSync(join(repoRoot, dir, "package.json"), "utf8"));
    const pkgName = manifest.name;
    const pkgVersion = manifest.version ?? "0.0.0";
    const purl = packageUrl(pkgName, pkgVersion);
    workspaceDirToPurl.set(dir, purl);
    const { group, name } = splitPackageName(pkgName);
    const licenses = toCycloneDxLicenses(manifest.license, pkgName);
    const component = {
      type: "library",
      "bom-ref": purl,
      ...(group ? { group } : {}),
      name,
      version: pkgVersion,
      scope: "required",
      purl,
      ...(licenses ? { licenses } : {}),
    };
    componentsByPurl.set(purl, component);
  }

  // 2. Resolved third-party packages from pnpm-lock.yaml.
  const lockKeyToPurl = new Map();
  for (const pkg of lockPackages.values()) {
    if (prodKeys && !prodKeys.has(pkg.key)) continue;
    const purl = packageUrl(pkg.name, pkg.version);
    lockKeyToPurl.set(pkg.key, purl);
    if (componentsByPurl.has(purl)) continue;
    const { group, name } = splitPackageName(pkg.name);
    const familyPrefix = platformFamilyPrefix(pkg.name);
    const rawLicense = installedLicenses.exact.get(pkg.key)
      ?? (familyPrefix ? installedLicenses.byFamily.get(`${familyPrefix}@${pkg.version}`) : undefined)
      ?? (pkg.platformSpecific ? OS_OPTIONAL_LICENSES.get(pkg.name) : undefined)
      ?? (pkg.platformSpecific && familyPrefix ? PLATFORM_FAMILY_FALLBACK_LICENSES.get(familyPrefix) : undefined);
    const licenses = toCycloneDxLicenses(rawLicense, pkg.name);
    const hashes = integrityToHashes(pkg.integrity);
    const component = {
      type: "library",
      "bom-ref": purl,
      ...(group ? { group } : {}),
      name,
      version: pkg.version,
      scope: pkg.platformSpecific ? "optional" : "required",
      purl,
      ...(hashes ? { hashes } : {}),
      ...(licenses ? { licenses } : {}),
    };
    componentsByPurl.set(purl, component);
  }

  const crates = engineCrates(repoRoot);
  const cargoUrl = key => "pkg:cargo/" + key.replaceAll("+", "%2B");
  for (const { name, version: crateVersion, license, checksum } of crates) {
    const purl = cargoUrl(name + "@" + crateVersion);
    componentsByPurl.set(purl, {
      type: "library", "bom-ref": purl, name, version: crateVersion, scope: "optional", purl,
      licenses: toCycloneDxLicenses(license),
      ...(checksum ? { hashes: [{ alg: "SHA-256", content: checksum }] } : {}),
    });
  }
  const components = [...componentsByPurl.values()].sort((a, b) => compareStrings(a.purl, b.purl));

  // 3. Deterministic CycloneDX dependency graph with strict referential integrity.
  const validRefs = new Set([rootPurl, ...components.map((component) => component["bom-ref"])]);
  const depsByRef = new Map();
  const addEdges = (ref, targets) => {
    if (!validRefs.has(ref)) return;
    if (!depsByRef.has(ref)) depsByRef.set(ref, new Set());
    const set = depsByRef.get(ref);
    for (const target of targets) {
      if (target && target !== ref && validRefs.has(target)) set.add(target);
    }
  };

  const resolveImporterEdges = (importerDir, imp) => {
    const groups = prod
      ? [imp.dependencies, imp.optionalDependencies]
      : [imp.dependencies, imp.optionalDependencies, imp.devDependencies];
    const refs = [];
    for (const list of groups) {
      for (const item of list) {
        if (item.kind === "link") {
          const targetDir = posix.normalize(importerDir === "." ? item.target : posix.join(importerDir, item.target));
          const targetPurl = workspaceDirToPurl.get(targetDir);
          if (targetPurl) refs.push(targetPurl);
        } else {
          const targetPurl = lockKeyToPurl.get(item.key);
          if (targetPurl) refs.push(targetPurl);
        }
      }
    }
    return refs;
  };

  addEdges(rootPurl, [...workspaceDirToPurl.values()]);
  const rootImporter = importers.get(".");
  if (rootImporter) addEdges(rootPurl, resolveImporterEdges(".", rootImporter));

  for (const [dir, purl] of workspaceDirToPurl.entries()) {
    const imp = importers.get(dir);
    addEdges(purl, imp ? resolveImporterEdges(dir, imp) : []);
  }

  for (const [key, purl] of lockKeyToPurl.entries()) {
    const depKeys = snapshotEdges.get(key) ?? [];
    const depPurls = [];
    for (const depKey of depKeys) {
      const depPurl = lockKeyToPurl.get(depKey);
      if (depPurl) depPurls.push(depPurl);
    }
    addEdges(purl, depPurls);
  }

  for (const crate of crates) {
    const ref = cargoUrl(crate.name + "@" + crate.version);
    addEdges(ref, crate.dependencies.map(cargoUrl));
    if (crate.engine) addEdges(workspaceDirToPurl.get(crate.engine) ?? rootPurl, [ref]);
  }

  const dependencies = [...depsByRef.entries()]
    .sort(([a], [b]) => compareStrings(a, b))
    .map(([ref, set]) => {
      const dependsOn = [...set].sort(compareStrings);
      return dependsOn.length ? { ref, dependsOn } : { ref };
    });

  const resolvedTimestamp = timestamp ?? (
    process.env.SOURCE_DATE_EPOCH && /^\d+$/.test(process.env.SOURCE_DATE_EPOCH)
      ? new Date(Number(process.env.SOURCE_DATE_EPOCH) * 1000).toISOString()
      : undefined
  );

  const canonicalMetadata = {
    tools: {
      components: [
        {
          type: "application",
          name: "open-workspace-sbom",
          version: rootVersion,
        },
      ],
    },
    component: {
      type: "application",
      "bom-ref": rootPurl,
      name: rootName,
      version: rootVersion,
      purl: rootPurl,
      ...(rootLicenses ? { licenses: rootLicenses } : {}),
      externalReferences: [
        {
          type: "vcs",
          url: REPOSITORY_URL,
        },
      ],
    },
  };

  const serialNumber = deterministicSerialNumber({
    specVersion: "1.5",
    version: 1,
    metadata: canonicalMetadata,
    components,
    dependencies,
  });

  const metadata = {
    ...(resolvedTimestamp ? { timestamp: resolvedTimestamp } : {}),
    ...canonicalMetadata,
  };

  return {
    $schema: CYCLONEDX_SCHEMA,
    bomFormat: "CycloneDX",
    specVersion: "1.5",
    serialNumber,
    version: 1,
    metadata,
    components,
    dependencies,
  };
}

function parseCliArgs(argv) {
  const options = { out: undefined, root: undefined, version: undefined, timestamp: undefined, prod: false };
  const nextValue = (flag, index) => {
    const value = argv[index + 1];
    if (!value || value.startsWith("--")) throw new Error(`Missing value for ${flag}`);
    return value;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--out") { options.out = nextValue(arg, i); i += 1; }
    else if (arg === "--root") { options.root = nextValue(arg, i); i += 1; }
    else if (arg === "--version") {
      const value = nextValue(arg, i);
      if (!/^[0-9A-Za-z._-]+$/.test(value) || value.startsWith("-") || value.startsWith(".") || value.includes("..")) {
        throw new Error(`Invalid version: ${value}`);
      }
      options.version = value;
      i += 1;
    }
    else if (arg === "--timestamp") {
      const value = nextValue(arg, i);
      if (Number.isNaN(Date.parse(value))) throw new Error(`Invalid ISO-8601 timestamp: ${value}`);
      options.timestamp = new Date(value).toISOString();
      i += 1;
    } else if (arg === "--prod") {
      options.prod = true;
    } else if (arg === "--help" || arg === "-h") {
      console.log("Usage: node scripts/sbom.mjs [--out <file>] [--root <dir>] [--version <ver>] [--timestamp <iso>] [--prod]");
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return options;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const options = parseCliArgs(process.argv.slice(2));
  const bom = generateSbom(options);
  const text = `${JSON.stringify(bom, null, 2)}\n`;
  if (options.out) {
    const outPath = resolve(process.cwd(), options.out);
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, text, "utf8");
    console.log(`CycloneDX ${bom.specVersion} SBOM written to ${outPath} (${bom.components.length} components).`);
  } else {
    process.stdout.write(text);
  }
}
