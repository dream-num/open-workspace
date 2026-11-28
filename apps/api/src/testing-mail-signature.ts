import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { SenderSignature } from "@open-workspace/mail-contracts/signature";
import { kindGrant, type accountsServer, type Headers } from "./testing.ts";

export async function qualifySignature(server: Awaited<ReturnType<typeof accountsServer>>, owner: Headers, other: Headers, mailbox: string, recipient: string,
  inbox?: (subject: string, text: string) => Promise<void>) {
  const { capability, mcp, app, confirm } = server;
  const read = async (headers: Headers) => capability("mail.signature.get", { mailbox }, headers);
  assert.equal((await read(other)).status, 403);
  const resource = { kind: "mail.mailbox" as const, id: mailbox };
  const delegated = await app("Mailbox signature", owner, { items: [{ ...kindGrant("mail.mailbox", "read", "change"), resource }] });
  const limited = await app("Read the signature", owner, { items: [{ ...kindGrant("mail.mailbox", "read"), resource }] });
  const elsewhere = await app("Different address", owner, { items: [{ ...kindGrant("mail.mailbox", "read", "change"), resource: { ...resource, id: recipient } }] });
  assert.equal((await read(elsewhere.headers)).status, 403);
  const before = await read(delegated.headers);
  assert.equal(before.status, 200);
  const original = before.body as SenderSignature;
  const change = { mailbox, expectedState: original.state, text: "-- \nBob from Suite" };
  assert.equal((await capability("mail.signature.update", change, limited.headers)).status, 403);
  assert.equal((await capability("mail.signature.update", { ...change, text: "\u00e9".repeat(1024) }, owner)).status, 400);
  type Tool = { isError?: boolean; structuredContent?: unknown; content: { text: string }[] };
  const update = async () => (await mcp("tools/call", { name: "mail_signature_update", arguments: change }, delegated.headers)).body.result as Tool;
  let result = await update();
  if (result.isError) {
    assert.equal(await confirm(result.structuredContent, owner), true);
    result = await update();
  }
  assert.ok(!result.isError, result.content[0]?.text);
  const saved = JSON.parse(result.content[0].text) as SenderSignature;
  assert.equal(saved.text, change.text);
  assert.notEqual(saved.state, original.state);
  assert.equal((await capability("mail.signature.update", { ...change, text: "Stale" }, owner)).status, 409);
  const subject = "Signed " + randomUUID();
  const text = "See you soon.\n\n" + saved.text;
  const sent = await capability("mail.message.send", { mailbox, send: randomUUID(), to: [recipient], subject, text }, owner);
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  assert.equal(sent.body.state, "submitted");
  await inbox?.(subject, text);
  const cleared = await capability("mail.signature.update", { mailbox, expectedState: saved.state, text: "" }, owner);
  assert.equal(cleared.status, 200);
  assert.equal(cleared.body.text, "");
}
