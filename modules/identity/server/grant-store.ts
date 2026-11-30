import { missingGrant, type GrantStore } from "@open-workspace/server-core/capabilities";
import { everything } from "@open-workspace/core/grant";
import type { AppsRepository } from "./apps-repository.ts";

/** Identity owns both the grant and its consumption receipt. The registry decides resource coverage. */
export function grantStore(apps: AppsRepository): GrantStore {
  return {
    async items(context, at, operation, receipt) {
      const app = context.delegation!;
      const items = await apps.grantItemsOf(context.actor.id, context.workspace, app.client);
      const receipts = operation ? await apps.grantReceipts(app.grant, operation, receipt?.root, receipt?.inheritedOperation) : new Map<string, string[]>();
      return items.filter(item => item.grant === app.grant && (item.expiresAt === undefined || item.expiresAt > at)
        && (item.revokedAt === undefined || receipts.has(item.id)))
        .map(item => item.revokedAt === undefined ? item : { ...item, acts: item.acts.filter(act => receipts.get(item.id)?.includes(act)), revokedAt: undefined });
    },
    async bindTask(grant, operation, task) {
      // A worker may recheck authority within the file transaction after its single-use receipts were bound.
      const unbound = await apps.grantReceipts(grant, operation);
      if (unbound.size) await apps.bindGrantReceipts(grant, operation, task);
    },
    async consume(context, at, used, operation, receipt) {
      const app = context.delegation!;
      await apps.atomically(async store => {
        const receipts = receipt?.root ? await store.grantReceipts(app.grant, operation, receipt.root, receipt.inheritedOperation) : new Map<string, string[]>();
        // Acquire item locks in a stable order. Concurrent narrowing must be visible before the effect runs.
        for (const [id, acts] of [...used].sort(([a], [b]) => a.localeCompare(b))) {
          const spent = receipts.get(id);
          if (spent) {
            for (const act of acts) if (!spent.includes(act)) throw missingGrant(act);
            continue;
          }
          if (!await store.touchGrantItem(id, at)) throw missingGrant([...acts][0]);
          await store.recordGrantReceipt(id, [...acts], operation, receipt?.root);
        }
        const locked = await store.grantItemsOf(context.actor.id, context.workspace, app.client);
        for (const [id, acts] of used) {
          const item = locked.find(entry => entry.id === id && entry.grant === app.grant);
          for (const act of acts) {
            if (!item || item.confirm || !(item.acts.includes(act) || item.acts.includes(everything)) || (item.expiresAt !== undefined && item.expiresAt <= at)) throw missingGrant(act);
          }
        }
      });
    },
  };
}
