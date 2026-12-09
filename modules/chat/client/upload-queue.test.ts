import assert from "node:assert/strict";
import test from "node:test";
import { canSendAttachments, createUploadRunner, MAX_CONCURRENT_UPLOADS, readyAttachmentIds, type QueuedAttachment } from "./upload-queue.ts";

test("createUploadRunner bounds concurrency to MAX_CONCURRENT_UPLOADS and drains all tasks", async () => {
  const runner = createUploadRunner(MAX_CONCURRENT_UPLOADS);
  let current = 0;
  let peak = 0;
  const completed: string[] = [];
  const resolvers: (() => void)[] = [];

  for (let index = 0; index < 5; index += 1) {
    const key = `file-${index}`;
    runner.enqueue(key, async () => {
      current += 1;
      peak = Math.max(peak, current);
      await new Promise<void>((resolve) => { resolvers.push(resolve); });
      completed.push(key);
      current -= 1;
    });
  }

  assert.equal(runner.inFlight(), MAX_CONCURRENT_UPLOADS);
  assert.equal(runner.queued(), 3);
  assert.equal(peak, MAX_CONCURRENT_UPLOADS);

  while (resolvers.length > 0 || runner.inFlight() > 0) {
    const resolve = resolvers.shift();
    if (resolve) resolve();
    await new Promise((done) => setTimeout(done, 0));
  }

  assert.equal(peak, MAX_CONCURRENT_UPLOADS);
  assert.deepEqual(completed, ["file-0", "file-1", "file-2", "file-3", "file-4"]);
  assert.equal(runner.inFlight(), 0);
  assert.equal(runner.queued(), 0);
});

test("createUploadRunner cancels pending items and supports re-enqueuing a retried key", async () => {
  const runner = createUploadRunner(1);
  const ran: string[] = [];
  let releaseFirst!: () => void;

  runner.enqueue("a", async () => {
    ran.push("a");
    await new Promise<void>((resolve) => { releaseFirst = resolve; });
  });
  runner.enqueue("b", async () => { ran.push("b"); });
  runner.enqueue("c", async () => { ran.push("c"); });

  runner.cancel("b");
  assert.equal(runner.isCancelled("b"), true);
  assert.equal(runner.queued(), 1);

  releaseFirst();
  await new Promise((done) => setTimeout(done, 10));
  assert.deepEqual(ran, ["a", "c"]);

  // Re-enqueuing a previously cancelled/failed key clears its cancelled flag and runs it.
  runner.enqueue("b", async () => { ran.push("b-retry"); });
  await new Promise((done) => setTimeout(done, 10));
  assert.equal(runner.isCancelled("b"), false);
  assert.deepEqual(ran, ["a", "c", "b-retry"]);
});

test("canSendAttachments blocks while uploading or failed and readyAttachmentIds filters ready items", () => {
  const uploading: QueuedAttachment[] = [
    { key: "1", id: "f1", name: "a.png", state: "ready" },
    { key: "2", name: "b.png", state: "uploading" },
  ];
  const failed: QueuedAttachment[] = [
    { key: "1", id: "f1", name: "a.png", state: "ready" },
    { key: "2", name: "b.png", state: "failed", error: "Quota exceeded" },
  ];
  const ready: QueuedAttachment[] = [
    { key: "1", id: "f1", name: "a.png", state: "ready" },
    { key: "2", id: "f2", name: "b.mp4", state: "ready" },
  ];

  assert.equal(canSendAttachments(uploading), false);
  assert.equal(canSendAttachments(failed), false);
  assert.equal(canSendAttachments(ready), true);
  assert.deepEqual(readyAttachmentIds(failed), ["f1"]);
  assert.deepEqual(readyAttachmentIds(ready), ["f1", "f2"]);
});
