import assert from "node:assert/strict";
import { test } from "node:test";
import { Ajv } from "ajv";
import { isMentionRef, mentionCreatedEvent, mentionCreatedSchema, mentionKey, mentionProblems, mentionRefSchema, type MentionRef } from "./mention.ts";

const bob: MentionRef = { kind: "person", id: "bob", resource: { workspace: "default", type: "drive.file", id: "f1" }, anchor: { kind: "comment", id: "c1" } };

test("a mention names whom by id and where, and the schema and the check agree (PEO-004)", () => {
  const valid = new Ajv().compile(mentionRefSchema);
  assert.equal(valid(bob), true);
  assert.equal(isMentionRef(bob), true);
  const connector: MentionRef = { ...bob, kind: "connector", id: "poll" };
  assert.ok(valid(connector));
  assert.ok(isMentionRef(connector));
  const { anchor: _anchor, ...whole } = bob;
  assert.equal(valid(whole), true, "a mention in the resource as a whole has no anchor");
  assert.equal(isMentionRef(whole), true);
  // A name typed as text is no mention: it has no id (PAT-06).
  for (const wrong of ["@Bob", { kind: "person", name: "Bob", resource: bob.resource }, { ...bob, kind: "user" }, { ...bob, resource: { type: "drive.file", id: "f1" } }, { ...bob, anchor: { kind: "comment" } }]) {
    assert.equal(valid(wrong), false, JSON.stringify(wrong));
    assert.equal(isMentionRef(wrong), false, JSON.stringify(wrong));
    assert.ok(mentionProblems(wrong).length > 0);
  }
});

test("a module's mention event is declared once, with the data the notifications module reads (PEO-006)", () => {
  const event = mentionCreatedEvent("chat", "chat.conversation");
  assert.equal(event.type, "chat.mention.created");
  assert.equal(event.resource, "chat.conversation");
  const valid = new Ajv().compile(mentionCreatedSchema);
  assert.equal(valid({ mention: bob, author: { id: "ada", kind: "person" }, readable: false }), true);
  assert.equal(valid({ mention: bob, author: { id: "ada-agent", kind: "agent", for: "ada" }, readable: true }), true);
  assert.equal(valid({ mention: bob, author: { id: "ada", kind: "person" } }), false, "whether the person can read the place is always said");
});

test("the same person named twice at one place is one mention; at another place it is another", () => {
  assert.equal(mentionKey(bob), mentionKey({ ...bob, resource: { ...bob.resource } }));
  assert.notEqual(mentionKey(bob), mentionKey({ ...bob, anchor: { kind: "comment", id: "c2" } }));
  assert.notEqual(mentionKey(bob), mentionKey({ ...bob, kind: "agent" }));
});
