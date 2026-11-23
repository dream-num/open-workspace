import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { defaultCallPolicy } from "@open-workspace/core/call";
import type { CallRecord, EndpointRecord, InvitationRecord, ParticipantRecord, RtcRepository } from "@open-workspace/rtc-server/repository";
import { openPostgres } from "../postgres/database.ts";
import { postgresRtc } from "../postgres/rtc.ts";
import { workspaceMigrations } from "../schema/index.ts";
import { openDatabase } from "../sqlite/database.ts";
import { sqliteRtc } from "../sqlite/rtc.ts";
import { startTestPostgres } from "./postgres.ts";

const call: CallRecord = {
  id: "call", workspace: "default", originType: "meet.meeting", originId: "meeting", mode: "group", state: "ringing",
  createdBy: "host", createdAt: 100, policy: defaultCallPolicy, policyRevision: 1, revision: 1, mediaEpoch: 0,
};
const invitation: InvitationRecord = {
  workspace: "default", call: "call", invitee: "grace", inviteeName: "Grace", invitedBy: "host",
  state: "offered", offeredAt: 100, expiresAt: 200, revision: 1,
};
const participant: ParticipantRecord = {
  workspace: "default", id: "p", call: "call", user: "grace", name: "Grace", role: "participant", admission: "invited",
  source: "call.invitation", reason: "Invited", stopped: { audio: false, video: false, screen: false }, revision: 1,
};
const endpoint = (id: string): EndpointRecord => ({
  id, workspace: "default", call: "call", participant: "p", user: "grace", deviceRef: id, clientKind: "page", mode: "publish", state: "connected",
  connectionEpoch: 1, protocolVersion: 1, createdAt: 150, seenAt: 150,
});

for (const backend of ["sqlite", "postgres"] as const) {
  test(`${backend}: invitation expiry, tenant boundaries and the single publishing seat survive transactions`, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "r2-rtc-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const store = await (async () => {
      if (backend === "sqlite") {
        const db = openDatabase(dir, workspaceMigrations);
        t.after(() => db.close());
        return sqliteRtc(db);
      }
      const pg = await startTestPostgres();
      const db = await openPostgres(await pg.database(), workspaceMigrations);
      t.after(async () => { await db.close(); await pg.stop(); });
      return postgresRtc(db);
    })();
    await store.atomically(async tx => {
      await tx.putCall(call);
      await tx.putParticipant(participant);
      await tx.putInvitation(invitation);
    });
    assert.deepEqual(await store.call("default", "call"), call);
    assert.deepEqual(await store.invitationsFor("another", "grace", ["offered"]), []);
    assert.deepEqual(await store.invitationsFor("default", "another", ["offered"]), []);
    assert.deepEqual(await store.expiring(199, 5), []);
    assert.deepEqual(await store.expiring(200, 5), [invitation]);
    const outcomes = await Promise.allSettled(["desktop", "phone"].map(id => store.atomically(async tx => {
      await tx.putEndpoint(endpoint(id));
      await tx.putInvitation({ ...invitation, state: "accepted", answeredEndpoint: id, answeredAt: 150, revision: 2 });
    })));
    assert.equal(outcomes.filter(x => x.status === "fulfilled").length, 1);
    const [publisher] = await store.endpoints("default", "call");
    assert.deepEqual(publisher, endpoint(publisher!.id));
    assert.equal((await store.invitations("default", "call"))[0]?.answeredEndpoint, publisher!.id);
    assert.deepEqual(await store.expiring(1000, 5), []);
    await assert.rejects(store.putEndpoint({ ...endpoint("invalid"), user: "another", mode: "listen" }));
    await store.atomically(async tx => {
      await tx.putEndpoint({ ...publisher!, mode: "listen" });
      await tx.putEndpoint(endpoint("handover"));
    });
    assert.deepEqual((await store.endpoints("default", "call")).filter(e => e.mode === "publish").map(e => e.id), ["handover"]);
    await assert.rejects(store.atomically(async tx => {
      await tx.putEndpoint({ ...endpoint("handover"), state: "left" });
      throw new Error("Roll back seat release");
    }));
    assert.equal((await store.endpoint("default", "handover"))?.state, "connected");
  });
}

// Migration 122 recovers the last departure even if the old server stopped before it could end the room.
for (const backend of ["sqlite", "postgres"] as const) {
  test(`${backend}: upgrading an active call restores only its vacant-room deadline`, async t => {
    const before = workspaceMigrations.filter(step => step.id !== 122);
    const seed = async (store: RtcRepository) => {
      for (const id of ["vacant", "occupied"]) {
        await store.putCall({ ...call, id, state: "active", startedAt: 120 });
        await store.putParticipant({ ...participant, id, call: id });
        await store.putEndpoint({ ...endpoint(id), call: id, participant: id,
          ...(id === "vacant" && { state: "left" as const, leftAt: 190 }) });
      }
    };
    const check = async (store: RtcRepository) => {
      assert.deepEqual(await store.emptyCalls(189, 10), []);
      assert.deepEqual((await store.emptyCalls(190, 10)).map(c => c.id), ["vacant"]);
      assert.equal((await store.call("default", "occupied"))?.emptySince, undefined);
    };
    if (backend === "sqlite") {
      const dir = await mkdtemp(join(tmpdir(), "r2-rtc-upgrade-"));
      t.after(() => rm(dir, { recursive: true, force: true }));
      const old = openDatabase(dir, before);
      try { await seed(sqliteRtc(old)); } finally { old.close(); }
      const current = openDatabase(dir, workspaceMigrations);
      try { await check(sqliteRtc(current)); } finally { current.close(); }
    } else {
      const pg = await startTestPostgres();
      t.after(() => pg.stop());
      const url = await pg.database();
      const old = await openPostgres(url, before);
      try { await seed(postgresRtc(old)); } finally { await old.close(); }
      const current = await openPostgres(url, workspaceMigrations);
      try { await check(postgresRtc(current)); } finally { await current.close(); }
    }
  });
}
