import assert from "node:assert/strict";
import { test } from "node:test";
import { UniverType } from "@univerjs/protocol";
import type pg from "pg";
import { workspaceMigrations } from "../schema/index.ts";
import { startTestPostgres } from "../testing/postgres.ts";
import { postgresCollaboration } from "./collaboration.ts";
import { openPostgres, withTransactionReads } from "./database.ts";
import { postgresFiles } from "./files.ts";

/** The observer sees a real PostgreSQL commit before disconnecting the writer, while its caller never receives the reply. */
test("native PostgreSQL: disconnecting before and after COMMIT keeps the private checklist and its source together", async t => {
  const service = await startTestPostgres();
  t.after(() => service.stop());
  const db = await openPostgres(await service.database(), workspaceMigrations);
  t.after(() => db.close());
  let cut: "before" | "after" | undefined;
  const connect = async () => {
    const client = await db.pool.connect();
    return new Proxy(client, { get(target, key) {
      if (key === "query") return async (...args: Parameters<pg.PoolClient["query"]>) => {
        if ((args[0] as unknown) !== "COMMIT" || !cut) return Reflect.apply(target.query, target, args);
        const when = cut;
        cut = undefined;
        const { rows: [{ pid }] } = await target.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
        if (when === "after") await target.query("COMMIT");
        await db.pool.query("SELECT pg_terminate_backend($1)", [pid]);
        throw Object.assign(new Error("Connection terminated before the caller received a COMMIT reply."), { code: "08006" });
      };
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    } });
  };
  const pool = new Proxy(db.pool, { get(target, key) {
    if (key === "connect") return connect;
    const value = Reflect.get(target, key, target);
    return typeof value === "function" ? value.bind(target) : value;
  } });
  const database = { ...db, pool };
  const storage = await postgresCollaboration(database);
  const files = postgresFiles(database);
  const unitID = "private-checklist", userID = "person", memberID = "workspace-checklist:stable";
  const type = UniverType.UNIVER_SHEET;
  const context = { userID, customData: {}, request: {} };
  await storage.database.createUnit(context, {
    record: { unitID, type, headRevision: 1, creatorID: userID, createdAt: 1, metadata: {} },
    snapshot: { unitID, type, rev: 1, workbook: { unitID, rev: 1, creator: userID, name: "Checklist", sheetOrder: [], sheets: {}, resources: [], blockMeta: {}, originalMeta: new Uint8Array() },
      doc: undefined, slide: undefined, board: undefined }, sheetBlocks: [],
  });
  const changeset = { unitID, type, baseRev: 1, revision: 2, userID, memberID, sid: "stable", reqId: 1, metadata: {}, mutations: [] };
  const submit = () => storage.commitChecklist!({ ...context, memberID, request: { changeset } }, { changeset, unitMetadata: {} });
  await assert.rejects(submit(), /requires the active private Drive/);
  const guarded = () => files.checklistTransaction!(store => withTransactionReads(database, async () => {
    await store.claimFirstDayPair("default", userID, { guide: "guide", checklist: unitID });
    return submit();
  }));
  cut = "before";
  await assert.rejects(guarded(), /whether it was is not known/);
  assert.equal(await files.firstDayPair("default", userID), undefined);
  assert.equal((await storage.database.getUnit(context, unitID))!.headRevision, 1);
  cut = "after";
  await assert.rejects(guarded(), /whether it was is not known/);
  assert.deepEqual(await files.firstDayPair("default", userID), { guide: "guide", checklist: unitID });
  assert.equal((await storage.database.getUnit(context, unitID))!.headRevision, 2);
  assert.deepEqual(await guarded(), { status: "revision-mismatch", actualHeadRevision: 2 });
  const revisions = await storage.database.getChangesets(context, unitID, { from: 1 });
  assert.ok(revisions);
  assert.deepEqual(revisions.map(({ revision, sid, reqId }) => ({ revision, sid, reqId })), [{ revision: 2, sid: "stable", reqId: 1 }]);
});
