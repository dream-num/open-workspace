import assert from "node:assert/strict";
import { test } from "node:test";
import type { RestoreReport } from "@open-workspace/core/operations";
import type { RestoreRepository } from "./restore.ts";

/* What every store of restores does, run against each (memory here, both databases in platform/database). */

const report = (id: string, restoredAt: number): RestoreReport => ({
  id, state: "held", restoredAt, backup: { id: `set-${id}`, takenAt: restoredAt - 5, database: "sqlite" },
  apart: { address: "https://drill.example.com" }, journal: { source: "/mnt/journal", read: 2, problems: [{ kind: "gap", from: 3, to: 3, message: "Entry 3 is missing." }] },
  applied: [{ seq: 1, at: 1, type: "authorization.access.changed", workspace: "default", summary: "Took it away again." }],
  passedOver: [{ seq: 2, at: 2, type: "identity.browser.revoked", workspace: "default", summary: "A browser.", reason: "Covered." }],
  invalidated: { sessions: 2, appTokens: 1 }, paused: 1,
});

export function restoreRepositoryContract(name: string, make: () => RestoreRepository | Promise<RestoreRepository>) {
  test(`${name}: a restore is kept as reported, the last one answered, and released once`, async () => {
    const store = await make();
    assert.equal(await store.latest(), undefined);
    await store.put(report("first", 100));
    await store.put(report("second", 200));
    assert.deepEqual(await store.latest(), report("second", 200));
    assert.equal(await store.release("missing", "hedy", 300), undefined);
    const released = await store.release("second", "hedy", 300);
    assert.deepEqual(released, { ...report("second", 200), state: "released", releasedBy: "hedy", releasedAt: 300 });
    // Released once: a second release keeps the first one's facts.
    assert.deepEqual(await store.release("second", "grace", 400), released);
    assert.deepEqual(await store.latest(), released);
  });
}
