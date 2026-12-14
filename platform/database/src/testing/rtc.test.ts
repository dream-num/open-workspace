import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { defaultCallPolicy } from "@open-workspace/core/call";
import type { CallRecord, EndpointRecord, InvitationRecord, MediaObjectRecord, ParticipantRecord, RoomBindingRecord, RtcRepository } from "@open-workspace/rtc-server/repository";
import { openPostgres } from "../postgres/database.ts";
import { postgresRtc } from "../postgres/rtc.ts";
import { workspaceMigrations } from "../schema/index.ts";
import { openDatabase } from "../sqlite/database.ts";
import { sqliteRtc } from "../sqlite/rtc.ts";
import { removeTestDirectory } from "./directory.ts";
import { startTestPostgres } from "./postgres.ts";
import { openTestDatabase } from "./sqlite.ts";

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
    const store = await (async () => {
      if (backend === "sqlite") return sqliteRtc(openTestDatabase("r2-rtc-"));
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
    assert.equal(await store.occupiedSeats("default", "call"), 1);
    assert.equal(await store.occupiedSeats("another", "call"), 0);
    assert.deepEqual(await store.stageRoster("another", "call", "p", 1), { participants: [], endpoints: [] });
    const stage = await store.stageRoster("default", "call", "p", 1);
    assert.deepEqual(stage.participants, [participant]);
    assert.deepEqual(stage.endpoints, await store.endpoints("default", "call"));
    assert.deepEqual(await store.endpoints("default", "call", "other"), []);
    assert.deepEqual(await store.endpoints("default", "call", "p"), await store.endpoints("default", "call"));
    await assert.rejects(store.atomically(async tx => {
      await tx.putEndpoint({ ...publisher!, mode: "listen", state: "reconnecting" });
      await tx.putEndpoint({ ...endpoint("handover"), state: "left" });
      assert.equal(await tx.occupiedSeats("default", "call"), 1);
      await tx.putEndpoint({ ...publisher!, mode: "listen", state: "left" });
      assert.equal(await tx.occupiedSeats("default", "call"), 0);
      throw new Error("Roll back departures");
    }), /Roll back departures/);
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
      t.after(() => removeTestDirectory(dir));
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

// R3: a call's binding and its media objects, the same on both databases (RTC-015, RTC-018, RTC-019, RTC-024).
for (const backend of ["sqlite", "postgres"] as const) {
  test(`${backend}: a call's media binding and objects keep their epoch, their owner and one object per operation`, async (t) => {
    const store = await (async () => {
      if (backend === "sqlite") return sqliteRtc(openTestDatabase("r3-rtc-"));
      const pg = await startTestPostgres();
      const db = await openPostgres(await pg.database(), workspaceMigrations);
      t.after(async () => { await db.close(); await pg.stop(); });
      return postgresRtc(db);
    })();
    await store.atomically(async tx => {
      for (const id of ["call", "other"]) await tx.putCall({ ...call, id, state: "active" });
    });
    const binding: RoomBindingRecord = { workspace: "default", call: "call", provider: "mediasoup", mediaEpoch: 1, state: "placing", operationId: "place-1", version: 1, leaseExpiresAt: 0, updatedAt: 10 };
    await store.putBinding(binding);
    assert.deepEqual(await store.binding("default", "call"), binding);
    assert.equal(await store.binding("another", "call"), undefined);
    const ready: RoomBindingRecord = { ...binding, state: "ready", node: "node-a", boot: "boot-1", roomHandle: "room-1", capabilities: { codecs: [{ mimeType: "audio/opus", clockRate: 48000 }] }, leaseExpiresAt: 5000, updatedAt: 20 };
    await store.putBinding(ready);
    await store.putBinding({ ...binding, call: "other", state: "closing", operationId: "close-1", updatedAt: 5 });
    assert.deepEqual(await store.binding("default", "call"), ready);
    assert.deepEqual((await store.bindings(["ready", "closing"], 10)).map(entry => entry.call), ["other", "call"], "the longest untouched first");
    assert.deepEqual((await store.bindings(["placing"], 10)), []);
    assert.deepEqual((await store.bindings(["ready", "closing"], 1)).map(entry => entry.call), ["other"]);

    const transport: MediaObjectRecord = { workspace: "default", id: "t1", call: "call", endpoint: "desktop", participant: "p", mediaEpoch: 1, connectionEpoch: 2, kind: "transport",
      direction: "recv", state: "pending", connected: false, operationId: "op-1", capabilities: { codecs: [{ mimeType: "video/VP8" }] }, version: 1, createdAt: 100 };
    const producer: MediaObjectRecord = { workspace: "default", id: "p1", call: "call", endpoint: "phone", participant: "p", mediaEpoch: 1, connectionEpoch: 1, kind: "producer",
      source: "camera", transport: "t0", handle: "handle-p1", state: "active", connected: false, operationId: "op-1", version: 2, createdAt: 110 };
    const consumer: MediaObjectRecord = { workspace: "default", id: "c1", call: "call", endpoint: "desktop", participant: "p", mediaEpoch: 1, connectionEpoch: 2, kind: "consumer",
      transport: "t1", producer: "p1", handle: "handle-c1", state: "paused", connected: false, operationId: "op-2", version: 3, createdAt: 120 };
    await store.atomically(async tx => { for (const object of [transport, producer, consumer]) await tx.putMediaObject(object); });
    await store.atomically(async tx => {
      for (const [i, id] of ["first", "self", "unused", "hand", "p", "waiting"].entries()) {
        await tx.putParticipant({ ...participant, id, user: id === "p" ? participant.user : id, joinedAt: i,
          admission: id === "waiting" ? "waiting" : "admitted", ...(id === "hand" && { hand: 1 }) });
      }
      const stage = await tx.stageRoster("default", "call", "self", 1);
      assert.deepEqual(stage.participants.map(row => row.id), ["first", "self", "hand", "p", "waiting"]);
      assert.deepEqual(await tx.stageRoster("default", "other", "self", 1), { participants: [], endpoints: [] });
    });
    assert.deepEqual(await store.mediaObject("default", "t1"), transport);
    assert.deepEqual(await store.mediaObject("default", "c1"), consumer);
    assert.equal(await store.mediaObject("another", "p1"), undefined, "an object is its organization's");
    assert.deepEqual((await store.openMediaObjects("default", "call")).map(object => object.id), ["t1", "p1", "c1"]);
    assert.deepEqual(await store.openMediaObjects("default", "other"), []);
    assert.deepEqual(await store.openMediaObjects("default", "call", { endpoint: "desktop" }), [transport, consumer]);
    assert.deepEqual(await store.openMediaObjects("default", "call", { endpoint: "desktop", includeProducers: true }), [transport, producer, consumer]);
    assert.deepEqual(await store.openMediaObjects("default", "call", { endpoint: "other", includeProducers: true }), [producer]);
    assert.deepEqual(await store.openMediaObjects("another", "call", { endpoint: "desktop", includeProducers: true }), []);
    // An operation is an endpoint's: the same key on another endpoint is another act, and on the same one it is refused.
    assert.deepEqual(await store.mediaObjectByOperation("default", "call", "desktop", "op-1"), transport);
    assert.deepEqual(await store.mediaObjectByOperation("default", "call", "phone", "op-1"), producer);
    assert.equal(await store.mediaObjectByOperation("default", "other", "desktop", "op-1"), undefined);
    await assert.rejects(store.putMediaObject({ ...transport, id: "t2" }));
    // A handle names one object of a call, and none of another call.
    assert.deepEqual(await store.mediaObjectByHandle("default", "call", "handle-p1"), producer);
    assert.equal(await store.mediaObjectByHandle("default", "other", "handle-p1"), undefined);
    await assert.rejects(store.putMediaObject({ ...consumer, id: "c2", operationId: "op-3", handle: "handle-p1" }));
    await store.putMediaObject({ ...consumer, id: "c3", call: "other", operationId: "op-3", handle: "handle-p1" });

    // Changes are read in the order of the call's media version, the closed ones too.
    const confirmed: MediaObjectRecord = { ...transport, handle: "handle-t1", state: "active", connected: true };
    const closed: MediaObjectRecord = { ...producer, state: "closed", closeReason: "stopped", version: 4, closedAt: 130 };
    await store.atomically(async tx => {
      await tx.putMediaObject(confirmed);
      await tx.putMediaObject(closed);
      await tx.putMediaObject({ ...consumer, state: "closing", closeReason: "stopped", version: 4, closedAt: 130 });
    });
    assert.deepEqual(await store.mediaObject("default", "t1"), confirmed);
    assert.deepEqual((await store.mediaObjectsSince("default", "call", 1)).map(object => [object.id, object.state, object.version]), [["p1", "closed", 4], ["c1", "closing", 4]]);
    assert.deepEqual(await store.mediaObjectsSince("default", "call", 4), []);
    assert.deepEqual((await store.openMediaObjects("default", "call")).map(object => [object.id, object.state]), [["t1", "active"], ["c1", "closing"]]);
    assert.deepEqual(await store.mediaObject("default", "p1"), closed);
    // What a transaction wrote and did not commit is not there.
    await assert.rejects(store.atomically(async tx => {
      await tx.putBinding({ ...ready, mediaEpoch: 2, version: 9 });
      await tx.putMediaObject({ ...confirmed, state: "closed" });
      throw new Error("Roll back the new epoch");
    }));
    assert.deepEqual([(await store.binding("default", "call"))?.mediaEpoch, (await store.mediaObject("default", "t1"))?.state], [1, "active"]);

    await store.putBinding({ ...ready, version: 11 });
    await store.atomically(tx => tx.renewBindings([ready, { ...ready, call: "other", operationId: "close-1" }], 8100, 300));
    const renewed = { ...ready, version: 11, leaseExpiresAt: 8100, updatedAt: 300 };
    assert.deepEqual(await store.binding("default", "call"), renewed, "renewal preserves concurrent media changes");
    await store.atomically(tx => tx.renewBindings([ready], 8000, 250));
    assert.deepEqual(await store.binding("default", "call"), renewed, "a delayed renewal cannot shorten the current lease");
    assert.equal((await store.binding("default", "other"))?.leaseExpiresAt, 0, "closing rooms are excluded");
    for (const stale of [{ ...ready, mediaEpoch: 0 }, { ...ready, operationId: "old" }, { ...ready, workspace: "elsewhere" }]) {
      await store.atomically(tx => tx.renewBindings([stale], 8200, 400));
      assert.deepEqual(await store.binding("default", "call"), renewed);
    }
    const lost = { ...endpoint("lost"), mode: "listen" as const, state: "reconnecting" as const, seenAt: 500 };
    await store.putEndpoint(lost);
    assert.deepEqual(await store.reconnectingRooms(499, 10), []);
    assert.deepEqual(await store.reconnectingRooms(500, 10), [{ workspace: "default", call: "call" }]);
    await store.putEndpoint({ ...lost, state: "connected" });
    await store.putEndpoint({ ...lost, id: "agent", clientKind: "agent" });
    assert.deepEqual(await store.reconnectingRooms(600, 10), [], "ignore returned devices and agents");
  });
}
