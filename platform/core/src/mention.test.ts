import assert from "node:assert/strict";
import { test } from "node:test";
import { Ajv } from "ajv";
import {
  DEFAULT_MENTION_DELAY_SECONDS, MOST_MENTION_DELAY_SECONDS, isMentionRef, mentionCreatedEvent, mentionCreatedSchema, mentionDropReasons, mentionHoldCapabilities, mentionHoldEvents,
  mentionHoldEventTypes, mentionKey, mentionProblems, mentionRefSchema, mentionRemovedEvent, mentionRemovedSchema, pendingMentionSchema, type MentionRef, type PendingMention,
} from "./mention.ts";
import { NOTIFICATION_INBOX } from "./notification.ts";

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

test("a module declares the removal of a mention beside its making, with the mention as it was named (MN1, decision 0094)", () => {
  const event = mentionRemovedEvent("chat", "chat.conversation");
  assert.equal(event.type, "chat.mention.removed");
  assert.equal(event.resource, "chat.conversation");
  const valid = new Ajv().compile(mentionRemovedSchema);
  assert.equal(valid({ mention: bob }), true);
  assert.equal(valid({}), false, "a removal names the mention");
  assert.equal(valid({ mention: { ...bob, kind: "user" } }), false);
});

test("a held mention is told of to its author alone, and its delay starts from Gmail's published figures (MN1)", () => {
  assert.deepEqual([DEFAULT_MENTION_DELAY_SECONDS, MOST_MENTION_DELAY_SECONDS], [5, 30]);
  assert.deepEqual(mentionHoldCapabilities, { pending: "notifications.mention.pending", undo: "notifications.mention.undo" });
  assert.deepEqual(mentionHoldEvents.map((event) => event.type), [mentionHoldEventTypes.held, mentionHoldEventTypes.dropped, mentionHoldEventTypes.told]);
  // Each is about the author's inbox, so the live channel carries it to that person and nobody else.
  assert.ok(mentionHoldEvents.every((event) => event.resource === NOTIFICATION_INBOX));
  const pending: PendingMention = { id: "m1", person: { id: "bob", name: "Bob" }, app: "chat", resource: { type: "chat.conversation", id: "c1" }, anchor: { kind: "message", id: "m9" }, createdAt: 1000, dueAt: 6000 };
  const valid = new Ajv().compile(pendingMentionSchema);
  assert.equal(valid(pending), true);
  assert.equal(valid({ ...pending, dueAt: undefined }), false);
  const [held, dropped, told] = mentionHoldEvents.map((event) => new Ajv().compile(event.data));
  assert.equal(held({ mention: "m1", person: "bob", app: "chat", dueAt: 6000 }), true);
  for (const reason of mentionDropReasons) assert.equal(dropped({ mention: "m1", reason }), true);
  assert.equal(dropped({ mention: "m1", reason: "bored" }), false);
  assert.equal(told({ mention: "m1", person: "bob" }), true);
});
