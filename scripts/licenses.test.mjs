import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { engineCrates } from "./engine-licenses.mjs";
import { audit, auditCrates, notices, permitted } from "./licenses.mjs";

/* The license rule of decision 0019 (scripts/licenses.mjs), on listings shaped like pnpm's. */

test("permissive licenses, fonts and data with attribution are allowed", () => {
  for (const id of ["MIT", "Apache-2.0", "ISC", "BSD-3-Clause", "BlueOak-1.0.0", "0BSD", "OFL-1.1", "CC-BY-4.0", "MPL-2.0"]) {
    assert.equal(permitted(id), true, id);
  }
});

test("terms that forbid commercial use, source-available terms and strong copyleft are refused", () => {
  for (const id of ["CC-BY-NC-4.0", "PolyForm-Noncommercial-1.0.0", "BUSL-1.1", "SSPL-1.0", "Elastic-2.0", "AGPL-3.0-only", "GPL-3.0-or-later", "GPL-2.0+", "LGPL-3.0-or-later", "UNLICENSED", "SEE LICENSE IN LICENSE.md", "Unknown", "", undefined]) {
    assert.equal(permitted(id), false, String(id));
  }
});

test("an expression is read as SPDX reads it", () => {
  assert.equal(permitted("(MIT OR GPL-3.0-only)"), true);
  assert.equal(permitted("(GPL-3.0-only OR MIT)"), true);
  assert.equal(permitted("MIT AND Zlib"), true);
  assert.equal(permitted("MIT AND CC-BY-NC-4.0"), false);
  assert.equal(permitted("(MIT AND BSD-3-Clause) OR AGPL-3.0-only"), true);
  assert.equal(permitted("Apache-2.0 WITH LLVM-exception"), true);
  assert.equal(permitted("GPL-2.0-only WITH Classpath-exception-2.0"), false);
  assert.equal(permitted("(MIT"), false);
  assert.equal(permitted("MIT OR"), false);
});

test("Univer's packages are left to Univer's terms, and everything else is reported by name", () => {
  const listing = {
    MIT: [{ name: "react", versions: ["19.2.4"] }],
    Unknown: [{ name: "@univerjs-pro/collaboration-service", versions: ["1.5.2"] }, { name: "left-pad", versions: ["1.0.0"] }],
    "Univer Office SDK Licensing": [{ name: "@univerjs-pro/sheets-print", versions: ["1.5.2"] }],
    "CC-BY-NC-4.0": [{ name: "some-model-data", versions: ["2.0.0", "2.1.0"] }],
  };
  assert.deepEqual(audit(listing), ["left-pad@1.0.0: Unknown", "some-model-data@2.0.0, 2.1.0: CC-BY-NC-4.0"]);
});

test("the notices carry each package's own license texts", (context) => {
  const root = mkdtempSync(join(tmpdir(), "workspace-licenses-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "a"));
  writeFileSync(join(root, "a", "LICENSE"), "Copyright A\n");
  writeFileSync(join(root, "a", "NOTICE.md"), "Notice A\n");
  writeFileSync(join(root, "a", "index.js"), "");
  mkdirSync(join(root, "c"));
  writeFileSync(join(root, "c", "LICENSE"), "Copyright A\n");
  writeFileSync(join(root, "c", "NOTICE.md"), "Notice A\n");
  const text = notices({
    MIT: [{ name: "a", versions: ["1.0.0"], paths: [join(root, "a")] }, { name: "c", versions: ["3.0.0"], paths: [join(root, "c")] }],
    "Apache-2.0": [{ name: "b", versions: ["2.0.0"], paths: [] }],
  });
  assert.match(text, /a 1\.0\.0: MIT\nc 3\.0\.0: MIT\n\nCopyright A\n\nNotice A\n/);
  assert.equal(text.match(/Copyright A/g).length, 1);
  assert.match(text, /b 2\.0\.0: Apache-2\.0\n/);
  assert.ok(text.indexOf("a 1.0.0") < text.indexOf("b 2.0.0"));
});

test("SRC-012 checks the locked crates offline and includes their notices", () => {
  const crates = engineCrates(fileURLToPath(new URL("..", import.meta.url)));
  assert.deepEqual(auditCrates(crates), []);
  for (const license of ["GPL-3.0-only", "BUSL-1.1", "MIT AND LGPL-2.1-only", "MPL-2.0", "unknown"]) {
    assert.deepEqual(auditCrates([{ name: "example", version: "1", license }]), ["cargo:example@1: " + license]);
  }
  assert.deepEqual(auditCrates([{ license: "MIT OR LGPL-2.1-only" }]), []);
  const text = notices({}, crates);
  assert.match(text, /cargo:tantivy [\d.]+: MIT/);
  assert.match(text, /cargo:napi [\d.]+: MIT/);
  assert.ok(crates.every(crate => crate.engine || crate.texts.length && crate.texts.every(body => text.includes(body))));
});
