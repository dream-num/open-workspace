import assert from "node:assert/strict";
import { test } from "node:test";
import { openPostgres, scopedBatch } from "../postgres/database.ts";
import { startTestPostgres } from "./postgres.ts";

// Test-only native binding. CI for the ordinary client still checks the same
// commit tags. The live outbox uses them to distinguish an aborted COMMIT.
test("RT1: the wire client preserves multiple results, batch values and both commit outcomes", async t => {
  const native = process.env.WORKSPACE_TEST_PG_NATIVE ? await import("./native-client.mts") : undefined;
  const fixture = await startTestPostgres();
  t.after(() => fixture.stop());
  const database = await openPostgres(await fixture.database(), [], { max: 1 });
  t.after(() => database.close());
  const client = await database.pool.connect();
  try {
    const empty = await client.query("SELECT NULL::text AS x, 1 AS n WHERE false");
    assert.deepEqual(empty.rows, []);
    assert.equal(empty.rowCount, 0);
    const both = await client.query("BEGIN; SELECT 1 AS one") as unknown as { command: string }[];
    assert.deepEqual(both.map(row => row.command), ["BEGIN", "SELECT"]);
    const values = ["", "NULL", "two,three", "quoted\"\\", "a\nb", "\u00e9", "\u{1F642}"];
    const result = await client.query("SELECT $1::text[] AS values, $2::bigint AS n, NULL::text AS missing, '' AS empty", [values, 42]);
    assert.equal(result.rowCount, 1);
    assert.deepEqual(result.rows[0], { values, n: 42, missing: null, empty: "" });
    assert.equal((await client.query("COMMIT")).command, "COMMIT");
    await client.query("BEGIN");
    await assert.rejects(client.query("SELECT 1 / $1::integer", [0]), { code: "22012" });
    assert.equal((await client.query("COMMIT")).command, "ROLLBACK");
    assert.equal((await client.query("SELECT 1 AS n")).rows[0].n, 1);
    if (native) assert.ok(native.transportCounts.commits >= 2);
  } finally {
    client.release();
  }
});

test("RT1: a native batch rolls back on error and waiting writers cannot starve the lock holder", {
  skip: !process.env.WORKSPACE_TEST_PG_NATIVE,
}, async t => {
  const driver = await import("./native-client.mts");
  const fixture = await startTestPostgres();
  t.after(() => fixture.stop());
  const database = await openPostgres(await fixture.database(), [], { max: 7 });
  t.after(() => database.close());
  await database.pool.query("CREATE TABLE batch_probe (id integer PRIMARY KEY)");
  const write = (ids: number[]) => {
    const result = scopedBatch(database, "chat", "acme", "stream", () => ({
      text: "INSERT INTO batch_probe SELECT unnest($1::int[]) RETURNING id", values: [ids],
    }));
    assert.ok(result);
    return result;
  };
  const lease = await database.pool.connect();
  try {
    const native = lease as unknown as { nativeFinish(sql: string, values: unknown[]): Promise<unknown> };
    await assert.rejects(native.nativeFinish("INSERT INTO batch_probe VALUES ($1)", [1]), { code: "25000" });
  } finally { lease.release(); }
  const before = driver.transportCounts.atomic;
  assert.deepEqual(await write([1, 2]), [{ id: 1 }, { id: 2 }]);
  await assert.rejects(write([3, 1]), { code: "23505" });
  assert.deepEqual(await write([3]), [{ id: 3 }]);
  assert.equal(driver.transportCounts.atomic - before, 2);

  const holder = await database.pool.connect();
  try {
    await holder.query("BEGIN; SELECT pg_advisory_xact_lock(917)");
    const waiters = await Promise.all(Array.from({ length: 5 }, () => database.pool.connect()));
    const pending = waiters.map(async client => {
      try {
        await client.query("SET statement_timeout = '5s'; SELECT pg_advisory_xact_lock_shared(917)");
      } finally {
        client.release();
      }
    });
    const waiting = Promise.allSettled(pending);
    try {
      const deadline = Date.now() + 3_000;
      for (;;) {
        const locks = await database.pool.query("SELECT count(*) AS n FROM pg_locks WHERE database = (SELECT oid FROM pg_database WHERE datname = current_database()) AND locktype = 'advisory' AND objid = 917 AND NOT granted");
        if (locks.rows[0].n === 5) break;
        assert.ok(Date.now() < deadline, "All five waiters must reach the server");
      }
    } finally {
      await holder.query("COMMIT");
    }
    for (const result of await waiting) assert.equal(result.status, "fulfilled");
  } finally {
    holder.release();
  }
});
