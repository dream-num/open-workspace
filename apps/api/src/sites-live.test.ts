import assert from "node:assert/strict";
import { test } from "node:test";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * The page and the sheet change the same data (S3, SAT-07): a list changes a record's writable fields as the visitor's
 * change through collaboration, formulas worked out in the sheet; a record changed by someone else since is refused with
 * what it holds now, so the outcome of two changes at once is said; a visitor who may not edit tries values, worked
 * out and saved nowhere; and an open page asks whether access still stands without reading the data.
 */

test("a list changes, tries and follows a sheet's records as each visitor may (SAT-07)", { timeout: 240_000 }, async (context) => {
  const { capability, person, app, mcp } = await accountsServer(context, { WORKSPACE_SITES_ORIGIN: "http://sites.localhost:4998" });
  const ada = await person("ada", "member");
  const grace = await person("grace", "member");
  const eve = await person("eve", "member");
  const ok = async (id: string, input: object, who: Headers) => {
    const answer = await capability(id, input, who);
    assert.equal(answer.status, 200, `${id}: ${JSON.stringify(answer.body)}`);
    return answer.body;
  };
  const book = (await ok("office.document.create", { kind: "sheet", name: "Stock", rows: [
    ["Device", "Qty", "Price", "Total"], ["Camera", 2, 100, "=B2*C2"], ["Tripod", 1, 30, "=B3*C3"],
  ] }, ada)).id as string;
  const site = (await ok("sites.project.create", { name: "Stock" }, ada)).id as string;
  await ok("sites.binding.create", {
    site, name: "Stock", source: book, sheet: "Sheet1", range: "A1:D3", operations: ["list", "update"], fields: [
      { header: "Device", type: "text", visible: true, writable: false, required: false },
      { header: "Qty", type: "number", visible: true, writable: true, required: false },
      { header: "Price", type: "number", visible: true, writable: false, required: false },
      { header: "Total", type: "number", visible: true, writable: false, required: false },
    ],
  }, ada);
  await ok("sites.release.publish", { site }, ada);
  for (const colleague of ["grace", "eve"]) await ok("sites.access.grant", { site, subject: { kind: "user", id: colleague }, role: "viewer" }, ada);
  await ok("drive.access.grant", { id: book, subject: { kind: "user", id: "grace" }, role: "editor" }, ada);
  await ok("drive.access.grant", { id: book, subject: { kind: "user", id: "eve" }, role: "viewer" }, ada);

  const listed = await ok("sites.binding.query", { site, binding: "Stock" }, grace);
  assert.deepEqual([listed.rows, listed.update, listed.records[0].Total], [[1, 2], true, 200]);
  assert.deepEqual(listed.fields.map((field: { header: string; writable: boolean }) => [field.header, field.writable]), [["Device", false], ["Qty", true], ["Price", false], ["Total", false]]);

  // Grace changes Camera's quantity from the page: the sheet works the total out, and the sheet holds it.
  const changed = await ok("sites.binding.mutate", { site, binding: "Stock", operation: "update", row: 1, expected: listed.records[0], values: { Qty: 3 } }, grace);
  assert.deepEqual([changed.saved, changed.record.Qty, changed.record.Total], [true, 3, 300]);
  assert.deepEqual((await ok("office.sheet.read", { id: book, range: "B2:D2" }, ada)).values, [[3, 100, 300]]);
  // A field the binding does not write is refused.
  assert.equal((await capability("sites.binding.mutate", { site, binding: "Stock", operation: "update", row: 1, expected: {}, values: { Price: 1 } }, grace)).status, 400);

  // Ada changes Tripod in the sheet while Grace's page still shows the old quantity: Grace's change is refused, saying what it holds now.
  await ok("office.sheet.write", { id: book, cell: "B3", rows: [[5]] }, ada);
  const conflict = await capability("sites.binding.mutate", { site, binding: "Stock", operation: "update", row: 2, expected: listed.records[1], values: { Qty: 2 } }, grace);
  assert.equal(conflict.status, 409);
  assert.match(conflict.body.message, /Someone changed Qty, Total of this record since you saw it\. It holds .*"Qty":5/);
  assert.deepEqual((await ok("office.sheet.read", { id: book, range: "B3" }, ada)).values, [[5]], "nothing was written over Ada's change");

  // Eve may read and not edit: her change is refused, and she tries values instead, worked out and saved nowhere.
  assert.equal((await capability("sites.binding.mutate", { site, binding: "Stock", operation: "update", row: 1, expected: {}, values: { Qty: 10 } }, eve)).status, 403);
  const tried = await ok("sites.binding.try", { site, binding: "Stock", changes: [{ row: 1, values: { Qty: 10 } }] }, eve);
  assert.deepEqual([tried.saved, tried.records[0].Total, tried.records[1].Total], [false, 1000, 150]);
  assert.deepEqual((await ok("office.sheet.read", { id: book, range: "B2:D2" }, ada)).values, [[3, 100, 300]], "trying wrote nothing");

  // What an open page asks every few seconds: whether access stands, without reading the data.
  assert.deepEqual(await ok("sites.binding.check", { site, binding: "Stock" }, eve), { binding: "Stock", source: book, read: true, write: false });
  await ok("drive.access.revoke", { id: book, subject: { kind: "user", id: "eve" } }, ada);
  assert.deepEqual(await ok("sites.binding.check", { site, binding: "Stock" }, eve), { binding: "Stock", source: book, read: false, write: false });
  assert.equal((await capability("sites.binding.query", { site, binding: "Stock" }, eve)).status, 403);

  // The same capabilities as tools, for an assistant Ada signed in: bind, list, read, change, try, check, download, unbind.
  const agent = await app("Claude", ada);
  const tool = async (name: string, input: object) => {
    const result = (await mcp("tools/call", { name, arguments: input }, agent.headers)).body.result as { isError?: boolean; content: { text: string }[] };
    assert.ok(!result.isError, `${name}: ${result.content[0].text}`);
    return JSON.parse(result.content[0].text);
  };
  assert.deepEqual((await tool("sites_source_describe", { source: book })).sheets.map((sheet: { name: string }) => sheet.name), ["Sheet1"]);
  await tool("sites_binding_create", { site, name: "Prices", source: book, sheet: "Sheet1", range: "A1:C3", fields: [
    { header: "Device", type: "text", visible: true, writable: false, required: false },
    { header: "Price", type: "number", visible: true, writable: false, required: false },
  ] });
  assert.deepEqual((await tool("sites_binding_list", { site })).map((entry: { name: string; state: string }) => [entry.name, entry.state]), [["Stock", "ok"], ["Prices", "ok"]], "in the order they were made");
  assert.equal((await tool("sites_binding_get", { site, binding: "Prices" })).allow.download, false);
  assert.equal((await tool("sites_binding_update", { site, binding: "Prices", allowDownload: true })).allow.download, true);
  assert.deepEqual((await tool("sites_binding_query", { site, binding: "Prices" })).records, [{ Device: "Camera", Price: 100 }, { Device: "Tripod", Price: 30 }]);
  assert.equal((await tool("sites_binding_export", { site, binding: "Prices" })).content, "Device,Price\r\nCamera,100\r\nTripod,30\r\n");
  const tripod = { Device: "Tripod", Qty: 5, Price: 30, Total: 150 };
  assert.deepEqual((await tool("sites_binding_mutate", { site, binding: "Stock", operation: "update", row: 2, expected: tripod, values: { Qty: 6 } })).record, { ...tripod, Qty: 6, Total: 180 });
  assert.equal((await tool("sites_binding_try", { site, binding: "Stock", changes: [{ row: 2, values: { Qty: 1 } }] })).records[1].Total, 30);
  assert.deepEqual(await tool("sites_binding_check", { site, binding: "Stock" }), { binding: "Stock", source: book, read: true, write: true });
  assert.equal((await tool("sites_binding_delete", { site, binding: "Prices" })).removed, true);
  assert.deepEqual((await ok("office.sheet.read", { id: book, range: "B3:D3" }, ada)).values, [[6, 30, 180]]);
});
