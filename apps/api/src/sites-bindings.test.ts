import assert from "node:assert/strict";
import { test } from "node:test";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * Sites bound to sheets, on the server (S2; docs/design/sites.md, section 5). Equipment Borrowing lists a read-only
 * Equipment Catalog and adds records to Borrowing Requests. What each colleague sees, adds and downloads is what they
 * may do to the workbooks themselves, asked at every call; the list follows its named range through inserted rows and
 * columns and a renamed worksheet; a form adds one row once, filled by the server with who and when (SAT-08, SAT-10,
 * SAT-15, SAT-16, SAT-17).
 */

test("a Site's list and form show, add and download bound data as each visitor may (SAT-08, SAT-10, SAT-15, SAT-16, SAT-17)", { timeout: 240_000 }, async (context) => {
  const { capability, person } = await accountsServer(context, { WORKSPACE_SITES_ORIGIN: "http://sites.localhost:4998" });
  const ada = await person("ada", "member");
  const grace = await person("grace", "member");
  const eve = await person("eve", "member");
  const alan = await person("alan", "member");
  const call = async (id: string, input: object, who: Headers) => {
    const answer = await capability(id, input, who);
    return answer;
  };
  const ok = async (id: string, input: object, who: Headers) => {
    const answer = await call(id, input, who);
    assert.equal(answer.status, 200, `${id}: ${JSON.stringify(answer.body)}`);
    return answer.body;
  };
  const share = (id: string, user: string, role: string) => ok("drive.access.grant", { id, subject: { kind: "user", id: user }, role }, ada);

  const catalog = (await ok("office.document.create", { kind: "sheet", name: "Equipment Catalog", rows: [
    ["Device Name", "Type", "Availability"], ["Camera", "Photo", "Yes"], ["Tripod", "Photo", "No"], ["Light", "Studio", "Yes"],
  ] }, ada)).id as string;
  const requests = (await ok("office.document.create", { kind: "sheet", name: "Borrowing Requests", rows: [["Device", "From", "Borrower", "Requested at"]] }, ada)).id as string;
  const site = (await ok("sites.project.create", { name: "Equipment Borrowing" }, ada)).id as string;

  // The list binds Device Name and Availability, picked as A1:C4 and kept as a named range of the catalog.
  const list = await ok("sites.binding.create", {
    site, name: "Equipment", source: catalog, sheet: "Sheet1", range: "A1:C4", operations: ["list"], allowDownload: true,
    fields: [
      { header: "Device Name", type: "text", visible: true, writable: false, required: false },
      { header: "Type", type: "text", visible: false, writable: false, required: false },
      { header: "Availability", type: "text", visible: true, writable: false, required: false },
    ],
  }, ada);
  assert.ok("name" in list.target, "a range is kept as a named range, never as an address");
  const described = await ok("sites.source.describe", { source: catalog }, ada);
  assert.deepEqual(described.names.map((entry: { name: string; range: string }) => [entry.name, entry.range]), [["Equipment", "A1:C4"]]);
  const form = await ok("sites.binding.create", {
    site, name: "Requests", source: requests, sheet: "Sheet1", range: "A1:D1", operations: ["append"],
    fields: [
      { header: "Device", type: "text", visible: false, writable: true, required: true },
      { header: "From", type: "date", visible: false, writable: true, required: true },
      { header: "Borrower", type: "text", visible: false, writable: false, required: false, filledBy: "submitter" },
      { header: "Requested at", type: "text", visible: false, writable: false, required: false, filledBy: "time" },
    ],
  }, ada);
  assert.equal(form.direction, "readwrite");
  await ok("sites.release.publish", { site }, ada);
  for (const colleague of ["grace", "eve", "alan"]) await ok("sites.access.grant", { site, subject: { kind: "user", id: colleague }, role: "viewer" }, ada);
  await share(catalog, "grace", "viewer");
  await share(catalog, "eve", "viewer");
  await share(requests, "grace", "editor");
  await share(requests, "eve", "viewer");

  // SAT-15 step 1: Grace reads the catalog through the Site; a column inserted before Availability changes nothing.
  const records = async (who: Headers, extra: object = {}) => (await ok("sites.binding.query", { site, binding: "Equipment", ...extra }, who)).records;
  assert.deepEqual(await records(grace), [
    { "Device Name": "Camera", Availability: "Yes" }, { "Device Name": "Tripod", Availability: "No" }, { "Device Name": "Light", Availability: "Yes" },
  ]);
  await ok("office.sheet.reshape", { id: catalog, change: "insert_columns", at: "C" }, ada);
  await ok("office.sheet.write", { id: catalog, cell: "C1", rows: [["Serial"], ["S-1"], ["S-2"], ["S-3"]] }, ada);
  assert.deepEqual((await records(grace)).map((record: Record<string, unknown>) => Object.keys(record)), [["Device Name", "Availability"], ["Device Name", "Availability"], ["Device Name", "Availability"]]);
  // Step 2: a change in the workbook shows at the next read.
  await ok("office.sheet.write", { id: catalog, cell: "D3", rows: [["Yes"]] }, ada);
  assert.equal((await records(grace))[1].Availability, "Yes");
  // Step 3: Alan sees the Site and not the catalog: the list says why. A field outside the binding is refused.
  const alanRefused = await call("sites.binding.query", { site, binding: "Equipment" }, alan);
  assert.equal(alanRefused.status, 403);
  assert.match(alanRefused.body.message, /You can see this page, not Equipment Catalog/);
  assert.equal((await call("sites.binding.query", { site, binding: "Equipment", fields: ["Type"] }, grace)).status, 400);
  assert.equal((await call("sites.binding.query", { site, binding: "Equipment", sort: { field: "Type" } }, grace)).status, 400);
  // Step 4: two rows inserted above and the worksheet renamed: the same records.
  await ok("office.sheet.reshape", { id: catalog, change: "insert_rows", at: 1, count: 2 }, ada);
  await ok("office.sheet.reshape", { id: catalog, change: "rename_sheet", name: "Devices" }, ada);
  assert.deepEqual((await records(grace)).map((record: Record<string, unknown>) => record["Device Name"]), ["Camera", "Tripod", "Light"]);
  const states = await ok("sites.binding.list", { site }, ada);
  assert.deepEqual(states.map((entry: { name: string; state: string; where?: string }) => [entry.name, entry.state, entry.where]), [["Equipment", "ok", "Devices!A3:D6"], ["Requests", "ok", "Sheet1!A1:D1"]]);
  // Paging, sorting and filtering on the fields it shows.
  const page = await ok("sites.binding.query", { site, binding: "Equipment", pageSize: 2, page: 1, sort: { field: "Device Name", direction: "desc" }, filters: [{ field: "Availability", contains: "yes" }] }, grace);
  assert.deepEqual([page.total, page.records.map((record: Record<string, unknown>) => record["Device Name"])], [3, ["Tripod", "Light"]]);

  // SAT-10: downloading is the binding's and the catalog's to allow, asked at the export; only the bound fields leave.
  const csv = await ok("sites.binding.export", { site, binding: "Equipment" }, grace);
  assert.equal(csv.content, "Device Name,Availability\r\nCamera,Yes\r\nTripod,Yes\r\nLight,Yes\r\n");
  assert.equal(csv.scope, "all");
  const catalogAccess = await ok("drive.access.get", { id: catalog }, ada);
  const takeOut = catalogAccess.settings.find((setting: { key: string }) => setting.key === "take_out");
  await ok("drive.access.settings.update", { id: catalog, key: "take_out", value: "editor", expectedVersion: takeOut.version }, ada);
  assert.equal((await call("sites.binding.export", { site, binding: "Equipment" }, grace)).status, 403);
  assert.equal((await records(grace)).length, 3, "viewing stays allowed");
  await ok("sites.binding.update", { site, binding: "Equipment", allowDownload: false }, ada);
  assert.equal((await call("sites.binding.export", { site, binding: "Equipment" }, ada)).status, 403);

  // SAT-16: Grace, who edits Borrowing Requests, adds one request; the server fills who and when; a retry adds nothing.
  const submitted = await ok("sites.binding.mutate", { site, binding: "Requests", operation: "append", submission: "request-0001", values: { Device: "Camera", From: "2026-12-01" } }, grace);
  assert.deepEqual([submitted.saved, submitted.repeated, submitted.row], [true, false, 2]);
  const again = await ok("sites.binding.mutate", { site, binding: "Requests", operation: "append", submission: "request-0001", values: { Device: "Camera", From: "2026-12-01" } }, grace);
  assert.equal(again.repeated, true);
  const rows = async () => (await ok("office.sheet.read", { id: requests }, ada)).values as unknown[][];
  const kept = await rows();
  assert.equal(kept.length, 2, "one header and exactly one request");
  // The spreadsheet keeps the date as a date, its serial number; a list shows it as a date again.
  assert.deepEqual([kept[1][0], typeof kept[1][1] === "number" ? new Date(Date.UTC(1899, 11, 30) + Number(kept[1][1]) * 86_400_000).toISOString().slice(0, 10) : kept[1][1], kept[1][2]],
    ["Camera", "2026-12-01", "grace <grace@example.com>"]);
  assert.match(String(kept[1][3]), /^\d{4}-\d{2}-\d{2}T/);
  for (const [who, values, status] of [
    [grace, { Device: "Tripod" }, 400],
    [grace, { Device: "Tripod", From: "2026-12-02", Status: "approved" }, 400],
    [grace, { Device: "Tripod", From: "2026-12-02", Borrower: "someone else" }, 400],
    [eve, { Device: "Tripod", From: "2026-12-02" }, 403],
  ] as const) {
    const refused = await call("sites.binding.mutate", { site, binding: "Requests", operation: "append", submission: `refused-${Math.random()}`, values }, who);
    assert.equal(refused.status, status, JSON.stringify(refused.body));
  }
  assert.equal((await rows()).length, 2, "nothing refused was added");

  // SAT-08: an editor of the Site who may not edit the workbook changes the page, not the data, and cannot widen the binding.
  await ok("drive.access.grant", { id: site, subject: { kind: "user", id: "alan" }, role: "editor" }, ada);
  assert.equal((await call("sites.draft.update", { site, baseVersion: 1, put: [{ path: "about.html", content: "<p>About</p>" }] }, alan)).status, 200);
  assert.equal((await call("sites.binding.mutate", { site, binding: "Requests", operation: "append", submission: "alan-00001", values: { Device: "Light", From: "2026-12-03" } }, alan)).status, 403);
  assert.equal((await call("sites.binding.update", { site, binding: "Equipment", fields: [{ header: "Type", type: "text", visible: true, writable: false, required: false }] }, alan)).status, 403);
  assert.equal((await call("sites.binding.create", { site, name: "Everything", source: catalog, sheet: "Devices", range: "A1:Z100" }, alan)).status, 403);

  // SAT-17: Grace's access to the catalog taken away ends her reads at the next request; a restore brings none back.
  await ok("drive.access.revoke", { id: catalog, subject: { kind: "user", id: "grace" } }, ada);
  assert.equal((await call("sites.binding.query", { site, binding: "Equipment" }, grace)).status, 403);
  const releases = await ok("sites.release.list", { site }, ada);
  await ok("sites.release.restore", { site, release: releases[0].id }, ada);
  assert.equal((await call("sites.binding.query", { site, binding: "Equipment" }, grace)).status, 403);
  assert.equal((await rows()).length, 2, "what was submitted stays in the workbook");

  // A target deleted from the workbook: the validator names the binding, visitors see it unavailable, publishing asks first.
  await ok("office.sheet.reshape", { id: catalog, change: "add_sheet", name: "Archive" }, ada);
  await ok("office.sheet.reshape", { id: catalog, sheet: "Devices", change: "delete_sheet" }, ada);
  const broken = (await ok("sites.binding.list", { site }, ada)).find((entry: { name: string }) => entry.name === "Equipment");
  assert.equal(broken.state, "broken");
  assert.equal((await call("sites.binding.query", { site, binding: "Equipment" }, ada)).status, 412);
  const asked = await call("sites.release.publish", { site }, ada);
  assert.equal(asked.status, 412);
  assert.match(asked.body.message, /Equipment/);
  assert.equal((await call("sites.release.publish", { site, acknowledgeRepairs: true }, ada)).status, 200);
});
