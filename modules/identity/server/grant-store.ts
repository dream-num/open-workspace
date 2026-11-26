import { WorkspaceError } from "@open-workspace/core/errors";
import type { GrantStore } from "@open-workspace/server-core/capabilities";
import type { AppsRepository } from "./apps-repository.ts";

/** Identity owns both the grant and its consumption receipt. The registry decides resource coverage. */
export function grantStore(apps: AppsRepository): GrantStore {
  return {
    async items(context, at, operation) {
      const app = context.delegation!;
      const items = await apps.grantItemsOf(context.actor.id, context.workspace, app.client);
      const receipts = operation && context.taskId ? await apps.grantReceipts(app.grant, operation, context.taskId) : [];
      return items.filter(item => item.grant === app.grant && (item.expiresAt === undefined || item.expiresAt > at)
        && (item.revokedAt === undefined || receipts.includes(item.id)))
        .map(item => item.revokedAt === undefined ? item : { ...item, revokedAt: undefined });
    },
    bindTask: (grant, operation, task) => apps.bindGrantReceipts(grant, operation, task),
    async consume(context, at, used, operation) {
      const app = context.delegation!;
      const missing = (act: string) => new WorkspaceError("forbidden", "Approve the " + act + " act on this resource for the app.", { detail: { resolution: "approve_yourself", act } });
      await apps.atomically(async store => {
        const receipts = context.taskId ? await store.grantReceipts(app.grant, operation, context.taskId) : [];
        // Acquire item locks in a stable order. Concurrent narrowing must be visible before the effect runs.
        for (const [id, acts] of [...used].sort(([a], [b]) => a.localeCompare(b))) {
          if (receipts.includes(id)) continue;
          if (!await store.touchGrantItem(id, at)) throw missing([...acts][0]);
          await store.recordGrantReceipt(id, operation, context.taskId);
        }
        const locked = await store.grantItemsOf(context.actor.id, context.workspace, app.client);
        for (const [id, acts] of used) {
          const item = locked.find(entry => entry.id === id && entry.grant === app.grant);
          for (const act of acts) {
            if (!item || item.confirm || !item.acts.includes(act) || (item.expiresAt !== undefined && item.expiresAt <= at)) throw missing(act);
          }
        }
      });
    },
  };
}
