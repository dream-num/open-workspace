import assert from "node:assert/strict";
import { test } from "node:test";
import { SIGNALING_PROTOCOL, SIGNALING_ROUTE, signalingProtocols, type SignalingEvent } from "@open-workspace/core/call-signaling";
import { openSignaling, SignalingRefused, type SignalingSocket } from "./signaling.ts";

/** A socket a test drives: what was sent on it, and the server's side of it. */
function socket() {
  const sent: Record<string, unknown>[] = [];
  const opened: { route?: string; protocols?: string[] } = {};
  const fake: SignalingSocket & { closedWith?: number } = {
    protocol: SIGNALING_PROTOCOL, send: (text) => void sent.push(JSON.parse(text)), close(code) { fake.closedWith = code; },
    onopen: null, onmessage: null, onclose: null, onerror: null,
  };
  return {
    fake, sent, opened,
    make: (route: string, protocols: string[]) => { Object.assign(opened, { route, protocols }); return fake; },
    say: (message: unknown) => fake.onmessage?.({ data: typeof message === "string" ? message : JSON.stringify(message) }),
  };
}
const refusedWith = (code: string, reason?: string) => (error: unknown) => error instanceof SignalingRefused && error.code === code && error.reason === reason;
let next = 0;
const id = () => `id-${++next}`;

test("a request is answered by its id, carries the session's call, endpoint and epoch, and a refusal keeps the server's reason (RTC-029)", async () => {
  const wire = socket();
  const changes: SignalingEvent[] = [];
  const closed: unknown[] = [];
  const signaling = openSignaling({ callId: "call", endpointId: "desk", mediaEpoch: 3, socket: wire.make, id, onChanges: (event) => changes.push(event), onClosed: (error) => closed.push(error) });
  assert.deepEqual(wire.opened, { route: SIGNALING_ROUTE, protocols: signalingProtocols.map(entry => entry.protocol) });
  const first = signaling.request("transport.create", { direction: "send" }), second = signaling.request("session.sync", {}, "my-operation");
  assert.equal(wire.sent.length, 0, "nothing is sent before the connection is open");
  wire.fake.onopen?.({});
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(wire.sent.map(({ version, callId, endpointId, mediaEpoch, method }) => [version, callId, endpointId, mediaEpoch, method]), [[1, "call", "desk", 3, "transport.create"], [1, "call", "desk", 3, "session.sync"]]);
  assert.equal(wire.sent[1].operationId, "my-operation");
  assert.notEqual(wire.sent[0].requestId, wire.sent[1].requestId);
  // Answers come in any order, and one for nobody is passed over.
  wire.say({ version: 1, requestId: "nobody", result: {} });
  wire.say("not JSON");
  wire.say({ version: 1, requestId: wire.sent[1].requestId, error: { code: "conflict", reason: "stale_epoch", message: "Placed again.", retryable: true } });
  wire.say({ version: 1, requestId: wire.sent[0].requestId, result: { transport: { id: "t1" } } });
  assert.deepEqual(await first, { transport: { id: "t1" } });
  await assert.rejects(second, (error) => refusedWith("conflict", "stale_epoch")(error) && (error as SignalingRefused).retryable === true);

  // The server says what changed, and a message of a later version of the protocol is passed over.
  wire.say({ version: 1, event: "changes", callId: "call", mediaEpoch: 4, mediaVersion: 9, changes: [{ type: "media.epoch", mediaEpoch: 4, reason: "placed_again" }] });
  wire.say({ version: 1, event: "weather", sky: "blue" });
  assert.deepEqual(changes.map((event) => event.mediaVersion), [9]);
  signaling.mediaEpoch = 4;
  void signaling.request("session.sync", {}).catch(() => undefined);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(wire.sent[2].mediaEpoch, 4, "requests go on under the epoch the client was told");

  // The server ends the session with a reason: what waits is refused with it, and the page is told once.
  const waiting = signaling.request("producer.pause", { producer: "p" });
  await new Promise((resolve) => setImmediate(resolve));
  wire.say({ version: 1, event: "closed", error: { code: "forbidden", reason: "stale_session", message: "A newer session took over." } });
  wire.fake.onclose?.({ code: 1008, reason: "" });
  await assert.rejects(waiting, refusedWith("forbidden", "stale_session"));
  await assert.rejects(signaling.request("session.sync", {}), refusedWith("forbidden", "stale_session"));
  assert.deepEqual(closed, [{ code: "forbidden", reason: "stale_session", message: "A newer session took over." }]);
});

test("an answer that does not come and a connection that is lost fail a request as unavailable, to be asked again (RTC-034)", async () => {
  const wire = socket();
  const closed: unknown[] = [];
  const signaling = openSignaling({ callId: "call", endpointId: "desk", mediaEpoch: 1, socket: wire.make, id, timeoutMs: 20, onChanges() {}, onClosed: (error) => closed.push(error) });
  wire.fake.onopen?.({});
  await assert.rejects(signaling.request("producer.create", { transport: "t", source: "microphone", rtpParameters: {} }), (error) => refusedWith("unavailable")(error) && /in time/.test((error as Error).message));
  const waiting = signaling.request("session.sync", {});
  await new Promise((resolve) => setImmediate(resolve));
  wire.fake.onclose?.({ code: 1006, reason: "" });
  await assert.rejects(waiting, (error) => refusedWith("unavailable")(error) && (error as SignalingRefused).retryable === true);
  assert.deepEqual(closed, [undefined], "lost, not ended: the page may come back");
  signaling.close();
  assert.equal(closed.length, 1);

  // A connection that never opens fails the first request, and says it was lost.
  const never = socket();
  const failed = openSignaling({ callId: "call", endpointId: "desk", mediaEpoch: 1, socket: never.make, id, onChanges() {}, onClosed() {} });
  never.fake.onerror?.({});
  await assert.rejects(failed.request("session.sync", {}), refusedWith("unavailable"));
});
