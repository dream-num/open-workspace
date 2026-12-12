import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  generateSbom,
  isValidSpdxExpression,
  isValidSpdxId,
  packageUrl,
  parseLockfilePackages,
  toCycloneDxLicenses,
} from "../sbom.mjs";
import { workspacePackages } from "../workspace.mjs";

/* RD.1 (Apache-2.0) and RD.2 (security process, EU CRA runbook, CycloneDX 1.5 SBOM, signed releases — AC 18). */

const root = fileURLToPath(new URL("../..", import.meta.url));
const sbomScript = fileURLToPath(new URL("../sbom.mjs", import.meta.url));

function assertValidCycloneDxLicenses(licenses, label) {
  assert.ok(Array.isArray(licenses) && licenses.length > 0, `${label}: licenses must be a non-empty array`);
  const hasExpression = licenses.some((entry) => "expression" in entry);
  const hasLicenseObj = licenses.some((entry) => "license" in entry);
  assert.notEqual(hasExpression && hasLicenseObj, true, `${label}: cannot mix expression and license entries`);
  if (hasExpression) {
    assert.equal(licenses.length, 1, `${label}: CycloneDX 1.5 allows only a single expression entry`);
  }
  for (const entry of licenses) {
    if ("expression" in entry) {
      assert.equal(Object.keys(entry).length, 1, `${label}: expression entry must not carry extra keys`);
      assert.equal(isValidSpdxExpression(entry.expression), true, `${label}: invalid SPDX expression "${entry.expression}"`);
    } else if ("license" in entry) {
      assert.equal(Object.keys(entry).length, 1, `${label}: license entry must not carry extra keys`);
      const lic = entry.license;
      assert.ok(lic && typeof lic === "object", `${label}: license must be an object`);
      const hasId = typeof lic.id === "string";
      const hasName = typeof lic.name === "string";
      assert.notEqual(hasId, hasName, `${label}: license must set exclusively id or name`);
      if (hasId) {
        assert.equal(isValidSpdxId(lic.id), true, `${label}: invalid SPDX id "${lic.id}"`);
        assert.doesNotMatch(lic.id, /\s|\*|SEE LICENSE|^UNLICENSED$/i, `${label}: forbidden token in license.id "${lic.id}"`);
      } else {
        assert.ok(lic.name.trim().length > 0, `${label}: license.name must be non-empty`);
      }
    } else {
      assert.fail(`${label}: unexpected license entry shape ${JSON.stringify(entry)}`);
    }
  }
}

function assertDependencyReferentialIntegrity(bom) {
  const validRefs = new Set([bom.metadata.component["bom-ref"], ...bom.components.map((component) => component["bom-ref"])]);
  assert.ok(Array.isArray(bom.dependencies) && bom.dependencies.length > 0, "dependencies must be a non-empty array");
  const seenRefs = new Set();
  for (const entry of bom.dependencies) {
    assert.ok(validRefs.has(entry.ref), `dependencies[].ref "${entry.ref}" does not resolve to any component bom-ref`);
    assert.ok(!seenRefs.has(entry.ref), `duplicate dependencies[].ref "${entry.ref}"`);
    seenRefs.add(entry.ref);
    if (entry.dependsOn !== undefined) {
      assert.ok(Array.isArray(entry.dependsOn), `dependsOn for "${entry.ref}" must be an array`);
      const seenTargets = new Set();
      for (const target of entry.dependsOn) {
        assert.ok(validRefs.has(target), `dependsOn target "${target}" (from "${entry.ref}") does not resolve to any component bom-ref`);
        assert.notEqual(target, entry.ref, `self-dependency on "${entry.ref}"`);
        assert.ok(!seenTargets.has(target), `duplicate dependsOn target "${target}" on "${entry.ref}"`);
        seenTargets.add(target);
      }
    }
  }
}

test("LICENSE exists and contains the canonical Apache License 2.0 text (RD.1)", () => {
  const path = join(root, "LICENSE");
  assert.ok(existsSync(path), "root LICENSE must exist");
  const text = readFileSync(path, "utf8");
  assert.match(text, /Apache License/);
  assert.match(text, /Version 2\.0, January 2004/);
  assert.match(text, /http:\/\/www\.apache\.org\/licenses\//);
  assert.match(text, /TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION/);
  assert.match(text, /END OF TERMS AND CONDITIONS/);
});

test("NOTICE exists and names Apache-2.0 and Univer's separate license (RD.1)", () => {
  const path = join(root, "NOTICE");
  assert.ok(existsSync(path), "root NOTICE must exist");
  const text = readFileSync(path, "utf8");
  assert.match(text, /Open Workspace/);
  assert.match(text, /Apache License, Version 2\.0|Apache-2\.0/);
  assert.match(text, /@univerjs\/\*/);
  assert.match(text, /@univerjs-pro\/\*/);
  assert.match(text, /@univer-cli\/\*/);
  assert.match(text, /docs\/decisions\/0007-development-license\.md/);
  assert.match(text, /docs\/licenses\.md/);
});

test("root package.json and every workspace package declare Apache-2.0 license (RD.1)", () => {
  const rootPkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  assert.equal(rootPkg.license, "Apache-2.0", "root package.json must declare Apache-2.0");
  assert.equal(rootPkg.scripts?.sbom, "node scripts/sbom.mjs", "root package.json must define sbom script");

  const dirs = workspacePackages(root);
  assert.ok(dirs.length > 0, "workspace packages must be discovered from pnpm-workspace.yaml");
  const missing = [];
  for (const dir of dirs) {
    const manifest = JSON.parse(readFileSync(join(root, dir, "package.json"), "utf8"));
    if (manifest.license !== "Apache-2.0") {
      missing.push(`${dir}/package.json: ${String(manifest.license)}`);
    }
  }
  assert.deepEqual(missing, [], `Workspace packages missing Apache-2.0 license:\n  ${missing.join("\n  ")}`);
});

test("SECURITY.md covers private reporting, supported versions, advisories, and verification (RD.2, AC 18)", () => {
  const path = join(root, "SECURITY.md");
  assert.ok(existsSync(path), "root SECURITY.md must exist");
  const text = readFileSync(path, "utf8");
  assert.match(text, /https:\/\/github\.com\/dream-num\/open-workspace\/security\/advisories\/new/);
  assert.match(text, /Do not report security vulnerabilities in public/i);
  assert.match(text, /Supported Versions/i);
  assert.match(text, /Security Advisories/i);
  assert.match(text, /CycloneDX 1\.5/i);
  assert.match(text, /cosign verify-blob/);
  assert.match(text, /--new-bundle-format/);
  assert.match(text, /gh attestation verify/);
  assert.match(text, /docs\/guides\/security-response\.md/);

  // Relative links in SECURITY.md must resolve to existing files.
  const withoutCode = text.replace(/```[\s\S]*?```/g, "");
  for (const [, target] of withoutCode.matchAll(/\]\(([^)\s]+)\)/g)) {
    if (/^[a-z][a-z0-9+.-]*:|^#/i.test(target)) continue;
    const resolved = resolve(dirname(path), decodeURI(target.split("#")[0]));
    assert.ok(existsSync(resolved), `Broken relative link in SECURITY.md: ${target}`);
  }
});

test("docs/guides/security-response.md covers EU CRA 24h early warning and severe-incident response (RD.2)", () => {
  const path = join(root, "docs/guides/security-response.md");
  assert.ok(existsSync(path), "docs/guides/security-response.md must exist");
  const text = readFileSync(path, "utf8");
  assert.match(text, /Cyber Resilience Act|CRA/);
  assert.match(text, /2026-09-11/);
  assert.match(text, /24 hours|24-hour/i);
  assert.match(text, /actively exploited vulnerability/i);
  assert.match(text, /72 hours|72-hour/i);
  assert.match(text, /severe incident/i);
  assert.match(text, /14 days/i);
  assert.match(text, /1 month/i);
  assert.match(text, /Repository Owner/i);
  assert.match(text, /2027-12-11/);
});

test("packageUrl and toCycloneDxLicenses strictly classify SPDX IDs, expressions, and non-SPDX names", () => {
  assert.equal(packageUrl("react", "19.2.4"), "pkg:npm/react@19.2.4");
  assert.equal(packageUrl("@open-workspace/core", "0.0.0"), "pkg:npm/%40open-workspace/core@0.0.0");

  // Single valid SPDX IDs -> { license: { id } }.
  assert.deepEqual(toCycloneDxLicenses("Apache-2.0"), [{ license: { id: "Apache-2.0" } }]);
  assert.deepEqual(toCycloneDxLicenses("MIT"), [{ license: { id: "MIT" } }]);

  // Compound SPDX expressions -> { expression }.
  assert.deepEqual(toCycloneDxLicenses("(AFL-2.1 OR BSD-3-Clause)"), [{ expression: "(AFL-2.1 OR BSD-3-Clause)" }]);
  assert.deepEqual(toCycloneDxLicenses("MIT AND Zlib"), [{ expression: "MIT AND Zlib" }]);
  assert.deepEqual(toCycloneDxLicenses("Apache-2.0 WITH LLVM-exception"), [{ expression: "Apache-2.0 WITH LLVM-exception" }]);

  // Non-SPDX / free-text strings -> { license: { name } } (never license.id).
  for (const nonSpdx of [
    "SEE LICENSE IN LICENSE.md",
    "UNLICENSED",
    "MIT*",
    "Custom",
    "MIT OR Apache",
    "Univer Office SDK Licensing",
  ]) {
    assert.deepEqual(toCycloneDxLicenses(nonSpdx), [{ license: { name: nonSpdx } }], nonSpdx);
  }

  // Legacy array form and mixed array normalization (never mixes expression with license).
  assert.deepEqual(toCycloneDxLicenses([{ type: "MIT", url: "https://example.invalid" }]), [{ license: { id: "MIT" } }]);
  assert.deepEqual(toCycloneDxLicenses(["(MIT OR ISC)", "Apache-2.0"]), [
    { license: { name: "(MIT OR ISC)" } },
    { license: { id: "Apache-2.0" } },
  ]);

  assert.deepEqual(toCycloneDxLicenses(undefined, "@univerjs-pro/collaboration-service"), [
    { license: { name: "Univer Office SDK Licensing" } },
  ]);
  assert.equal(toCycloneDxLicenses(undefined, "some-other-pkg"), undefined);
});

test("scripts/sbom.mjs generates valid, deterministic CycloneDX 1.5 JSON with strict license and dependency integrity (RD.2, AC 18)", (context) => {
  const bomA = generateSbom({ root });
  const bomB = generateSbom({ root });

  assert.equal(bomA.bomFormat, "CycloneDX");
  assert.equal(bomA.specVersion, "1.5");
  assert.equal(bomA.version, 1);
  assert.match(bomA.serialNumber, /^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(JSON.stringify(bomA), JSON.stringify(bomB), "SBOM output must be deterministic across runs");

  // Root metadata component and license compliance.
  assert.equal(bomA.metadata.component.type, "application");
  assert.equal(bomA.metadata.component.name, "open-workspace");
  assert.ok(bomA.metadata.component.version);
  assert.equal(bomA.metadata.component.purl, packageUrl("open-workspace", bomA.metadata.component.version));
  assert.deepEqual(bomA.metadata.component.licenses, [{ license: { id: "Apache-2.0" } }]);
  assertValidCycloneDxLicenses(bomA.metadata.component.licenses, bomA.metadata.component.purl);

  // Components cover every workspace package and every resolved lockfile package, with strict CycloneDX 1.5 licenses.
  const lockCount = parseLockfilePackages(readFileSync(join(root, "pnpm-lock.yaml"), "utf8")).size;
  const wsCount = workspacePackages(root).length;
  assert.ok(bomA.components.length >= lockCount + wsCount, "SBOM must include all workspace and lockfile packages");

  const seenPurls = new Set();
  for (const component of bomA.components) {
    assert.ok(component.name, "component must have name");
    assert.ok(component.version, `${component.name} must have version`);
    assert.match(component.purl, /^pkg:(npm|cargo)\/.+@.+$/, `${component.name} must have a valid package URL`);
    assert.ok(!seenPurls.has(component.purl), `duplicate purl: ${component.purl}`);
    seenPurls.add(component.purl);
    assertValidCycloneDxLicenses(component.licenses, component.purl);
  }

  // 100% referential integrity across dependencies[].ref and dependencies[].dependsOn[].
  assertDependencyReferentialIntegrity(bomA);
  const rootDeps = bomA.dependencies.find((entry) => entry.ref === bomA.metadata.component["bom-ref"]);
  assert.ok(rootDeps && rootDeps.dependsOn.length >= wsCount, "root dependencies must list workspace packages");

  // Production mode excludes devDependencies while keeping runtime packages and 100% referential integrity.
  const prodBom = generateSbom({ root, prod: true });
  assert.ok(prodBom.components.length < bomA.components.length);
  assert.equal(prodBom.components.some((c) => c.group === "@playwright"), false);
  assert.equal(prodBom.components.some((c) => c.name === "fastify"), true);
  const tantivy = prodBom.components.find(c => c.purl.startsWith("pkg:cargo/tantivy@"));
  assert.deepEqual(tantivy.licenses, [{ license: { id: "MIT" } }]);
  assert.equal(tantivy.hashes[0].alg, "SHA-256");
  assert.match(tantivy.hashes[0].content, /^[a-f0-9]{64}$/);
  assert.ok(prodBom.dependencies.find(entry => entry.ref.startsWith("pkg:cargo/ow-engine-search@")).dependsOn.includes(tantivy.purl));
  assertDependencyReferentialIntegrity(prodBom);

  // CLI execution writes valid JSON and contains zero secrets, tokens, or host paths.
  const tempDir = mkdtempSync(join(tmpdir(), "open-workspace-sbom-"));
  context.after(() => rmSync(tempDir, { recursive: true, force: true }));
  const outFile = join(tempDir, "open-workspace.sbom.cdx.json");
  execFileSync(process.execPath, [sbomScript, "--out", outFile], { cwd: root, encoding: "utf8" });
  const raw = readFileSync(outFile, "utf8");
  const cliBom = JSON.parse(raw);
  assert.equal(cliBom.serialNumber, bomA.serialNumber);

  // Must not leak absolute host paths, secrets, tokens, or bundled Univer license payload.
  assert.doesNotMatch(raw, /\/Users\/|\/home\/|C:\\\\Users\\\\/i);
  assert.doesNotMatch(raw, /WORKSPACE_SECRET|NPM_TOKEN|GITHUB_TOKEN|BEGIN PRIVATE KEY|ghp_[A-Za-z0-9]{20,}/);
  const browserLicenseFile = join(root, "platform/core/src/license.ts");
  if (existsSync(browserLicenseFile)) {
    const tokenMatch = /"([A-Za-z0-9+/=]{64,})"/.exec(readFileSync(browserLicenseFile, "utf8"));
    if (tokenMatch) {
      assert.equal(raw.includes(tokenMatch[1]), false, "SBOM must never embed Univer license keys");
    }
  }
});

test("scripts/sbom.mjs prunes unresolved optional or skipped peer refs from dependencies", (context) => {
  const fixture = mkdtempSync(join(tmpdir(), "open-workspace-sbom-fixture-"));
  context.after(() => rmSync(fixture, { recursive: true, force: true }));

  writeFileSync(join(fixture, "package.json"), JSON.stringify({ name: "fixture-app", version: "1.0.0", license: "Apache-2.0" }));
  writeFileSync(join(fixture, "pnpm-workspace.yaml"), "packages:\n  - packages/*\n");
  mkdirSync(join(fixture, "packages/a"), { recursive: true });
  writeFileSync(join(fixture, "packages/a/package.json"), JSON.stringify({ name: "@fixture/a", version: "0.1.0", license: "Apache-2.0" }));
  mkdirSync(join(fixture, "node_modules/real-pkg"), { recursive: true });
  writeFileSync(join(fixture, "node_modules/real-pkg/package.json"), JSON.stringify({ name: "real-pkg", version: "1.2.3", license: "MIT" }));
  writeFileSync(join(fixture, "pnpm-lock.yaml"), [
    "---",
    "lockfileVersion: '9.0'",
    "packages:",
    "  pnpm@12.0.0:",
    "    hasBin: true",
    "---",
    "lockfileVersion: '9.0'",
    "",
    "importers:",
    "",
    "  .:",
    "    dependencies:",
    "      real-pkg:",
    "        specifier: 1.2.3",
    "        version: 1.2.3",
    "      skipped-optional:",
    "        specifier: 9.9.9",
    "        version: 9.9.9",
    "  packages/a:",
    "    dependencies:",
    "      dangling-link:",
    "        specifier: workspace:*",
    "        version: link:../does-not-exist",
    "",
    "packages:",
    "",
    "  real-pkg@1.2.3:",
    "    resolution: {integrity: sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==}",
    "",
    "snapshots:",
    "",
    "  real-pkg@1.2.3:",
    "    optionalDependencies:",
    "      missing-optional-peer: 2.0.0",
    "",
  ].join("\n"));

  const bom = generateSbom({ root: fixture });
  assertDependencyReferentialIntegrity(bom);
  const pkgDeps = bom.dependencies.find((entry) => entry.ref === "pkg:npm/real-pkg@1.2.3");
  assert.ok(pkgDeps);
  assert.equal(pkgDeps.dependsOn, undefined, "unresolved optional peer must be pruned");
});

test("scripts/sbom.mjs produces identical SBOM and MIT licenses on Linux when macOS-only fsevents is absent", (context) => {
  const base = mkdtempSync(join(tmpdir(), "open-workspace-sbom-cross-os-"));
  context.after(() => rmSync(base, { recursive: true, force: true }));

  const createFixture = (name, installFsevents) => {
    const dir = join(base, name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "cross-os-app", version: "1.0.0", license: "Apache-2.0" }));
    writeFileSync(join(dir, "pnpm-workspace.yaml"), "packages:\n  - packages/*\n");
    writeFileSync(join(dir, "pnpm-lock.yaml"), [
      "lockfileVersion: '9.0'",
      "",
      "importers:",
      "",
      "  .:",
      "    dependencies:",
      "      chokidar:",
      "        specifier: 3.6.0",
      "        version: 3.6.0",
      "",
      "packages:",
      "",
      "  chokidar@3.6.0:",
      "    resolution: {integrity: sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==}",
      "",
      "  fsevents@2.3.2:",
      "    resolution: {integrity: sha512-BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB==}",
      "    os: [darwin]",
      "",
      "  fsevents@2.3.3:",
      "    resolution: {integrity: sha512-CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC==}",
      "    os: [darwin]",
      "",
      "snapshots:",
      "",
      "  chokidar@3.6.0:",
      "    optionalDependencies:",
      "      fsevents: 2.3.3",
      "",
      "  fsevents@2.3.2: {}",
      "",
      "  fsevents@2.3.3: {}",
      "",
    ].join("\n"));

    mkdirSync(join(dir, "node_modules/.pnpm/chokidar@3.6.0/node_modules/chokidar"), { recursive: true });
    writeFileSync(
      join(dir, "node_modules/.pnpm/chokidar@3.6.0/node_modules/chokidar/package.json"),
      JSON.stringify({ name: "chokidar", version: "3.6.0", license: "MIT" }),
    );
    if (installFsevents) {
      for (const ver of ["2.3.2", "2.3.3"]) {
        const fsDir = join(dir, `node_modules/.pnpm/fsevents@${ver}/node_modules/fsevents`);
        mkdirSync(fsDir, { recursive: true });
        writeFileSync(join(fsDir, "package.json"), JSON.stringify({ name: "fsevents", version: ver, license: "MIT" }));
      }
    }
    return dir;
  };

  const linuxBom = generateSbom({ root: createFixture("linux", false) });
  const macosBom = generateSbom({ root: createFixture("macos", true) });

  assertDependencyReferentialIntegrity(linuxBom);
  for (const component of linuxBom.components) {
    assertValidCycloneDxLicenses(component.licenses, component.purl);
  }
  for (const ver of ["2.3.2", "2.3.3"]) {
    const fsevents = linuxBom.components.find((c) => c.purl === `pkg:npm/fsevents@${ver}`);
    assert.ok(fsevents, `expected fsevents@${ver} in Linux SBOM`);
    assert.deepEqual(fsevents.licenses, [{ license: { id: "MIT" } }]);
    assert.equal(fsevents.scope, "optional");
  }
  assert.equal(linuxBom.serialNumber, macosBom.serialNumber, "serialNumber must be identical on Linux and macOS");
  assert.equal(JSON.stringify(linuxBom), JSON.stringify(macosBom), "SBOM output must be byte-for-byte identical across OSes");
});

test(".github/workflows/release.yml validates version, isolates dry_run, prevents races, and signs releases (RD.2, AC 18)", () => {
  const path = join(root, ".github/workflows/release.yml");
  assert.ok(existsSync(path), ".github/workflows/release.yml must exist");
  const yaml = readFileSync(path, "utf8").replace(/\r\n/g, "\n");

  // Triggers, tag-scoped concurrency, and dry-run/version inputs.
  assert.match(yaml, /tags:\s*\n\s*-\s*["']?v\*["']?/);
  assert.match(yaml, /release:\s*\n\s*types:\s*\[published\]/);
  assert.match(yaml, /workflow_dispatch:/);
  assert.match(yaml, /dry_run:/);
  assert.match(yaml, /concurrency:\s*\n\s+group:\s*release-\$\{\{/);
  assert.match(yaml, /cancel-in-progress:\s*false/);

  // Strict VERSION / TAG validation and Owner Decision A5 semver gate in Resolve release version.
  assert.match(yaml, /name:\s*Resolve release version/);
  assert.match(yaml, /\^\[0-9A-Za-z\._-\]\+\$/);
  assert.match(yaml, /\^v\[1-9\]\[0-9\]\*\\\.\(0\|\[1-9\]\[0-9\]\*\)\\\.\(0\|\[1-9\]\[0-9\]\*\)\$/);
  assert.match(yaml, /stable_v1_plus:\s*\$\{\{\s*steps\.meta\.outputs\.stable_v1_plus\s*\}\}/);

  // workflow_dispatch uses -dry-run. only for DRY_RUN=true and -manual. / INPUT_VERSION otherwise.
  assert.match(yaml, /INPUT_VERSION:/);
  assert.match(yaml, /-manual\./);

  // Only the gated registry step may receive the token or publish a package.
  const publish = yaml.match(/^      - name: Publish platform bindings and the typed client to the public registry\n(?: {8}.*\n)+/m)?.[0];
  assert.ok(publish, "The release must publish both native bindings and the typed client.");
  assert.doesNotMatch(yaml.replace(publish, ""), /NPM_TOKEN|NODE_AUTH_TOKEN|npm publish/);
  assert.match(
    publish,
    /\n\s+if:\s*env\.DRY_RUN != 'true' && github\.event_name == 'release'\n\s+env:\n\s+NODE_AUTH_TOKEN:\s*\$\{\{\s*secrets\.NPM_TOKEN\s*\}\}/,
  );

  // The native matrix supplies one package directory and a standalone binary per target.
  assert.match(yaml, /pattern: engine-\*\n\s+path: engines\/dist\n\s+merge-multiple: true/);
  assert.match(yaml, /for package in engines\/dist\/\*\/; do\n\s+npm pack "\.\/\$package" --pack-destination dist\/release/);
  assert.match(yaml, /sha256sum .* \*\.tgz \*\.node > SHA256SUMS/);
  assert.match(publish, /for package in dist\/release\/universpace-engine-\*\.tgz; do\n\s+npm publish "\$package" --access public\n\s+done/);

  // Deterministic tar.gz without wall-clock gzip headers.
  assert.match(yaml, /GZIP=-n|--use-compress-program=["']gzip -n["']/);

  // dry_run isolation: live signing, attestations, release upload, and npm publish are gated on DRY_RUN != 'true'.
  assert.match(yaml, /DRY_RUN:\s*\$\{\{\s*github\.event_name == 'workflow_dispatch' && inputs\.dry_run == true && 'true' \|\| 'false'\s*\}\}/);
  assert.match(yaml, /name:\s*Sign release bundle, SBOM, and checksums with Sigstore keyless OIDC\n\s+if:\s*env\.DRY_RUN != 'true'/);
  assert.match(yaml, /name:\s*Attest build provenance for release artifacts\n\s+if:\s*env\.DRY_RUN != 'true'/);
  assert.match(yaml, /name:\s*Attest CycloneDX SBOM for release artifacts\n\s+if:\s*env\.DRY_RUN != 'true'/);
  assert.match(yaml, /name:\s*Attach release bundle, SBOM, checksums, signatures, and client to the GitHub Release\n\s+if:\s*env\.DRY_RUN != 'true'/);

  // Tag-push draft guard skips already-published releases and creates a draft release if missing.
  assert.match(yaml, /--json isDraft --jq \.isDraft/);
  assert.match(yaml, /gh release create "\$TAG" --generate-notes --draft/);
  assert.match(yaml, /gh release upload "\$TAG" dist\/release\/\* --clobber/);

  // Existing typed client workflow preserved (X3 / AGT-09).
  assert.match(yaml, /pnpm build:client/);
  assert.match(yaml, /pnpm test:client/);
  assert.match(publish, /npm publish packages\/client\/dist\/\*\.tgz --access public/);

  // Required OIDC and attestation permissions, SBOM, checksums, Sigstore new bundle format, and GitHub attestations.
  assert.match(yaml, /id-token:\s*write/);
  assert.match(yaml, /attestations:\s*write/);
  assert.match(yaml, /pnpm sbom --out dist\/open-workspace\.sbom\.cdx\.json/);
  assert.match(yaml, /SHA256SUMS/);
  assert.match(yaml, /cosign sign-blob --yes --new-bundle-format/);
  assert.match(yaml, /cosign verify-blob \\\n\s+--new-bundle-format/);
  assert.match(yaml, /cosign sign --yes --new-bundle-format/);
  assert.match(yaml, /actions\/attest-build-provenance@v2/);
  assert.match(yaml, /actions\/attest-sbom@v2/);

  // Owner Decision A5: container-image gated strictly to published release + stable_v1_plus (never tag push).
  const containerSection = yaml.split("container-image:")[1];
  assert.ok(containerSection, "container-image job must exist");
  assert.match(containerSection, /github\.event_name == 'release' && needs\.release-artifacts\.outputs\.stable_v1_plus == 'true'/);
  assert.doesNotMatch(containerSection, /github\.event_name == 'push'/);
});
