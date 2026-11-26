import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { PlatformScheduleRepository } from "./chat-platform-schedules-repository.ts";

export function platformScheduleRepositoryContract(engine: string, open: (t: TestContext) => Promise<{
  store: PlatformScheduleRepository; removeInstallation(): Promise<void>;
}>) {
  test(`${engine}: schedules bind the installation and service account to one organization and claim each week once`, async t => {
    const { store, removeInstallation } = await open(t);
    const row = { id: "weekly", installationId: "bot", serviceAccount: "reporter", conversation: "team-room", sourceId: "folder", kind: "weekly_report",
      schedule: { start: "2026-11-01T09:00", timeZone: "America/New_York", recurrence: "FREQ=WEEKLY", dst: { skipped: "skip", repeated: "earlier" } } } as const;
    const at = "2026-11-01T14:00:00Z", next = "2026-11-08T14:00:00Z";
    const emptySource = { ...row, sourceId: " " };
    await assert.rejects(async () => store.add("default", emptySource, at), /needs a source/);
    assert.equal(await store.add("other", row, at), false);
    assert.equal(await store.add("default", { ...row, serviceAccount: "other-reporter" }, at), false);
    assert.equal(await store.add("default", row, at), true);
    assert.deepEqual(await store.list("default", "bot"), [row]);
    assert.deepEqual(await store.list("other", "bot"), []);
    assert.equal(await store.get("other", "bot", row.id), undefined);
    assert.equal(await store.remove("default", "different-bot", row.id), false);
    assert.equal(await store.remove("other", "bot", row.id), false);
    await assert.rejects(store.atomically(async tx => {
      assert.ok(await tx.advance("default", "bot", row.id, at, next));
      throw new Error("roll back the queue handoff");
    }), /roll back/);
    const advance = () => store.atomically(tx => tx.advance("default", "bot", row.id, at, next));
    assert.deepEqual((await Promise.all([advance(), advance()])).sort(), [false, true]);
    assert.equal(await store.remove("default", "bot", row.id), true);
    assert.equal(await store.remove("default", "bot", row.id), false);
    assert.ok(await store.add("default", row, at));
    await removeInstallation();
    assert.deepEqual(await store.list("default", "bot"), []);
  });
}
