import assert from "node:assert/strict";
import { test } from "node:test";
import type { WorkspaceRole } from "@open-workspace/core/organization";
import { namedAddresses, withinAudience } from "./audience.ts";

/* An item limited to an audience covers a call only when every recipient the call names is within it (AGP-020, AGP-025). */

const roles = async (ids: string[]) => new Map<string, WorkspaceRole>((([["ada", "member"], ["bob", "member"], ["gus", "guest"]]) as [string, WorkspaceRole][]).filter(([id]) => ids.includes(id)));

test("a mail is within given recipients only when every address it names is one of them", async () => {
  const customers = ["chen@customer.example", "Lin@Customer.example"];
  const send = (input: Record<string, unknown>, capability = "mail.message.send") => withinAudience(capability, { mailbox: "ada@example.com", ...input }, customers, roles);
  assert.equal(await send({ to: ["chen@customer.example"] }), true);
  assert.equal(await send({ to: ["CHEN@customer.example"], cc: [" lin@customer.example "] }), true);
  assert.equal(await send({ to: ["chen@customer.example"], bcc: ["someone@else.example"] }), false, "a hidden copy is a recipient too");
  assert.equal(await send({ to: ["chen@customer.example"], cc: ["someone@else.example"] }), false);
  assert.equal(await send({ to: [] }), false, "nobody named is nobody verified");
  assert.equal(await send({ to: ["Chen <chen@customer.example>, someone@else.example"] }), false, "an entry that is not one plain address is unknown");
  assert.equal(await send({ to: ["chen@customer.example"] }, "mail.message.forward"), true);
  // A reply takes its recipients from the message unless `to` replaces them; a reply to all adds the others.
  assert.equal(await send({ message: "m1" }, "mail.message.reply"), false);
  assert.equal(await send({ message: "m1", to: ["chen@customer.example"] }, "mail.message.reply"), true);
  assert.equal(await send({ message: "m1", to: ["chen@customer.example"], all: true }, "mail.message.reply"), false);
  // A draft's recipients are kept with the draft: an item limited to an audience does not cover sending it.
  assert.equal(await send({ draft: "d1" }, "mail.draft.send"), false);
  assert.equal(namedAddresses("mail.draft.send", { draft: "d1" }), undefined);
});

test("a mail is inside the organization when every address it names is an active member's who is not a guest", async () => {
  // The organization's answer of whose addresses these are: Ada and Bob are members, Gus is a guest.
  const addressed = async (addresses: string[]) => new Map<string, WorkspaceRole>((([["ada@example.com", "member"], ["bob@example.com", "owner"], ["gus@example.com", "guest"]]) as [string, WorkspaceRole][]).filter(([address]) => addresses.includes(address)));
  const send = (input: Record<string, unknown>, capability = "mail.message.send", answer: typeof addressed | null = addressed) =>
    withinAudience(capability, { mailbox: "ada@example.com", ...input }, "organization", roles, answer ?? undefined);
  assert.equal(await send({ to: ["bob@example.com"] }), true);
  assert.equal(await send({ to: ["BOB@example.com"], cc: ["ada@example.com"] }), true);
  assert.equal(await send({ to: ["bob@example.com"], bcc: ["chen@customer.example"] }), false, "one outsider, even hidden, is outside");
  assert.equal(await send({ to: ["gus@example.com"] }), false, "a guest is not inside");
  assert.equal(await send({ to: ["Bob <bob@example.com>"] }), false, "an entry that is not one plain address is unknown");
  assert.equal(await send({ message: "m1", to: ["bob@example.com"] }, "mail.message.reply"), true);
  assert.equal(await send({ message: "m1" }, "mail.message.reply"), false, "a reply's own recipients are not known here");
  assert.equal(await send({ draft: "d1" }, "mail.draft.send"), false);
  assert.equal(await send({ to: ["bob@example.com"] }, "mail.message.send", null), false, "without the organization's answer nothing is inside");
});

test("a calendar event's guests are within the organization unless one is a guest, or within the people given", async () => {
  const create = (attendees: unknown, audience: "organization" | string[]) => withinAudience("calendar.event.create", { attendees }, audience, roles);
  assert.equal(await create(["ada", "bob"], "organization"), true);
  assert.equal(await create(["ada", "gus"], "organization"), false);
  assert.equal(await create(["ada", "nobody"], "organization"), false);
  assert.equal(await create(["bob"], ["bob"]), true);
  assert.equal(await create(["bob", "ada"], ["bob"]), false);
  assert.equal(await create([], "organization"), false);
  assert.equal(await withinAudience("calendar.event.update", { attendees: ["bob"] }, ["bob"], roles), false, "an update can also notify earlier guests");
  assert.equal(await withinAudience("calendar.event.create", { attendees: ["bob"] }, ["bob"], undefined), false, "without the directory nothing is verified");
  assert.equal(await withinAudience("chat.message.send", { conversation: "room" }, "organization", roles), false);
});
