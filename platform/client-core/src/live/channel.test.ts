import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { EventEnvelope } from "@open-workspace/core/event";
import { connectLive } from "./channel.ts";

const fileChanged = (id: string, workspace = "one"): EventEnvelope => ({
  specversion: "1.0", id, workspace, type: "files.file.changed", typeversion: 1, module: "files", actorid: "writer",
  actorkind: "person", subject: "file", requestid: id, correlationid: id, source: `/workspaces/${workspace}/modules/files`,
  time: "2026-11-22T00:00:00Z", datacontenttype: "application/json", data: {},
});

function browser(context: TestContext) {
  const sockets: TestSocket[] = [];
  class TestSocket {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSING = 2;
    static readonly CLOSED = 3;
    readonly sent: unknown[] = [];
    readyState = TestSocket.OPEN;
    closing = false;
    onopen?: () => void;
    onerror?: () => void;
    onmessage?: (frame: { data: string }) => void;
    onclose?: (event?: { code: number }) => void;
    constructor() { sockets.push(this); }
    send(frame: string) { this.sent.push(JSON.parse(frame)); }
    frame(message: unknown) { this.onmessage?.({ data: JSON.stringify(message) }); }
    close() { this.closing = true; this.readyState = TestSocket.CLOSING; }
  }
  context.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  context.mock.method(Math, "random", () => 0);
  for (const [name, value] of Object.entries({
    WebSocket: TestSocket,
    window: Object.assign(new EventTarget(), { setTimeout, clearTimeout }),
    document: Object.assign(new EventTarget(), { visibilityState: "visible" }),
  })) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true });
    context.after(() => {
      if (previous) Object.defineProperty(globalThis, name, previous);
      else Reflect.deleteProperty(globalThis, name);
    });
  }
  return sockets;
}

const options = { url: "wss://workspace.example/workspace-api/live", workspace: "one", backoff: { first: 100, longest: 400 } };
const types = ["files.file.*"];

test("RT1: a silent open socket resumes from the last event and ignores stale callbacks", t => {
  const sockets = browser(t);
  const channel = connectLive(options);
  const seen: string[] = [];
  channel.listen(types, event => seen.push(event.id));
  const stale = sockets[0];
  stale.onopen!();
  stale.frame({ type: "event", event: fileChanged("a") });
  t.mock.timers.tick(5000);
  assert.deepEqual(stale.sent.at(-1), { type: "ping", sequence: 1 });
  stale.frame({ type: "pong", sequence: 0 });
  t.mock.timers.tick(4000);
  assert.ok(stale.closing);
  t.mock.timers.tick(50);
  const replacement = sockets[1];
  replacement.onopen!();
  assert.deepEqual(replacement.sent[0], { type: "subscribe", types, after: "a" });
  stale.frame({ type: "event", event: fileChanged("late") });
  stale.onclose!();
  replacement.frame({ type: "event", event: fileChanged("b") });
  t.mock.timers.tick(5000);
  replacement.frame({ type: "pong", sequence: 1 });
  t.mock.timers.tick(4000);
  assert.equal(replacement.closing, false);
  assert.deepEqual(seen, ["a", "b"]);
  replacement.onerror!();
  t.mock.timers.tick(50);
  assert.equal(sockets.length, 3);
  channel.close();
});

test("RT1: focus follows reconnect, ignores late cleanup and clears when the view closes", t => {
  const sockets = browser(t);
  const channel = connectLive(options);
  const views: unknown[] = [];
  channel.listen(types, (_, view) => views.push(view));
  const old = channel.focus({ type: "files.file.changed", subject: "old", after: 1 });
  const view = { type: "files.file.changed", subject: "file", after: 2 };
  const release = channel.focus(view);
  old();
  sockets[0].onopen!();
  assert.deepEqual(sockets[0].sent.at(-1), { type: "focus", view });
  sockets[0].frame({ type: "event", event: fileChanged("a"), view: "first" });
  sockets[0].onclose!({ code: 1006 });
  t.mock.timers.tick(100);
  sockets[1].onopen!();
  assert.deepEqual(sockets[1].sent.at(-1), { type: "focus", view });
  release();
  assert.deepEqual(sockets[1].sent.at(-1), { type: "focus", view: null });
  sockets[1].frame({ type: "event", event: fileChanged("b"), view: "late" });
  assert.deepEqual(views, ["first", undefined]);
  channel.close();
});

test("backoff keeps growing when the socket upgrades and then immediately loses the server", (context) => {
  const sockets = browser(context);
  const channel = connectLive(options);
  channel.listen(types, () => {});
  for (const delay of [50, 100, 200, 200]) {
    const previous = sockets.length;
    const last = sockets.at(-1)!;
    last.onopen?.();
    last.onclose?.();
    const stop = channel.listen(types, () => {});
    stop();
    context.mock.timers.tick(delay - 1);
    assert.equal(sockets.length, previous);
    context.mock.timers.tick(1);
    assert.equal(sockets.length, previous + 1);
  }
  const healthy = sockets.at(-1)!;
  healthy.onopen?.();
  healthy.frame({ type: "event", event: fileChanged("received") });
  healthy.onclose?.();
  context.mock.timers.tick(49);
  assert.equal(sockets.length, 5);
  context.mock.timers.tick(1);
  assert.equal(sockets.length, 6);
  channel.close();
});

test("an overloaded server gets the longest reconnect backoff even after a successful delivery", (context) => {
  const sockets = browser(context);
  const channel = connectLive(options);
  channel.listen(types, () => {});
  const [first] = sockets;
  first.onopen?.();
  first.frame({ type: "event", event: fileChanged("received") });
  first.onclose?.({ code: 1013 });
  context.mock.timers.tick(199);
  assert.equal(sockets.length, 1);
  context.mock.timers.tick(1);
  assert.equal(sockets.length, 2);
  channel.close();
});

test("a new listener never inherits late frames or a cursor from the retiring socket", (context) => {
  const sockets = browser(context);
  const channel = connectLive(options);
  const events: string[] = [];
  const stop = channel.listen(types, ({ id }) => events.push(id));
  const [first] = sockets;
  first.onopen?.();
  first.frame({ type: "event", event: fileChanged("first") });
  stop();
  assert.equal(first.closing, true);

  channel.listen(types, ({ id }) => events.push(id));
  first.frame({ type: "event", event: fileChanged("late") });
  assert.equal(sockets.length, 1);
  first.onclose?.();
  const [, second] = sockets;
  second.onopen?.();
  assert.deepEqual(second.sent, [{ type: "subscribe", types }]);
  second.frame({ type: "event", event: fileChanged("other", "two") });
  second.frame(null);
  second.frame({ type: "event" });
  second.frame({ type: "event", event: fileChanged("first") });
  second.frame({ type: "event", event: fileChanged("first") });
  assert.deepEqual(events, ["first", "first"]);

  second.onclose?.();
  context.mock.timers.tick(50);
  const [, , resumed] = sockets;
  resumed.onopen?.();
  assert.deepEqual(resumed.sent, [{ type: "subscribe", types, after: "first" }]);
  channel.close();
});

test("a reset waits for the current workspace and can continue on the same subscription", async (context) => {
  const sockets = browser(context);
  const confirmed: ((current: boolean) => void)[] = [];
  const channel = connectLive({ ...options, onReset: () => new Promise<boolean>((resolve) => { confirmed.push(resolve); }) });
  const readAgain: string[] = [];
  const delivered: string[] = [];
  channel.listen(types, ({ id }) => delivered.push(id), (reason) => readAgain.push(reason));
  const [socket] = sockets;
  socket.onopen?.();
  assert.deepEqual(readAgain, []);
  confirmed[0](true);
  await Promise.resolve();
  assert.deepEqual(readAgain, ["connected"]);
  socket.frame({ type: "event", event: fileChanged("event") });
  socket.frame({ type: "reset", reason: "Expired" });
  assert.deepEqual(readAgain, ["connected"]);
  confirmed[1](false);
  await Promise.resolve();
  assert.deepEqual(readAgain, ["connected"]);
  assert.equal(socket.closing, false);
  socket.frame({ type: "reset", reason: "Refresh" });
  confirmed[2](true);
  await Promise.resolve();
  assert.deepEqual(readAgain, ["connected", "Refresh"]);
  socket.frame({ type: "event", event: fileChanged("event") });
  assert.deepEqual(delivered, ["event", "event"]);
  channel.close();
});

test("a burst of gaps triggers one trailing refresh and a disconnect cannot skip it", context => {
  const sockets = browser(context);
  const channel = connectLive(options);
  const resets: string[] = [];
  channel.listen(types, () => {}, reason => resets.push(reason));
  const [first] = sockets;
  first.onopen?.();
  const gap = { type: "reset", reason: "Reload" };
  first.frame(gap);
  first.frame(gap);
  context.mock.timers.tick(199);
  first.frame(gap);
  assert.deepEqual(resets, ["connected", "Reload"]);
  context.mock.timers.tick(1);
  assert.deepEqual(resets, ["connected", "Reload", "Reload"]);
  first.frame(gap);
  first.frame({ type: "event", event: fileChanged("past-gap") });
  first.onclose?.();
  context.mock.timers.tick(50);
  const second = sockets[1];
  second.onopen?.();
  assert.deepEqual(second.sent, [{ type: "subscribe", types }]);
  context.mock.timers.tick(400);
  assert.deepEqual(resets, ["connected", "Reload", "Reload", "connected"]);
  channel.close();
});

test("an over-limit listener leaves existing subscriptions intact", (context) => {
  const sockets = browser(context);
  const channel = connectLive(options);
  const held = Array.from({ length: 63 }, (_, index) => `files.file.changed${index}`);
  channel.listen(types, () => {});
  const stop = channel.listen(held, () => {});
  const [socket] = sockets;
  socket.onopen?.();
  assert.throws(() => channel.listen(["files.file.next"], () => {}), /subscription limit/);
  assert.deepEqual(socket.sent, [{ type: "subscribe", types: [...types, ...held] }]);
  stop();
  channel.listen(["files.file.next"], () => {});
  assert.deepEqual(socket.sent.slice(1), [
    { type: "unsubscribe", types: held }, { type: "subscribe", types: ["files.file.next"] },
  ]);
  channel.close();
});

test("skips sending frames when the WebSocket is already closing or closed", (context) => {
  const sockets = browser(context);
  const channel = connectLive(options);
  const stopFirst = channel.listen(["files.file.changed"], () => {});
  const stopSecond = channel.listen(["files.file.created"], () => {});
  const stopThird = channel.listen(["files.file.deleted"], () => {});
  const [socket] = sockets;
  socket.onopen?.();
  assert.equal(socket.sent.length, 1);

  // Browser navigation/unload transitions readyState before onclose fires; unsubscribing must not call send().
  socket.readyState = 2; // CLOSING
  stopThird();
  assert.equal(socket.sent.length, 1);

  socket.readyState = 3; // CLOSED
  stopSecond();
  assert.equal(socket.sent.length, 1);

  stopFirst();
  channel.close();
});
