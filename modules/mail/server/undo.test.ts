import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { MAIL_UNDO_MS } from "@open-workspace/mail-contracts";
import { sealer } from "@open-workspace/server-core/config/sealer";
import { createTasks } from "@open-workspace/server-core/tasks";
import { memoryTasks } from "@open-workspace/server-core/tasks/memory";
import type { MailSendRecord } from "./repository.ts";
import { memoryMail } from "./memory.ts";
import { reserveSmtpData, sendVersion, undoableMail, type HeldInput } from "./undo.ts";

const caller: ExecutionContext = { workspace: "home", actor: { kind: "person", id: "writer", name: "Writer" }, channel: "http", scopes: ["read", "write"], requestId: "request" };
const mailbox = "writer@example.test";
test("undo permanently stops a queued send, and a restarted worker delivers an uncancelled send once", async () => {
  let clock = 1000;
  const now = () => clock;
  const repository = memoryMail(), jobs = memoryTasks();
  const sent: string[] = [];
  const node = () => {
    const tasks = createTasks({ repository: jobs, now });
    const outbox = undoableMail(repository, tasks, sealer(Buffer.alloc(32, 1)), undefined, now, async (_context, call) => {
      const send = String(call.input.send);
      sent.push(send);
      return { send, messageId: send, state: "submitted", recipients: [] };
    });
    return { tasks, outbox };
  };
  const input = (send: string): HeldInput => ({ capability: "mail.draft.send", input: { send, draft: "original", mailbox }, version: "same-content" });
  const reservation = (id: string): MailSendRecord => ({ workspace: caller.workspace, user: caller.actor.id, mailbox, from: mailbox,
    id, messageId: id + "@example.test", kind: "new", fingerprint: id, state: "pending", createdAt: clock, updatedAt: clock });
  const { tasks, outbox } = node();
  await repository.addSend({ ...reservation("occupied"), user: "other" });
  await assert.rejects(outbox.schedule(caller, mailbox, "occupied", input("occupied")), { code: "conflict" });
  assert.equal(await repository.hold(caller.workspace, "occupied"), undefined);
  const hold = await outbox.schedule(caller, mailbox, "first", input("first"));
  assert.equal(hold.undoUntil, clock + 15_000);
  assert.deepEqual(await outbox.schedule(caller, mailbox, "first", input("first")), hold);
  await assert.rejects(outbox.undo({ ...caller, actor: { ...caller.actor, id: "other" } }, mailbox, "first"), { code: "not_found" });
  clock += MAIL_UNDO_MS - 1;
  await tasks.tick();
  await tasks.idle();
  assert.deepEqual(sent, []);
  assert.deepEqual(await outbox.undo(caller, mailbox, "first"), { cancelled: true });
  assert.deepEqual(await outbox.undo(caller, mailbox, "first"), { cancelled: true });
  assert.equal((await repository.hold("home", "first"))?.sealed, undefined);
  await tasks.retry(hold.task);
  const second = await outbox.schedule(caller, mailbox, "second", input("second"));
  clock = second.undoUntil;
  const restart = node();
  await assert.rejects(restart.outbox.undo(caller, mailbox, "second"), { code: "conflict" });
  await restart.tasks.tick();
  await restart.tasks.idle();
  await restart.tasks.tick();
  await restart.tasks.idle();
  assert.deepEqual(sent, ["second"]);
  assert.equal((await outbox.replay(caller, mailbox, "second", sendVersion(["mail.draft.send", input("second").input])))?.task, second.task);
  await assert.rejects(outbox.replay(caller, mailbox, "second", "different-request"), { code: "conflict" });
  assert.equal((await repository.hold("home", "second"))?.sealed, undefined);
});

test("reconciliation after a purged task never submits SMTP DATA twice", async () => {
  const repository = memoryMail(), jobs = memoryTasks();
  let clock = 1000, accepted = 0;
  const now = () => clock;
  const tasks = createTasks({ repository: jobs, now });
  const send = "smtp-without-final-reply";
  const outbox = undoableMail(repository, tasks, sealer(Buffer.alloc(32, 2)), undefined, now, async () => {
    await repository.addSend({ workspace: caller.workspace, user: caller.actor.id, mailbox, from: mailbox, id: send,
      messageId: "one@example.test", fingerprint: "body", kind: "new", state: "pending", createdAt: clock, updatedAt: clock });
    await reserveSmtpData(repository, caller.workspace, send);
    accepted++;
    throw new WorkspaceError("conflict", "Final SMTP response unavailable.");
  });
  const held = await outbox.schedule(caller, mailbox, send, { capability: "mail.message.send", input: { mailbox, send }, version: "body" });
  clock = held.undoUntil;
  await tasks.tick();
  await tasks.idle();
  assert.equal((await outbox.status(caller, mailbox, send)).uncertain, true);
  await jobs.purge(++clock);
  assert.equal(await tasks.get(held.task), undefined);
  assert.equal((await outbox.status(caller, mailbox, send)).uncertain, true);
  const resumed = await outbox.retry(caller, mailbox, send);
  assert.notEqual(resumed.task, held.task);
  await tasks.tick();
  await tasks.idle();
  assert.equal((await tasks.get(resumed.task))?.state, "failed");
  assert.equal(accepted, 1);
});
