import assert from "node:assert/strict";
import { test } from "node:test";
import type { CatalogEntry } from "@open-workspace/core/capability";
import { isGrantAct, isGrantResourceKind } from "@open-workspace/core/grant";
import { accountsServer } from "./testing.ts";

test("Contacts declares the grantable act and resource of every registered capability", async context => {
  const { call, capability, person } = await accountsServer(context);
  const owner = await person("ada", "owner");
  const modules = await capability("workspace.module.list", {}, owner);
  assert.equal(modules.status, 200);
  const contacts = modules.body.find((module: { id: string }) => module.id === "contacts");
  const response = await call("GET", "/workspace-api/capabilities", undefined, owner);
  assert.equal(response.status, 200);
  const definitions = (response.body as CatalogEntry[]).filter(entry => entry.module === "contacts");
  assert.equal(contacts.state, definitions.length ? "running" : "planned");
  for (const { id, acts } of definitions) {
    assert.ok(acts, id);
    assert.ok(isGrantAct(acts.act), id);
    assert.ok(isGrantResourceKind(acts.resource), id);
  }
});
