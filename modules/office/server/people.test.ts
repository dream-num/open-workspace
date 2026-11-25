import assert from "node:assert/strict";
import { test } from "node:test";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type { ServiceAccounts } from "@open-workspace/server-core/service-accounts";
import { appName, peopleOf } from "./people.ts";

const directory = { async people(_workspace: string, ids: string[]) { return ids.filter((id) => id === "ada").map((id) => ({ id, name: "Ada", email: "ada@example.com" })); } } as unknown as Memberships;
const asked: string[][] = [];
const serviceAccounts: ServiceAccounts = {
  async of() { return undefined; },
  async people(workspace, ids) {
    asked.push(ids);
    return workspace === "acme" ? ids.filter((id) => id === "sa-1").map((id) => ({ id, name: "Invoices import" })) : [];
  },
};

test("the editors name a service account's change by its name, marked as an app, and a person as the directory does (K6, AGT-25)", async () => {
  const people = peopleOf(directory, serviceAccounts);
  assert.deepEqual(await people("acme", ["ada", "sa-1", "nobody"]), [
    { id: "ada", name: "Ada", email: "ada@example.com" },
    { id: "sa-1", name: "Invoices import (app)" },
  ]);
  // Only those the directory does not know are asked about, and an organization's accounts are its own.
  assert.deepEqual(asked.at(-1), ["sa-1", "nobody"]);
  assert.deepEqual(await people("elsewhere", ["sa-1"]), []);
  // In the reader's language.
  assert.deepEqual(await people("acme", ["sa-1"], { uiLocale: "zh-CN" }), [{ id: "sa-1", name: "Invoices import（应用）" }]);
  assert.equal(appName("Build", { uiLocale: "de-DE" }), "Build (app)");
  // Without the port, people are named as before.
  assert.deepEqual(await peopleOf(directory, undefined)("acme", ["ada", "sa-1"]), [{ id: "ada", name: "Ada", email: "ada@example.com" }]);
  assert.deepEqual(await people("acme", []), []);
});
