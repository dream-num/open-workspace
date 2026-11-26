import assert from "node:assert/strict";
import { test } from "node:test";
import { actConditionProblems, type CatalogEntry } from "@open-workspace/core/capability";
import { isGrantAct, isGrantResourceKind } from "@open-workspace/core/grant";
import { installed } from "./server.ts";
import { accountsServer } from "./testing.ts";

const communication = ["mail", "mailfixture", "calendar", "todos", "contacts", "chat", "meet", "rtc"];

test("communication capabilities publish grantable acts and registered undo commands", async context => {
  const available = installed.filter(({ manifest }) => manifest.id === "organization" || communication.includes(manifest.id));
  const { call, capability, person } = await accountsServer(context, { WORKSPACE_TESTING: "1" }, available);
  const owner = await person("ada", "owner");
  const modules = await capability("workspace.module.list", {}, owner);
  assert.equal(modules.status, 200);
  const contacts = modules.body.find((module: { id: string }) => module.id === "contacts");
  const response = await call("GET", "/workspace-api/capabilities", undefined, owner);
  assert.equal(response.status, 200);
  const catalog = response.body as CatalogEntry[];
  const commands = new Set(catalog.filter(entry => entry.kind === "command").map(entry => entry.id));
  for (const module of communication) {
    await context.test(module, () => {
      const definitions = catalog.filter(entry => entry.module === module);
      if (module === "contacts") assert.equal(contacts.state, definitions.length ? "running" : "planned");
      else assert.ok(definitions.length);
      for (const { id, input, acts } of definitions) {
        assert.ok(acts?.length, id);
        assert.deepEqual(actConditionProblems(acts, input), [], id);
        for (const { act, resource, undo } of acts) {
          assert.ok(isGrantAct(act), id);
          assert.ok(isGrantResourceKind(resource), id);
          if (undo) assert.ok(commands.has(undo), `${id} names ${undo} as its undo command`);
        }
      }
    });
  }
  assert.deepEqual(catalog.find(entry => entry.id === "mailfixture.provider.point")?.acts, [{ act: "edit", resource: "test.fixture" }]);
  const conditions = (id: string) => catalog.find(entry => entry.id === id)?.acts
    ?.filter(entry => entry.when !== undefined).map(({ act, when }) => [act, when]);
  assert.deepEqual(conditions("chat.message.send"), [["reply", "thread"]]);
  assert.deepEqual(conditions("chat.voice.send"), []);
  assert.deepEqual(conditions("calendar.event.create"), [["change_guests", "attendees"], ["send_invitation", "attendees"]]);
  assert.deepEqual(conditions("calendar.event.update"), [
    ["change_guests", "attendees"], ["send_invitation", "attendees"], ["send_invitation", "time"], ["send_invitation", "recurrence"],
  ]);
  assert.deepEqual(conditions("calendar.event.delete"), []);
});
