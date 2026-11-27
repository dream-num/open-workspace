import assert from "node:assert/strict";
import { test } from "node:test";
import { actCanonical, deciderKey, deciderOf, requestEnd, requestEvents, requestOperations, requestPage, shownOf, DAY_MS, type RequestDecider } from "./request.ts";

test("an act's canonical text ignores the order of keys and targets, and nothing else (AGP-031)", () => {
  const act = { capability: "mail.message.send", input: { to: ["chen@example.com"], subject: "Quote", attachments: [{ id: "f1", version: "3" }] }, targets: [{ type: "mail.mailbox", id: "m1" }, { type: "drive.file", id: "f1" }] };
  const same = { capability: "mail.message.send", input: { attachments: [{ version: "3", id: "f1" }], subject: "Quote", to: ["chen@example.com"] }, targets: [{ type: "drive.file", id: "f1" }, { type: "mail.mailbox", id: "m1" }, { type: "drive.file", id: "f1" }] };
  assert.equal(actCanonical(act), actCanonical(same));
  const differs = (change: Partial<typeof act>) => assert.notEqual(actCanonical({ ...act, ...change }), actCanonical(act));
  differs({ input: { ...act.input, to: ["chen@example.com", "li@example.com"] } });
  differs({ input: { ...act.input, attachments: [{ id: "f1", version: "4" }] } });
  differs({ input: { ...act.input, attachments: [{ id: "f2", version: "3" }] } });
  differs({ targets: [...act.targets, { type: "drive.file", id: "f2" }] });
  differs({ capability: "mail.message.forward" });
});

test("what a confirmation shows is read from the input's own names", () => {
  assert.deepEqual(shownOf({
    to: ["chen@example.com"], cc: [{ address: "li@example.com" }], attachments: ["f1", { id: "f2", version: 7, name: "Quote" }, { file: "f3" }, {}],
    attendees: [{ email: "wang@example.com" }], audience: "organization", expectedVersion: 12, body: "Hello",
  }), {
    recipients: ["chen@example.com", "li@example.com"], attachments: [{ id: "f1" }, { id: "f2", version: "7", name: "Quote" }, { id: "f3" }],
    guests: ["wang@example.com"], audience: "organization", targetVersion: "12",
  });
  assert.deepEqual(shownOf({ text: "Nothing of the kind" }), {});
});

test("a decider is one key and back, and a request lasts its days", () => {
  const deciders: RequestDecider[] = [{ kind: "person", id: "ada" }, { kind: "managers", type: "drive.drive", id: "sales:2026" }, { kind: "administrators" }];
  assert.deepEqual(deciders.map(deciderKey), ["person:ada", "managers:drive.drive:sales:2026", "administrators"]);
  assert.deepEqual(deciders.map(deciderKey).map(deciderOf), deciders);
  assert.equal(deciderOf("nobody"), undefined);
  assert.equal(requestEnd(1000), 1000 + 7 * DAY_MS);
  assert.equal(requestEnd(1000, 1), 1000 + DAY_MS);
  assert.equal(requestPage("a b"), "/#/requests/a%20b");
});

test("deciding is served to the signed-in person alone, and says why elsewhere", () => {
  const { decide, list, get, cancel } = requestOperations;
  assert.deepEqual(decide.channels, ["http"]);
  assert.deepEqual(Object.keys(decide.leftOut).sort(), ["automation", "cli", "mcp"]);
  for (const operation of [list, get, cancel]) assert.deepEqual(operation.channels, ["http", "mcp", "cli", "automation"]);
  assert.deepEqual(requestEvents.map((event) => event.type), ["created", "escalated", "approved", "declined", "lapsed", "cancelled"].map((verb) => `workspace.request.${verb}`));
});
