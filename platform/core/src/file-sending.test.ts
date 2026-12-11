import assert from "node:assert/strict";
import { test } from "node:test";
import { Ajv } from "ajv";
import {
  fileAccessCheckSchema, fileSendingOperations, fileSentEvent, fileSentRecordSchema, grantableBy, SENDING_APP, SENDING_PLACE, SENDING_ROLES,
  type FileAccessCheck, type FileSentRecord,
} from "./file-sending.ts";

test("an app and a place are keys of the app's, and a place may be a mailbox's address", () => {
  for (const app of ["chat", "mail", "copilot", "meet", "a-b1"]) assert.ok(SENDING_APP.test(app), app);
  for (const app of ["", "Chat", "1chat", "chat.app", "a".repeat(41)]) assert.ok(!SENDING_APP.test(app), app);
  for (const place of ["c1", "ada@example.com", "4f0d9d0c-6d6b-4c53-9a0e-3d2f6f0a8a11", "room:1", "a+b", "o'brien@example.com", "sales/emea@example.com", "ren\u00e9@example.com", "x".repeat(320)]) assert.ok(SENDING_PLACE.test(place), place);
  for (const place of ["", "a b", "a\nb", "a\u0000b", "x".repeat(321)]) assert.ok(!SENDING_PLACE.test(place), JSON.stringify(place));
});

test("where a file was sent is described for programs, and its event names the place, not the content", () => {
  const valid = new Ajv({ strict: false }).compile(fileSentRecordSchema);
  const record: FileSentRecord = { app: "chat", place: "c1", resource: "chat.conversation", name: "Launch", by: { id: "ada", name: "Ada" }, firstAt: 1, lastAt: 2, times: 2 };
  assert.ok(valid(record), JSON.stringify(valid.errors));
  assert.ok(!valid({ ...record, times: 0 }));
  assert.ok(!valid({ ...record, by: "ada" }));
  assert.deepEqual(fileSendingOperations, { sentList: "drive.file.sent.list", accessCheck: "drive.file.access.check" });
  assert.equal(fileSentEvent.type, "files.file.sent");
  assert.equal(fileSentEvent.resource, "drive.file");
  assert.deepEqual(fileSentEvent.data.required, ["id", "kind", "app", "place"]);
  // The place may be private to its members, so the event reaches its sender alone.
  assert.equal(fileSentEvent.audience, "actor");
});

test("the access check says who cannot open which file, and never offers the manager's role", () => {
  const valid = new Ajv({ strict: false }).compile(fileAccessCheckSchema);
  const check: FileAccessCheck = { files: [{ file: { id: "f1", name: "Plan", kind: "doc" }, cannotOpen: [{ kind: "user", id: "grace", name: "Grace", shareable: true }], canShare: true, grantable: ["viewer"] }] };
  assert.ok(valid(check), JSON.stringify(valid.errors));
  assert.ok(!valid({ files: [{ ...check.files[0], grantable: ["manager"] }] }));
  assert.deepEqual([...SENDING_ROLES], ["viewer", "commenter", "editor"]);
  assert.deepEqual(grantableBy(undefined), []);
  assert.deepEqual(grantableBy("viewer"), ["viewer"]);
  assert.deepEqual(grantableBy("commenter"), ["viewer", "commenter"]);
  assert.deepEqual(grantableBy("editor"), ["viewer", "commenter", "editor"]);
  assert.deepEqual(grantableBy("manager"), ["viewer", "commenter", "editor"]);
});
