import { createHash, randomUUID } from "node:crypto";
import { setTimeout } from "node:timers/promises";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { MailStarChange } from "@open-workspace/mail-contracts";
import type { Events } from "@open-workspace/server-core/events";
import type { MailRepository, MailStarOperation } from "./repository.ts";

// Acquiring or updating the claim is a short transaction. Network requests to the provider run outside it.
const LEASE = 90_000;
const busy = () => new WorkspaceError("unavailable", "Another request is changing this message flag. Retry the request.", { retryable: true });

export function messageStars(repository: MailRepository, events: Pick<Events, "publish"> | undefined, now: () => number) {
  return async function setStar(context: ExecutionContext, scope: string[], target: { mailbox: string; message: string; starred: boolean }, inspect: (change: MailStarChange) => Promise<void>) {
    const key = createHash("sha256").update(JSON.stringify([...scope, target.mailbox, target.message])).digest("hex");
    const { workspace, actor, requestId, causationId, correlationId } = context;
    const deadline = Date.now() + 10_000;
    let delay = 25;
    for (;;) {
      const old = await repository.starOperation(workspace, key);
      if (old && old.leaseUntil > now()) {
        if (Date.now() >= deadline) throw busy();
        await setTimeout(delay);
        delay = Math.min(250, delay * 2);
        continue;
      }
      let held: MailStarOperation = { ...(old ?? { event: randomUUID(), starred: target.starred, changing: false,
        origin: { actor, requestId, causationId, correlationId } }), version: randomUUID(), leaseUntil: now() + LEASE };
      if (!await repository.putStarOperation(workspace, key, old?.version ?? null, held)) continue;
      const requested = held.starred === target.starred;
      try {
        await inspect(async (current, write) => {
          // An opposite request reconciles the interrupted operation's actual outcome before applying its own choice.
          if (current !== held.starred && requested) {
            const prepared = { ...held, changing: true, version: randomUUID(), leaseUntil: now() + LEASE };
            if (!await repository.putStarOperation(workspace, key, held.version, prepared)) throw busy();
            held = prepared;
            await write(held.starred);
          }
          const publish = held.changing && (requested || current === held.starred);
          await repository.atomically(async store => {
            if (!await store.putStarOperation(workspace, key, held.version)) throw busy();
            if (publish) await events?.publish({ ...context, ...held.origin }, "mail.message.starred", { ...target, starred: held.starred }, { subject: target.mailbox, id: held.event });
          });
        });
        if (requested) return target;
      } catch (error) {
        // A provider can commit before its reply or our outbox fails. Keep the intent so a retry can read it back.
        await repository.putStarOperation(workspace, key, held.version, held.changing ? { ...held, version: randomUUID(), leaseUntil: 0 } : undefined);
        throw error;
      }
    }
  };
}
