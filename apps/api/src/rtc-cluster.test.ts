import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import type { JoinAnswer } from "@open-workspace/core/call";
import { clusterMediaNodes } from "@open-workspace/rtc-server/media-cluster";
import { mediaClusterServer } from "./rtc-cluster.testing.ts";
import { device, mediaStandIn, opus, signalingClient, track } from "./rtc-media.testing.ts";

test("RTC-051: OWS places rooms on separate media agents, retains a draining owner and replaces a lost room", async t => {
  const secret = randomBytes(32).toString("hex");
  const network = { addresses: ["127.0.0.1"], ports: { first: 44000, last: 44000 }, protocols: ["udp" as const], webRtcServer: true };
  const a = await mediaStandIn(t, secret, network), b = await mediaStandIn(t, secret, network);
  const { app, admin, address, attach } = await mediaClusterServer(t, {
    WORKSPACE_TESTING: "1", WORKSPACE_MODULES: "organization,authorization,admin,rtc,meet",
    WORKSPACE_RTC_GRANT_KEY: randomBytes(32).toString("hex"), WORKSPACE_RTC_MEDIA_SECRET: secret,
  });
  const first = await attach("first", a.url);
  const check = await app.capability("rtc.deployment.check", {}, admin);
  assert.equal(check.status, 200);
  assert.equal(check.body.node.leases, true);
  assert.ok(!JSON.stringify(check.body).includes(a.url));
  const host = await app.person("host", "member");
  async function enter() {
    const code = (await app.capability("meet.meeting.create", { access: "trusted" }, host)).body.meeting.code;
    const result = await app.capability("meet.session.join", { code }, host);
    assert.equal(result.status, 200);
    const joined = result.body.join as JoinAnswer;
    assert.equal(joined.media.state, "ready");
    return { code, joined, call: joined.call.id };
  }
  const one = await enter();
  assert.ok(a.room(one.call));
  const second = await attach("second", b.url);
  const two = await enter();
  assert.ok(b.room(two.call));
  assert.equal(a.room(two.call), undefined);
  await app.database.cluster.setNodeState(first, "draining", Date.now());
  const guest = await app.person("guest", "member");
  const late = await app.capability("meet.session.join", { code: one.code }, guest);
  const joined = late.body.join as JoinAnswer;
  assert.equal(joined.call.mediaEpoch, one.joined.call.mediaEpoch);
  const client = await signalingClient(t, Number(new URL(address).port), guest, {
    callId: one.call, endpointId: joined.endpoint!, mediaEpoch: joined.call.mediaEpoch,
  });
  await client.ok("session.open", { grant: joined.grant! });
  await client.ok("transport.create", { direction: "send" });
  assert.equal(a.objects(one.call, "transport").length, 1);
  assert.equal(b.room(one.call), undefined);
  const three = await enter();
  assert.ok(b.room(three.call));
  for (let i = 0; i < 60 && !(a.leases(one.call)[joined.endpoint!] && b.leases(two.call)[two.joined.endpoint!]); i++) await wait(100);
  assert.ok(a.leases(one.call)[joined.endpoint!] && b.leases(two.call)[two.joined.endpoint!]);
  assert.equal(a.count("lease.renew", request => JSON.stringify(request.rooms).includes(two.call)), 0);
  a.lose(one.call);
  for (let i = 0; i < 80 && !b.room(one.call); i++) await wait(100);
  assert.equal(b.room(one.call)?.epoch, one.joined.call.mediaEpoch + 1);
  assert.equal(b.room(two.call)?.epoch, two.joined.call.mediaEpoch);
  assert.equal((await app.capability("workspace.cluster.node.remove", { id: second }, admin)).status, 200);
  const status = await app.capability("rtc.service.get", {}, host);
  assert.equal(status.body.media.state, "unavailable");
  // A reachable agent with invalid media credentials cannot take a room after the owner disappears.
  const wrong = await mediaStandIn(t, randomBytes(32).toString("hex"), network);
  await attach("wrong-key", wrong.url);
  const code = (await app.capability("meet.meeting.create", { access: "trusted" }, host)).body.meeting.code;
  const rejected = await app.capability("meet.session.join", { code }, host);
  assert.equal(rejected.body.join.media.state, "unavailable");
  assert.equal(wrong.count("room.create"), 0);
  await app.database.cluster.setNodeState(first, "active", Date.now());
  for (let i = 0; i < 130 && !a.room(two.call); i++) await wait(100);
  assert.equal(a.room(two.call)?.epoch, two.joined.call.mediaEpoch + 1, "the expired owner is replaced");
});

test("two OWS APIs share admission, enforce the last seat and issue media grants usable on the other API", async t => {
  const secret = randomBytes(32).toString("hex");
  const media = await mediaStandIn(t, secret, { addresses: ["127.0.0.1"], ports: { first: 44000, last: 44000 }, protocols: ["udp"], webRtcServer: true });
  const { app, admin, addresses, attach } = await mediaClusterServer(t, {
    WORKSPACE_TESTING: "1", WORKSPACE_MODULES: "organization,authorization,admin,rtc,meet", WORKSPACE_RTC_MEETING_PARTICIPANTS: "2",
    WORKSPACE_RTC_GRANT_KEY: randomBytes(32).toString("hex"), WORKSPACE_RTC_MEDIA_SECRET: secret,
  }, true);
  const node = await attach("sfu", media.url);
  let reads = 0;
  const targets = clusterMediaNodes({ async view() {
    reads++;
    return (await app.capability("workspace.cluster.get", {}, admin)).body;
  } }, app.config.node);
  const views = await Promise.all(Array.from({ length: 100 }, () => targets(secret, 5000)));
  assert.equal(reads, 1);
  assert.ok(views.every(view => view.length === 1 && view[0].id === node));
  await app.database.cluster.setNodeState(node, "draining", Date.now());
  assert.ok((await targets(secret, 5000))[0].draining);
  assert.equal(reads, 2);
  await app.database.cluster.setNodeState(node, "active", Date.now());
  const host = await app.person("host", "member");
  const code = (await app.capability("meet.meeting.create", { access: "trusted" }, host)).body.meeting.code;
  const joined = (await app.capability("meet.session.join", { code }, host)).body.join as JoinAnswer;
  const client = await signalingClient(t, Number(new URL(addresses[1]).port), host, {
    callId: joined.call.id, endpointId: joined.endpoint!, mediaEpoch: joined.call.mediaEpoch,
  });
  await client.ok("session.open", { grant: joined.grant! });
  await client.ok("transport.create", { direction: "send" });
  assert.equal(media.objects(joined.call.id, "transport").length, 1);
  const people = await Promise.all(["one", "two"].map(id => app.person(id, "member")));
  const outcomes = await Promise.all(addresses.map(async (address, index) => {
    const response = await fetch(address + "/workspace-api/capabilities/meet.session.join", {
      method: "POST", headers: { ...people[index], "content-type": "application/json" }, body: JSON.stringify({ code }),
    });
    await response.body?.cancel();
    return response.status;
  }));
  assert.deepEqual(outcomes.sort(), [200, 409]);
});

test("RTC-051: a paired room survives a restart during placement and releases mirrors and the surviving router", async t => {
  const secret = randomBytes(32).toString("hex");
  const network = { addresses: ["127.0.0.1"], ports: { first: 44000, last: 44000 }, protocols: ["udp" as const], webRtcServer: true };
  const origin = await mediaStandIn(t, secret, network, undefined, "origin");
  const edge = await mediaStandIn(t, secret, network, undefined, "edge");
  const { app, admin, addresses, attach } = await mediaClusterServer(t, {
    WORKSPACE_TESTING: "1", WORKSPACE_MODULES: "organization,authorization,admin,rtc,meet",
    WORKSPACE_RTC_GRANT_KEY: randomBytes(32).toString("hex"), WORKSPACE_RTC_MEDIA_SECRET: secret,
  }, true);
  const first = await attach("origin", origin.url);
  await attach("edge", edge.url);
  const host = await app.person("host", "member");
  const people = await Promise.all(["one", "two"].map(id => app.person(id, "member")));
  const code = (await app.capability("meet.meeting.create", { access: "trusted" }, host)).body.meeting.code;
  // Each peer has accepted its tuple but the API never received confirmation.
  edge.fail("pipe.connect", "lose-answer");
  const initial = (await app.capability("meet.session.join", { code }, host)).body.join as JoinAnswer;
  const call = initial.call.id;
  assert.equal(initial.media.state, "unavailable");
  edge.restart();
  const clients = await Promise.all(addresses.map(async (address, index) => {
    const response = await fetch(address + "/workspace-api/capabilities/meet.session.join", {
      method: "POST", headers: { ...people[index], "content-type": "application/json" }, body: JSON.stringify({ code }),
    });
    assert.equal(response.status, 200);
    const { join: joined } = await response.json() as { join: JoinAnswer };
    assert.equal(joined.media.state, "ready");
    assert.equal(joined.call.mediaEpoch, 2);
    const client = await signalingClient(t, Number(new URL(address).port), people[index], {
      callId: call, endpointId: joined.endpoint!, mediaEpoch: joined.call.mediaEpoch,
    });
    await client.ok("session.open", { grant: joined.grant! });
    return { client, ...await client.transports(device(opus)) };
  }));
  const [sender, listener] = clients;
  const mic = (await sender.client.ok("producer.create", { transport: sender.send, source: "microphone", rtpParameters: track(opus) })).producer;
  await listener.client.ok("consumer.create", { transport: listener.recv, producer: mic });
  assert.equal(edge.objects(call, "consumer").length, 1);
  origin.hangUp(call, origin.objects(call, "producer")[0].transport!);
  for (let i = 0; i < 80 && edge.objects(call, "producer").length; i++) await wait(100);
  assert.equal(edge.objects(call, "producer").length, 0);
  assert.equal(edge.objects(call, "consumer").length, 0);
  assert.equal((await app.capability("workspace.cluster.node.remove", { id: first }, admin)).status, 200);
  assert.equal((await app.capability("rtc.call.end", { call }, host)).status, 200);
  for (let i = 0; i < 80 && (await app.database.rtc.binding("default", call))?.state !== "closed"; i++) await wait(100);
  assert.equal(edge.room(call), undefined);
  assert.equal((await app.database.rtc.binding("default", call))?.state, "closed");
});
