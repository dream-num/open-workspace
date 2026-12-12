import assert from "node:assert/strict";
import test from "node:test";
import { checkingLiveCredentials } from "@open-workspace/server-core/identity";
import { credentialReads } from "./credential-reads.ts";
import type { Queryable } from "./database.ts";

test("only simultaneous primary credential reads in the same partition share a statement", async () => {
  const primary: Queryable = { query() { throw new Error("Unexpected SQL"); } };
  const transaction = { ...primary };
  const calls: [Queryable, string, string[]][] = [];
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  const lookup = credentialReads(primary, async (on, partition, keys) => {
    calls.push([on, partition, keys]);
    if (calls.length === 1) await hold;
    return new Map(keys.map(key => [key, partition + key]));
  });
  await checkingLiveCredentials.run(true, async () => {
    const first = Promise.all(["a", "b", "a"].map(key => lookup(primary, "one", key)));
    await Promise.resolve();
    const next = await Promise.all([lookup(primary, "one", "a"), lookup(primary, "two", "a")]);
    release();
    assert.deepEqual(await first, ["onea", "oneb", "onea"]);
    assert.deepEqual(next, ["onea", "twoa"]);
    await Promise.all([lookup(transaction, "one", "a"), lookup(transaction, "one", "b")]);
  });
  await Promise.all([lookup(primary, "one", "a"), lookup(primary, "one", "b")]);
  assert.deepEqual(calls.map(([on, partition, keys]) => [on === primary, partition, keys]), [
    [true, "one", ["a", "b"]], [true, "one", ["a"]], [true, "two", ["a"]],
    [false, "one", ["a"]], [false, "one", ["b"]], [true, "one", ["a"]], [true, "one", ["b"]],
  ]);
});
