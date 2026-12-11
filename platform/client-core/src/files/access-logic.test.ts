import assert from "node:assert/strict";
import { test } from "node:test";
import type { FileAccessCheck, FileAccessEntry } from "@open-workspace/core/file-sending";
import { accessChoices, accessTitle, grantsOf, lackingOf, needsAccessDialog } from "./access-logic.ts";

const entry = (id: string, more: Partial<FileAccessEntry> = {}): FileAccessEntry => ({ file: { id, name: id }, cannotOpen: [{ kind: "user", id: "grace" }], canShare: true, ...more });
const check = (...files: FileAccessEntry[]): FileAccessCheck => ({ files });

test("the dialog is for someone who cannot open a file, or for people from outside", () => {
  assert.equal(needsAccessDialog(check(entry("plan", { cannotOpen: [] }))), false);
  assert.equal(needsAccessDialog(check(entry("plan"))), true);
  assert.equal(needsAccessDialog({ files: [], external: true }), true);
});

test("the roles offered are those the sender may give on every file there is to share", () => {
  assert.deepEqual(accessChoices(undefined), { lacking: [], shareable: [], roles: [] });
  assert.deepEqual(accessChoices(check(entry("plan", { grantable: ["viewer", "commenter", "editor"] }), entry("notes", { grantable: ["viewer"] }))).roles, ["viewer"]);
  // A file everyone opens already, or one the sender may not share, narrows nothing.
  assert.deepEqual(accessChoices(check(entry("plan", { grantable: ["viewer", "commenter"] }), entry("open", { cannotOpen: [], grantable: ["viewer"] }),
    entry("held", { canShare: false, grantable: [] }))).roles, ["viewer", "commenter"]);
  // With no role to give, nothing is offered to share.
  const none = accessChoices(check(entry("plan", { grantable: [] })));
  assert.deepEqual([none.lacking.length, none.shareable, none.roles], [1, [], []]);
});

test("who cannot open a file is told apart from whom it is not known of, and sharing is asked only where there is some", () => {
  const unknown = { kind: "address" as const, id: "x@example.org", shareable: false, unknown: true };
  const both = entry("plan", { cannotOpen: [{ kind: "user", id: "grace" }, unknown] });
  assert.deepEqual([lackingOf(both).cannot.map((each) => each.id), lackingOf(both).unknown.map((each) => each.id)], [["grace"], ["x@example.org"]]);
  assert.equal(accessTitle(check(both)), "share");
  assert.equal(accessTitle({ files: [both], external: true }), "external");
  assert.equal(accessTitle(check(entry("plan", { cannotOpen: [unknown] }))), "unknown");
  assert.equal(accessTitle(check(entry("plan", { cannotOpen: [{ kind: "user", id: "grace", shareable: false }] }))), "cannot");
  assert.equal(accessTitle(check(entry("plan", { canShare: false }))), "cannot");
  assert.deepEqual(grantsOf(check(entry("plan", { cannotOpen: [unknown] }))), []);
});

test("sharing through Drive gives access only where it may be given from here", () => {
  assert.deepEqual(grantsOf(check(
    entry("plan", { cannotOpen: [{ kind: "user", id: "grace" }, { kind: "user", id: "outside", shareable: false }, { kind: "group", id: "team" }, { kind: "address", id: "x@example.org" }] }),
    entry("held", { canShare: false }),
  )), [{ file: "plan", subject: { kind: "user", id: "grace" } }, { file: "plan", subject: { kind: "group", id: "team" } }]);
});
