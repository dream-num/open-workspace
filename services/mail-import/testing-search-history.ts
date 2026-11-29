import assert from "node:assert/strict";
import { statfs } from "node:fs/promises";
import { setTimeout as wait } from "node:timers/promises";

interface SearchHistory {
  accountId: string;
  address: string;
  domain: string;
  directory: string;
  blobId: string;
  arrival: string;
  maxObjectsInSet: number;
  call<T>(method: string, args: Record<string, unknown>): Promise<T>;
}

/** Populate the ordinary upstream mailbox and wait for all bodies to enter its index before measuring. */
export async function populateSearchHistory(history: SearchHistory) {
  const { accountId, address, domain, blobId, arrival, call } = history;
  const boxes = await call<{ created: { history: { id: string } } }>("Mailbox/set", {
    accountId, create: { history: { name: "Private search history" } },
  });
  const folder = boxes.created.history.id;
  const batchSize = Math.min(256, history.maxObjectsInSet);
  assert.ok(Number.isInteger(batchSize) && batchSize > 0);
  const total = 100_000;
  for (let offset = 0; offset < total; offset += batchSize) {
    const disk = await statfs(history.directory);
    assert.ok(disk.bavail * disk.bsize > 2 * 1024 ** 3, "Keep at least 2 GiB free while preparing the disposable fixture");
    const create: Record<string, object> = {};
    for (let id = offset; id < Math.min(offset + batchSize, total); id++) {
      const sameDate = id % 3 === 2;
      const sender = sameDate ? "project-" + id % 43 : ["archive-postgres", "archive-sqlite"][id % 3];
      create["e" + id] = {
        mailboxIds: { [folder]: true }, from: [{ email: sender + "@" + domain }], to: [{ email: address }],
        messageId: ["history-" + id + "@" + domain], subject: "Project " + id % 73 + " update " + id,
        receivedAt: sameDate ? arrival : new Date(Date.UTC(2018, 0, 1) + id * 1000).toISOString(),
        textBody: [{ partId: "body", type: "text/plain" }], bodyValues: { body: { value: "Searchhistory item " + id } },
        ...(id % 5 === 0 && { attachments: [{ blobId, type: "application/octet-stream", name: "notes.bin", disposition: "attachment" }] }),
      };
    }
    const added = await call<{ created: Record<string, unknown> }>("Email/set", { accountId, create });
    assert.equal(Object.keys(added.created).length, Object.keys(create).length);
  }
  const deadline = performance.now() + 10 * 60_000;
  for (;;) {
    const page = await call<{ total: number }>("Email/query", {
      accountId, filter: { inMailbox: folder, body: "searchhistory" }, calculateTotal: true, limit: 1,
    });
    if (page.total === total) return;
    assert.ok(page.total < total && performance.now() < deadline, "Native full-text index contains " + page.total + " of " + total + " seeded messages");
    await wait(500);
  }
}
