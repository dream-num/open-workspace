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
  assert.equal(catalog.find(entry => entry.id === "drive.file.read")?.acts?.act, "read");
  assert.equal(catalog.find(entry => entry.id === "office.sheet.write")?.acts?.act, "edit");
  for (const module of ["drive", "office", "exchange", "sites", "knowledge"]) {
    await context.test(module, () => {
      const entries = catalog.filter(entry => entry.module === module);
      assert.ok(entries.length, module);
      for (const { id, acts } of entries) {
        assert.ok(acts, id);
        assert.ok(isGrantAct(acts.act), id);
        assert.ok(isGrantResourceKind(acts.resource), id);
        if (acts.undo) assert.ok(catalog.some(entry => entry.id === acts.undo && entry.kind === "command"), id);
      }
    });
  }
});
