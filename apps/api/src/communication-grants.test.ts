import assert from "node:assert/strict";
import { test } from "node:test";
import type { CatalogEntry } from "@open-workspace/core/capability";
import { isGrantAct, isGrantResourceKind } from "@open-workspace/core/grant";
import { installed } from "./server.ts";
import { accountsServer } from "./testing.ts";

test("Contacts and RTC declare the grantable act and resource of every registered capability", async context => {
  const available = installed.filter(({ manifest }) => ["contacts", "organization", "rtc"].includes(manifest.id));
  const { call, capability, person } = await accountsServer(context, {}, available);
  const owner = await person("ada", "owner");
  const modules = await capability("workspace.module.list", {}, owner);
  assert.equal(modules.status, 200);
  const contacts = modules.body.find((module: { id: string }) => module.id === "contacts");
  const response = await call("GET", "/workspace-api/capabilities", undefined, owner);
  assert.equal(response.status, 200);
  const catalog = response.body as CatalogEntry[];
  for (const module of ["contacts", "rtc"]) {
    await context.test(module, () => {
      const definitions = catalog.filter(entry => entry.module === module);
      if (module === "contacts") assert.equal(contacts.state, definitions.length ? "running" : "planned");
      else assert.ok(definitions.length);
      for (const { id, acts } of definitions) {
        assert.ok(acts, id);
        assert.ok(isGrantAct(acts.act), id);
        assert.ok(isGrantResourceKind(acts.resource), id);
      }
    });
  }
});
