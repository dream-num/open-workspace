import assert from "node:assert/strict";
import { test } from "node:test";
import { isGrantAct, isGrantResourceKind } from "@open-workspace/core/grant";
import { CAPABILITIES, type CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import { PLATFORM_API } from "@open-workspace/server-core/module";
import { installed } from "./server.ts";
import { accountsServer } from "./testing.ts";

test("module capabilities declare their grantable acts and resources (AGP-024, AGP-025)", async (context) => {
  let registry!: CapabilityRegistry;
  await accountsServer(context, {}, [...installed, {
    manifest: { id: "grantcheck", version: "0.0.0", platform: PLATFORM_API, requires: [CAPABILITIES] },
    start(_host, services) {
      registry = services.get(CAPABILITIES);
      return {};
    },
  }]);
  const catalog = registry.definitions();
  const actsOf = (id: string) => catalog.find(entry => entry.id === id)?.acts;
  for (const id of ["drive.source.mount", "drive.drive.member.add", "drive.admin.drive.member.add"]) {
    assert.equal(actsOf(id)?.[0]?.undo, undefined, `${id} can return an existing mount or membership`);
  }
  assert.equal(actsOf("drive.file.read")?.[0]?.act, "read");
  assert.deepEqual(actsOf("office.sheet.write"), [{ act: "edit", resource: "drive.file" }]);
  assert.deepEqual(actsOf("office.tool.submit"), [{ act: "edit", resource: "drive.file" }]);
  assert.deepEqual(actsOf("office.page.render"), [{ act: "preview", resource: "office.input", reaches: ["outside"] }]);
  assert.deepEqual(actsOf("office.sheet.import.preview"), [{ act: "preview", resource: "office.input" }]);
  assert.deepEqual(actsOf("drive.file.update"), [
    { act: "edit", resource: "drive.file" },
    { act: "move", resource: "drive.file", when: "folder" },
  ]);
  assert.deepEqual(actsOf("drive.folder.create"), [
    { act: "create", resource: "drive.folder", undo: "drive.file.trash" },
    { act: "create", resource: "drive.drive", when: "project" },
  ]);
  assert.deepEqual(actsOf("drive.admin.owner.transfer"), [
    { act: "transfer_ownership", resource: "organization.member", reaches: ["people"] },
  ]);
  for (const module of ["drive", "office", "exchange", "sites", "knowledge"]) {
    await context.test(module, (subtest) => {
      const entries = catalog.filter(entry => entry.module === module);
      assert.ok(entries.length, module);
      for (const { id, acts, input } of entries) {
        assert.ok(acts && Array.isArray(acts) && acts.length > 0, id);
        for (const { act, resource, when, undo } of acts) {
          assert.ok(isGrantAct(act), `${id}: ${act}`);
          assert.ok(isGrantResourceKind(resource), `${id}: ${resource}`);
          if (when !== undefined) assert.ok(Object.hasOwn(input.properties ?? {}, when), `${id}: ${when}`);
          if (undo !== undefined) assert.ok(catalog.some(entry => entry.id === undo && entry.kind === "command"), `${id}: ${undo}`);
        }
      }
      subtest.diagnostic(`${entries.length} capabilities, ${entries.filter(entry => entry.acts!.length > 1).length} with multiple acts`);
    });
  }
});
