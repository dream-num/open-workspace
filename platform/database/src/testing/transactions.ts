import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import type { WorkspaceFile } from "@open-workspace/core/files";
import type { OutboxRepository } from "@open-workspace/server-core/events/repository";
import type { WorkspaceDatabase } from "../open.ts";

/*
 * What both databases promise about transactions, whatever a caller waits for in between, so that a module
 * cannot tell them apart (sqlite/database.ts, postgres/database.ts). The rules of each repository are tested
 * by its module's contract; these are about `atomically`.
 */

export type Open = (context: TestContext) => Promise<Pick<WorkspaceDatabase, "files" | "accounts" | "access" | "organization" | "config"> & { outbox: OutboxRepository }>;

const folder = (id: string, more: Partial<WorkspaceFile> = {}): WorkspaceFile => ({ id, name: id, kind: "folder", parentId: null, createdAt: 1, modifiedAt: 1, ...more });
const ids = (all: WorkspaceFile[]) => all.map((file) => file.id).sort();

export function transactionRules(name: string, open: Open) {
  test(`${name}: a transaction keeps what it stored only when it ends well`, async (context) => {
    const { files } = await open(context);
    await files.atomically((store) => store.put("default", "me", folder("kept")));
    await assert.rejects(files.atomically(async (store) => {
      await store.put("default", "me", folder("dropped"));
      throw new Error("changed my mind");
    }), /changed my mind/);
    assert.deepEqual(ids(await files.list("default", "me")), ["kept"]);
  });

  test(`${name}: transactions take turns, so what one read still holds when it writes`, async (context) => {
    const { files } = await open(context);
    await files.put("default", "me", folder("counter", { size: 0 }));
    // Each reads the count, waits, and writes it one higher. Without turns, most would write the same number.
    await Promise.all(Array.from({ length: 8 }, () => files.atomically(async (store) => {
      const counter = (await store.list("default", "me")).find((file) => file.id === "counter")!;
      await wait(5);
      await store.put("default", "me", { ...counter, size: (counter.size ?? 0) + 1 });
    })));
    assert.equal((await files.list("default", "me")).find((file) => file.id === "counter")?.size, 8);
  });

  test(`${name}: inside a transaction, the repository outside it refuses to work`, async (context) => {
    const { files, accounts } = await open(context);
    const refusal = /use the repository it hands over/;
    await assert.rejects(files.atomically(async (store) => {
      await store.put("default", "me", folder("dropped"));
      await files.list("default", "me");
    }), refusal);
    // Another module's repository in the same database is refused just the same.
    await assert.rejects(files.atomically(() => accounts.countSignedIn()), refusal);
    await assert.rejects(files.atomically(() => files.atomically((store) => store.list("default", "me"))), refusal);
    // The refusal ended the transaction, and the database goes on answering.
    assert.deepEqual(await files.list("default", "me"), []);
  });

  test(`${name}: designated authorization reads join only during an explicit transaction scope`, async (context) => {
    const { files, accounts, access, organization, config } = await open(context);
    const read = access.withTransactionReads;
    assert.ok(read);
    const refusal = /use the repository it hands over/;
    await assert.rejects(read(() => files.catalog("default")), /require an active transaction/);
    await files.atomically(async (store) => {
      await store.put("default", "me", folder("kept"));
      await assert.rejects(files.catalog("default"), refusal);
      let finish!: () => void;
      const afterScope = new Promise<void>((resolve) => { finish = resolve; });
      const escaped = await read(async () => {
        assert.deepEqual(ids(await files.catalog("default")), ["kept"]);
        assert.deepEqual(await files.teamDrives("default", "me"), []);
        assert.deepEqual(await access.grants("default", "drive.file", ["kept"]), []);
        assert.deepEqual(await access.settings("default", "drive.file", ["kept"]), []);
        assert.deepEqual(await organization.membershipsOf("me"), []);
        assert.deepEqual(await organization.groupsOf("default", "me"), []);
        assert.equal(await config.get("organization", "default", "test"), undefined);
        await assert.rejects(accounts.countSignedIn(), refusal);
        await assert.rejects(files.put("default", "me", folder("aborted")), refusal);
        await assert.rejects(access.atomically(async () => {}), refusal);
        return { later: afterScope.then(() => assert.rejects(files.catalog("default"), refusal)) };
      });
      finish();
      await escaped.later;
    });
    assert.deepEqual(ids(await files.catalog("default")), ["kept"]);
  });

  test(`${name}: a transaction asked for inside a transaction is part of it`, async (context) => {
    const { files } = await open(context);
    await assert.rejects(files.atomically(async (store) => {
      await store.atomically((inner) => inner.put("default", "me", folder("dropped")));
      throw new Error("the outer one fails");
    }), /the outer one fails/);
    assert.deepEqual(await files.list("default", "me"), []);
  });

  test(`${name}: the platform's stores join the transaction they are called in, whichever repository began it`, async (context) => {
    const { files, outbox } = await open(context);
    const event = (id: string) => ({
      specversion: "1.0" as const, id, source: "/workspaces/default/modules/drive", type: "drive.file.created", time: "2026-11-21T10:00:00.000Z",
      datacontenttype: "application/json" as const, data: {}, typeversion: 1, workspace: "default", module: "drive", actorid: "me", actorkind: "person",
      requestid: "r", correlationid: "r",
    });
    // The change and its event are kept together, or neither is.
    await files.atomically(async (store) => {
      await store.put("default", "me", folder("kept"));
      await outbox.add(event("e-kept"), 1);
    });
    await assert.rejects(files.atomically(async (store) => {
      await store.put("default", "me", folder("dropped"));
      await outbox.add(event("e-dropped"), 2);
      throw new Error("changed my mind");
    }), /changed my mind/);
    assert.deepEqual(ids(await files.list("default", "me")), ["kept"]);
    assert.deepEqual((await outbox.undispatched(10)).map((entry) => entry.id), ["e-kept"]);
    // Asked for inside another's transaction, its own transaction is part of that one.
    await assert.rejects(files.atomically(async () => {
      await outbox.atomically((store) => store.add(event("e-inner"), 3));
      throw new Error("the outer one fails");
    }), /the outer one fails/);
    assert.equal(await outbox.get("e-inner"), undefined);
  });

  test(`${name}: the repository of a transaction stops working when the transaction ends`, async (context) => {
    const { files } = await open(context);
    const kept = await files.atomically(async (store) => store);
    await assert.rejects(kept.list("default", "me"), /a transaction that has ended/);
    await assert.rejects(kept.atomically((store) => store.list("default", "me")), /a transaction that has ended/);
  });
}
