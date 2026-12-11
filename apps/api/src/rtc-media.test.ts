import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { setTimeout as wait } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import type { JoinAnswer } from "@open-workspace/core/call";
import { CALL_CODECS, SIGNALING_LIMITS, SIGNALING_PROTOCOL } from "@open-workspace/core/call-signaling";
import type { ExecutionContext } from "@open-workspace/core/context";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { RTC_REPOSITORY, type RtcRepository } from "@open-workspace/rtc-server/repository";
import { CALLS, type Calls } from "@open-workspace/server-core/calls";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { device, dtls, h264, mediaStandIn, opus, signalingClient, track, vp8 } from "./rtc-media.testing.ts";
import { accountsServer, type Headers } from "./testing.ts";
import { installed } from "./server.ts";

/*
 * Calls' media and signaling through the server as it is put together (R3; docs/requirements-rtc-meet.md: RAT-09,
 * RAT-10, RAT-13, RAT-14, and the forged unmute of RAT-07), on both databases: the capabilities over HTTP, the
 * signaling channel over its WebSocket, and the media service's RPC against the stand-in of rtc-media.testing.ts,
 * which can lose answers and rooms as a real one must not on purpose. the native media integration test runs a call
 * against services/media itself.
 */

const context = (id: string, workspace = "default"): ExecutionContext => ({
  workspace, actor: { id, name: id, kind: "person" }, scopes: ["read", "write"], channel: "http", requestId: randomUUID(),
});
const people = ["ada", "bob", "cho", "dee"] as const;

async function calling(t: TestContext, engine: "sqlite" | "postgres", variables: Record<string, string> = {}) {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  const secret = randomBytes(32).toString("hex");
  const media = await mediaStandIn(t, secret);
  let calls!: Calls, serverRtc!: RtcRepository;
  const roster = new Map<string, Set<string>>();
  const fixture: ServerModule = {
    manifest: { id: "mediafixture", platform: PLATFORM_API, version: "1.0.0", testing: true, requires: [CALLS, RTC_REPOSITORY] },
    start(_ctx, services) {
      calls = services.get(CALLS);
      serverRtc = services.get(RTC_REPOSITORY);
      // A room admits the people in it; its first person is its host.
      calls.origin({ type: "mediafixture.room", async admit(ctx, origin) {
        const members = roster.get(`${ctx.workspace}/${origin.id}`);
        return { outcome: members?.has(ctx.actor.id) ? "admit" : "deny", role: [...members ?? []][0] === ctx.actor.id ? "host" : "participant", source: "room.member", reason: "A member of the room" };
      } });
      return {};
    },
  };
  const app = await accountsServer(t, {
    WORKSPACE_TESTING: "1", WORKSPACE_RTC_GRANT_KEY: "synthetic-grant-key-used-only-in-rtc-media-tests", WORKSPACE_MODULES: "organization,authorization,rtc,mediafixture",
    WORKSPACE_RTC_MEDIA_URL: media.url, WORKSPACE_RTC_MEDIA_SECRET: secret, WORKSPACE_RTC_MEDIA_TIMEOUT_SECONDS: "1",
    ...(pg && { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() }), ...variables,
  }, [...installed, fixture]).finally(() => { if (pg) t.after(() => pg.stop()); });
  await app.server.app.listen({ port: 0, host: "127.0.0.1" });
  const { port } = app.server.app.server.address() as AddressInfo;
  const who = {} as Record<(typeof people)[number], Headers>;
  for (const id of people) who[id] = await app.person(id, "member");
  /** Starts a call in a room of these people, its first one the host, as the origin's module would. */
  async function start(members: string[], workspace = "default") {
    const room = randomUUID();
    roster.set(`${workspace}/${room}`, new Set(members));
    return calls.start(context(members[0], workspace), { mode: "meeting", origin: { type: "mediafixture.room", id: room }, operationId: randomUUID() });
  }
  /** Joins over HTTP, as the page does. */
  async function join(headers: Headers, call: string, options: object = {}) {
    const answer = await app.capability("rtc.call.join", { call, ...options }, headers);
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    return answer.body as JoinAnswer;
  }
  /** Joins and opens the signaling session with the grant. */
  async function enter(headers: Headers, call: string, options: { endpoint?: string; mode?: string; handover?: boolean; resume?: boolean } = {}) {
    const { resume, ...device } = options;
    const joined = await join(headers, call, device);
    assert.equal(joined.media.state, "ready", JSON.stringify(joined.media));
    const client = await signalingClient(t, port, headers, { callId: call, endpointId: joined.endpoint!, mediaEpoch: joined.call.mediaEpoch });
    const snapshot = await client.ok("session.open", { grant: joined.grant!, ...(resume ? { resume: true } : {}) });
    return { client, joined, snapshot, endpoint: joined.endpoint!, participant: joined.participant };
  }
  /** Waits until something holds, reading it again and again. */
  async function eventually<T>(read: () => Promise<T> | T, holds: (value: T) => boolean, what: string, ms = 12_000): Promise<T> {
    const end = Date.now() + ms;
    for (;;) {
      const value = await read();
      if (holds(value)) return value;
      assert.ok(Date.now() < end, `${what}: ${JSON.stringify(value)}`);
      await wait(50);
    }
  }
  return { app, media, port, who, start, join, enter, eventually, roster, serverRtc, rtc: app.database.rtc, events: (type: string) => app.database.work.outbox.list({ workspace: "default", type, limit: 100 }) };
}

for (const engine of ["sqlite", "postgres"] as const) test(`${engine}: native signaling sessions on versions 1 and 2 share a call with the page (RAT-32)`, async t => {
  const { app, port, who, start, join, enter } = await calling(t, engine);
  const call = await start(["ada", "bob", "cho"]);
  const page = await enter(who.ada, call.id);
  const transport = await page.client.transports(device(opus));
  const microphone = (await page.client.ok("producer.create", { transport: transport.send, source: "microphone", rtpParameters: track(opus) })).producer;
  const kit = new URL("../../../docs/protocols/rtc/", import.meta.url);
  const { verifySession } = await import(new URL("conformance.mjs", kit).href);
  for (const [version, owner] of [[1, who.bob], [2, who.cho]] as const) {
    const { headers } = await app.app("Native phone", owner);
    const joined = await join(headers, call.id);
    const scope = { callId: call.id, endpointId: joined.endpoint!, mediaEpoch: joined.call.mediaEpoch };
    const fixture = JSON.parse(await readFile(new URL(`v${version}.json`, kit), "utf8"));
    const client = await signalingClient(t, port, headers, scope, [fixture.protocol]);
    assert.equal(client.socket.protocol, fixture.protocol);
    await verifySession(fixture, { ...scope, grant: joined.grant }, async (request: { requestId: string; method: string }) => {
      client.raw(request);
      const response = await client.answerTo(request.requestId);
      if (request.method === "session.open") {
        const synced = await client.ok("session.sync", {}, { version });
        assert.ok(synced.snapshot?.producers.some(producer => producer.id === microphone));
        await page.client.ok("producer.pause", { producer: microphone });
        await client.change("producer.changed", change => change.producer.id === microphone && change.producer.paused);
        assert.ok(client.received.filter(frame => "event" in frame).every(frame => frame.version === version));
        await page.client.ok("producer.resume", { producer: microphone });
        assert.equal(Object.hasOwn(response.result ?? {}, "signalingVersion"), version === 2);
      }
      return response;
    });
    assert.equal((await client.closed).code, 1000);
  }
});

for (const engine of ["sqlite", "postgres"] as const) test(`${engine}: a lost answer is looked up, a lost room moves the call to a new epoch, and what is said twice is done once (RAT-09)`, async (t) => {
  const { app, media, who, start, join, enter, eventually, rtc, events } = await calling(t, engine);

  // The room is made and the answer comes after the workspace stopped waiting: the join does not fail, and makes no second room.
  const call = await start(["ada", "bob"]);
  media.fail("room.create", "slow-answer");
  const first = await join(who.ada, call.id);
  assert.deepEqual([first.media.state, first.call.mediaEpoch, typeof first.grant, first.signaling], ["ready", 1, "string", "/workspace-api/rtc/signaling"]);
  assert.deepEqual([media.count("room.create"), media.count("operation.get")], [1, 1], "the result was looked up, not asked for again");
  const binding = await rtc.binding("default", call.id);
  assert.deepEqual([binding?.state, binding?.mediaEpoch, binding?.roomHandle], ["ready", 1, media.room(call.id)!.handle]);
  assert.equal(JSON.stringify(first).includes(binding!.roomHandle!), false, "no handle of the media service reaches a client");
  assert.equal(JSON.stringify(first).includes(media.url), false, "nor does its address");

  // The request itself is lost: nothing came of it, so it is made again under the same operation, once.
  const other = await start(["ada", "bob"]);
  media.fail("room.create", "lose-request");
  assert.equal((await join(who.ada, other.id)).media.state, "ready");
  const creates = media.calls.filter((entry) => entry.method === "room.create" && entry.request.callId === other.id);
  assert.deepEqual([creates.length, new Set(creates.map((entry) => entry.request.operationId)).size], [1, 1]);
  assert.equal((await rtc.binding("default", other.id))?.operationId, creates[0]?.request.operationId);

  // A service that does not answer at all leaves the person in the call, told why there is no audio or video.
  const unreachable = await start(["ada", "bob"]);
  media.fail("room.create", "lose-request");
  media.fail("operation.get", "lose-request");
  const waiting = await join(who.ada, unreachable.id);
  assert.deepEqual([waiting.media.state, waiting.grant, typeof waiting.endpoint], ["unavailable", undefined, "string"]);
  // The intent stays, and is taken up again: by the next join, or by the sweep.
  assert.equal((await eventually(() => rtc.binding("default", unreachable.id), (current) => current?.state === "ready", "the room is placed once the service answers"))?.mediaEpoch, 1);
  assert.equal(media.count("room.create", (request) => request.callId === unreachable.id), 1);

  // Two people publish. Then the room is lost with its worker.
  const ada = await enter(who.ada, call.id, { endpoint: first.endpoint }), bob = await enter(who.bob, call.id);
  const adaTransports = await ada.client.transports(device(opus, vp8)), bobTransports = await bob.client.transports(device(opus, vp8));
  const mic = (await ada.client.ok("producer.create", { transport: adaTransports.send, source: "microphone", rtpParameters: track(opus) })).producer;
  await bob.client.change("producer.added", (change) => change.producer.id === mic);
  const heard = (await bob.client.ok("consumer.create", { transport: bobTransports.recv, producer: mic })).consumer;
  media.lose(call.id);
  const moved = await bob.client.change("media.epoch");
  assert.equal(moved.mediaEpoch, 2);
  await ada.client.change("media.epoch");
  assert.equal((await rtc.call("default", call.id))?.mediaEpoch, 2);
  assert.deepEqual([media.room(call.id)?.epoch, media.objects(call.id).length], [2, 0], "the new room is empty");
  assert.deepEqual((await rtc.openMediaObjects("default", call.id)), [], "everything of the old epoch is closed");
  // What a client still holds of the old epoch does nothing, by request or by handle.
  await ada.client.refused("producer.pause", { producer: mic }, "conflict", "stale_epoch");
  await bob.client.refused("consumer.resume", { consumer: heard.id }, "conflict", "stale_epoch");
  await ada.client.refused("producer.create", { transport: adaTransports.send, source: "camera", rtpParameters: track(vp8) }, "conflict", "stale_epoch");
  ada.client.at.mediaEpoch = 2;
  await ada.client.refused("producer.pause", { producer: mic }, "not_found");
  await ada.client.refused("producer.create", { transport: adaTransports.send, source: "camera", rtpParameters: track(vp8) }, "not_found");
  // A command of the old epoch that arrives late at the service is refused there too, and an old end closes no new room.
  const lateAt = { callId: call.id, epoch: 1, endpointId: ada.endpoint };
  assert.equal((await media.direct("transport.create", { ...lateAt, direction: "send", operationId: randomUUID() })).body.error?.code, "stale_epoch");
  assert.equal((await media.direct("room.close", { callId: call.id, epoch: 1, operationId: randomUUID() })).body.error?.code, "stale_epoch");
  assert.equal(media.room(call.id)?.epoch, 2);
  // The client asks where the call stands and sets its media up again, under the new epoch.
  const synced = await ada.client.ok("session.sync", {});
  assert.deepEqual([synced.snapshot?.mediaEpoch, synced.snapshot?.producers, synced.snapshot?.own.transports], [2, [], []]);
  const again = await ada.client.transports(device(opus, vp8));
  const micAgain = (await ada.client.ok("producer.create", { transport: again.send, source: "microphone", rtpParameters: track(opus) })).producer;
  bob.client.at.mediaEpoch = 2;
  await bob.client.change("producer.added", (change) => change.producer.id === micAgain);
  // Placing the media, the first time and again, is one business event each, in the same transaction as the epoch.
  assert.deepEqual((await events("rtc.call.media")).filter((event) => event.subject === call.id).map((event) => (event.data as { mediaEpoch: number; reason: string })).sort((a, b) => a.mediaEpoch - b.mediaEpoch),
    [{ call: call.id, mediaEpoch: 1, reason: "placed" }, { call: call.id, mediaEpoch: 2, reason: "worker_died" }]);

  // The service says twice that ada's transport closed: bob is told once that her microphone is gone.
  const sendHandle = media.objects(call.id, "transport").find((entry) => entry.endpointId === ada.endpoint && entry.direction === "send")!.handle;
  const versionBefore = (await rtc.binding("default", call.id))!.version;
  media.repeatEvents(true);
  media.hangUp(call.id, sendHandle);
  await bob.client.change("producer.removed", (change) => change.producer === micAgain && change.reason === "dtls_closed");
  await ada.client.change("transport.closed", (change) => change.transport === again.send);
  await wait(1500);
  media.repeatEvents(false);
  assert.ok(media.count("events.read") >= 3, "the events were read again and again");
  assert.equal(bob.client.changes().filter((change) => change.type === "producer.removed" && change.producer === micAgain).length, 1);
  assert.equal((await rtc.binding("default", call.id))!.version, versionBefore + 1, "the call's media version moved once");
  assert.equal((await rtc.call("default", call.id))?.mediaEpoch, 2, "an old report of a lost room does not move the call again");

  // Ending the call closes the room. The answer to that is lost too: the call is ended once, and so is the room.
  media.fail("room.close", "lose-answer");
  const ended = await app.capability("rtc.call.end", { call: call.id }, who.ada);
  assert.deepEqual([ended.status, ended.body.call.state], [200, "ended"]);
  await eventually(() => rtc.binding("default", call.id), (current) => current?.state === "closed", "the room's binding closes");
  assert.equal(media.room(call.id), undefined);
  assert.equal(media.count("room.close", (request) => request.callId === call.id && request.epoch === 2), 1, "the workspace asked once, and looked the result up");
  assert.equal((await events("rtc.call.ended")).filter((event) => event.subject === call.id).length, 1, "one ending, however the service answered");
  assert.equal((await ada.client.ended()).error.reason, "stale_session");
  assert.equal((await ada.client.closed).code, 1000);
  assert.equal(media.refused(), 0, "every request of the workspace was signed with the deployment's secret");
});

for (const engine of ["sqlite", "postgres"] as const) test(`${engine}: a forged grant, person, endpoint or call is refused at every way in, and no track is reached from another call or organization (RAT-10)`, async (t) => {
  // Keep the periodic watcher from closing Bob's socket before the sync under test can answer.
  t.mock.timers.enable({ apis: ["setInterval"] });
  const { app, media, port, who, start, join, enter, rtc, serverRtc } = await calling(t, engine);
  const call = await start(["ada", "bob", "cho"]), elsewhere = await start(["dee"]);
  const ada = await enter(who.ada, call.id), bob = await enter(who.bob, call.id), dee = await enter(who.dee, elsewhere.id);
  const adaTransports = await ada.client.transports(device(opus, vp8)), bobTransports = await bob.client.transports(device(opus, vp8)), deeTransports = await dee.client.transports(device(opus, vp8));
  const mic = (await ada.client.ok("producer.create", { transport: adaTransports.send, source: "microphone", rtpParameters: track(opus) })).producer;
  const heard = (await bob.client.ok("consumer.create", { transport: bobTransports.recv, producer: mic })).consumer;
  const at = (endpointId: string, callId = call.id) => ({ callId, endpointId, mediaEpoch: 1 });

  // Whoever is not signed in, or comes from another site's page, gets no session at all.
  const anonymous = await signalingClient(t, port, {}, at(ada.endpoint));
  assert.equal((await anonymous.ended()).error.code, "unauthenticated");
  assert.equal((await anonymous.closed).code, 1008);
  const foreignPage = await signalingClient(t, port, { ...who.ada, origin: "https://elsewhere.example" }, at(ada.endpoint));
  assert.equal((await foreignPage.ended()).error.code, "forbidden");
  const wrongProtocol = await signalingClient(t, port, who.ada, at(ada.endpoint), ["open-workspace.rtc.v99", SIGNALING_PROTOCOL]);
  assert.equal(wrongProtocol.socket.protocol, SIGNALING_PROTOCOL, "the version this server speaks is chosen among those offered");

  // The join grant: signed by the workspace, for one person, call, endpoint and use.
  const joined = await join(who.cho, call.id);
  const grant = joined.grant!, [claims, signature] = grant.split(".");
  const forgedClaims = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(claims, "base64url").toString("utf8")), sub: "ada", actions: ["call.end", "call.remove"] })).toString("base64url");
  const cho = await signalingClient(t, port, who.cho, at(joined.endpoint!));
  await cho.refused("transport.create", { direction: "send" }, "conflict", "out_of_order");
  await cho.refused("session.open", { grant: claims + "." + signature.slice(0, -2) + (signature.endsWith("AA") ? "BB" : "AA") }, "unauthenticated");
  await cho.refused("session.open", { grant: forgedClaims + "." + signature }, "unauthenticated");
  await cho.refused("session.open", { grant: "not-a-grant" }, "unauthenticated");
  // A grant names its endpoint and its call: it opens no other.
  await cho.refused("session.open", { grant }, "forbidden", undefined, { endpointId: ada.endpoint });
  await cho.refused("session.open", { grant }, "forbidden", undefined, { callId: elsewhere.id });
  // A person named in the message is not who is asking: the schema has no such field, and the caller is the connection's.
  await cho.refused("session.open", { grant, userId: "ada" } as never, "invalid_input", "invalid_message");
  // Someone else's grant does not open a session for whoever got hold of it.
  const thief = await signalingClient(t, port, who.bob, at(joined.endpoint!));
  await thief.refused("session.open", { grant }, "forbidden");
  const opened = await cho.ok("session.open", { grant });
  assert.deepEqual([opened.you.participant, opened.you.endpoint, opened.producers.map((producer) => producer.id)], [joined.participant, joined.endpoint, [mic]]);
  assert.equal(JSON.stringify(opened).includes(media.objects(call.id, "producer")[0].handle), false, "a client is given the workspace's ids, never the media service's handles");
  // Used once: the same grant opens nothing again, on this connection or another.
  await cho.refused("session.open", { grant }, "conflict", "out_of_order");
  const replay = await signalingClient(t, port, who.cho, at(joined.endpoint!));
  await replay.refused("session.open", { grant }, "forbidden");

  // An open session acts for its own endpoint and call, whatever a message names.
  await cho.refused("transport.create", { direction: "send" }, "forbidden", undefined, { endpointId: ada.endpoint });
  await cho.refused("transport.create", { direction: "send" }, "forbidden", undefined, { callId: elsewhere.id });
  await cho.refused("producer.close", { producer: mic }, "forbidden", undefined, { endpointId: ada.endpoint });
  const choTransports = await cho.transports(device(opus, vp8));

  // Media objects of others in the same call: seen, subscribed to where allowed, never changed.
  const asked = media.calls.length;
  await bob.client.refused("producer.pause", { producer: mic }, "not_found");
  await bob.client.refused("producer.resume", { producer: mic }, "not_found");
  await bob.client.refused("producer.close", { producer: mic }, "forbidden");
  await bob.client.refused("transport.connect", { transport: adaTransports.recv, dtlsParameters: dtls }, "not_found");
  await bob.client.refused("transport.restartIce", { transport: adaTransports.send }, "not_found");
  await bob.client.refused("producer.create", { transport: adaTransports.send, source: "camera", rtpParameters: track(vp8) }, "not_found");
  await cho.refused("consumer.resume", { consumer: heard.id }, "not_found");
  await cho.refused("consumer.close", { consumer: heard.id }, "not_found");
  await cho.refused("consumer.create", { transport: bobTransports.recv, producer: mic }, "not_found");
  // A handle of the media service, should one leak, names nothing here.
  await cho.refused("consumer.create", { transport: choTransports.recv, producer: media.objects(call.id, "producer")[0].handle }, "not_found");
  await ada.client.refused("consumer.create", { transport: adaTransports.recv, producer: mic }, "invalid_input", "invalid_message");

  // A track of another call: its id is of no use to someone who is not in that call.
  await dee.client.refused("consumer.create", { transport: deeTransports.recv, producer: mic }, "not_found");
  await dee.client.refused("producer.close", { producer: mic }, "not_found");
  await dee.client.refused("session.sync", {}, "forbidden", undefined, { callId: call.id });
  assert.equal((await app.capability("rtc.call.join", { call: call.id }, who.dee)).status, 404);
  assert.equal((await app.capability("rtc.call.get", { call: call.id }, who.dee)).status, 404);

  // Another organization: its people reach neither the call nor its tracks, and theirs is not reached from here.
  await app.organization("other", "Other");
  const eveHeaders = await app.person("eve", "member", "other");
  const abroad = await start(["eve"], "other");
  const eveJoined = await app.capability("rtc.call.join", { call: abroad.id }, eveHeaders);
  assert.equal(eveJoined.status, 200, JSON.stringify(eveJoined.body));
  const eve = await signalingClient(t, port, eveHeaders, at(eveJoined.body.endpoint, abroad.id));
  await eve.refused("session.open", { grant: eveJoined.body.grant }, "forbidden", undefined, { callId: call.id });
  await eve.ok("session.open", { grant: eveJoined.body.grant });
  const eveTransports = await eve.transports(device(opus, vp8));
  await eve.refused("consumer.create", { transport: eveTransports.recv, producer: mic }, "not_found");
  await eve.refused("consumer.create", { transport: adaTransports.recv, producer: mic }, "not_found");
  assert.equal((await app.capability("rtc.call.get", { call: call.id }, eveHeaders)).status, 404);
  assert.equal((await app.capability("rtc.call.get", { call: abroad.id }, who.ada)).status, 404);
  assert.equal((await rtc.mediaObject("other", mic)), undefined, "a media object is its organization's");

  // None of the refusals reached the media service, and nothing of ada's changed.
  assert.deepEqual(media.calls.slice(asked).filter((entry) => !["events.read", "lease.renew", "transport.create", "transport.connect", "room.create"].includes(entry.method)), []);
  assert.deepEqual(media.objects(call.id, "producer").map((entry) => [entry.endpointId, entry.paused]), [[ada.endpoint, false]]);
  assert.deepEqual((await rtc.openMediaObjects("default", call.id)).filter((object) => object.kind !== "transport").map((object) => [object.kind, object.endpoint, object.state]),
    [["producer", ada.endpoint, "active"], ["consumer", bob.endpoint, "paused"]]);

  // The media service's own door answers the workspace alone (the real one: services/media/service.test.ts).
  assert.equal((await media.direct("endpoint.close", { callId: call.id, epoch: 1, endpointId: ada.endpoint }, null)).status, 401);
  assert.equal((await media.direct("endpoint.close", { callId: call.id, epoch: 1, endpointId: ada.endpoint }, randomBytes(32).toString("hex"))).status, 401);
  assert.equal(media.objects(call.id, "producer").length, 1);
  assert.equal(media.refused(), 2);

  // Send the sync while the takeover holds the RTC transaction. Its read must see the committed generation.
  const { refusal } = await serverRtc.atomically(async store => {
    const endpoint = (await store.endpoint("default", bob.endpoint))!;
    const refusal = bob.client.refused("session.sync", { since: 0 }, "forbidden", "stale_session");
    await store.putEndpoint({ ...endpoint, connectionEpoch: endpoint.connectionEpoch + 1 });
    return { refusal };
  });
  await refusal;
});

for (const engine of ["sqlite", "postgres"] as const) test(`${engine}: signaling that is repeated, out of order, cut off, too large or too fast changes nothing it should not, and a session recovers from a snapshot (RAT-13)`, async (t) => {
  const { media, port, who, start, join, enter, eventually, rtc } = await calling(t, engine, { WORKSPACE_RTC_SIGNALING_BURST: "40", WORKSPACE_RTC_SIGNALING_PER_SECOND: "2" });
  const call = await start(["ada", "bob", "cho"]);
  const ada = await enter(who.ada, call.id), bob = await enter(who.bob, call.id);
  const at = (endpointId: string) => ({ callId: call.id, endpointId, mediaEpoch: 1 });
  const asked = (method: Parameters<typeof media.count>[0], endpoint: string) => media.count(method, (request) => request.endpointId === endpoint);

  // The shape, the version and the method of a message are checked before anything else is done with it.
  const joined = await join(who.cho, call.id);
  const cho = await signalingClient(t, port, who.cho, at(joined.endpoint!));
  cho.raw("this is not JSON");
  assert.deepEqual((await cho.answerTo("")).error, { code: "invalid_input", reason: "invalid_message", message: "A request carries version, requestId, operationId, callId, endpointId, mediaEpoch, method and payload." });
  const envelope = { version: 1, requestId: "r1", operationId: "o1", ...at(joined.endpoint!), method: "session.sync", payload: {} };
  for (const [name, wrong] of Object.entries({ r2: { operationId: undefined }, r3: { mediaEpoch: -1 }, r4: { mediaEpoch: "1" }, r5: { payload: [] }, r6: { extra: true }, r7: { callId: "" }, r8: { endpointId: "x".repeat(65) }, r9: { callId: "a b" } })) {
    cho.raw({ ...envelope, requestId: name, ...wrong });
    assert.equal((await cho.answerTo(name)).error?.reason, "invalid_message", name);
  }
  await cho.refused("session.sync", {}, "unsupported", "unsupported_version", { version: 2 });
  await cho.refused("room.explode" as never, {} as never, "unsupported", "unknown_method");
  await cho.refused("transport.create", { direction: "both" } as never, "invalid_input", "invalid_message");
  await cho.refused("producer.create", { transport: "t", source: "telepathy", rtpParameters: {} } as never, "invalid_input", "invalid_message");
  await cho.refused("consumer.resume", { consumer: "c", producer: "p" } as never, "invalid_input", "invalid_message");
  // Nothing is done before the session is open.
  await cho.refused("session.sync", {}, "conflict", "out_of_order");

  // Out of order: a track before its transport is connected, a consumer resumed before the receiver is.
  const send = (await ada.client.ok("transport.create", { direction: "send" })).transport;
  assert.ok(send.iceCandidates.length && send.dtlsParameters.fingerprints && send.iceParameters.usernameFragment);
  await ada.client.refused("producer.create", { transport: send.id, source: "microphone", rtpParameters: track(opus) }, "conflict", "out_of_order");
  assert.equal(asked("producer.create", ada.endpoint), 0);
  await ada.client.refused("transport.create", { direction: "recv" }, "unsupported", "unsupported_codec");
  const recv = (await ada.client.ok("transport.create", { direction: "recv", rtpCapabilities: device(opus, vp8) })).transport;
  await ada.client.refused("producer.create", { transport: recv.id, source: "microphone", rtpParameters: track(opus) }, "invalid_input", "invalid_message");
  await ada.client.refused("transport.connect", { transport: send.id, dtlsParameters: {} }, "invalid_input", "invalid_message");
  await ada.client.ok("transport.connect", { transport: send.id, dtlsParameters: dtls });
  await ada.client.ok("transport.connect", { transport: send.id, dtlsParameters: dtls });
  const bobTransports = await bob.client.transports(device(opus, vp8));
  const bobMic = (await bob.client.ok("producer.create", { transport: bobTransports.send, source: "microphone", rtpParameters: track(opus) })).producer;
  await ada.client.change("producer.added", (change) => change.producer.id === bobMic);
  await ada.client.refused("consumer.create", { transport: send.id, producer: bobMic }, "invalid_input", "invalid_message");
  const consumer = (await ada.client.ok("consumer.create", { transport: recv.id, producer: bobMic })).consumer;
  assert.deepEqual([consumer.paused, consumer.kind, consumer.source, consumer.producer, consumer.endpoint], [true, "audio", "microphone", bobMic, bob.endpoint]);
  await ada.client.refused("consumer.resume", { consumer: consumer.id }, "conflict", "out_of_order");
  assert.equal(media.objects(call.id, "consumer")[0].paused, true, "nothing is forwarded to a receiver that is not ready");
  await ada.client.ok("transport.connect", { transport: recv.id, dtlsParameters: dtls });
  await ada.client.ok("consumer.resume", { consumer: consumer.id });
  assert.equal(media.objects(call.id, "consumer")[0].paused, false);

  // Repeated: the same request, the same act again after a lost answer, and both at once, make one object.
  const requestId = randomUUID(), operationId = randomUUID();
  const produce = { transport: send.id, source: "microphone" as const, rtpParameters: track(opus) };
  const first = await ada.client.request("producer.create", produce, { requestId, operationId });
  const sameRequest = await ada.client.request("producer.create", produce, { requestId, operationId });
  assert.deepEqual(sameRequest.raw, first.raw);
  const [resent, again] = await Promise.all([ada.client.ok("producer.create", produce, { operationId }), ada.client.ok("producer.create", produce, { operationId })]);
  assert.deepEqual([resent.producer, again.producer], [first.result!.producer, first.result!.producer]);
  assert.deepEqual([asked("producer.create", ada.endpoint), media.objects(call.id, "producer").filter((entry) => entry.endpointId === ada.endpoint).length], [1, 1], "no media object is made twice");
  const adaMic = first.result!.producer;
  // An operation is one act: its key makes nothing else, and an endpoint has one of each.
  await ada.client.refused("producer.create", { ...produce, source: "camera", rtpParameters: track(vp8) }, "conflict", undefined, { operationId });
  await ada.client.refused("producer.create", produce, "conflict", "limit");
  await ada.client.refused("transport.create", { direction: "send" }, "conflict", "limit");
  await ada.client.refused("consumer.create", { transport: recv.id, producer: bobMic }, "conflict", "limit");
  const sendAgain = await ada.client.request("transport.create", { direction: "send" }, { operationId: (await rtc.mediaObject("default", send.id))!.operationId });
  assert.deepEqual(sendAgain.result?.transport, send, "the same act answers the same transport, with what it needs to connect");
  await ada.client.ok("producer.pause", { producer: adaMic });
  await ada.client.ok("producer.pause", { producer: adaMic });
  assert.equal((await bob.client.change("producer.changed", (change) => change.producer.id === adaMic)).producer.paused, true);
  await ada.client.ok("producer.resume", { producer: adaMic });

  // Cut off: the connection drops, and the media stays. The device comes back, resumes, and is told what it missed.
  const versionAtLoss = (await rtc.binding("default", call.id))!.version;
  ada.client.socket.close();
  await ada.client.closed;
  const bobCamera = (await bob.client.ok("producer.create", { transport: bobTransports.send, source: "camera", rtpParameters: track(vp8) })).producer;
  assert.equal(media.objects(call.id).filter((entry) => entry.endpointId === ada.endpoint).length, 4, "media does not stop because signaling did");
  const back = await enter(who.ada, call.id, { endpoint: ada.endpoint, resume: true });
  assert.deepEqual(back.snapshot.own, {
    transports: [{ id: send.id, direction: "send", connected: true }, { id: recv.id, direction: "recv", connected: true }],
    producers: [{ id: adaMic, transport: send.id, source: "microphone", paused: false }], consumers: [{ id: consumer.id, transport: recv.id, producer: bobMic, paused: false }],
  });
  assert.deepEqual(back.snapshot.producers.map((producer) => [producer.id, producer.source]).sort(), [[adaMic, "microphone"], [bobMic, "microphone"], [bobCamera, "camera"]].sort());
  const missed = await back.client.ok("session.sync", { since: versionAtLoss });
  // The camera was in the snapshot already, so it is told as a change of a producer the client has.
  assert.deepEqual([missed.snapshot, missed.changes?.map((change) => change.type === "producer.added" || change.type === "producer.changed" ? change.producer.id : change.type)], [undefined, [bobCamera]]);
  assert.deepEqual((await back.client.ok("session.sync", { since: missed.mediaVersion })).changes, []);
  assert.ok((await back.client.ok("session.sync", { since: missed.mediaVersion + 50 })).snapshot, "a version the server never had is answered with the snapshot");
  // The act whose answer was lost with the connection is sent again, and answers what it made then.
  assert.equal((await back.client.ok("producer.create", produce, { operationId })).producer, adaMic);
  assert.equal(asked("producer.create", ada.endpoint), 1);
  // A grant sets up one session: the one of before the loss opens nothing now.
  const stale = await signalingClient(t, port, who.ada, at(ada.endpoint));
  await stale.refused("session.open", { grant: ada.joined.grant! }, "forbidden");

  // The same device opens another session: the older connection is ended, and cannot act.
  const newer = await enter(who.ada, call.id, { endpoint: ada.endpoint, resume: true });
  assert.equal((await back.client.ended()).error.reason, "stale_session");
  assert.equal((await back.client.closed).code, 1008);
  assert.equal(newer.snapshot.own.producers.length, 1);

  // A page loaded again has nothing left: what the device had is closed, and the others are told.
  const reloaded = await enter(who.bob, call.id, { endpoint: bob.endpoint });
  assert.deepEqual(reloaded.snapshot.own, { transports: [], producers: [], consumers: [] });
  assert.equal((await newer.client.change("producer.removed", (change) => change.producer === bobMic)).reason, "reconnected");
  await newer.client.change("producer.removed", (change) => change.producer === bobCamera);
  assert.equal((await newer.client.change("consumer.closed", (change) => change.consumer === consumer.id)).producer, bobMic);
  await eventually(() => media.objects(call.id), (left) => !left.some((entry) => entry.endpointId === bob.endpoint || entry.kind === "consumer"), "what the device had is closed at the media service");
  assert.equal((await bob.client.ended()).error.reason, "stale_session");

  // Handing the call over to another device: the old one keeps no way to publish (RTC-034).
  const second = await enter(who.ada, call.id, { mode: "publish", handover: true });
  assert.equal((await newer.client.ended()).error.reason, "stale_session");
  assert.equal((await reloaded.client.change("producer.removed", (change) => change.producer === adaMic)).reason, "handover");
  await eventually(() => media.objects(call.id, "producer"), (left) => left.length === 0, "the old device's track is closed at the media service");
  const listener = await enter(who.ada, call.id, { endpoint: ada.endpoint, mode: "listen" });
  assert.equal(listener.snapshot.you.actions.includes("media.publishAudio"), false);
  await listener.client.refused("transport.create", { direction: "send" }, "forbidden");
  assert.equal(second.snapshot.you.actions.includes("media.publishAudio"), true);

  // Too large: the connection is closed, as the WebSocket's limit says.
  const big = await signalingClient(t, port, who.cho, at(joined.endpoint!));
  big.raw({ ...envelope, payload: { padding: "x".repeat(SIGNALING_LIMITS.messageBytes) } });
  assert.equal((await big.closed).code, 1009);

  // Too fast: past what a connection may send at once, requests are refused and do nothing; a moment later it may again.
  await cho.ok("session.open", { grant: joined.grant! });
  const flood = await Promise.all(Array.from({ length: 60 }, () => cho.request("transport.create", { direction: "send" })));
  const limited = flood.filter((answer) => answer.error?.code === "rate_limited");
  assert.ok(limited.length >= 15 && limited.length <= 40 && limited.every((answer) => answer.error?.retryable), `${limited.length} were refused for the rate`);
  assert.equal(flood.filter((answer) => answer.error?.reason === "limit").length, 60 - 1 - limited.length, "the ones let through were answered in the order they came");
  assert.deepEqual([flood.filter((answer) => answer.result).length, asked("transport.create", joined.endpoint!)], [1, 1], "one transport, however many were asked for");
  await wait(1100);
  await cho.ok("session.sync", {});
  // A client that keeps on regardless is cut off.
  for (let sent = 0; sent < 120; sent++) cho.raw({ ...envelope, requestId: `flood-${sent}` });
  assert.equal((await cho.ended()).error.code, "rate_limited");
  assert.equal((await cho.closed).code, 1008);
  assert.equal(media.refused(), 0);
});

for (const engine of ["sqlite", "postgres"] as const) test(`${engine}: devices with different codecs get what they can use and are told what they cannot, and a consumer starts when its receiver is ready (RAT-14)`, async (t) => {
  const { media, who, start, enter, rtc } = await calling(t, engine);
  const call = await start(["ada", "bob", "cho", "dee"]);
  // Ada's browser has both video codecs; Bob's only H.264, as Safari had; Cho's only VP8; Dee's device has none a call carries.
  const ada = await enter(who.ada, call.id), bob = await enter(who.bob, call.id), cho = await enter(who.cho, call.id), dee = await enter(who.dee, call.id);
  assert.deepEqual(ada.snapshot.codecs, { audio: [...CALL_CODECS.audio], video: [...CALL_CODECS.video] });
  assert.deepEqual(ada.snapshot.routerRtpCapabilities.codecs?.map((codec) => codec.mimeType), ["audio/opus", "video/VP8", "video/H264"]);
  const adaTransports = await ada.client.transports(device(opus, vp8, h264)), bobTransports = await bob.client.transports(device(opus, h264)), choTransports = await cho.client.transports(device(opus, vp8));
  const none = await dee.client.refused("transport.create", { direction: "recv", rtpCapabilities: device({ kind: "video", mimeType: "video/AV1", clockRate: 90000 }, { kind: "audio", mimeType: "audio/PCMU", clockRate: 8000 }) }, "unsupported", "unsupported_codec");
  assert.match(none.message, /Opus, VP8, H\.264/, "the degradation is explained");
  assert.equal(media.objects(call.id, "transport").filter((entry) => entry.endpointId === dee.endpoint).length, 0);

  const mic = (await ada.client.ok("producer.create", { transport: adaTransports.send, source: "microphone", rtpParameters: track(opus) })).producer;
  const camera = (await ada.client.ok("producer.create", { transport: adaTransports.send, source: "camera", rtpParameters: track(vp8) })).producer;
  const screen = (await ada.client.ok("producer.create", { transport: adaTransports.send, source: "screen", rtpParameters: track(h264) })).producer;
  // A codec outside the matrix is not taken, whatever the source is called.
  await ada.client.refused("producer.create", { transport: adaTransports.send, source: "screen-audio", rtpParameters: track({ kind: "audio", mimeType: "audio/PCMU", clockRate: 8000 }) }, "invalid_input", "invalid_message");
  // A screen is video and a microphone audio: neither poses as the other (RTC-011).
  assert.deepEqual((await bob.client.change("producer.added", (change) => change.producer.id === screen)).producer, { id: screen, participant: ada.participant, endpoint: ada.endpoint, source: "screen", kind: "video", paused: false });

  // Everyone hears. Video goes to whoever has its codec; the others are told, and no consumer pretends.
  for (const [who, transports] of [[bob, bobTransports], [cho, choTransports]] as const) {
    const heard = (await who.client.ok("consumer.create", { transport: transports.recv, producer: mic })).consumer;
    assert.deepEqual([heard.kind, heard.paused, heard.rtpParameters.codecs?.[0]?.mimeType], ["audio", true, "audio/opus"]);
  }
  const refusedCamera = await bob.client.refused("consumer.create", { transport: bobTransports.recv, producer: camera }, "unsupported", "unsupported_codec");
  assert.equal(refusedCamera.message, "This device has none of the codecs that track is sent in, and nothing converts it.");
  const bobScreen = (await bob.client.ok("consumer.create", { transport: bobTransports.recv, producer: screen })).consumer;
  assert.equal(bobScreen.rtpParameters.codecs?.[0]?.mimeType, "video/H264", "the receiver gets the producer's codec: nothing is transcoded");
  await cho.client.refused("consumer.create", { transport: choTransports.recv, producer: screen }, "unsupported", "unsupported_codec");
  const choCamera = (await cho.client.ok("consumer.create", { transport: choTransports.recv, producer: camera })).consumer;
  const consumers = async () => (await rtc.openMediaObjects("default", call.id)).filter((object) => object.kind === "consumer").map((object) => [object.endpoint, object.producer, object.state]).sort();
  assert.deepEqual(await consumers(), [[bob.endpoint, mic, "paused"], [bob.endpoint, screen, "paused"], [cho.endpoint, mic, "paused"], [cho.endpoint, camera, "paused"]].sort());
  assert.equal(media.objects(call.id, "consumer").length, 4);
  // The same refusal again is the same refusal, and an asked-again operation does not slip through.
  const operationId = randomUUID();
  await bob.client.refused("consumer.create", { transport: bobTransports.recv, producer: camera }, "unsupported", "unsupported_codec", { operationId });
  await bob.client.refused("consumer.create", { transport: bobTransports.recv, producer: camera }, "conflict", undefined, { operationId });

  // Consumers resume once their receiver is ready, and only then is anything forwarded.
  assert.ok(media.objects(call.id, "consumer").every((entry) => entry.paused));
  await cho.client.refused("consumer.resume", { consumer: choCamera.id }, "conflict", "out_of_order");
  await cho.client.ok("transport.connect", { transport: choTransports.recv, dtlsParameters: dtls });
  await cho.client.ok("consumer.resume", { consumer: choCamera.id });
  await bob.client.ok("transport.connect", { transport: bobTransports.recv, dtlsParameters: dtls });
  await bob.client.ok("consumer.resume", { consumer: bobScreen.id });
  assert.deepEqual(media.objects(call.id, "consumer").filter((entry) => !entry.paused).map((entry) => entry.endpointId).sort(), [bob.endpoint, cho.endpoint].sort());
  assert.deepEqual((await consumers()).filter((row) => row[2] === "active").length, 2);

  // The other way round: Bob sends H.264. Ada has it; Cho is told she does not.
  const bobCamera = (await bob.client.ok("producer.create", { transport: bobTransports.send, source: "camera", rtpParameters: track(h264) })).producer;
  await ada.client.ok("consumer.create", { transport: adaTransports.recv, producer: bobCamera });
  await cho.client.refused("consumer.create", { transport: choTransports.recv, producer: bobCamera }, "unsupported", "unsupported_codec");
  // A track that ends takes its consumers with it, and they are told.
  await ada.client.ok("producer.close", { producer: camera });
  await ada.client.ok("producer.close", { producer: camera });
  assert.equal((await cho.client.change("consumer.closed", (change) => change.consumer === choCamera.id)).producer, camera);
  await cho.client.refused("consumer.resume", { consumer: choCamera.id }, "not_found");
  assert.equal(media.refused(), 0);
});

for (const engine of ["sqlite", "postgres"] as const) test(`${engine}: what a host stopped stays off until its owner turns it on where the rules allow, and nobody turns it on for them (RAT-07, RTC-012, RTC-025)`, async (t) => {
  const { app, media, who, start, enter, eventually, rtc } = await calling(t, engine);
  const call = await start(["ada", "bob", "cho"]);
  const ada = await enter(who.ada, call.id), bob = await enter(who.bob, call.id), cho = await enter(who.cho, call.id);
  const adaTransports = await ada.client.transports(device(opus, vp8)), bobTransports = await bob.client.transports(device(opus, vp8)), choTransports = await cho.client.transports(device(opus, vp8));
  const microphone = { transport: bobTransports.send, source: "microphone" as const, rtpParameters: track(opus) };
  const mic = (await bob.client.ok("producer.create", microphone)).producer;
  const camera = (await bob.client.ok("producer.create", { transport: bobTransports.send, source: "camera", rtpParameters: track(vp8) })).producer;
  const heard = (await cho.client.ok("consumer.create", { transport: choTransports.recv, producer: mic })).consumer;
  const host = async (id: string, input: object) => {
    const answer = await app.capability(id, { call: call.id, ...input }, who.ada);
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
  };
  const stopped = async () => (await rtc.participant("default", bob.participant))!.stopped;
  const published = () => media.objects(call.id, "producer").filter((entry) => entry.endpointId === bob.endpoint).map((entry) => entry.source).sort();

  // The host stops Bob's microphone: the track ends at the media service, for everyone, at once.
  assert.equal((await app.capability("rtc.participant.restrict", { call: call.id, participant: bob.participant, stop: ["audio"] }, who.cho)).status, 403);
  await host("rtc.participant.restrict", { participant: bob.participant, stop: ["audio"] });
  assert.equal((await bob.client.change("producer.removed", (change) => change.producer === mic)).reason, "stopped");
  assert.equal((await cho.client.change("consumer.closed", (change) => change.consumer === heard.id)).reason, "stopped");
  await eventually(published, (sources) => sources.join() === "camera", "the microphone is closed at the media service");
  // His client still has the handle. It is of no use: the track is gone, not paused.
  await bob.client.refused("producer.resume", { producer: mic }, "not_found");
  await bob.client.refused("producer.pause", { producer: mic }, "not_found");
  // Nobody else turns it on: there is no such act for a host, and another's track is not theirs to touch.
  await ada.client.refused("producer.resume", { producer: mic }, "not_found");
  await cho.client.refused("producer.resume", { producer: camera }, "not_found");
  await ada.client.refused("producer.create", { transport: bobTransports.send, source: "microphone", rtpParameters: track(opus) }, "not_found");
  assert.deepEqual(await stopped(), { audio: true, video: false, screen: false });

  // Where the rules say only hosts publish audio, Bob's own attempt is refused too, and stays refused when repeated.
  await host("rtc.call.update", { publish: { audio: "hosts" } });
  const operationId = randomUUID();
  assert.match((await bob.client.refused("producer.create", microphone, "forbidden", "stopped", { operationId })).message, /rules do not let you/);
  await bob.client.refused("producer.create", microphone, "forbidden", "stopped", { operationId });
  assert.deepEqual([await stopped(), published()], [{ audio: true, video: false, screen: false }, ["camera"]]);
  assert.equal(media.count("producer.create", (request) => request.endpointId === bob.endpoint && request.source === "microphone"), 1, "the refused attempts never reached the media service");
  // The host, whom the rules always allow, publishes meanwhile.
  await ada.client.ok("producer.create", { transport: adaTransports.send, source: "microphone", rtpParameters: track(opus) });

  // The rules allow it again: turning the microphone on is Bob's own act, from his own device, and clears the stop.
  await host("rtc.call.update", { publish: { audio: "everyone" } });
  assert.deepEqual(await stopped(), { audio: true, video: false, screen: false }, "changing the rules turns nobody's microphone on");
  const micAgain = (await bob.client.ok("producer.create", microphone)).producer;
  assert.notEqual(micAgain, mic);
  assert.deepEqual([await stopped(), published()], [{ audio: false, video: false, screen: false }, ["camera", "microphone"]]);
  await cho.client.change("producer.added", (change) => change.producer.id === micAgain);

  // Narrowing the rules reaches media that is already flowing.
  await host("rtc.call.update", { publish: { video: "hosts" } });
  assert.equal((await bob.client.change("producer.removed", (change) => change.producer === camera)).reason, "policy");
  await eventually(published, (sources) => sources.join() === "microphone", "the camera is closed at the media service");
  await bob.client.refused("producer.create", { transport: bobTransports.send, source: "camera", rtpParameters: track(vp8) }, "forbidden");

  // Removing someone ends their session and closes what they had.
  await host("rtc.participant.remove", { participant: bob.participant });
  assert.equal((await bob.client.ended()).error.reason, "stale_session");
  await eventually(() => media.objects(call.id).filter((entry) => entry.endpointId === bob.endpoint), (left) => left.length === 0, "nothing of his is left at the media service");
  assert.equal((await cho.client.change("producer.removed", (change) => change.producer === micAgain)).reason, "removed");
  await eventually(() => rtc.openMediaObjects("default", call.id), (open) => !open.some((object) => object.endpoint === bob.endpoint), "his media objects are recorded as closed");

  // Leaving on one's own device closes that device's media; the call goes on for the others.
  assert.equal((await app.capability("rtc.call.leave", { call: call.id, endpoint: cho.endpoint }, who.cho)).status, 200);
  assert.equal((await cho.client.ended()).error.reason, "stale_session");
  await eventually(() => media.objects(call.id).map((entry) => entry.endpointId), (owners) => owners.every((owner) => owner === ada.endpoint) && owners.length === 3, "only the host's media is left");
  assert.equal(media.refused(), 0);
});
