import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { generateSbom, packageUrl, parseLockfilePackages, toCycloneDxLicenses } from "./sbom.mjs";
import { workspacePackages } from "./workspace.mjs";

/* RD.1 (Apache-2.0) and RD.2 (security process, EU CRA runbook, CycloneDX 1.5 SBOM, signed releases — AC 18). */

const root = fileURLToPath(new URL("..", import.meta.url));
const sbomScript = fileURLToPath(new URL("sbom.mjs", import.meta.url));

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

test("packageUrl and toCycloneDxLicenses normalize npm names and license forms cleanly", () => {
  assert.equal(packageUrl("react", "19.2.4"), "pkg:npm/react@19.2.4");
  assert.equal(packageUrl("@open-workspace/core", "0.0.0"), "pkg:npm/%40open-workspace/core@0.0.0");

  assert.deepEqual(toCycloneDxLicenses("Apache-2.0"), [{ license: { id: "Apache-2.0" } }]);
  assert.deepEqual(toCycloneDxLicenses("(AFL-2.1 OR BSD-3-Clause)"), [{ expression: "(AFL-2.1 OR BSD-3-Clause)" }]);
  assert.deepEqual(toCycloneDxLicenses("Univer Office SDK Licensing"), [{ license: { name: "Univer Office SDK Licensing" } }]);
  assert.deepEqual(toCycloneDxLicenses([{ type: "MIT", url: "https://example.invalid" }]), [{ license: { id: "MIT" } }]);
  assert.deepEqual(toCycloneDxLicenses(undefined, "@univerjs-pro/collaboration-service"), [
    { license: { name: "Univer Office SDK Licensing" } },
  ]);
  assert.equal(toCycloneDxLicenses(undefined, "some-other-pkg"), undefined);
});

test("scripts/sbom.mjs generates valid, deterministic CycloneDX 1.5 JSON without secrets (RD.2, AC 18)", (context) => {
  const bomA = generateSbom({ root });
  const bomB = generateSbom({ root });

  assert.equal(bomA.bomFormat, "CycloneDX");
  assert.equal(bomA.specVersion, "1.5");
  assert.equal(bomA.version, 1);
  assert.match(bomA.serialNumber, /^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(JSON.stringify(bomA), JSON.stringify(bomB), "SBOM output must be deterministic across runs");

  // Root metadata component.
  assert.equal(bomA.metadata.component.type, "application");
  assert.equal(bomA.metadata.component.name, "open-workspace");
  assert.ok(bomA.metadata.component.version);
  assert.equal(bomA.metadata.component.purl, packageUrl("open-workspace", bomA.metadata.component.version));
  assert.deepEqual(bomA.metadata.component.licenses, [{ license: { id: "Apache-2.0" } }]);

  // Components cover every workspace package and every resolved lockfile package.
  const lockCount = parseLockfilePackages(readFileSync(join(root, "pnpm-lock.yaml"), "utf8")).size;
  const wsCount = workspacePackages(root).length;
  assert.ok(bomA.components.length >= lockCount + wsCount, "SBOM must include all workspace and lockfile packages");

  const seenPurls = new Set();
  for (const component of bomA.components) {
    assert.ok(component.name, "component must have name");
    assert.ok(component.version, `${component.name} must have version`);
    assert.match(component.purl, /^pkg:npm\/.+@.+$/, `${component.name} must have valid npm purl`);
    assert.ok(!seenPurls.has(component.purl), `duplicate purl: ${component.purl}`);
    seenPurls.add(component.purl);
    assert.ok(Array.isArray(component.licenses) && component.licenses.length > 0, `${component.purl} must include licenses`);
  }

  // Dependency graph includes root component and references valid bom-refs.
  assert.ok(Array.isArray(bomA.dependencies) && bomA.dependencies.length > 0);
  const rootDeps = bomA.dependencies.find((entry) => entry.ref === bomA.metadata.component["bom-ref"]);
  assert.ok(rootDeps && rootDeps.dependsOn.length >= wsCount, "root dependencies must list workspace packages");

  // Production mode excludes devDependencies while keeping runtime packages.
  const prodBom = generateSbom({ root, prod: true });
  assert.ok(prodBom.components.length < bomA.components.length);
  assert.equal(prodBom.components.some((c) => c.group === "@playwright"), false);
  assert.equal(prodBom.components.some((c) => c.name === "fastify"), true);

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

test(".github/workflows/release.yml generates CycloneDX SBOM, checksums, and Sigstore/GitHub signatures (RD.2, AC 18)", () => {
  const path = join(root, ".github/workflows/release.yml");
  assert.ok(existsSync(path), ".github/workflows/release.yml must exist");
  const yaml = readFileSync(path, "utf8");

  // Triggers and dry-run support.
  assert.match(yaml, /tags:\s*\n\s*-\s*["']?v\*["']?/);
  assert.match(yaml, /workflow_dispatch:/);
  assert.match(yaml, /dry_run:/);

  // Required OIDC and attestation permissions.
  assert.match(yaml, /id-token:\s*write/);
  assert.match(yaml, /attestations:\s*write/);

  // SBOM, checksums, Sigstore signing, and GitHub attestations.
  assert.match(yaml, /pnpm sbom --out dist\/open-workspace\.sbom\.cdx\.json/);
  assert.match(yaml, /SHA256SUMS/);
  assert.match(yaml, /cosign sign-blob/);
  assert.match(yaml, /cosign sign /);
  assert.match(yaml, /actions\/attest-build-provenance@v2/);
  assert.match(yaml, /actions\/attest-sbom@v2/);

  // Owner Decision A5: container images must not auto-publish before v1.0.
  assert.match(yaml, /!startsWith\(.*'v0\.'\)/);
});
