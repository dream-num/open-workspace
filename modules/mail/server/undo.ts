import { createHash, randomUUID } from "node:crypto";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { MAIL_UNDO_MS, type HeldSend, type SendOutcome } from "@open-workspace/mail-contracts";
import type { Sealer } from "@open-workspace/server-core/config/sealer";
import { agentCall } from "@open-workspace/server-core/agents";
import type { Events } from "@open-workspace/server-core/events";
import { RetryLater, type Tasks } from "@open-workspace/server-core/tasks";
import type { MailHold, MailRepository } from "./repository.ts";

export type SendCapability = "mail.message.send" | "mail.message.reply" | "mail.message.forward" | "mail.draft.send";
export interface HeldInput { capability: SendCapability; input: Record<string, unknown>; version: string }
export const sendVersion = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const taskKind = "mail.outbox.deliver";

/** SMTP supplies no idempotency key. Once DATA might have arrived, only a positive provider lookup can resolve it. */
export async function reserveSmtpData(repository: MailRepository, workspace: string, send: string) {
  await repository.atomically(async store => {
    const row = await store.hold(workspace, send);
    if (!row || row.state !== "sending" || row.smtpStarted || !await store.putHold({ ...row, smtpStarted: true }, "sending"))
      throw new WorkspaceError("conflict", "The SMTP server may already have accepted this message. Its delivery could not be confirmed.");
  });
}

export function undoableMail(repository: MailRepository, tasks: Tasks, cipher: Sealer, events: Events | undefined, now: () => number,
  deliver: (context: ExecutionContext, call: HeldInput) => Promise<SendOutcome>) {
  const receipt = (row: MailHold): HeldSend => ({ send: row.send, task: row.task, undoUntil: row.undoUntil, remainingMs: Math.max(0, row.undoUntil - now()) });
  function owner(row: MailHold | undefined, context: ExecutionContext, mailbox: string): MailHold {
    if (!row || row.owner !== context.actor.id || row.mailbox !== mailbox) throw new WorkspaceError("not_found", "There is no such outgoing message.");
    return row;
  }
  async function finish(row: MailHold, state: "finished" | "cancelled") {
    const { sealed: _sealed, ...rest } = row;
    return repository.putHold({ ...rest, state }, row.state);
  }
  tasks.defineQueue({ name: taskKind, concurrency: 4, organizationShare: 2, maxWaiting: 100_000, maxWaitingPerOrganization: 10_000, timeoutMs: 120_000 });
  tasks.define({ kind: taskKind, queue: taskKind, waitForService: true, description: "Submit one outgoing message after its undo period.", async run({ send }: { send: string }, run) {
    const row = await repository.hold(run.context.workspace, send);
    if (!row || row.task !== run.task.id || row.owner !== run.context.actor.id) throw new WorkspaceError("not_found", "There is no such outgoing message.");
    if (!row.sealed) return;
    if (now() < row.undoUntil) throw new RetryLater("Waiting for the send cancellation period.", row.undoUntil - now());
    if (row.state === "waiting" && !await repository.putHold({ ...row, state: "sending" }, "waiting")) return;
    const call = JSON.parse(cipher.open(row.sealed)) as HeldInput;
    await deliver(run.context, call);
    await finish({ ...row, state: "sending" }, "finished");
  } });
  // A task can lose its membership before its handler starts. Release the draft and erase the envelope in that case too.
  events?.subscribe({ name: "mail.outbox-cleanup", types: ["workspace.task.failed", "workspace.task.cancelled"], async handle(event) {
    const { id, kind } = event.data as { id: string; kind: string };
    if (kind !== taskKind) return;
    const row = await repository.holdByTask(event.workspace, id);
    // A pending submission can already be in the provider's Sent folder. Keep its envelope and Message-ID for reconciliation.
    if (row?.sealed && (await repository.send(row.workspace, row.send))?.state !== "pending") await finish(row, "finished");
  } });
  return {
    async replay(context: ExecutionContext, mailbox: string, send: string, request: string) {
      const row = await repository.hold(context.workspace, send);
      if (!row) return;
      if (row.owner !== context.actor.id || row.mailbox !== mailbox || row.fingerprint !== request || row.state === "cancelled")
        throw new WorkspaceError("conflict", "The send ID already belongs to a different submission.");
      return receipt(row);
    },
    async schedule(context: ExecutionContext, mailbox: string, send: string, call: HeldInput, delayMs = MAIL_UNDO_MS) {
      const fingerprint = sendVersion([call.capability, call.input]);
      return repository.atomically(async store => {
        const row: MailHold = { workspace: context.workspace, owner: context.actor.id, send, mailbox, task: randomUUID(),
          ...(typeof call.input.draft === "string" ? { draft: call.input.draft } : {}), undoUntil: now() + delayMs,
          fingerprint, state: "waiting", sealed: cipher.seal(JSON.stringify(call)) };
        if (!await store.putHold(row, null)) {
          const existing = await store.hold(context.workspace, send);
          if (!existing || existing.owner !== row.owner || existing.fingerprint !== fingerprint || existing.state === "cancelled")
            throw new WorkspaceError("conflict", "This draft or send ID has already been used for another send.");
          return receipt(existing);
        }
        if (await store.send(context.workspace, send)) throw new WorkspaceError("conflict", "The send ID already belongs to a different submission.");
        await tasks.enqueue(taskKind, { send }, context, { id: row.task, runAfter: row.undoUntil, priority: "interactive" });
        await events?.publish(context, "mail.outbox.changed", { mailbox, send, state: "waiting" }, { subject: mailbox });
        return receipt(row);
      });
    },
    async undo(context: ExecutionContext, mailbox: string, send: string) {
      return repository.atomically(async store => {
        const row = owner(await store.hold(context.workspace, send), context, mailbox);
        if (row.state === "cancelled") return { cancelled: true };
        const { sealed: _sealed, ...rest } = row;
        if (row.state !== "waiting" || now() >= row.undoUntil || !await store.putHold({ ...rest, state: "cancelled" }, "waiting"))
          throw new WorkspaceError("conflict", "The cancellation period for this message has ended.");
        // Even a generic task retry now finds an empty envelope.
        await tasks.cancel(row.task);
        await events?.publish(context, "mail.outbox.changed", { mailbox, send, state: "cancelled" }, { subject: mailbox });
        return { cancelled: true };
      });
    },
    async retry(context: ExecutionContext, mailbox: string, send: string) {
      return repository.atomically(async store => {
        const current = owner(await store.hold(context.workspace, send), context, mailbox);
        if (current.state !== "sending" || !current.sealed || (await store.send(context.workspace, send))?.state !== "pending")
          throw new WorkspaceError("conflict", "Only an uncertain provider submission can be checked again.");
        const task = await tasks.get(current.task);
        if (!task) {
          if (agentCall(context) || context.delegation || context.actor.kind !== "person")
            throw new WorkspaceError("forbidden", "The mailbox owner must resume delivery after the original task authorization expires.");
          // Older finished tasks are pruned independently of an unresolved provider submission.
          const next = { ...current, task: randomUUID() };
          if (!await store.putHold(next, "sending")) throw new WorkspaceError("conflict", "The outgoing delivery has already changed.");
          await tasks.enqueue(taskKind, { send }, context, { id: next.task, priority: "interactive" });
          return receipt(next);
        }
        if (task.state === "failed" || task.state === "cancelled") await tasks.retry(current.task);
        return receipt(current);
      });
    },
    async status(context: ExecutionContext, mailbox: string, send: string) {
      const row = owner(await repository.hold(context.workspace, send), context, mailbox);
      const task = await tasks.get(row.task);
      const record = await repository.send(context.workspace, send);
      const outcome = record?.user === row.owner && record.mailbox === mailbox ? record.outcome : undefined;
      return { state: row.state, ...(outcome && { outcome }),
        ...(record?.state === "pending" && (!task || task.state === "failed" || task.state === "cancelled") && { uncertain: true }), ...(task?.error && task.state === "failed" && { error: task.error.message }),
        ...(task?.state === "cancelled" && row.state !== "cancelled" && { error: "The outgoing delivery task was cancelled." }) };
    },
  };
}
