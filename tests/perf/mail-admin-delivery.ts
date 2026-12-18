import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { ALICE, BOB, inbound, type nativeMailServer, until } from "../../apps/api/src/testing-mail-native.ts";

type Fixture = NonNullable<Awaited<ReturnType<typeof nativeMailServer>>>;

export async function verifyDelivery(fixture: Fixture, id: string, list: string, blocked: boolean, outbound: boolean, facts: Record<string, unknown>) {
  const { ok, srv, smtpPort, hedy, ada, grace, peer } = fixture;
  const users = [hedy, ada, grace];
  const boxes = ["owner@openworkspace.test", ALICE, BOB];
  const external = "client@remote-peer.test";
  const subject = "Ticket " + randomUUID();
  const original = randomUUID() + "@remote-peer.test";
  const identities = await Promise.all(users.map(async actor => {
    const { identities } = await ok<{ identities: { id: string; outbound: boolean }[] }>("mail.group.identities", {}, actor);
    return identities.map(sender => ({ id: sender.id, outbound: sender.outbound }));
  }));
  facts.identities = identities;
  assert.deepEqual(identities, [[{ id, outbound }], [{ id, outbound: outbound && !blocked }], []]);
  const messages = async (i: number, title: string) => {
    const result = await ok<{ messages: { id: string; subject: string }[] }>("mail.message.search", { mailbox: boxes[i], folder: "inbox" }, users[i]);
    return result.messages.filter(m => m.subject === title);
  };
  const counts = (title: string) => Promise.all(users.map(async (_, i) => (await messages(i, title)).length));
  const delivered = async (title: string) => {
    const copies = await until(() => counts(title), rows => rows.every(Boolean), 10_000);
    assert.deepEqual(copies, [1, 1, 1]);
    return copies;
  };
  const smtp = [
    await inbound(smtpPort, "visitor@other.test", list, "Other"),
    await inbound(smtpPort, "client@sub.remote-peer.test", list, "Subdomain"),
    await inbound(smtpPort, external, list, subject, undefined, external, original),
  ].map(reply => Number(reply.slice(0, 3)));
  facts.smtp = smtp;
  assert.deepEqual(smtp, [550, 550, 250]);
  facts.inbox = await delivered(subject);
  const reply = async (i: number) => (await srv.capability("mail.message.reply", {
    mailbox: boxes[i], groupFrom: id, message: (await messages(i, subject))[0].id, text: "Ticket reply",
  }, users[i])).status;
  const send = async (i: number, to: string) => (await srv.capability("mail.message.send", {
    mailbox: boxes[i], groupFrom: id, to: [to], subject: "Group message", text: "Controlled test",
  }, users[i])).status;
  const results = [await reply(2), await send(2, external), await reply(0), await send(1, external)];
  facts.external = results;
  assert.deepEqual(results, [403, 403, outbound ? 200 : 403, outbound && !blocked ? 200 : 403]);
  if (blocked || !outbound) {
    facts.internal = await send(1, BOB);
    assert.equal(facts.internal, 200);
    await until(() => messages(2, "Group message"), rows => rows.length === 1, 10_000);
  }
  const expected = outbound ? (blocked ? 1 : 2) : 0;
  if (outbound) {
    const wires = await until(async () => peer.received, sent => sent.length === expected);
    for (const wire of wires) {
      assert.equal(wire.mailFrom, list);
      assert.deepEqual(wire.rcptTo, [external]);
      for (const header of ["From", "Reply-To"]) assert.ok(wire.data.split(/\r?\n/).includes(header + ": <" + list + ">"));
      assert.ok(boxes.every(address => !wire.data.includes(address)));
    }
    const response = wires.find(w => w.data.includes("In-Reply-To: <" + original + ">"));
    const mid = response?.data.match(/^Message-ID:\s*<([^>]+)>/im)?.[1];
    assert.ok(mid);
    facts.headersVerified = true;
    const title = "Re: " + subject;
    facts.customerReply = Number((await inbound(smtpPort, external, list, title, mid)).slice(0, 3));
    assert.equal(facts.customerReply, 250);
    facts.returnCopies = await delivered(title);
  }
  await sleep(400);
  facts.wireCount = peer.received.length;
  assert.equal(peer.received.length, expected);
  assert.deepEqual(await counts(subject), [1, 1, 1]);
  if (outbound) assert.deepEqual(await counts("Re: " + subject), [1, 1, 1]);
  facts.rejectedCopies = [await counts("Other"), await counts("Subdomain")];
  assert.deepEqual(facts.rejectedCopies, [[0, 0, 0], [0, 0, 0]]);
}
