import assert from "node:assert/strict";
import { test } from "node:test";
import { dataConnectionKinds, sqlServiceKinds } from "@open-workspace/automation-contracts/data-sync";
import { argumentsOf, compareCatalogs } from "@open-workspace/intl/messages";
import english from "./messages.ts";
import catalog from "./messages.zh-CN.ts";

const chinese: Record<string, string> = catalog;

test("The Flows app's Chinese catalog has every message, with its English source's arguments (GLB-021)", async () => {
  const own = Object.fromEntries(Object.entries(chinese).filter(([id]) => id in english));
  assert.deepEqual(await compareCatalogs(english, own), []);
  // The others translate the names kept in English beside the code: the app, the kind of file, the Admin page, and
  // the templates, action descriptions and input schemas whose English the server supplies.
  for (const [id, text] of Object.entries(chinese).filter(([id]) => !(id in english))) {
    assert.match(id, /^flows\.(app|kind|admin|template|actionDescription|actionInput)\./);
    assert.equal((await argumentsOf(text)).size, 0, id);
  }
});

test("BP52 connection providers, service hints, authentication modes and Studio tabs have bilingual labels", () => {
  const keys = [
    ...dataConnectionKinds.map(kind => "flows.datasync.kind." + kind),
    ...sqlServiceKinds.map(kind => "flows.hub.hint." + kind),
    ...["none", "basic", "header", "bearer"].map(kind => "flows.hub.auth." + kind),
    ...["mine", "shared", "catalog", "nodes"].map(tab => "flows.hub.tabs." + tab),
  ];
  for (const locale of [english, chinese] as Record<string, string>[]) {
    for (const key of keys) assert.ok(locale[key]?.trim() && locale[key] !== key, key);
  }
});

test("Studio names each discovery filter, template topic and search alias in both locales", () => {
  for (const locale of [english, chinese] as Record<string, string>[]) {
    for (const topic of ["files", "ai", "meetings", "tasks", "reports", "sync", "mail", "team", "approvals", "other"]) {
      assert.ok(locale[`flows.templates.${topic}`]?.trim(), topic);
    }
    for (const name of ["event", "query", "action", "data", "human", "wait", "sendMail", "receiveMail", "sendChat", "receiveChat"]) {
      assert.ok(locale[`flows.catalog.${name}`]?.trim(), name);
    }
  }
});
