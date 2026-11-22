import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, test } from "node:test";
import type { Principal } from "@open-workspace/core/api";
import { SIGNALING_LIMITS, SIGNALING_PROTOCOL, SIGNALING_ROUTE, type JoinAnswer } from "@open-workspace/core/call";
import { as, setUp } from "./harness.ts";
import { createSignaling } from "./signaling.ts";

/*
 * The signaling gateway over a real WebSocket, against the stand-in media service of harness.ts (R3): a session bound
 * by its grant, ownership of every transport and track, the media epoch, repeated and out-of-order requests, limits,
 * and what a host's acts do to media already flowing. Who is calling comes from the test's `?user=`, standing in for
 * the session cookie.
 */

const origin = { type: "test.room", id: "room-1" };

async function gateway() {
  const setup = setUp();
  const signaling = createSignaling({
    service: setup.service, grantKey: setup.grantKey, isOn: async () => true, leaseSeconds: async () => 5, log: (error) => setup.errors.push(error),
    async identify(request) {
      const user = new URL(request.url ?? "", "http://x").searchParams.get("user");
      if (!user) return undefined;
      return { user: { id: user, name: user }, kind: "person", scopes: ["read", "write"], workspace: { id: "default", name: "Default", role: user === "guest" ? "guest" : "member" } } satisfies Principal;
    },
  });
  const server = createServer();
  server.on("upgrade", (request, socket, head) => { if (!signaling.upgrade(request, socket, head)) socket.destroy(); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  after(() => { signaling.close(); server.closeAllConnections(); server.close(); });
  return { ...setup, signaling, port };
}

interface Client {
  ws: WebSocket;
  notices: { notice: string; payload: Record<string, unknown>; mediaEpoch: number }[];
  closed: Promise<{ code: number; reason: string }>;
  ask(method: string, payload?: Record<string, unknown>, extra?: Record<string, unknown>): Promise<{ ok: boolean; result?: any; error?: { code: string; message: string } }>;
  raw(text: string): Promise<{ ok: boolean; error?: { code: string } } | undefined>;
}

let counter = 0;
async function connect(port: number, user: string, joined: JoinAnswer, epoch = 0): Promise<Client> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}${SIGNALING_ROUTE}?user=${user}`, SIGNALING_PROTOCOL);
  const waiting = new Map<string, (reply: any) => void>();
  const notices: Client["notices"] = [];
  const closed = new Promise<{ code: number; reason: string }>((resolve) => ws.addEventListener("close", (event) => resolve({ code: event.code, reason: event.reason })));
  ws.addEventListener("message", (event) => {
    const message = JSON.parse(String(event.data));
    if (message.requestId) waiting.get(message.requestId)?.(message);
    else notices.push(message);
  });
  await new Promise((resolve, reject) => { ws.addEventListener("open", resolve); ws.addEventListener("error", reject); });
  const client: Client = {
    ws, notices, closed,
    ask(method, payload = {}, extra = {}) {
      const requestId = `r${++counter}`;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`No answer to ${method} ${JSON.stringify(extra)}`)), 5_000);
        waiting.set(requestId, (reply) => { clearTimeout(timer); resolve(reply); });
        ws.send(JSON.stringify({ version: 1, requestId, callId: joined.call.id, endpointId: joined.endpoint, mediaEpoch: epoch, method, payload, ...extra }));
      });
    },
    raw(text) {
      const requestId = /"requestId":"([^"]+)"/.exec(text)?.[1];
      return new Promise((resolve) => {
        if (requestId) waiting.set(requestId, resolve);
        ws.send(text);
        if (!requestId) setTimeout(() => resolve(undefined), 100);
      });
    },
  };
  return client;
}

async function opened(port: number, user: string, joined: JoinAnswer) {
  const client = await connect(port, user, joined);
  const reply = await client.ask("session.open", { grant: joined.grant });
  assert.equal(reply.ok, true, JSON.stringify(reply.error));
  return { client, epoch: reply.result.media.mediaEpoch as number, snapshot: reply.result.snapshot };
}

const withEpoch = (client: Client, epoch: number) => ({
  ask: (method: string, payload: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => client.ask(method, payload, { mediaEpoch: epoch, ...extra }),
});

test("RAT-10: a grant opens one session, for its own subject, call and device; another's transport, track or call is refused", async () => {
  const { service, port, media } = await gateway();
  const call = await service.start(as("ada"), { origin, mode: "meeting" });
  const other = await service.start(as("ada"), { origin: { type: "test.room", id: "room-2" }, mode: "meeting" });
  const ada = await service.join(as("ada"), call.id);
  const grace = await service.join(as("grace"), call.id);
  const elsewhere = await service.join(as("grace"), other.id);

  // Grace's grant presented by Alan's session, or for another endpoint: refused, and the session ends.
  const forged = await connect(port, "alan", grace);
  assert.equal((await forged.ask("session.open", { grant: grace.grant })).error?.code, "forbidden");
  await forged.closed;
  const mismatched = await connect(port, "grace", { ...grace, endpoint: ada.endpoint });
  assert.equal((await mismatched.ask("session.open", { grant: grace.grant })).error?.code, "forbidden");

  const { client: adaClient, epoch } = await opened(port, "ada", ada);
  assert.equal(epoch, 1, "the media was placed at its first epoch");
  // A grant is used once.
  const again = await connect(port, "ada", ada);
  assert.equal((await again.ask("session.open", { grant: ada.grant })).error?.code, "unauthenticated");

  const { client: graceClient } = await opened(port, "grace", grace);
  const a = withEpoch(adaClient, epoch), g = withEpoch(graceClient, epoch);
  const send = await a.ask("transport.create", { direction: "send" }, { operationId: "o1" });
  assert.equal(send.ok, true);
  const produced = await a.ask("producer.create", { transportId: send.result.id, kind: "audio", source: "microphone", rtpParameters: {} }, { operationId: "o2" });
  assert.equal(produced.ok, true);
  const recv = await g.ask("transport.create", { direction: "recv" }, { operationId: "o1" });

  // Another device's transport and track, named by their ids, are not Grace's.
  assert.equal((await g.ask("transport.connect", { transportId: send.result.id, dtlsParameters: {} })).error?.code, "forbidden");
  assert.equal((await g.ask("producer.pause", { track: produced.result.track })).error?.code, "forbidden");
  assert.equal((await g.ask("producer.create", { transportId: send.result.id, kind: "audio", source: "microphone", rtpParameters: {} }, { operationId: "o3" })).error?.code, "forbidden");
  // A request naming another call or endpoint than the session's is refused, whatever it carries.
  assert.equal((await g.ask("session.sync", {}, { callId: other.id, endpointId: elsewhere.endpoint })).error?.code, "forbidden");
  assert.equal((await g.ask("session.sync", {}, { endpointId: ada.endpoint })).error?.code, "forbidden");
  // A track of another call is not found here, even by its id.
  const elsewhereSession = await opened(port, "grace", elsewhere);
  const e = withEpoch(elsewhereSession.client, elsewhereSession.epoch);
  const elsewhereRecv = await e.ask("transport.create", { direction: "recv" }, { operationId: "x1" });
  assert.equal((await e.ask("consumer.create", { transportId: elsewhereRecv.result.id, track: produced.result.track, rtpCapabilities: {} }, { operationId: "x2" })).error?.code, "not_found");
  // Grace subscribes to Ada's track in their own call, and to nothing of her own.
  const consumed = await g.ask("consumer.create", { transportId: recv.result.id, track: produced.result.track, rtpCapabilities: {} }, { operationId: "o4" });
  assert.equal(consumed.ok, true, JSON.stringify(consumed.error));
  assert.equal(consumed.result.track, produced.result.track);
  assert.ok(!JSON.stringify(consumed.result).includes(produced.result.id) || consumed.result.track !== produced.result.id, "the media handle is not the business id");
  assert.equal(media.calls.filter((entry) => entry.method === "consumer.create").length, 1, "the one from another call never reached it");
});

test("RAT-13: signaling that is repeated, out of order, of another version, oversized or too fast is answered by its schema and limits, and makes nothing twice", async () => {
  const { service, port, media } = await gateway();
  const call = await service.start(as("ada"), { origin, mode: "meeting" });
  const ada = await service.join(as("ada"), call.id);
  const client = await connect(port, "ada", ada);
  // Before session.open nothing else is served.
  assert.equal((await client.ask("transport.create", { direction: "send" }, { operationId: "o1" })).error?.code, "unauthenticated");
  const open = await client.ask("session.open", { grant: ada.grant });
  const a = withEpoch(client, open.result.media.mediaEpoch);
  assert.equal((await client.ask("session.open", { grant: ada.grant })).error?.code, "conflict");
  const first = await a.ask("transport.create", { direction: "send" }, { operationId: "same" });
  const repeated = await a.ask("transport.create", { direction: "send" }, { operationId: "same" });
  assert.equal(repeated.result.id, first.result.id, "the same operation answers the same transport");
  assert.equal(media.calls.filter((entry) => entry.method === "transport.create").length, 1, "and the media service made one");
  assert.equal((await a.ask("transport.create", { direction: "send" })).error?.code, "invalid_input", "a creating method carries its operation");
  assert.equal((await client.ask("session.sync", {}, { version: 2 })).error?.code, "unsupported");
  assert.equal((await client.ask("worker.dump", {})).error?.code, "unsupported");
  assert.equal((await client.ask("session.sync", {}, { userId: "grace" })).error?.code, "invalid_input");
  assert.equal((await client.ask("transport.create", { direction: "send" }, { mediaEpoch: 7, operationId: "o9" })).error?.code, "stale_epoch");
  // A snapshot is there for whoever missed something.
  const sync = await a.ask("session.sync");
  assert.equal(sync.result.call.id, call.id);
  assert.deepEqual(sync.result.participants.map((entry: { user: { id: string } }) => entry.user.id), ["ada"]);
  // Too many at once: refused, beyond the burst.
  const flood = await Promise.all(Array.from({ length: SIGNALING_LIMITS.burst + 10 }, () => a.ask("session.sync")));
  assert.ok(flood.some((reply) => reply.error?.code === "too_many"));
  // A message past the size limit is not read at all: the connection is closed as too big (RFC 6455, 1009).
  const big = JSON.stringify({ version: 1, requestId: "big", callId: call.id, endpointId: ada.endpoint, mediaEpoch: 1, method: "session.sync", payload: { pad: "x".repeat(SIGNALING_LIMITS.bytes) } });
  void client.raw(big);
  assert.equal((await client.closed).code, 1009);
});

test("RAT-07: a host stops a microphone and the track closes; a forged resume is refused, and publishing again is the participant's own act within the rules", async () => {
  const { service, port, repository } = await gateway();
  const call = await service.start(as("ada"), { origin, mode: "meeting" });
  const ada = await service.join(as("ada"), call.id);
  const grace = await service.join(as("grace"), call.id);
  const { client: adaClient } = await opened(port, "ada", ada);
  const { client: graceClient, epoch } = await opened(port, "grace", grace);
  const g = withEpoch(graceClient, epoch);
  const send = await g.ask("transport.create", { direction: "send" }, { operationId: "o1" });
  const mic = await g.ask("producer.create", { transportId: send.result.id, kind: "audio", source: "microphone", rtpParameters: {} }, { operationId: "o2" });
  assert.equal(mic.ok, true);
  // A microphone track that says it is video, or a screen that says it is a camera's, is refused.
  assert.equal((await g.ask("producer.create", { transportId: send.result.id, kind: "video", source: "microphone", rtpParameters: {} }, { operationId: "o3" })).error?.code, "invalid_input");

  await service.restrict(as("ada"), call.id, grace.participant, ["audio"]);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal((await repository.tracks("default", call.id)).find((track) => track.id === mic.result.track)?.state, "closed");
  assert.ok(graceClient.notices.some((notice) => notice.notice === "stopped"), "Grace is told");
  assert.ok(adaClient.notices.some((notice) => notice.notice === "producer.closed"));
  assert.equal((await g.ask("producer.resume", { track: mic.result.track })).error?.code, "not_found", "the stopped track cannot be resumed");

  // The host lets only hosts use microphones: Grace's own new microphone is refused; Ada's is not.
  await service.update(as("ada"), call.id, { publish: { audio: "hosts" } });
  assert.equal((await g.ask("producer.create", { transportId: send.result.id, kind: "audio", source: "microphone", rtpParameters: {} }, { operationId: "o4" })).error?.code, "forbidden");
  await service.update(as("ada"), call.id, { publish: { audio: "everyone" } });
  const again = await g.ask("producer.create", { transportId: send.result.id, kind: "audio", source: "microphone", rtpParameters: {} }, { operationId: "o5" });
  assert.equal(again.ok, true, "within the rules, turning it on again is her own act");
  assert.deepEqual((await service.participant(as("grace"), call.id))?.stopped, { audio: false, video: false, screen: false });

  // Removing her closes her session and her media.
  await service.remove(as("ada"), call.id, grace.participant);
  const closed = await graceClient.closed;
  assert.equal(closed.reason, "removed");
  assert.ok((await repository.tracks("default", call.id)).filter((track) => track.participant === grace.participant).every((track) => track.state === "closed"));

  // Ending for everyone closes the host's own session too.
  await service.end(as("ada"), call.id);
  await adaClient.closed;
});

test("RAT-09: a lost answer is looked up by its operation, an old epoch acts on nothing new, and a media service that forgot the room gets it placed again", async () => {
  const { service, port, media } = await gateway();
  const call = await service.start(as("ada"), { origin, mode: "meeting" });
  const ada = await service.join(as("ada"), call.id);
  const { client, epoch } = await opened(port, "ada", ada);
  const a = withEpoch(client, epoch);
  // The media service makes the transport and its answer is lost: the gateway's lookup by operation is the stand-in's
  // `operation.get`, which answers what was made; nothing is made twice.
  media.loseNext = "transport.create";
  const made = await a.ask("transport.create", { direction: "send" }, { operationId: "lost" });
  assert.equal(made.ok, false, "the gateway says it did not hear back");
  const retried = await a.ask("transport.create", { direction: "send" }, { operationId: "lost" });
  assert.equal(retried.ok, true);
  assert.equal([...media.objects.values()].filter((entry) => entry.kind === "transport").length, 1, "the retry found the one that was made");

  // The media service restarts: the room is gone, the media is placed under a new epoch, and the old epoch's commands act on nothing.
  media.restart();
  await service.internals.rebuild("default", call.id, "lost");
  const rebuilt = (await service.get(as("ada"), call.id))!;
  assert.equal(rebuilt.mediaEpoch, epoch + 1);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.ok(client.notices.some((notice) => notice.notice === "media.rebuild" && notice.payload.mediaEpoch === epoch + 1));
  assert.equal((await a.ask("transport.create", { direction: "send" }, { operationId: "old" })).error?.code, "stale_epoch");
  const fresh = withEpoch(client, epoch + 1);
  assert.equal((await fresh.ask("transport.create", { direction: "send" }, { operationId: "new" })).ok, true);
});
