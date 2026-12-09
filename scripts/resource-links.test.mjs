import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { verifyResourceLinks } from "./resource-links.mjs";

function withTempWorkspace(run) {
  const dir = mkdtempSync(join(tmpdir(), "ow-resource-links-check-"));
  try {
    return run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("verifyResourceLinks refuses a declared pattern without a resolver", () => {
  withTempWorkspace((dir) => {
    mkdirSync(join(dir, "modules", "demo", "client"), { recursive: true });
    writeFileSync(
      join(dir, "modules", "demo", "client", "index.ts"),
      `export const app = { id: "demo", resourceLinks: [{ module: "demo", patterns: ["#/demo/:id"], types: ["demo.item"] }] };`,
    );
    const result = verifyResourceLinks(dir);
    assert.equal(result.ok, false);
    assert.match(result.problems[0], /without registering a RESOURCE_LINKS resolver/);
  });
});

test("verifyResourceLinks refuses a resolver without a restricted-reader test", () => {
  withTempWorkspace((dir) => {
    mkdirSync(join(dir, "modules", "demo", "server"), { recursive: true });
    writeFileSync(
      join(dir, "modules", "demo", "server", "index.ts"),
      `import { RESOURCE_LINKS } from "@open-workspace/server-core/resource-links";
       export function start(s) { s.find(RESOURCE_LINKS)?.register({ declaration: { module: "demo", patterns: ["#/demo/:id"], types: ["demo.item"] }, async resolve() { return []; } }); }`,
    );
    const result = verifyResourceLinks(dir);
    assert.equal(result.ok, false);
    assert.match(result.problems[0], /without a test verifying that a restricted reader receives "restricted"/);
  });
});

test("verifyResourceLinks passes when declaration, resolver, and restricted-reader test all exist", () => {
  withTempWorkspace((dir) => {
    mkdirSync(join(dir, "modules", "demo", "client"), { recursive: true });
    mkdirSync(join(dir, "modules", "demo", "server"), { recursive: true });
    writeFileSync(
      join(dir, "modules", "demo", "client", "index.ts"),
      `export const app = { id: "demo", resourceLinks: [{ module: "demo", patterns: ["#/demo/:id"], types: ["demo.item"] }] };`,
    );
    writeFileSync(
      join(dir, "modules", "demo", "server", "index.ts"),
      `import { RESOURCE_LINKS } from "@open-workspace/server-core/resource-links";
       export function start(s) { s.find(RESOURCE_LINKS)?.register({ declaration: { module: "demo", patterns: ["#/demo/:id"], types: ["demo.item"] }, async resolve() { return []; } }); }`,
    );
    writeFileSync(
      join(dir, "modules", "demo", "server", "resource-links.test.ts"),
      `import { RESOURCE_LINKS } from "@open-workspace/server-core/resource-links";
       // verifies restricted reader receives state: "restricted"`,
    );
    const result = verifyResourceLinks(dir);
    assert.equal(result.ok, true);
    assert.equal(result.declaredCount, 1);
    assert.equal(result.resolverCount, 1);
  });
});
