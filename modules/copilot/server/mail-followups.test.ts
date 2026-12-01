import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import { currentMail, mailCandidates, type MailSource } from "./mail-followups.ts";

test("mail follow-ups require a mailbox with threads and a complete history of the selected message", async () => {
  const context: ExecutionContext = { workspace: "office", actor: { kind: "person", id: "employee", name: "Employee" }, scopes: ["read"], channel: "automation", requestId: "wake" };
  const imap = "employee@imap.test", outlook = "employee@outlook.test";
  const original = { id: "request", from: "sender@example.test", replyTo: [], text: "Please review.", folders: ["inbox"], draft: false };
  const mailboxes = [imap, outlook].map(address => ({ address, kind: "personal", rights: { read: true, sendAs: true },
    abilities: [{ ability: "threadHistory", available: address === outlook }] }));
  let historyComplete = false;
  const registry: Pick<CapabilityRegistry, "execute"> = { async execute(id, args, caller) {
    assert.equal(caller, context);
    if (id === "mail.mailbox.list") return { mailboxes };
    const { mailbox, folder } = args as { mailbox: string; folder?: string };
    assert.equal(mailbox, outlook, "a single-message provider cannot identify an unanswered request");
    if (id === "mail.message.search") return { messages: folder === "inbox" ? [original] : [], total: folder === "inbox" ? 1 : 0 };
    assert.equal(id, "mail.thread.get");
    return { historyComplete, messages: [original] };
  } };
  const candidates: MailSource[] = [];
  await mailCandidates(registry, context, 0, 100, async source => { candidates.push(source); });
  assert.deepEqual(candidates, [{ mailbox: outlook, message: original.id }]);
  assert.equal(await currentMail(registry, context, { mailbox: imap, message: original.id }), undefined);
  assert.equal(await currentMail(registry, context, candidates[0]), undefined);
  historyComplete = true;
  assert.deepEqual((await currentMail(registry, context, candidates[0]))?.recipients, [original.from]);
});
