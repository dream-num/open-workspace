import assert from "node:assert/strict";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { createSocket } from "node:dgram";
import type { IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { setTimeout as wait } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import type { CallSnapshot, JoinAnswer } from "@open-workspace/core/call";
import type { ExecutionContext } from "@open-workspace/core/context";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { turnStandIn } from "@open-workspace/rtc-server/testing/turn";
import { CALLS, type Calls } from "@open-workspace/server-core/calls";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { device, mediaStandIn, opus, signalingClient, track, vp8 } from "./rtc-media.testing.ts";
import { accountsServer, type Headers } from "./testing.ts";
import { installed } from "./server.ts";

/*
 * Network and recovery (R4; docs/requirements-rtc-meet.md: RAT-11, RAT-16, RAT-17; RTC-019, RTC-020, RTC-022,
 * RTC-025, RTC-033, RTC-034, RTC-050), on both databases, over HTTP, MCP and the signaling channel. The media service
 * is the stand-in of rtc-media.testing.ts, which enforces leases as services/media does; the TURN server is the
 * stand-in of modules/rtc/server/turn.testing.ts. No real TURN server and no real network is used: whether a browser
 * behind a firewall gets its media through a relay is for tests/calls-network.spec.ts with the media service.
 */

const TURN_SECRET = "synthetic-turn-secret-used-only-in-rtc-network-tests";
const people = ["ada", "bob", "cho"] as const;
const context = (id: string): ExecutionContext => ({ workspace: "default", actor: { id, name: id, kind: "person" }, scopes: ["read", "write"], channel: "http", requestId: randomUUID() });

async function network(t: TestContext, engine: "sqlite" | "postgres", variables: Record<string, string> = {}) {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  const secret = randomBytes(32).toString("hex");
  const media = await mediaStandIn(t, secret, { addresses: ["203.0.113.10"], protocols: ["udp", "tcp"], ports: { first: 44000, last: 44001 }, webRtcServer: true });
  let calls!: Calls;
  const roster = new Map<string, Set<string>>();
  const fixture: ServerModule = {
    manifest: { id: "networkfixture", platform: PLATFORM_API, version: "1.0.0", testing: true, requires: [CALLS] },
    start(_ctx, services) {
      calls = services.get(CALLS);
      // A room admits the people on its roster now; its first person is its host. Nobody tells the calls when it changes.
      calls.origin({ type: "networkfixture.room", async admit(ctx, origin) {
        const members = roster.get(origin.id);
        return { outcome: members?.has(ctx.actor.id) ? "admit" : "deny", role: [...members ?? []][0] === ctx.actor.id ? "host" : "participant", source: "room.member", reason: "On the room's roster" };
      } });
      return {};
    },
  };
  const app = await accountsServer(t, {
    WORKSPACE_TESTING: "1", WORKSPACE_RTC_GRANT_KEY: "synthetic-grant-key-used-only-in-rtc-network-tests", WORKSPACE_MODULES: "organization,authorization,admin,rtc,networkfixture",
    WORKSPACE_RTC_MEDIA_URL: media.url, WORKSPACE_RTC_MEDIA_SECRET: secret, WORKSPACE_RTC_MEDIA_TIMEOUT_SECONDS: "1", WORKSPACE_RTC_MEDIA_LEASE_SECONDS: "3",
    ...(pg && { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() }), ...variables,
  }, [...installed, fixture]).finally(() => { if (pg) t.after(() => pg.stop()); });
  await app.server.app.listen({ port: 0, host: "127.0.0.1" });
  const { port } = app.server.app.server.address() as AddressInfo;
  const owner = await app.person("olga", "owner");
  const who = {} as Record<(typeof people)[number], Headers>;
  for (const id of people) who[id] = await app.person(id, "member");
  const http = async <T = any>(id: string, input: object, headers: Headers): Promise<T> => {
    const answer = await app.capability(id, input, headers);
    assert.equal(answer.status, 200, `${id}: ${JSON.stringify(answer.body)}`);
    return answer.body as T;
  };
  const tool = async <T = any>(id: string, input: object, headers: Headers): Promise<T> => {
    const { body } = await app.mcp("tools/call", { name: id.replaceAll(".", "_"), arguments: input }, headers);
    assert.ok(body.result && !body.result.isError, JSON.stringify(body));
    return JSON.parse(body.result.content[0].text) as T;
  };
  async function start(members: string[]) {
    const room = randomUUID();
    roster.set(room, new Set(members));
    return { room, call: await calls.start(context(members[0]), { mode: "meeting", origin: { type: "networkfixture.room", id: room }, operationId: randomUUID() }) };
  }
  async function connect(headers: Headers, joined: JoinAnswer, resume = false) {
    assert.equal(joined.media.state, "ready", JSON.stringify(joined.media));
    const client = await signalingClient(t, port, headers, { callId: joined.call.id, endpointId: joined.endpoint!, mediaEpoch: joined.call.mediaEpoch });
    await client.ok("session.open", { grant: joined.grant!, ...(resume ? { resume: true } : {}) });
    return { client, joined, endpoint: joined.endpoint! };
  }
  async function enter(headers: Headers, call: string, endpoint?: string, resume = false) {
    return connect(headers, await http<JoinAnswer>("rtc.call.join", { call, ...(endpoint ? { endpoint } : {}) }, headers), resume);
  }
  async function eventually<T>(read: () => Promise<T> | T, holds: (value: T) => boolean, what: string, ms = 15_000): Promise<T> {
    const end = Date.now() + ms;
    for (;;) {
      const value = await read();
      if (holds(value)) return value;
      assert.ok(Date.now() < end, `${what}: ${JSON.stringify(value)}`);
      await wait(100);
    }
  }
  const events = async (type: string) => (await app.database.work.outbox.list({ workspace: "default", type, limit: 100 })) as unknown as { data: Record<string, unknown> }[];
  return { app, media, port, owner, who, http, tool, start, enter, connect, eventually, roster, events, rtc: app.database.rtc };
}

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: a device is given STUN and TURN with a credential of its own, and the deployment's check locates what is blocked (RAT-16)`, async (t) => {
    const turn = await turnStandIn({ secret: TURN_SECRET });
    t.after(() => turn.close());
    // UDP to this TURN address is blocked: something holds the port and answers nothing.
    const silent = createSocket("udp4");
    await new Promise<void>((resolve) => silent.bind(0, "127.0.0.1", resolve));
    t.after(() => silent.close());
    const urls = [`stun:127.0.0.1:${turn.udpPort}`, `turn:127.0.0.1:${silent.address().port}?transport=udp`, `turn:127.0.0.1:${turn.tcpPort}?transport=tcp`];
    const { app, owner, who, http, tool, start, enter } = await network(t, engine, { WORKSPACE_RTC_TURN_URLS: urls.join(","), WORKSPACE_RTC_TURN_SECRET: TURN_SECRET, WORKSPACE_RTC_TURN_CREDENTIAL_SECONDS: "600" });
    const program = await app.app("Bob's assistant", who.bob);

    // Everyone may know that devices get the servers; the same answer over MCP.
    const service = await http("rtc.service.get", {}, who.bob);
    assert.deepEqual(service.turn, { configured: true, delivered: true });
    assert.deepEqual((await tool("rtc.service.get", {}, program.headers)).turn, service.turn);

    // A device that joins gets STUN as it is and TURN with a credential for its endpoint that expires.
    const { call, room } = await start(["ada", "bob"]);
    const before = Math.floor(Date.now() / 1000);
    const joined = await http<JoinAnswer>("rtc.call.join", { call: call.id }, who.bob);
    assert.deepEqual(joined.iceServers?.[0], { urls: [urls[0]] });
    const relay = joined.iceServers![1];
    assert.deepEqual(relay.urls, urls.slice(1));
    const [expires, id] = relay.username!.split(":");
    assert.equal(id, joined.endpoint, "the TURN server learns the endpoint, never who the person is");
    assert.ok(Number(expires) >= before + 600 && Number(expires) <= before + 602, relay.username);
    assert.equal(relay.credential, createHmac("sha1", TURN_SECRET).update(relay.username!).digest("base64"));
    // Over MCP, a program joining for its person gets the same, made for its own endpoint.
    const byProgram = await tool<JoinAnswer>("rtc.call.join", { call: call.id, mode: "listen" }, program.headers);
    assert.equal(byProgram.iceServers?.[1]?.username?.split(":")[1], byProgram.endpoint);

    // Being given a relay is no way into the call: someone the room does not admit gets neither a grant nor a relay.
    const outside = await app.capability("rtc.call.join", { call: call.id }, who.cho);
    assert.notEqual(outside.status, 200);
    assert.equal(JSON.stringify(outside.body).includes("credential"), false);

    // A device that restarts ICE gets new ICE parameters and a credential made now, for a call longer than the last one lasts.
    const bob = await enter(who.bob, call.id, joined.endpoint);
    const transports = await bob.client.transports(device(opus, vp8));
    await wait(1100);
    const restarted = await bob.client.ok("transport.restartIce", { transport: transports.send });
    assert.equal(typeof restarted.iceParameters.usernameFragment, "string");
    assert.ok(Number(restarted.iceServers![1].username!.split(":")[0]) > Number(expires), "a fresh credential, not the join's");
    // Nobody restarts ICE on another device's transport.
    const ada = await enter(who.ada, call.id);
    await ada.client.refused("transport.restartIce", { transport: transports.send }, "not_found");
    void room;

    // The check asks every address as a browser would, and says which way through is closed.
    const checked = await http("rtc.deployment.check", {}, owner);
    const by = Object.fromEntries((checked.checks as { id: string; state: string; message: string }[]).map((entry) => [entry.id, entry]));
    assert.equal(by.turn.state, "ok", by.turn.message);
    assert.match(by.turn.message, /lasts 10 minutes/);
    assert.equal(by.relay.state, "degraded", by.relay.message);
    assert.match(by.relay.message, new RegExp(`${urls[1].replace(/[?.]/g, "\\$&")}: It does not answer over UDP`));
    assert.match(by.relay.message, /relays over TCP with the workspace's credentials/);
    assert.match(by.relay.message, /answers over UDP, and sees the workspace's server/);
    assert.deepEqual([by.network.state, by.lease.state], ["ok", "ok"]);
    assert.match(by.network.message, /203\.0\.113\.10 on UDP and TCP ports 44000 to 44001/);
    assert.equal(JSON.stringify(checked).includes(TURN_SECRET), false, "the secret is never said");
    assert.ok(turn.allocations.length >= 1 && turn.allocations.every((username) => username.endsWith(":deployment-check")));
    assert.deepEqual(turn.released, turn.allocations, "the check gives back what it was given");
  });

  test(`${engine}: a removal whose notice is lost, a suspended member and a workspace that is gone all stop the media within the lease (RAT-11)`, async (t) => {
    const { media, owner, who, http, start, enter, eventually, roster, events, rtc } = await network(t, engine);
    const { call, room } = await start(["ada", "bob", "cho"]);
    const ada = await enter(who.ada, call.id), bob = await enter(who.bob, call.id), cho = await enter(who.cho, call.id);
    const adaT = await ada.client.transports(device(opus, vp8)), bobT = await bob.client.transports(device(opus, vp8));
    await cho.client.transports(device(opus, vp8));
    const mic = (await ada.client.ok("producer.create", { transport: adaT.send, source: "microphone", rtpParameters: track(opus) })).producer;
    await bob.client.ok("producer.create", { transport: bobT.send, source: "camera", rtpParameters: track(vp8) });
    await bob.client.change("producer.added", (change) => change.producer.id === mic);
    await bob.client.ok("consumer.create", { transport: bobT.recv, producer: mic });

    // The room was made with the lease, and every device in it is renewed.
    assert.equal(media.calls.find((entry) => entry.method === "room.create")?.request.leaseSeconds, 3);
    await eventually(() => media.count("lease.renew"), (count) => count > 0, "a renewal");
    await eventually(() => Object.keys(media.leases(call.id)).sort(), (leased) => leased.length === 3, "three leased devices");

    // Bob is taken off the room's roster, and nobody tells the call: the renewal asks the room again and removes him.
    roster.get(room)!.delete("bob");
    await eventually(() => rtc.participant("default", bob.joined.participant), (p) => p?.admission === "removed", "Bob removed");
    await eventually(() => media.objects(call.id).filter((entry) => entry.endpointId === bob.endpoint).length, (count) => count === 0, "Bob's media closed");
    assert.ok((await events("rtc.participant.removed")).some((event) => event.data.participant === bob.joined.participant));
    await bob.client.ended();
    await ada.client.change("producer.removed", (change) => change.reason === "removed" || change.reason === "left");

    // Cho is suspended in the organization: she is no longer a member, and the same look removes her.
    await http("organization.member.update", { userId: "cho", state: "suspended" }, owner);
    await eventually(() => rtc.participant("default", cho.joined.participant), (p) => p?.admission === "removed", "Cho removed");
    await eventually(() => media.objects(call.id).filter((entry) => entry.endpointId === cho.endpoint).length, (count) => count === 0, "Cho's media closed");

    // The workspace cannot renew any more: the media service ends Ada's media itself once the lease runs out.
    for (let attempt = 0; attempt < 20; attempt++) media.fail("lease.renew", "lose-request");
    const last = Math.max(...Object.values(media.leases(call.id)));
    await wait(Math.max(0, last - Date.now()) + 100);
    assert.ok(media.expire() >= 1, "Ada's lease ran out");
    assert.equal(media.objects(call.id).length, 0, "nothing of Ada's is forwarded");
    // When the workspace hears of it, the device is told its transports are gone, and the rows agree.
    await ada.client.change("transport.closed", (change) => change.reason === "lease_expired");
    await eventually(() => rtc.openMediaObjects("default", call.id), (open) => open.length === 0, "the rows closed");
  });

  test(`${engine}: a late signaling handshake cannot resume between expiry and the next lease sweep (RAT-17)`, async t => {
    const { who, start, enter, http, rtc, port, eventually } = await network(t, engine, {
      WORKSPACE_RTC_RECONNECT_GRACE_SECONDS: "1", WORKSPACE_RTC_MEDIA_LEASE_SECONDS: "60",
    });
    const { call } = await start(["ada", "bob"]);
    await enter(who.ada, call.id);
    const bob = await enter(who.bob, call.id);
    bob.client.socket.close();
    const lost = await eventually(() => rtc.endpoint("default", bob.endpoint), row => row?.state === "reconnecting", "the original connection closed");
    const rejoin = await http<JoinAnswer>("rtc.call.join", { call: call.id, endpoint: bob.endpoint }, who.bob);
    const late = await signalingClient(t, port, who.bob, { callId: call.id, endpointId: bob.endpoint, mediaEpoch: rejoin.call.mediaEpoch });
    await wait(Math.max(0, lost!.seenAt + 1050 - Date.now()));
    assert.equal((await rtc.endpoint("default", bob.endpoint))?.state, "reconnecting", "the periodic expiry job has not swept this device");
    const answer = await late.request("session.open", { grant: rejoin.grant!, resume: true });
    assert.equal(answer.error?.reason, "stale_session");
    assert.equal((await rtc.endpoint("default", bob.endpoint))?.state, "reconnecting");
  });

  test(`${engine}: a dropped connection is shown as reconnecting, a return keeps the participant, and a lost room is placed again (RAT-17)`, async (t) => {
    const { app, media, who, http, start, enter, connect, eventually, events, rtc } = await network(t, engine, { WORKSPACE_RTC_RECONNECT_GRACE_SECONDS: "4" });
    const { call } = await start(["ada", "bob"]);
    const ada = await enter(who.ada, call.id), bob = await enter(who.bob, call.id);
    const transports = await bob.client.transports(device(opus, vp8));
    await bob.client.ok("producer.create", { transport: transports.send, source: "microphone", rtpParameters: track(opus) });

    // Bob's network drops: his signaling is cut. The others see his device reconnecting, and his media is not closed.
    bob.client.socket.close();
    await ada.client.change("call.changed");
    const seen = await eventually(() => http<CallSnapshot>("rtc.call.get", { call: call.id }, who.ada),
      (snapshot) => snapshot.participants.find((p) => p.id === bob.joined.participant)?.endpoints[0]?.state === "reconnecting", "Bob reconnecting");
    assert.equal(seen.participants.filter((p) => p.admission === "admitted").length, 2);
    assert.equal(media.objects(call.id).filter((entry) => entry.endpointId === bob.endpoint).length, 3, "a dropped connection does not mean the media stopped");
    assert.ok((await events("rtc.endpoint.changed")).some((event) => event.data.endpoint === bob.endpoint && event.data.state === "reconnecting"));

    // A fresh HTTP grant keeps the grace deadline and the visible interruption until signaling actually resumes.
    const lostAt = (await rtc.endpoint("default", bob.endpoint))!.seenAt;
    const rejoin = await http<JoinAnswer>("rtc.call.join", { call: call.id, endpoint: bob.endpoint }, who.bob);
    const pending = await rtc.endpoint("default", bob.endpoint);
    assert.deepEqual([pending?.state, pending?.seenAt], ["reconnecting", lostAt]);
    assert.ok(!(await events("rtc.endpoint.changed")).some(event => event.data.endpoint === bob.endpoint && event.data.reason === "returned"));
    const returningWire = new Promise<Duplex>(resolve => app.server.app.server.once("upgrade", (_request: IncomingMessage, socket: Duplex) => resolve(socket)));
    const back = await connect(who.bob, rejoin, true);
    assert.deepEqual([back.endpoint, back.joined.participant], [bob.endpoint, bob.joined.participant]);
    const again = await http<CallSnapshot>("rtc.call.get", { call: call.id }, who.ada);
    assert.equal(again.participants.find((p) => p.id === bob.joined.participant)?.endpoints[0]?.state, "connected");
    assert.equal(again.participants.length, 2, "no second participant");
    assert.ok((await events("rtc.endpoint.changed")).some((event) => event.data.endpoint === bob.endpoint && event.data.state === "connected"));

    // Deliver the old socket's close to the server only after its replacement has opened for the same endpoint.
    const previous = await returningWire;
    const oldClosed = new Promise<void>(resolve => previous.once("close", resolve));
    previous.pause();
    let replacement: typeof back;
    try {
      back.client.socket.close();
      replacement = await enter(who.bob, call.id, bob.endpoint, true);
      assert.equal(previous.destroyed, false);
    } finally { previous.resume(); }
    await oldClosed;
    await replacement.client.ok("session.sync", {});
    assert.equal((await rtc.endpoint("default", bob.endpoint))?.state, "connected");
    assert.equal((await events("rtc.endpoint.changed")).filter(event => event.data.endpoint === bob.endpoint && event.data.reason === "connection_lost").length, 1);

    // The media service starts again and holds nothing: the renewal finds the room missing and the call moves to a new epoch.
    media.restart();
    const moved = await ada.client.change("media.epoch");
    assert.equal(moved.mediaEpoch, 2);
    assert.equal((await rtc.call("default", call.id))?.mediaEpoch, 2);
    assert.equal((await rtc.call("default", call.id))?.id, call.id, "the business call is the same one");
    assert.ok((await events("rtc.call.media")).some((event) => event.data.mediaEpoch === 2 && ["room_lost", "node_restarted"].includes(String(event.data.reason))));

    // He drops again and stays away past the grace: his device leaves, and so does he, once.
    replacement.client.socket.close();
    await eventually(() => rtc.endpoint("default", bob.endpoint), endpoint => endpoint?.state === "reconnecting", "the replacement disconnected");
    const abandoned = await http<JoinAnswer>("rtc.call.join", { call: call.id, endpoint: bob.endpoint }, who.bob);
    await eventually(() => rtc.participant("default", bob.joined.participant), (p) => p?.admission === "left", "Bob left after the grace", 20_000);
    const expired = await signalingClient(t, (app.server.app.server.address() as AddressInfo).port, who.bob, { callId: call.id, endpointId: bob.endpoint, mediaEpoch: abandoned.call.mediaEpoch });
    const refusal = await expired.request("session.open", { grant: abandoned.grant! });
    assert.ok(refusal.error, "an unconsumed grant cannot restore an endpoint after its grace");
    const ended = await http<CallSnapshot>("rtc.call.get", { call: call.id }, who.ada);
    assert.equal(ended.call.state, "active", "the call goes on for the others");
    assert.equal((await events("rtc.participant.left")).filter((event) => event.data.participant === bob.joined.participant).length, 1);
    assert.ok((await events("rtc.endpoint.changed")).some((event) => event.data.endpoint === bob.endpoint && event.data.state === "left" && event.data.reason === "grace_ended"));
    void app;
  });
}
