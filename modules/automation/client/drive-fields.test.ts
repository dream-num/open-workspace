import assert from "node:assert/strict";
import { test } from "node:test";
import { acceptsTarget, driveAttachments, driveId, driveTarget, driveTargets } from "./drive-fields.ts";
import { withDriveValue } from "@open-workspace/automation-contracts/action-inputs";
import english from "./messages.ts";
import chinese from "./messages.zh-CN.ts";

test("Studio only resolves local editor, shared file and folder links and existing opaque ids", () => {
  const origin = "https://workspace.example";
  for (const text of ["#/file/a%3Ab", "/d/a%3Ab?lang=en", origin + "/?pack=slack#/file/a%3Ab/agent?from=/chat", "/file/a%3Ab"]) {
    assert.equal(driveId(text, origin), "a:b", text);
  }
  assert.equal(driveId("  folder-1  ", origin), "folder-1");
  assert.equal(driveId("#/folder/reports", origin), "reports");
  assert.equal(driveId("#/project/team", origin), "team");
  for (const text of ["", "https://other.example/#/file/doc", "//other.example/d/doc", "javascript:alert(0)", "/#/chat/c/abc", "/d/", "abc/def"]) {
    assert.equal(driveId(text, origin), undefined, text);
  }
});

test("Office and cross-app targets match their input contracts, with translated labels", () => {
  for (const target of Object.keys(driveTargets)) {
    for (const catalog of [english, chinese] as Record<string, string>[]) assert.ok(catalog["flows.drive.target." + target], target);
  }
  assert.equal(driveTarget("office.doc.read", "id"), "document");
  assert.equal(driveTarget("office.tool.result", "id"), undefined);
  assert.equal(driveTarget("office.template.org.cover", "id"), undefined);
  assert.equal(driveTarget("office.template.org.use", "id"), undefined);
  assert.equal(driveTarget("drive.approval.decide", "id"), undefined);
  assert.equal(driveTarget("mail.message.search", "folder"), undefined);
  assert.equal(driveTarget("office.comment.add", "attachments"), "file");
  assert.equal(driveTarget("forms.form.create", "baseFileId"), "base");
  assert.ok(acceptsTarget("document", { kind: "smartdoc" }));
  assert.ok(!acceptsTarget("document", { kind: "sheet" }));
  assert.ok(!acceptsTarget("workbook", { kind: "folder" }));
  assert.ok(acceptsTarget("folder", { kind: "project" }));
  assert.ok(!acceptsTarget("picture", { kind: "upload", mediaType: "text/plain" }));
});

test("Changing the workbook invalidates only dependent fields, including the named range or table", () => {
  const before = { id: "a", sheet: "s", name: "r", record: { Item: "Mugs" } };
  assert.deepEqual(withDriveValue("office.range.append", before, "id", "a"), before);
  assert.deepEqual(withDriveValue("office.range.append", before, "id", "b"), { id: "b", record: before.record });
  assert.deepEqual(withDriveValue("office.sheet.generate", { id: "a", sheet: "s", cell: "B2", name: "Report" }, "id", undefined), { name: "Report" });
  assert.deepEqual(withDriveValue("office.sheet.read", { id: "a", sheetId: "s", range: "A1" }, "id", "${ $context.create.id }"), { id: "${ $context.create.id }" });
  assert.deepEqual(withDriveValue("automation.table.find", { file: "a", sheet: "s", table: "t" }, "file", "b"), { file: "b" });
});

test("Changing or clearing a sync target drops the old destination and keeps the query", () => {
  const query = { connectionId: "db", queryTemplate: "SELECT :n", parameters: { n: 3 } };
  const input = { ...query, targetFileId: "a", sheet: "Orders", cell: "B3", table: "Items" };
  const change = (id?: string) => withDriveValue("automation.datasync.sync", input, "targetFileId", id);
  assert.deepEqual(change("a"), input);
  assert.deepEqual(change(), query);
  for (const targetFileId of ["b", "${ $context.create.id }"]) {
    assert.deepEqual(change(targetFileId), { ...query, targetFileId });
  }
});

test("Calendar and approval files preserve metadata, and respect other resource and byte formats", () => {
  const pinned = { fileId: "fileA", versionNumber: 4, name: "Snapshot" };
  const approvals = driveAttachments("approvals.request.resubmit", [pinned])!;
  assert.deepEqual(approvals.ids, ["fileA"]);
  assert.deepEqual(approvals.update(["fileB", "fileA"]), [{ fileId: "fileB" }, pinned]);
  assert.deepEqual(driveAttachments("calendar.event.create", [])!.update(["fileA"]), [{ type: "drive.file", id: "fileA" }]);
  assert.equal(driveAttachments("calendar.event.update", [{ type: "other.type", id: "external" }]), undefined);
  assert.equal(driveAttachments("mail.message.send", []), undefined);
});
