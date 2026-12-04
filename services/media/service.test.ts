import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { MEDIA_RPC, mediaServiceRoutes, type MediaRpc, type MediaRpcMethod } from "@open-workspace/core/media-service";
import { createMediaService, MediaRpcError } from "./registry.ts";
import { serveMedia, signMediaRpc } from "./server.ts";
import { fakeEngine } from "./testing.ts";

/*
 * The registry and the signed way in, with an engine that forwards nothing: what the workspace is promised whatever
 * engine is behind (RAT-09, RAT-10, RAT-13 and RAT-14 on the service's side). mediasoup.test.ts runs the same
 * registry on mediasoup itself.
 */

const audio = { codecs: [{ mimeType: "audio/opus", clockRate: 48000, channels: 2 }] };
const vp8 = { codecs: [{ mimeType: "video/VP8", clockRate: 90000 }] };
const h264 = { codecs: [{ mimeType: "video/H264", clockRate: 90000 }] };
const dtls = { role: "client", fingerprints: [{ algorithm: "sha-256", value: "00" }] };
const refused = (code: string) => (error: unknown) => error instanceof MediaRpcError && error.code === code;

function service(context: TestContext, options: { workers?: number; consumersPerWorker?: number } = {}) {
  const fake = fakeEngine(options.workers);
  const media = createMediaService({ engine: fake.engine, nodeId: "node-a", consumersPerWorker: options.consumersPerWorker });
  context.after(() => media.close());
  const call = <M extends MediaRpcMethod>(method: M, request: MediaRpc[M]["request"]) => media.handle(method, request);
  const room = (callId: string, epoch = 1, operationId: string = randomUUID()) => call("room.create", { callId, epoch, workspace: "acme", operationId });
  /** An endpoint with both transports, the sending one connected. */
  async function endpoint(callId: string, endpointId: string, epoch = 1) {
    const at = { callId, epoch, endpointId };
    const send = await call("transport.create", { ...at, direction: "send", operationId: randomUUID() });
    const recv = await call("transport.create", { ...at, direction: "recv", operationId: randomUUID() });
    await call("transport.connect", { ...at, transportHandle: send.transportHandle, dtlsParameters: dtls });
    return { at, send: send.transportHandle, recv: recv.transportHandle };
  }
  return { fake, media, call, room, endpoint };
}

test("a room is made once per operation and per epoch, a newer epoch fences the older, and an operation's result can be looked up (RAT-09, RTC-019, RTC-020)", async (context) => {
  const { fake, media, call, room, endpoint } = service(context);
  const operationId = randomUUID();
  const release = fake.hold();
  // The create is slow: the caller gives up and asks what became of it, and both learn the same room.
  const first = room("call-1", 1, operationId), asked = call("operation.get", { operationId }), again = room("call-1", 1, operationId);
  release();
  const made = await first;
  assert.deepEqual(await again, made);
  assert.deepEqual(await asked, { state: "done", method: "room.create", response: made });
  assert.deepEqual(await room("call-1", 1), made, "another request for the same epoch answers the same room");
  assert.equal(media.inspect().length, 1);
  assert.deepEqual(await call("operation.get", { operationId: randomUUID() }), { state: "unknown" });
  await assert.rejects(call("room.create", { callId: "call-2", epoch: 1, workspace: "acme", operationId }), refused("conflict"), "an operation id is one request's");
  await assert.rejects(call("room.create", { callId: "call-1", epoch: 1, workspace: "other", operationId: randomUUID() }), refused("not_found"));

  const ada = await endpoint("call-1", "ada");
  const producer = await call("producer.create", { ...ada.at, transportHandle: ada.send, kind: "audio", source: "microphone", rtpParameters: audio, operationId: randomUUID() });
  // The call is placed again: the old room and everything in it is closed, and the old epoch can do nothing.
  const placed = await room("call-1", 2);
  assert.notEqual(placed.roomHandle, made.roomHandle);
  assert.equal(fake.open().filter((id) => !id.startsWith("router")).length, 0, "nothing of the old room is left open");
  await assert.rejects(call("producer.pause", { ...ada.at, producerHandle: producer.producerHandle }), refused("stale_epoch"));
  await assert.rejects(call("transport.create", { ...ada.at, direction: "send", operationId: randomUUID() }), refused("stale_epoch"));
  await assert.rejects(room("call-1", 1), refused("stale_epoch"));
  await assert.rejects(call("room.close", { callId: "call-1", epoch: 1, operationId: randomUUID() }), refused("stale_epoch"), "an old end does not close the new room");
  assert.equal(media.inspect()[0].epoch, 2);
  await assert.rejects(call("producer.pause", { callId: "call-1", epoch: 3, endpointId: "ada", producerHandle: producer.producerHandle }), refused("not_found"));

  const end = randomUUID();
  assert.deepEqual(await call("room.close", { callId: "call-1", epoch: 2, operationId: end }), { closed: true });
  assert.deepEqual(await call("room.close", { callId: "call-1", epoch: 2, operationId: end }), { closed: true }, "the same end answers what it did");
  assert.deepEqual(await call("room.close", { callId: "call-1", epoch: 2, operationId: randomUUID() }), { closed: false });
  assert.deepEqual(fake.open(), []);
});

test("every object belongs to its call, endpoint and epoch, and a handle from elsewhere is as good as none (RAT-10, RTC-024)", async (context) => {
  const { media, call, room, endpoint } = service(context);
  await room("call-1");
  await room("call-2");
  const ada = await endpoint("call-1", "ada"), bob = await endpoint("call-1", "bob"), eve = await endpoint("call-2", "eve");
  const mic = await call("producer.create", { ...ada.at, transportHandle: ada.send, kind: "audio", source: "microphone", rtpParameters: audio, operationId: randomUUID() });

  // Another room's endpoint subscribes with the handle it somehow learned.
  await assert.rejects(call("consumer.create", { ...eve.at, transportHandle: eve.recv, producerHandle: mic.producerHandle, rtpCapabilities: audio, operationId: randomUUID() }), refused("not_found"));
  // Another endpoint of the same room acts on what is not its own, or says it is someone else.
  await assert.rejects(call("producer.pause", { ...bob.at, producerHandle: mic.producerHandle }), refused("not_found"));
  await assert.rejects(call("producer.resume", { ...bob.at, producerHandle: mic.producerHandle }), refused("not_found"));
  assert.deepEqual(await call("producer.close", { ...bob.at, producerHandle: mic.producerHandle }), { closed: false });
  await assert.rejects(call("producer.create", { ...bob.at, transportHandle: ada.send, kind: "audio", source: "microphone", rtpParameters: audio, operationId: randomUUID() }), refused("not_found"));
  await assert.rejects(call("transport.connect", { ...bob.at, transportHandle: ada.recv, dtlsParameters: dtls }), refused("not_found"));
  await assert.rejects(call("transport.connect", { ...eve.at, endpointId: "ada", transportHandle: ada.recv, dtlsParameters: dtls }), refused("not_found"));
  // A handle of another kind is not found either.
  await assert.rejects(call("producer.pause", { ...ada.at, producerHandle: ada.send }), refused("not_found"));
  assert.deepEqual(await call("producer.pause", { ...ada.at, producerHandle: mic.producerHandle }), { paused: true });

  // A source has one kind, an endpoint one producer per source and one transport per direction.
  await assert.rejects(call("producer.create", { ...ada.at, transportHandle: ada.send, kind: "audio", source: "screen", rtpParameters: audio, operationId: randomUUID() }), refused("invalid_request"));
  await assert.rejects(call("producer.create", { ...ada.at, transportHandle: ada.send, kind: "audio", source: "microphone", rtpParameters: audio, operationId: randomUUID() }), refused("conflict"));
  await assert.rejects(call("transport.create", { ...ada.at, direction: "send", operationId: randomUUID() }), refused("conflict"));
  await assert.rejects(call("consumer.create", { ...ada.at, transportHandle: ada.recv, producerHandle: mic.producerHandle, rtpCapabilities: audio, operationId: randomUUID() }), refused("invalid_request"));

  const heard = await call("consumer.create", { ...bob.at, transportHandle: bob.recv, producerHandle: mic.producerHandle, rtpCapabilities: audio, operationId: randomUUID() });
  await assert.rejects(call("consumer.resume", { ...ada.at, consumerHandle: heard.consumerHandle }), refused("not_found"));
  // Closing the endpoint takes its producers, and with them the consumers others had of them.
  assert.deepEqual(await call("endpoint.close", ada.at), { closed: 4 });
  assert.deepEqual(media.inspect().find((entry) => entry.callId === "call-1")!.objects.map((entry) => entry.endpointId), ["bob", "bob"]);
  await assert.rejects(call("consumer.resume", { ...bob.at, consumerHandle: heard.consumerHandle }), refused("not_found"));
});

test("media is made in the order it needs, once, and a receiver without the codec is told so (RAT-13, RAT-14, RTC-030, RTC-031)", async (context) => {
  const { fake, media, call, room } = service(context);
  await room("call-1");
  const ada = { callId: "call-1", epoch: 1, endpointId: "ada" }, bob = { ...ada, endpointId: "bob" };
  const create = randomUUID();
  const send = await call("transport.create", { ...ada, direction: "send", operationId: create });
  assert.deepEqual(await call("transport.create", { ...ada, direction: "send", operationId: create }), send, "a repeated create answers the same transport");
  assert.equal(media.inspect()[0].objects.length, 1);
  const produce = { ...ada, transportHandle: send.transportHandle, kind: "video" as const, source: "camera" as const, rtpParameters: h264 };
  // Producing before the transport is connected is out of order, and makes nothing.
  await assert.rejects(call("producer.create", { ...produce, operationId: randomUUID() }), refused("out_of_order"));
  await assert.rejects(call("transport.connect", { ...ada, transportHandle: send.transportHandle, dtlsParameters: {} }), refused("invalid_request"));
  await call("transport.connect", { ...ada, transportHandle: send.transportHandle, dtlsParameters: dtls });
  assert.deepEqual(await call("transport.connect", { ...ada, transportHandle: send.transportHandle, dtlsParameters: dtls }), { connected: true }, "a repeated connect is answered, not done twice");
  const operationId = randomUUID();
  const [camera, repeated] = await Promise.all([call("producer.create", { ...produce, operationId }), call("producer.create", { ...produce, operationId })]);
  assert.deepEqual(repeated, camera);
  assert.equal(fake.open().filter((id) => id.startsWith("producer")).length, 1, "no media object is made twice");
  await assert.rejects(call("producer.create", { ...produce, source: "screen", rtpParameters: { codecs: [{ mimeType: "video/AV1" }] }, operationId: randomUUID() }), refused("invalid_request"), "a codec the router does not speak");

  const recv = await call("transport.create", { ...bob, direction: "recv", operationId: randomUUID() });
  await assert.rejects(call("consumer.create", { ...bob, transportHandle: send.transportHandle, producerHandle: camera.producerHandle, rtpCapabilities: h264, operationId: randomUUID() }), refused("not_found"));
  // A receiver that only has VP8 cannot use an H.264 producer: it is told, and no consumer exists.
  const unsupported = randomUUID();
  const consume = { ...bob, transportHandle: recv.transportHandle, producerHandle: camera.producerHandle };
  await assert.rejects(call("consumer.create", { ...consume, rtpCapabilities: vp8, operationId: unsupported }), refused("unsupported_codec"));
  assert.deepEqual(await call("operation.get", { operationId: unsupported }), { state: "failed", method: "consumer.create", error: { code: "unsupported_codec", message: "The receiver has none of the codecs this producer sends, and nothing transcodes." } });
  assert.equal(fake.open().filter((id) => id.startsWith("consumer")).length, 0);
  const consumer = await call("consumer.create", { ...consume, rtpCapabilities: { codecs: [...vp8.codecs, ...h264.codecs] }, operationId: randomUUID() });
  assert.equal(consumer.paused, true, "a consumer starts paused");
  await assert.rejects(call("consumer.create", { ...consume, rtpCapabilities: h264, operationId: randomUUID() }), refused("conflict"));
  // It forwards only once the receiver connected its transport and asked.
  await assert.rejects(call("consumer.resume", { ...bob, consumerHandle: consumer.consumerHandle }), refused("out_of_order"));
  await call("transport.connect", { ...bob, transportHandle: recv.transportHandle, dtlsParameters: dtls });
  assert.deepEqual(await call("consumer.resume", { ...bob, consumerHandle: consumer.consumerHandle }), { paused: false });
  assert.deepEqual(await call("consumer.resume", { ...bob, consumerHandle: consumer.consumerHandle }), { paused: false });
  for (const bad of [{}, { callId: "call-1" }, { ...ada, direction: "both", operationId: "x" }, { ...ada, direction: "send" }]) {
    await assert.rejects(media.handle("transport.create", bad), refused("invalid_request"));
  }
});

test("what the service does on its own is reported in order, read again without harm, and a full worker takes no more (RTC-018, RTC-036)", async (context) => {
  const { fake, call, room, endpoint } = service(context, { consumersPerWorker: 1 });
  await room("call-1");
  const ada = await endpoint("call-1", "ada"), bob = await endpoint("call-1", "bob"), cho = await endpoint("call-1", "cho");
  const mic = await call("producer.create", { ...ada.at, transportHandle: ada.send, kind: "audio", source: "microphone", rtpParameters: audio, operationId: randomUUID() });
  await call("consumer.create", { ...bob.at, transportHandle: bob.recv, producerHandle: mic.producerHandle, rtpCapabilities: audio, operationId: randomUUID() });
  const full = randomUUID();
  await assert.rejects(call("consumer.create", { ...cho.at, transportHandle: cho.recv, producerHandle: mic.producerHandle, rtpCapabilities: audio, operationId: full }), refused("capacity"));
  await assert.rejects(room("call-2"), refused("capacity"));
  assert.deepEqual(await call("operation.get", { operationId: full }), { state: "unknown" }, "a refusal that may pass is not kept: the same operation may be tried again");

  const waiting = call("events.read", { after: 0, waitMs: 5000 });
  fake.hangUp(ada.send);
  const { bootId, events } = await waiting;
  assert.deepEqual(events.map(({ type, sequence }) => [type, sequence]), [["object.closed", 1]]);
  assert.deepEqual({ ...events[0], at: 0 }, { sequence: 1, at: 0, type: "object.closed", workspace: "acme", callId: "call-1", epoch: 1, endpointId: "ada", kind: "transport", handle: ada.send, reason: "dtls_closed" });
  await assert.rejects(call("producer.pause", { ...ada.at, producerHandle: mic.producerHandle }), refused("not_found"), "the producer went with its transport");
  // The room has space again once the consumer went with the producer.
  await call("transport.create", { ...ada.at, direction: "send", operationId: randomUUID() });
  fake.crash();
  assert.deepEqual((await call("events.read", { bootId, after: 1 })).events.map((event) => event.type), ["room.lost"]);
  assert.equal((await call("events.read", { bootId, after: 0 })).events.length, 2, "what was read can be read again");
  assert.equal((await call("events.read", { bootId: "an-earlier-start", after: 7 })).events.length, 2, "another start's position starts over");
  assert.deepEqual((await call("events.read", { bootId, after: 2 })).events, []);
  await assert.rejects(call("endpoint.close", bob.at), refused("not_found"));
  assert.equal((await call("node.describe", {})).rooms, 0);
});

test("a lost receiving worker invalidates that room and its replacement uses only surviving workers", async t => {
  const engine = fakeEngine(2).engine, dead = new Set<number>(), home: number[] = [], receivers: number[] = [];
  let lost!: (reason: string) => void;
  const media = createMediaService({ nodeId: "node-a", singleRouterReceivers: 1, engine: { ...engine,
    available: index => !dead.has(index),
    async createRoom(worker, onLost) {
      assert.ok(!dead.has(worker));
      home.push(worker);
      const room = await engine.createRoom(worker, onLost);
      return { ...room, multipleWorkers: true,
        createTransport(onClose, target = worker) {
          assert.ok(!dead.has(target));
          receivers.push(target);
          lost = onLost;
          return room.createTransport(onClose, target);
        } };
    } } });
  t.after(() => media.close());
  const place = (epoch: number) => media.handle("room.create", { workspace: "acme", callId: "town", epoch, operationId: randomUUID() });
  const listen = (epoch: number, endpointId: string) => media.handle("transport.create", { callId: "town", epoch, endpointId, direction: "recv", operationId: randomUUID() });
  await place(1);
  await listen(1, "a"); await listen(1, "b");
  assert.deepEqual(receivers, [0, 1]);
  dead.add(1); lost("worker_died");
  assert.equal((await media.handle("node.describe", {})).rooms, 0);
  await place(2);
  await listen(2, "a"); await listen(2, "b");
  assert.deepEqual(receivers, [0, 1, 0, 0]);
  dead.delete(1); dead.add(0); lost("worker_died");
  await place(3);
  assert.deepEqual(home, [0, 0, 1]);
});

test("two simultaneous subscriptions compete for the last worker slot without exceeding it", async t => {
  const { call, room, endpoint } = service(t, { consumersPerWorker: 1 });
  await room("full");
  const sender = await endpoint("full", "host");
  const listeners = await Promise.all(["a", "b"].map(id => endpoint("full", id)));
  const { producerHandle } = await call("producer.create", { ...sender.at, transportHandle: sender.send, kind: "audio", source: "microphone", rtpParameters: audio, operationId: randomUUID() });
  const subscribe = (i: number) => call("consumer.create", { ...listeners[i].at, transportHandle: listeners[i].recv, producerHandle, rtpCapabilities: audio, operationId: randomUUID() });
  const results = await Promise.allSettled([subscribe(0), subscribe(1)]);
  const winners = results.flatMap((result, i) => result.status === "fulfilled" ? [i] : []);
  assert.equal(winners.length, 1);
  const loser = 1 - winners[0], failure = results[loser];
  assert.ok(failure.status === "rejected" && refused("capacity")(failure.reason));
  assert.equal((await call("node.describe", {})).consumers, 1);
  await call("endpoint.close", listeners[winners[0]].at);
  await subscribe(loser);
  assert.equal((await call("node.describe", {})).consumers, 1);
});

test("only the holder of the secret is answered, once per request, and the answer is signed (RTC-021, RTC-023)", async (context) => {
  const secret = randomBytes(32).toString("hex");
  let clock = Date.now();
  const media = createMediaService({ engine: fakeEngine().engine, nodeId: "node-a" });
  assert.throws(() => serveMedia({ service: media, secret: "short" }), /at least 32 bytes/);
  const app = serveMedia({ service: media, secret, now: () => clock });
  const port = await app.listen(0, "127.0.0.1");
  context.after(() => app.close());
  const sha = (text: string) => createHash("sha256").update(text).digest("hex");
  async function post(method: string, input: unknown, change: { secret?: string; timestamp?: string; nonce?: string; signature?: string; sent?: string; headers?: boolean } = {}) {
    const text = JSON.stringify(input), timestamp = change.timestamp ?? String(clock), nonce = change.nonce ?? randomBytes(16).toString("base64url");
    const signature = change.signature ?? signMediaRpc(change.secret ?? secret, { direction: "request", method, timestamp, nonce, bodySha256: sha(text) });
    const response = await fetch(`http://127.0.0.1:${port}/rpc/${method}`, {
      method: "POST", body: change.sent ?? text,
      headers: change.headers === false ? {} : { [MEDIA_RPC.headers.timestamp]: timestamp, [MEDIA_RPC.headers.nonce]: nonce, [MEDIA_RPC.headers.signature]: signature },
    });
    const body = await response.text();
    const answered = response.headers.get(MEDIA_RPC.headers.signature);
    const genuine = answered === signMediaRpc(secret, { direction: "response", method, timestamp: response.headers.get(MEDIA_RPC.headers.timestamp) ?? "", nonce, bodySha256: sha(body) });
    return { status: response.status, body: JSON.parse(body), genuine, nonce, timestamp, signature };
  }
  assert.deepEqual(await (await fetch(`http://127.0.0.1:${port}/${mediaServiceRoutes.ready}`)).json(), { ready: true });
  const room = { callId: "call-1", epoch: 1, workspace: "acme", operationId: randomUUID() };
  const refusal = { error: { code: "unauthenticated", message: "This service answers the workspace it belongs to." } };
  for (const change of [{ headers: false }, { secret: randomBytes(32).toString("hex") }, { signature: "A".repeat(43) }, { timestamp: String(clock - 61_000) }, { timestamp: String(clock + 61_000) },
    { sent: JSON.stringify({ ...room, callId: "call-2" }) }, { nonce: "short" }]) {
    const answer = await post("room.create", room, change);
    assert.deepEqual([answer.status, answer.body, answer.genuine], [401, refusal, false], JSON.stringify(change));
  }
  assert.equal(media.inspect().length, 0, "a request that was refused made nothing");
  const made = await post("room.create", room);
  assert.deepEqual([made.status, made.genuine, made.body.epoch], [200, true, 1]);
  // The same signed request, captured and sent again, is refused: its nonce was used.
  assert.equal((await post("room.create", room, made)).status, 401);
  // A request's signature is not an answer's, and a method is part of what is signed.
  assert.equal((await post("room.close", room, { signature: signMediaRpc(secret, { direction: "request", method: "room.create", timestamp: String(clock), nonce: "n".repeat(22), bodySha256: sha(JSON.stringify(room)) }), nonce: "n".repeat(22) })).status, 401);
  const unknown = await post("room.explode", room);
  assert.deepEqual([unknown.status, unknown.genuine, unknown.body.error.code], [400, true, "invalid_request"]);
  const stale = await post("producer.pause", { callId: "call-1", epoch: 0, endpointId: "ada", producerHandle: "p" });
  assert.deepEqual([stale.status, stale.genuine, stale.body.error.code], [409, true, "stale_epoch"]);
  const gone = await post("endpoint.close", { callId: "call-9", epoch: 1, endpointId: "ada" });
  assert.deepEqual([gone.status, gone.body.error], [404, { code: "not_found", message: "There is no such room.", subject: "room" }]);
  assert.equal((await post("node.describe", "not an object")).status, 400);
  const big = await fetch(`http://127.0.0.1:${port}/rpc/room.create`, { method: "POST", body: "x".repeat(MEDIA_RPC.bodyBytes + 1),
    headers: { [MEDIA_RPC.headers.timestamp]: String(clock), [MEDIA_RPC.headers.nonce]: "b".repeat(22), [MEDIA_RPC.headers.signature]: "A".repeat(43) } }).then((response) => response.status, () => "cut");
  assert.equal(big, "cut", "a body past the limit is not read to its end");
  clock += 10 * 60_000;
  assert.equal((await post("node.describe", {})).status, 200, "the clock moved on, and so do the nonces kept");
});

test("an endpoint whose lease is not renewed loses its media within the lease, and the others keep theirs (RAT-11, RTC-025)", async (context) => {
  let clock = 1_000_000;
  const fake = fakeEngine();
  const media = createMediaService({ engine: fake.engine, nodeId: "node-a", now: () => clock, leaseCheckMs: 0 });
  context.after(() => media.close());
  const call = <M extends MediaRpcMethod>(method: M, request: MediaRpc[M]["request"]) => media.handle(method, request);
  assert.equal((await call("node.describe", {})).leases, true, "the service says it enforces leases");
  await call("room.create", { callId: "call-1", epoch: 1, workspace: "acme", operationId: randomUUID(), leaseSeconds: 5 });
  await assert.rejects(call("room.create", { callId: "call-2", epoch: 1, workspace: "acme", operationId: randomUUID(), leaseSeconds: 0 }), refused("invalid_request"));
  const open = async (endpointId: string) => {
    const at = { callId: "call-1", epoch: 1, endpointId };
    const send = await call("transport.create", { ...at, direction: "send", operationId: randomUUID() });
    await call("transport.connect", { ...at, transportHandle: send.transportHandle, dtlsParameters: dtls });
    const recv = await call("transport.create", { ...at, direction: "recv", operationId: randomUUID() });
    const mic = await call("producer.create", { ...at, transportHandle: send.transportHandle, kind: "audio", source: "microphone", rtpParameters: audio, operationId: randomUUID() });
    return { at, send: send.transportHandle, recv: recv.transportHandle, mic: mic.producerHandle };
  };
  const ada = await open("ada"), bob = await open("bob");
  await call("consumer.create", { ...bob.at, transportHandle: bob.recv, producerHandle: ada.mic, rtpCapabilities: audio, operationId: randomUUID() });
  const lease = (endpoints: string[], callId = "call-1", epoch = 1) => call("lease.renew", { seconds: 5, rooms: [{ callId, epoch, endpoints }] });

  // The workspace renews Ada and leaves Bob out, as it does once Bob is no longer admitted and the notice never reached the service.
  clock += 3000;
  assert.deepEqual(await lease(["ada"]), { renewed: 1, missing: [] });
  assert.equal(media.expire(), 0, "nobody's lease ran out yet");
  clock += 2500;
  assert.equal(media.expire(), 1, "Bob's lease ran out, five seconds after his first object");
  const left = media.inspect()[0];
  assert.deepEqual(left.objects.map((entry) => entry.endpointId), ["ada", "ada", "ada"], "Bob publishes and receives nothing any more");
  assert.deepEqual(Object.keys(left.leases), ["ada"]);
  const { events } = await call("events.read", { after: 0 });
  assert.deepEqual(events.map((event) => event.type === "object.closed" && [event.endpointId, event.kind, event.handle, event.reason]).sort(),
    [["bob", "transport", bob.recv, "lease_expired"], ["bob", "transport", bob.send, "lease_expired"]].sort());
  await assert.rejects(call("producer.pause", { ...bob.at, producerHandle: "anything" }), refused("not_found"));

  // The workspace is gone: nobody is renewed, and the media stops within the lease all the same.
  clock += 5000;
  assert.equal(media.expire(), 1);
  assert.equal(media.inspect()[0].objects.length, 0);
  assert.equal(fake.open().filter((id) => !id.startsWith("router")).length, 0, "the engine holds nothing of them");

  // A room the service does not hold at that epoch is named back, so that the workspace places the call again.
  assert.deepEqual(await lease(["ada"], "call-9"), { renewed: 0, missing: [{ callId: "call-9", epoch: 1 }] });
  assert.deepEqual(await lease(["ada"], "call-1", 2), { renewed: 0, missing: [{ callId: "call-1", epoch: 2 }] });
  await assert.rejects(call("lease.renew", { seconds: 0, rooms: [] }), refused("invalid_request"));
  // A room made without a lease is the workspace's to close, as before.
  await call("room.create", { callId: "call-3", epoch: 1, workspace: "acme", operationId: randomUUID() });
  await call("transport.create", { callId: "call-3", epoch: 1, endpointId: "cho", direction: "send", operationId: randomUUID() });
  clock += 60_000;
  assert.equal(media.expire(), 0);
  assert.equal(media.inspect().find((room) => room.callId === "call-3")!.objects.length, 1);
});

test("an agent's endpoint is leased for three seconds at most, in every room and whatever a renewal asks (AGH-104, AGH-302)", async (context) => {
  let clock = 1_000_000;
  const fake = fakeEngine();
  const media = createMediaService({ engine: fake.engine, nodeId: "node-a", now: () => clock, leaseCheckMs: 0 });
  context.after(() => media.close());
  const call = <Method extends MediaRpcMethod>(method: Method, request: MediaRpc[Method]["request"]) => media.handle(method, request);
  // One room made with the longest lease a deployment may set, one made with none.
  await call("room.create", { callId: "call-1", epoch: 1, workspace: "acme", operationId: randomUUID(), leaseSeconds: 300 });
  await call("room.create", { callId: "call-2", epoch: 1, workspace: "acme", operationId: randomUUID() });
  await call("transport.create", { callId: "call-1", epoch: 1, endpointId: "ada", direction: "send", operationId: randomUUID() });
  const leases = (callId: string) => media.inspect().find((room) => room.callId === callId)!.leases;
  const renew = (seconds: number, rooms: MediaRpc["lease.renew"]["request"]["rooms"]) => call("lease.renew", { seconds, rooms });
  assert.deepEqual(await renew(300, [{ callId: "call-1", epoch: 1, endpoints: ["ada"], agents: ["mochi"] }, { callId: "call-2", epoch: 1, endpoints: ["bob"], agents: ["mochi"] }]),
    { renewed: 3, missing: [] }, "the agent is renewed in both rooms; a person in a room without a lease is not leased");
  assert.equal(leases("call-1").mochi, clock + 3000, "three seconds, though the renewal asked for 300");
  assert.equal(leases("call-1").ada, clock + 300_000);
  assert.deepEqual(leases("call-2"), { mochi: clock + 3000 }, "leased where the room has no lease at all");
  // Named as an ordinary endpoint by a later renewal, as the call's own renewal might: it is still an agent's.
  await renew(300, [{ callId: "call-1", epoch: 1, endpoints: ["ada", "mochi"] }]);
  assert.equal(leases("call-1").mochi, clock + 3000, "no renewal makes an agent's lease longer");
  await renew(1, [{ callId: "call-1", epoch: 1, endpoints: [], agents: ["mochi"] }]);
  assert.equal(leases("call-1").mochi, clock + 1000, "a shorter one is taken as asked");
  // Nobody renews it any more: it is gone once three seconds passed, in both rooms, and the person stays.
  await renew(300, [{ callId: "call-1", epoch: 1, endpoints: ["ada"], agents: ["mochi"] }]);
  clock += 2999;
  assert.equal(media.expire(), 0);
  clock += 1;
  assert.equal(media.expire(), 2, "the agent's lease ran out in both rooms");
  assert.deepEqual(Object.keys(leases("call-1")), ["ada"]);
  assert.deepEqual(leases("call-2"), {});
  // Closing the endpoint forgets it: the stop needs no lease to run out.
  await renew(3, [{ callId: "call-1", epoch: 1, endpoints: [], agents: ["mochi"] }]);
  assert.deepEqual(await call("endpoint.close", { callId: "call-1", epoch: 1, endpointId: "mochi" }), { closed: 0 });
  assert.equal(leases("call-1").mochi, undefined);
  assert.deepEqual(media.inspect().find((room) => room.callId === "call-1")!.agents, []);
  await assert.rejects(call("lease.renew", { seconds: 3, rooms: [{ callId: "call-1", epoch: 1, endpoints: [], agents: "mochi" as unknown as string[] }] }), refused("invalid_request"));
  // An agent's first object takes the agent's bound, never the room's lease of 300 seconds (a trap for its entry, MA3).
  await renew(3, [{ callId: "call-1", epoch: 1, endpoints: [], agents: ["pixel"] }]);
  clock += 3000;
  assert.equal(media.expire(), 1, "pixel's lease ran out before it had any object");
  await call("transport.create", { callId: "call-1", epoch: 1, endpointId: "pixel", direction: "send", operationId: randomUUID() });
  assert.equal(leases("call-1").pixel, clock + 3000);
  await call("transport.create", { callId: "call-1", epoch: 1, endpointId: "cho", direction: "send", operationId: randomUUID() });
  assert.equal(leases("call-1").cho, clock + 300_000, "a person's first object takes the room's lease");
});

test("an exit sends one producer to an allowed recorder address only, is paused until resumed, leased, and closes with its producer (RAT-19, RTC-038)", async (context) => {
  const fake = fakeEngine();
  let clock = 1_000_000;
  const media = createMediaService({ engine: fake.engine, nodeId: "node-a", now: () => clock, leaseCheckMs: 0, exitAddresses: ["127.0.0.1", "10.1.0.0/16"] });
  context.after(() => media.close());
  const call = <M extends MediaRpcMethod>(method: M, request: MediaRpc[M]["request"]) => media.handle(method, request);
  await call("room.create", { callId: "call-1", epoch: 1, workspace: "acme", operationId: randomUUID(), leaseSeconds: 5 });
  const at = { callId: "call-1", epoch: 1, endpointId: "ada" };
  const send = await call("transport.create", { ...at, direction: "send", operationId: randomUUID() });
  await call("transport.connect", { ...at, transportHandle: send.transportHandle, dtlsParameters: dtls });
  const producer = await call("producer.create", { ...at, transportHandle: send.transportHandle, kind: "audio", source: "microphone", rtpParameters: audio, operationId: randomUUID() });
  const recorder = { callId: "call-1", epoch: 1, endpointId: "recording:r1" };
  const exit = (target: { ip: string; port: number; rtcpPort?: number }, more: object = {}) =>
    call("exit.create", { ...recorder, operationId: randomUUID(), producerHandle: producer.producerHandle, target, ...more });

  assert.deepEqual((await call("node.describe", {})).exits, { addresses: ["127.0.0.1", "10.1.0.0/16"] });
  // An arbitrary target is refused before anything is made: public, internal but not listed, or not an address at all.
  for (const ip of ["203.0.113.7", "10.2.0.1", "169.254.169.254", "localhost"]) await assert.rejects(exit({ ip, port: 40000 }), refused("forbidden"), ip);
  // An allowed address on another host still needs SRTP.
  await assert.rejects(exit({ ip: "10.1.2.3", port: 40000 }), refused("forbidden"));
  const key = randomBytes(30).toString("base64");
  const remote = await exit({ ip: "10.1.2.3", port: 40000, rtcpPort: 40001 }, { srtp: { cryptoSuite: "AES_CM_128_HMAC_SHA1_80", keyBase64: key } });
  assert.equal(remote.paused, true);
  assert.equal(remote.sendSrtp?.cryptoSuite, "AES_CM_128_HMAC_SHA1_80");
  assert.notEqual(remote.sendSrtp!.keyBase64, key, "the recorder gets the sender key generated by the media engine");
  await call("exit.close", { ...recorder, exitHandle: remote.exitHandle });

  const operationId = randomUUID();
  const made = await call("exit.create", { ...recorder, operationId, producerHandle: producer.producerHandle, target: { ip: "127.0.0.1", port: 40002, rtcpPort: 40003 } });
  assert.deepEqual(await call("exit.create", { ...recorder, operationId, producerHandle: producer.producerHandle, target: { ip: "127.0.0.1", port: 40002, rtcpPort: 40003 } }), made, "the same operation makes one exit");
  assert.equal(made.kind, "audio");
  assert.equal(fake.exits().get(made.exitHandle)?.resumed, false, "nothing is sent until the recorder is ready");
  await assert.rejects(call("exit.resume", { ...at, exitHandle: made.exitHandle }), refused("not_found"), "an exit is its recorder session's");
  await call("exit.resume", { ...recorder, exitHandle: made.exitHandle });
  assert.equal(fake.exits().get(made.exitHandle)?.resumed, true);

  // Leased as a device: the device is renewed, the recorder is not, and its exit ends.
  clock += 3000;
  await call("lease.renew", { seconds: 5, rooms: [{ callId: "call-1", epoch: 1, endpoints: ["ada", "recording:r1"] }] });
  clock += 4000;
  await call("lease.renew", { seconds: 5, rooms: [{ callId: "call-1", epoch: 1, endpoints: ["ada"] }] });
  clock += 2000;
  media.expire();
  assert.equal(fake.exits().size, 0, "the recorder's lease ran out");
  const events = (await call("events.read", { after: 0 })).events;
  assert.ok(events.some((event) => event.type === "object.closed" && event.kind === "exit" && event.reason === "lease_expired"));

  // An exit closes with its producer.
  const again = await exit({ ip: "127.0.0.1", port: 40004 });
  await call("producer.close", { ...at, producerHandle: producer.producerHandle });
  assert.equal(fake.exits().has(again.exitHandle), false);
  await assert.rejects(call("exit.resume", { ...recorder, exitHandle: again.exitHandle }), refused("not_found"));
});

test("an entry accepts an agent's audio from allowed addresses only, exposes a consumable & recordable producer, and closes on agent lease expiry (MA3, AGH-120, HAT-33)", async (context) => {
  const fake = fakeEngine();
  let clock = 1_000_000;
  const media = createMediaService({ engine: fake.engine, nodeId: "node-a", now: () => clock, leaseCheckMs: 0, exitAddresses: ["127.0.0.1"], entryAddresses: ["127.0.0.1", "10.2.0.0/16"] });
  context.after(() => media.close());
  const call = <M extends MediaRpcMethod>(method: M, request: MediaRpc[M]["request"]) => media.handle(method, request);
  await call("room.create", { callId: "call-1", epoch: 1, workspace: "acme", operationId: randomUUID(), leaseSeconds: 30 });
  assert.deepEqual((await call("node.describe", {})).entries, { addresses: ["127.0.0.1", "10.2.0.0/16"] });

  const agent = { callId: "call-1", epoch: 1, endpointId: "agent-ep" };
  const entry = (source: { ip: string; port: number }, more: object = {}) =>
    call("entry.create", { ...agent, operationId: randomUUID(), source, kind: "audio", trackSource: "microphone", rtpParameters: audio, ...more });

  // Disallowed address or off-host without SRTP is refused.
  await assert.rejects(entry({ ip: "203.0.113.7", port: 50000 }), refused("forbidden"));
  await assert.rejects(entry({ ip: "10.2.1.5", port: 50000 }), refused("forbidden"));

  const made = await entry({ ip: "127.0.0.1", port: 50000 });
  assert.equal(made.kind, "audio");
  assert.equal(made.target.ip, "127.0.0.1");
  assert.ok(made.target.port > 0);
  assert.equal(fake.entries().size, 1);

  // A human participant consumes the agent's entry producer, and a recorder exit can record it too (HAT-33).
  const bob = { callId: "call-1", epoch: 1, endpointId: "bob" };
  const recv = await call("transport.create", { ...bob, direction: "recv", operationId: randomUUID() });
  await call("transport.connect", { ...bob, transportHandle: recv.transportHandle, dtlsParameters: dtls });
  const consumer = await call("consumer.create", { ...bob, transportHandle: recv.transportHandle, producerHandle: made.producerHandle, rtpCapabilities: audio, operationId: randomUUID() });
  assert.equal(consumer.kind, "audio");
  const recExit = await call("exit.create", { callId: "call-1", epoch: 1, endpointId: "rec:1", operationId: randomUUID(), producerHandle: made.producerHandle, target: { ip: "127.0.0.1", port: 40010 } });
  assert.equal(recExit.kind, "audio");

  // Agent lease expires after 3 seconds even in a 30-second room, closing entry, producer, consumer, and exit.
  await call("lease.renew", { seconds: 30, rooms: [{ callId: "call-1", epoch: 1, endpoints: ["bob", "rec:1"], agents: ["agent-ep"] }] });
  clock += 3500;
  media.expire();
  assert.equal(fake.entries().size, 0, "entry closed on agent lease expiry");
  assert.equal(fake.exits().size, 0, "exit closed with entry's producer");
  const events = (await call("events.read", { after: 0 })).events;
  assert.ok(events.some((event) => event.type === "object.closed" && event.kind === "entry" && event.reason === "lease_expired"));
});
