import assert from "node:assert/strict";
import { test } from "node:test";
import type { RecordingRecord, RecordingRepository } from "./repository.ts";

/* What every store of the recording module does, run against each (memory here, both databases in platform/database). */

const recording = (id: string, change: Partial<RecordingRecord> = {}): RecordingRecord => ({
  id, workspace: "default", call: "c1", mode: "audio", state: "recording", startedBy: "ada",
  access: { owner: "ada", grants: [{ user: "hedy", role: "viewer", grantedBy: "ada", grantedAt: 100 }] }, operationId: "op1", requestedAt: 100, startedAt: 110, revision: 2, ...change,
});

export function recordingRepositoryContract(name: string, make: () => RecordingRepository | Promise<RecordingRepository>) {
  test(`${name}: recordings are kept as given, by their organization and their call, oldest first`, async () => {
    const store = await make();
    const bare: RecordingRecord = { id: "r2", workspace: "default", call: "c1", mode: "tracks", state: "requested", startedBy: "grace", access: { owner: "grace", grants: [] }, requestedAt: 50, revision: 1 };
    await store.putRecording(recording("r1"));
    await store.putRecording(bare);
    await store.putRecording(recording("r3", { call: "c2" }));
    assert.deepEqual(await store.recording("default", "r1"), recording("r1"));
    assert.deepEqual(await store.recording("default", "r2"), bare);
    assert.equal(await store.recording("other", "r1"), undefined);
    assert.deepEqual((await store.recordingsOf("default", "c1")).map((entry) => entry.id), ["r2", "r1"]);
    await store.putRecording(recording("r1", { state: "failed", reason: "The recorder stopped.", stoppedAt: 300, revision: 3 }));
    assert.equal((await store.recording("default", "r1"))?.reason, "The recorder stopped.");
  });

  test(`${name}: what is changed inside atomically is kept together, or not at all`, async () => {
    const store = await make();
    await assert.rejects(store.atomically(async (inside) => {
      await inside.putRecording(recording("r1"));
      throw new Error("refused");
    }));
    assert.equal(await store.recording("default", "r1"), undefined);
  });
}
