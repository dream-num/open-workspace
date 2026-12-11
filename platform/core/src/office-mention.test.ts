import assert from "node:assert/strict";
import { test } from "node:test";
import { isOfficeMentionId, mentionKeyKind, officeMentionAnchor, officeMentionAnchorOf, officeMentionInstruction, officeMentionPerson, officeMentionProperties, writableMentionName } from "./office-mention.ts";

test("a mention's instruction carries the person's id and reads back", () => {
  assert.equal(officeMentionInstruction("u1"), "APP_MENTION \"u1\"");
  assert.equal(officeMentionPerson(officeMentionInstruction("ada@example.com")), "ada@example.com");
  assert.equal(officeMentionPerson(officeMentionInstruction("a \"quoted\" id")), "a \"quoted\" id");
  // Other fields, a broken escape, an empty id and control characters are no mention.
  for (const other of ["PAGE", "APP_MENTION \"\"", "APP_MENTION \"%E0\"", "APP_MENTION u1", undefined, 3, `APP_MENTION "${encodeURIComponent("a\u0001b")}"`]) {
    assert.equal(officeMentionPerson(other), undefined, String(other));
  }
});

test("an anchor names the unit and the mention's id, and reads back", () => {
  const anchor = { place: "cell" as const, unit: "file/1", mentionId: "m:1" };
  const carried = officeMentionAnchor(anchor);
  assert.deepEqual(carried, { kind: "cell", id: "file%2F1/m%3A1" });
  assert.deepEqual(officeMentionAnchorOf(carried), anchor);
  // Where it stands is not who it is: the sheet a copy or a move puts it in changes nothing of its anchor.
  assert.deepEqual(officeMentionAnchor({ ...anchor, subUnit: "another sheet" } as typeof anchor), carried);
  const comment = { ...anchor, place: "comment" as const };
  assert.deepEqual(officeMentionAnchor(comment), { kind: "comment", id: carried.id });
  assert.deepEqual(officeMentionAnchorOf({ kind: "comment", id: carried.id }), comment);
  assert.equal(officeMentionAnchorOf({ kind: "unknown", id: "a/b" }), undefined);
  assert.equal(officeMentionAnchorOf({ kind: "text", id: "a/b/c" }), undefined);
  assert.equal(officeMentionAnchorOf(undefined), undefined);
});

test("a field's properties name the person, the document and the mention, and only what its writer said", () => {
  const field = { fieldType: "APP_MENTION", instruction: "APP_MENTION \"u1\"", sourceKind: "complex", pickedIn: "f1", mentionId: "m1" };
  assert.deepEqual(officeMentionProperties("u1", { unit: "f1", mentionId: "m1" }), field);
  assert.deepEqual(officeMentionProperties("u1", { unit: "f1", mentionId: "m1", withoutNotifying: true }), { ...field, withoutNotifying: true });
  assert.deepEqual([writableMentionName("Lina"), writableMentionName(" "), writableMentionName("a\u2028b")], [true, false, false]);
});

test("an id in a field is a short string of whole characters; the kinds of text of a document are kept under one", () => {
  for (const id of ["a", "0b57d0aF", "\ud83d\ude00", "x".repeat(128)]) assert.equal(isOfficeMentionId(id), true, id);
  for (const id of ["", "x".repeat(129), "a\u0000", "\ud800", "a\udc00b", 4, null, undefined, {}]) assert.equal(isOfficeMentionId(id), false, String(id));
  assert.equal(officeMentionPerson("APP_MENTION \"b\ud800\""), undefined);
  assert.deepEqual(["text", "cell", "shape", "comment", "message"].map(mentionKeyKind), ["text", "text", "text", "comment", "message"]);
});
