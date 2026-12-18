import assert from "node:assert/strict";
import { test } from "node:test";
import type { Principal } from "@open-workspace/core/api";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { LIVE_PING_SECONDS, readLiveClientMessage, typeMatches, type LiveServerMessage } from "@open-workspace/core/live";
import type { WorkspaceRole } from "@open-workspace/core/organization";
import type { ResourceRef } from "@open-workspace/core/resource";
import type { Authorization } from "../authorization.ts";
import { memoryTasks } from "../tasks/memory.ts";
import { createTasks } from "../tasks/queue.ts";
import { createEvents, type Events } from "./bus.ts";
import { createLiveHub, type LiveHub } from "./live.ts";
import { memoryOutbox } from "./repository.ts";

/*
 * The live channel's connections (live.ts): who is sent which event, what a connection that reconnects is sent, and
 * when one is closed. Events go through the real bus and an outbox in memory; the authorization service is a list of
 * who may read what.
 */

const settle = () => new Promise((resolve) => setTimeout(resolve, 30));
const person = (id: string, role: WorkspaceRole = "member", workspace = "acme"): Principal =>
  ({ user: { id, name: id }, kind: "person", scopes: ["read", "write"], workspace: { id: workspace, name: workspace, role } });
const as = (id: string, workspace = "acme"): ExecutionContext =>
  ({ workspace, role: "member", actor: { id, name: id, kind: "person" }, scopes: ["read", "write"], channel: "http", requestId: `r-${id}` });

/** A connection's other end: what it was sent, and how it was closed. */
function peer() {
  const messages: LiveServerMessage[] = [];
  const state = { closed: undefined as { code: number; reason: string } | undefined, buffered: 0 };
  return {
    messages, state,
    events: () => messages.filter((message) => message.type === "event").map((message) => (message as { event: { data: { name: string } } }).event.data.name),
    send: (text: string) => { messages.push(JSON.parse(text)); },
    buffered: () => state.buffered,
    close: (code: number, reason: string) => { state.closed = { code, reason }; },
  };
}

function workspace({ beforeCheck, readChecks, readBatch, projection, ...options }: {
  credentialPages?: number;
  gatewayPacing?: boolean;
  remoteReads?: Parameters<typeof createLiveHub>[0]["remoteReads"];
  projection?: ReturnType<typeof memoryOutbox>["project"];
  now?(): number;
  maxReplay?: number;
  beforeCheck?(resource: ResourceRef, context: ExecutionContext): Promise<void>;
  readChecks?: Authorization["readChecks"];
  readBatch?: Authorization["readBatch"];
  modulesOff?(workspace: string): Promise<ReadonlySet<string>>;
} = {}) {
  const outbox = memoryOutbox();
  if (projection) outbox.project = projection;
  const events: Events = createEvents({ outbox, tasks: createTasks({ repository: memoryTasks() }) });
  const note = { type: "object" as const, properties: { name: { type: "string" } } };
  events.declare("notes", [
    { type: "notes.note.added", version: 1, description: "A note was added.", resource: "notes.note", data: note },
    { type: "notes.note.changed", version: 1, description: "A note was changed.", resource: "notes.note", data: note },
    { type: "notes.inbox.changed", version: 1, description: "A private update.", resource: "notes.inbox", liveRecipient: "subject", data: note },
    { type: "notes.board.cleared", version: 1, description: "The board was cleared.", data: note },
  ]);
  // Who may read which note: `<person>:<note>`.
  const readable = new Set<string>();
  let questions = 0;
  const authorization = {
    readChecks, readBatch,
    async check(context: ExecutionContext, resource: ResourceRef) {
      questions++;
      await beforeCheck?.(resource, context);
      if (!readable.has(`${context.actor.id}:${resource.id}`)) throw new WorkspaceError("not_found", "There is no such note, or it has not been shared with you.");
      return { role: "viewer", owner: false, capabilities: {} };
    },
  } as unknown as Authorization;
  const off = new Set<string>();
  let listening = 0;
  const source = { liveView: events.liveView, prepareLive: events.prepareLive, listen: (listener: Parameters<Events["listen"]>[0]) => { listening++; const stop = events.listen(listener); return () => { listening--; stop(); }; } };
  const hub: LiveHub = createLiveHub({
    source, history: events, definitions: () => events.definitions(), authorization: () => authorization,
    modulesOff: async () => off, router: process.env.WORKSPACE_TEST_LIVE_ROUTER, record: true, maxBuffered: 1000, ...options,
  });
  const publish = (who: string, type: string, name: string, subject?: string) => events.publish(as(who), type, { name }, subject ? { subject } : {});
  /** A connection, opened as someone, that `again` answers for from here on. */
  function connect(principal: Principal | undefined, credentials = principal?.user.id ?? "nobody") {
    const end = peer();
    const now = { principal };
    const connection = hub.open(principal, end, { channel: "page", credentials, again: async () => now.principal });
    const say = (message: object) => connection!.receive(JSON.stringify(message));
    return { end, connection, say, now };
  }
  return { hub, events, publish, readable, off, connect, questions: () => questions, listening: () => listening };
}

test("RT1: a projected audience sees new devices and revocations only after commit", async t => {
  let release!: () => void;
  const committing = new Promise<void>(resolve => { release = resolve; });
  const { hub, events, readable, connect } = workspace({
    projection: async (_, rows) => {
      await committing;
      return new Set(rows.filter(row => row.event.subject !== "rolled-back").map(row => row.event.id));
    },
  });
  t.after(() => hub.close());
  const type = "notes.note.added";
  const a = connect(person("ada"));
  a.say({ type: "subscribe", types: [type] });
  readable.add("ada:n1");
  const project = events.publishOrdered!.project!({}, ["n1", "rolled-back"].map(subject => ({
    type, context: as("writer"), subject, liveCandidates: ["ada", "bob"], data: { name: subject },
  })));
  await settle();
  assert.deepEqual(a.end.events(), []);
  readable.delete("ada:n1");
  readable.add("bob:n1");
  readable.add("bob:rolled-back");
  const b = connect(person("bob"));
  b.say({ type: "subscribe", types: [type] });
  release();
  await project;
  await settle();
  assert.deepEqual(a.end.events(), []);
  assert.deepEqual(b.end.events(), ["n1"]);
});

test("the messages a client sends are read by their schema", () => {
  assert.deepEqual(readLiveClientMessage(JSON.stringify({ type: "subscribe", types: ["files.file.*", "files.file.*", "*"], after: "e1" })),
    { message: { type: "subscribe", types: ["files.file.*", "*"], after: "e1" } });
  for (const wrong of ["[]", "{", JSON.stringify({ type: "subscribe", types: [] }), JSON.stringify({ type: "subscribe", types: ["files"] }),
    JSON.stringify({ type: "unsubscribe", types: ["*"], after: "e1" }), JSON.stringify({ type: "subscribe", types: ["*"], more: 1 }), JSON.stringify({ type: "publish", types: ["*"] })]) {
    assert.ok("problem" in readLiveClientMessage(wrong), wrong);
  }
  assert.ok(typeMatches(["files.file.*"], "files.file.changed"));
  assert.ok(!typeMatches(["files.file.*"], "files.folder.changed"));
  assert.ok(!typeMatches(["files.*"], "filesystem.file.changed"));
});

test("RT1: an application probe bypasses a blocked read without acknowledging an event", async t => {
  let start!: () => void;
  let release!: () => void;
  const started = new Promise<void>(resolve => { start = resolve; });
  const decision = new Promise<void>(resolve => { release = resolve; });
  const { hub, connect, publish } = workspace({ beforeCheck: () => {
    start();
    return decision;
  } });
  t.after(() => { release(); hub.close(); });
  const reader = connect(person("ada"));
  reader.say({ type: "subscribe", types: ["notes.*"] });
  await publish("ada", "notes.note.added", "secret", "n1");
  await started;
  reader.say({ type: "ping", sequence: 17 });
  assert.deepEqual(reader.end.messages.at(-1), { type: "pong", sequence: 17 });
  for (const sequence of [-1, 0.5, "17", Number.MAX_SAFE_INTEGER + 1]) {
    reader.say({ type: "ping", sequence });
    assert.equal(reader.end.messages.at(-1)?.type, "error");
  }
  reader.say({ type: "ping", sequence: 18, after: "ignored" });
  assert.equal(reader.end.messages.at(-1)?.type, "error");
  release();
  await settle();
  assert.deepEqual(reader.end.events(), []);
});

test("RT1: a focus is bounded, private to one device and cannot grant access or survive a revoke", async t => {
  const { hub, events, readable, connect, publish } = workspace();
  t.after(() => hub.close());
  const type = "notes.note.added";
  const view = { type, subject: "n1", after: 4 };
  for (const invalid of [{ ...view, after: -1 }, { ...view, after: 1.5 }, { ...view, type: "*" },
    { ...view, subject: "" }, { ...view, subject: "x".repeat(257) }, { ...view, other: 1 }]) {
    assert.ok("problem" in readLiveClientMessage(JSON.stringify({ type: "focus", view: invalid })));
  }
  const a = connect(person("ada")), b = connect(person("ada")), outsider = connect(person("outsider"));
  for (const client of [a, b, outsider]) client.say({ type: "subscribe", types: [type] });
  for (const client of [a, outsider]) client.say({ type: "focus", view });
  const requests: string[] = [];
  readable.add("ada:n1");
  let revoke = false;
  events.registerLiveView!(type, async (context, event, after) => {
    requests.push(context.actor.id);
    if (revoke) readable.delete("ada:n1");
    return { after, subject: event.subject, body: "private" };
  });
  const source = await publish("writer", type, "first", "n1");
  await settle();
  assert.deepEqual(a.end.messages, [{ type: "event", event: source, view: { after: 4, subject: "n1", body: "private" } }]);
  assert.deepEqual(b.end.messages, [{ type: "event", event: source }]);
  assert.deepEqual(requests, ["ada"]);
  assert.deepEqual(outsider.end.events(), []);
  assert.deepEqual((await events.get(source.id))?.data, { name: "first" });
  const following = await publish("writer", type, "following", "n1");
  await settle();
  assert.deepEqual(a.end.messages.at(-1), { type: "event", event: following });
  assert.deepEqual(requests, ["ada"]);
  a.say({ type: "focus", view: { ...view, after: 5 } });
  revoke = true;
  await publish("writer", type, "second", "n1");
  await settle();
  assert.deepEqual(a.end.events(), ["first", "following"]);
  assert.deepEqual(requests, ["ada", "ada"]);
  readable.add("ada:n1");
  a.say({ type: "focus", view: null });
  await publish("writer", type, "third", "n1");
  await settle();
  assert.deepEqual(a.end.events(), ["first", "following", "third"]);
  assert.equal(requests.length, 2);
});

test("RT1: an audience larger than a node still excludes unrelated local subscribers", async () => {
  const { events, readable, connect, questions } = workspace();
  const ada = connect(person("ada"));
  const bob = connect(person("bob"));
  for (const peer of [ada, bob]) peer.say({ type: "subscribe", types: ["notes.*"] });
  readable.add("bob:n1");
  await events.publish(as("ada"), "notes.note.added", { name: "Remote" }, {
    subject: "n1", liveCandidates: ["elsewhere", "remote", "ada", "ada"],
  });
  await settle();
  assert.equal(questions(), 1);
  assert.deepEqual(ada.end.events(), []);
  assert.deepEqual(bob.end.events(), []);
});

test("a small live audience skips unrelated sockets, deduplicates devices and never grants access", async () => {
  const { events, readable, connect, questions } = workspace();
  const ada = connect(person("ada"));
  const second = connect(person("ada"), "second");
  const grace = connect(person("grace"));
  const bob = connect(person("bob"));
  const other = connect(person("ada", "member", "other"), "elsewhere");
  const tabs = [ada, second, grace, bob, other];
  for (const tab of tabs) tab.say({ type: "subscribe", types: ["notes.*"] });
  readable.add("ada:n1");
  readable.add("bob:n1");
  const candidates = ["ada", "ada", "grace"];
  const posted = await events.publish(as("ada"), "notes.note.added", { name: "Only Ada" }, { subject: "n1", liveCandidates: candidates });
  candidates.push("bob");
  await settle();
  assert.equal(questions(), 2);
  assert.deepEqual(tabs.map(tab => tab.end.events()), [["Only Ada"], ["Only Ada"], [], [], []]);
  assert.ok(!JSON.stringify(ada.end.messages).includes("liveCandidates"));
  assert.ok(!Object.hasOwn((await events.get(posted.id))!, "liveCandidates"));
  readable.delete("ada:n1");
  await events.publish(as("ada"), "notes.note.changed", { name: "Revoked" }, { subject: "n1", liveCandidates: ["ada"] });
  await settle();
  assert.equal(questions(), 3);
  assert.deepEqual(ada.end.events(), ["Only Ada"]);
});

test("a private inbox targets the subject's devices and still checks current access", async () => {
  const { hub, connect, publish, readable, questions } = workspace();
  const first = connect(person("ada"));
  const second = connect(person("ada"), "another");
  const sender = connect(person("grace"));
  const other = connect(person("ada", "member", "elsewhere"), "other");
  for (const tab of [first, second, sender, other]) tab.say({ type: "subscribe", types: ["notes.*"] });
  readable.add("ada:ada");
  await publish("grace", "notes.inbox.changed", "New", "ada");
  await settle();
  assert.equal(questions(), 1);
  assert.deepEqual(first.end.events(), ["New"]);
  assert.deepEqual(second.end.events(), ["New"]);
  assert.deepEqual(other.end.events(), []);
  assert.deepEqual(sender.end.events(), []);
  second.connection!.end();
  first.now.principal = person("bea");
  await hub.recheck();
  await publish("grace", "notes.inbox.changed", "Old", "ada");
  await settle();
  assert.equal(questions(), 1);
  await publish("grace", "notes.inbox.changed", "Denied", "bea");
  await settle();
  assert.equal(questions(), 2);
  assert.deepEqual(first.end.events(), ["New"]);
});

test("closing the first tab during a module check does not drop the second tab's event", async () => {
  let start!: () => void;
  let finish!: (disabled: Set<string>) => void;
  const started = new Promise<void>(resolve => { start = resolve; });
  const disabled = new Promise<Set<string>>(resolve => { finish = resolve; });
  const { connect, publish, readable, questions } = workspace({ modulesOff: async () => { start(); return disabled; } });
  readable.add("ada:n1");
  const first = connect(person("ada"));
  const second = connect(person("ada"));
  for (const tab of [first, second]) tab.say({ type: "subscribe", types: ["notes.*"] });
  await publish("ada", "notes.note.added", "Still here", "n1");
  await started;
  first.connection!.end();
  finish(new Set());
  await settle();
  assert.deepEqual(first.end.events(), []);
  assert.deepEqual(second.end.events(), ["Still here"]);
  assert.equal(questions(), 1);
});

test("RT1: a batched reader with a pending decision cannot hold up a peer or retain a revoked grant", async () => {
  let finish!: (allowed: boolean) => void;
  const blocked = new Promise<boolean>(resolve => { finish = resolve; });
  const { publish, connect } = workspace({
    async readBatch(resource, readers) {
      return readers.map(context => resource.id === "n1" && (context.actor.id === "ada" || blocked));
    },
  });
  const ada = connect(person("ada"));
  const grace = connect(person("grace"));
  for (const peer of [ada, grace]) peer.say({ type: "subscribe", types: ["notes.*"] });
  await publish("ada", "notes.note.added", "First", "n1");
  await settle();
  assert.deepEqual(ada.end.events(), ["First"]);
  assert.deepEqual(grace.end.events(), []);
  finish(false);
  await publish("ada", "notes.note.changed", "Second", "n2");
  await settle();
  assert.deepEqual(ada.end.events(), ["First"]);
  assert.deepEqual(grace.end.events(), []);
});

test("one live batch per event delivers only successful decisions and checks again after a failure", async () => {
  const batches: string[][] = [];
  const { publish, connect } = workspace({
    readChecks(resource, readers) {
      batches.push(readers.map(context => context.actor.id));
      return readers.map(async context => {
        if (resource.id === "n1" && context.actor.id === "grace") throw new Error("read failed");
        return resource.id === "n1" || context.actor.id === "grace";
      });
    },
  });
  const ada = connect(person("ada"));
  const grace = connect(person("grace"));
  for (const peer of [ada, grace]) peer.say({ type: "subscribe", types: ["*", "notes.*"] });
  await publish("ada", "notes.note.added", "First", "n1");
  await settle();
  await publish("ada", "notes.note.changed", "Second", "n2");
  await settle();
  assert.deepEqual(batches, [["ada", "grace"], ["ada", "grace"]]);
  assert.deepEqual(ada.end.events(), ["First"]);
  assert.deepEqual(grace.end.events(), ["Second"]);
});

test("an event goes only to connections that subscribed to its type and may read what it is about", async () => {
  const { publish, readable, connect } = workspace();
  readable.add("ada:n1").add("grace:n2");
  const ada = connect(person("ada"));
  const grace = connect(person("grace"));
  const other = connect(person("alan", "member", "globex"));
  ada.say({ type: "subscribe", types: ["notes.note.*"] });
  grace.say({ type: "subscribe", types: ["notes.*"] });
  other.say({ type: "subscribe", types: ["*"] });
  await publish("ada", "notes.note.added", "Ada's note", "n1");
  await publish("ada", "notes.note.added", "Grace's note", "n2");
  await settle();
  assert.deepEqual(ada.end.events(), ["Ada's note"]);
  assert.deepEqual(grace.end.events(), ["Grace's note"], "Grace receives nothing about a note she may not read");
  assert.deepEqual(other.end.events(), [], "another organization's events go to nobody there");

  // Unsubscribed, nothing more arrives.
  ada.say({ type: "unsubscribe", types: ["notes.note.*"] });
  await publish("ada", "notes.note.changed", "Ada's note again", "n1");
  await settle();
  assert.deepEqual(ada.end.events(), ["Ada's note"]);
});

test("access is asked for every event, once for each principal, so access taken away stops what is sent at once", async () => {
  const { publish, readable, connect, questions } = workspace();
  readable.add("grace:n1");
  // Grace has two tabs open: one question answers both.
  const tabs = [connect(person("grace")), connect(person("grace"))];
  for (const tab of tabs) tab.say({ type: "subscribe", types: ["notes.note.*"] });
  await publish("ada", "notes.note.changed", "Shared", "n1");
  await settle();
  assert.equal(questions(), 1);
  assert.deepEqual(tabs.map((tab) => tab.end.events()), [["Shared"], ["Shared"]]);
  readable.delete("grace:n1");
  await publish("ada", "notes.note.changed", "No longer shared", "n1");
  await settle();
  assert.deepEqual(tabs.map((tab) => tab.end.events()), [["Shared"], ["Shared"]]);
});

test("an event about no resource goes to the owners and administrators only, and a module turned off sends nothing", async () => {
  const { publish, off, connect } = workspace();
  const owner = connect(person("ada", "owner"));
  const admin = connect(person("hedy", "admin"));
  const member = connect(person("grace"));
  for (const each of [owner, admin, member]) each.say({ type: "subscribe", types: ["*"] });
  await publish("ada", "notes.board.cleared", "Cleared");
  await settle();
  assert.deepEqual([owner, admin, member].map((each) => each.end.events()), [["Cleared"], ["Cleared"], []]);
  off.add("notes");
  await publish("ada", "notes.board.cleared", "Cleared again");
  await settle();
  assert.deepEqual(owner.end.events(), ["Cleared"]);
});

test("a connection that resubscribes after the last event it saw is sent what it missed, oldest first and once", async () => {
  const { publish, readable, connect } = workspace();
  readable.add("grace:n1").add("grace:n2");
  const first = connect(person("grace"));
  first.say({ type: "subscribe", types: ["notes.note.*"] });
  await publish("ada", "notes.note.added", "one", "n1");
  await settle();
  const last = (first.end.messages.at(-1) as { event: { id: string } }).event.id;
  first.connection!.end();

  // While it was away: what it may read, what it may not, and a type it did not ask for.
  await publish("ada", "notes.note.changed", "two", "n1");
  await publish("ada", "notes.note.added", "hidden", "n3");
  await publish("ada", "notes.board.cleared", "not asked for");
  await publish("ada", "notes.note.added", "three", "n2");
  const again = connect(person("grace"));
  again.say({ type: "subscribe", types: ["notes.note.*"], after: last });
  // Something new while it is being resumed comes after what it missed.
  await publish("ada", "notes.note.changed", "four", "n2");
  await settle();
  assert.deepEqual(again.end.events(), ["two", "three", "four"]);
  // Asking again for the same does not send anything twice.
  again.say({ type: "subscribe", types: ["notes.note.*"], after: last });
  await settle();
  assert.deepEqual(again.end.events(), ["two", "three", "four"]);
});

test("replay asks about each update to a readable resource", async () => {
  const { publish, readable, connect, questions } = workspace();
  readable.add("ada:n1");
  const cursor = await publish("ada", "notes.note.added", "first", "n1");
  await publish("ada", "notes.note.changed", "second", "n1");
  await publish("ada", "notes.note.changed", "third", "n1");
  const ada = connect(person("ada"));
  ada.say({ type: "subscribe", types: ["notes.*"], after: cursor.id });
  await settle();
  assert.deepEqual(ada.end.events(), ["second", "third"]);
  assert.equal(questions(), 2);
});

test("a live event waits for earlier replay before asking for its current read decision", async () => {
  let enter!: () => void;
  let release!: () => void;
  const checking = new Promise<void>((resolve) => { enter = resolve; });
  const answer = new Promise<void>((resolve) => { release = resolve; });
  const checks: string[] = [];
  const { publish, readable, connect } = workspace({ async beforeCheck(resource, context) {
    checks.push(`${context.actor.id}:${resource.id}`);
    if (resource.id === "earlier") { enter(); await answer; }
  } });
  readable.add("ada:earlier").add("ada:later").add("grace:later");
  const cursor = await publish("ada", "notes.note.added", "first", "earlier");
  await publish("ada", "notes.note.changed", "earlier", "earlier");
  const ada = connect(person("ada"));
  ada.say({ type: "subscribe", types: ["notes.*"], after: cursor.id });
  await checking;
  const grace = connect(person("grace"));
  grace.say({ type: "subscribe", types: ["notes.*"] });
  await publish("ada", "notes.note.changed", "later", "later");
  await settle();
  try {
    assert.deepEqual(grace.end.events(), ["later"]);
    assert.deepEqual(checks, ["ada:earlier", "grace:later"]);
  } finally { release(); }
  await settle();
  assert.deepEqual(checks, ["ada:earlier", "grace:later", "ada:later"]);
  assert.deepEqual(ada.end.events(), ["earlier", "later"]);
});

test("one live reader's pending read decision does not delay another reader", async () => {
  let enter!: () => void;
  let release!: () => void;
  const checking = new Promise<void>((resolve) => { enter = resolve; });
  const answer = new Promise<void>((resolve) => { release = resolve; });
  const { publish, readable, connect } = workspace({ async beforeCheck(_resource, context) {
    if (context.actor.id === "ada") { enter(); await answer; }
  } });
  readable.add("ada:n1").add("grace:n1");
  const ada = connect(person("ada"));
  const grace = connect(person("grace"));
  for (const tab of [ada, grace]) tab.say({ type: "subscribe", types: ["notes.*"] });
  await publish("ada", "notes.note.changed", "first", "n1");
  await checking;
  await publish("ada", "notes.note.changed", "second", "n1");
  await settle();
  try { assert.deepEqual(grace.end.events(), ["first", "second"]); } finally { release(); }
  await settle();
  assert.deepEqual(ada.end.events(), ["first", "second"]);
});

test("unsubscribing cancels replay and live deliveries still waiting for a read decision", async () => {
  for (const mode of ["replay", "live"] as const) {
    let enter!: () => void;
    let release!: () => void;
    const checking = new Promise<void>((resolve) => { enter = resolve; });
    const answer = new Promise<void>((resolve) => { release = resolve; });
    const { publish, readable, connect } = workspace({ beforeCheck: () => { enter(); return answer; } });
    readable.add("ada:n1");
    const cursor = await publish("ada", "notes.note.added", "first", "n1");
    if (mode === "replay") await publish("ada", "notes.note.changed", "pending", "n1");
    const ada = connect(person("ada"));
    ada.say({ type: "subscribe", types: ["notes.*"], ...(mode === "replay" ? { after: cursor.id } : {}) });
    if (mode === "live") await publish("ada", "notes.note.changed", "pending", "n1");
    await checking;
    ada.say({ type: "unsubscribe", types: ["notes.*"] });
    release();
    await settle();
    assert.deepEqual(ada.end.events(), [], mode);
    ada.connection!.end();
  }
});

test("RT1: another inbox cannot exhaust the device replay budget or grant read access", async t => {
  const { hub, publish, connect, readable } = workspace({ maxReplay: 2 });
  t.after(() => hub.close());
  readable.add("ada:n1");
  const other = connect(person("bea"));
  other.say({ type: "subscribe", types: ["notes.*"] });
  const cursor = await publish("ada", "notes.note.added", "seen", "n1");
  await publish("ada", "notes.note.changed", "first", "n1");
  for (let i = 0; i < 4; i++) await publish("bea", "notes.inbox.changed", "private", "bea");
  await publish("ada", "notes.note.changed", "revoked", "n2");
  const reader = connect(person("ada"));
  reader.say({ type: "subscribe", types: ["notes.*"], after: cursor.id });
  await settle();
  assert.deepEqual(reader.end.events(), ["first"]);
  assert.equal(reader.end.messages.some(frame => frame.type === "reset"), false);
});

test("what the outbox no longer keeps, or too much to send, is a reset", async () => {
  const { publish, readable, connect } = workspace({ maxReplay: 2 });
  readable.add("grace:n1");
  const unknown = connect(person("grace"));
  unknown.say({ type: "subscribe", types: ["notes.note.*"], after: "an-event-long-gone" });
  await settle();
  assert.equal(unknown.end.messages.at(-1)?.type, "reset");
  assert.equal(unknown.end.state.closed, undefined, "a reset leaves the connection open, for what comes next");

  const first = await publish("ada", "notes.note.added", "one", "n1");
  for (const name of ["two", "three", "four"]) await publish("ada", "notes.note.changed", name, "n1");
  await settle();
  const behind = connect(person("grace"));
  behind.say({ type: "subscribe", types: ["notes.note.*"], after: first.id });
  await settle();
  assert.deepEqual(behind.end.messages.map((message) => message.type), ["reset"]);
});

test("a message that is not one is answered with an error, and the connection stays", async () => {
  const { connect } = workspace();
  const ada = connect(person("ada"));
  ada.connection!.receive("not json");
  ada.say({ type: "subscribe", types: ["Files"] });
  await settle();
  assert.deepEqual(ada.end.messages.map((message) => message.type === "error" && message.code), ["invalid_input", "invalid_input"]);
  assert.equal(ada.end.state.closed, undefined);
});

test("who may not have a connection is told why, and it is closed", () => {
  const { connect, hub } = workspace();
  const cases: [Principal | undefined, string][] = [
    [undefined, "unauthenticated"],
    [{ user: { id: "katherine", name: "Katherine" }, kind: "person", scopes: ["read"] }, "forbidden"],
    [{ ...person("app"), scopes: ["write"] }, "forbidden"],
  ];
  for (const [principal, code] of cases) {
    const { end, connection } = connect(principal);
    assert.equal(connection, undefined);
    assert.deepEqual(end.messages.map((message) => message.type === "error" && message.code), [code]);
    assert.equal(end.state.closed?.code, 1008);
  }
  assert.equal(hub.size(), 0);
});

test("who each connection is gets asked again: someone signed out or removed is closed, a switch of organization is a reset", async () => {
  const { hub, publish, connect } = workspace();
  const ada = connect(person("ada", "owner"));
  const grace = connect(person("grace"));
  const hedy = connect(person("hedy", "admin"));
  for (const each of [ada, grace, hedy]) each.say({ type: "subscribe", types: ["*"] });
  await hub.recheck();
  assert.equal(hub.size(), 3);

  // Grace's session ended; Hedy was removed from the organization; Ada now works in another one.
  grace.now.principal = undefined;
  hedy.now.principal = { ...person("hedy"), workspace: undefined };
  ada.now.principal = person("ada", "owner", "globex");
  await hub.recheck();
  assert.equal(hub.size(), 0);
  assert.deepEqual([grace, hedy].map((each) => [each.end.messages.at(-1), each.end.state.closed?.code]), [
    [{ type: "error", code: "unauthenticated", message: "Sign in to use the workspace." }, 1008],
    [{ type: "error", code: "forbidden", message: hedy.end.state.closed?.reason }, 1008],
  ]);
  assert.equal(ada.end.messages.at(-1)?.type, "reset");
  await publish("ada", "notes.board.cleared", "After");
  await settle();
  assert.deepEqual([ada, grace, hedy].map((each) => each.end.events()), [[], [], []]);
});

test("a role that changes changes what is sent", async () => {
  const { hub, publish, connect } = workspace();
  const hedy = connect(person("hedy", "admin"));
  hedy.say({ type: "subscribe", types: ["notes.board.*"] });
  hedy.now.principal = person("hedy", "member");
  await hub.recheck();
  await publish("ada", "notes.board.cleared", "Cleared");
  await settle();
  assert.deepEqual(hedy.end.events(), []);
});

test("live rechecks bound concurrent identity work and keep going past a slow credential", async () => {
  const { hub } = workspace();
  const total = 400;
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let started = 0, active = 0, peak = 0;
  for (let i = 0; i < total; i++) {
    const principal = person(String(i));
    hub.open(principal, peer(), {
      channel: "page", credentials: String(i),
      async again() {
        started++;
        peak = Math.max(peak, ++active);
        if (!i) await held;
        else await Promise.resolve();
        active--;
        return principal;
      },
    });
  }
  const rechecking = hub.recheck();
  try {
    await settle();
    assert.equal(started, total);
    assert.ok(peak > 1 && peak < total);
    assert.equal(active, 1);
  } finally {
    release();
    await rechecking;
    hub.close();
  }
});

test("RT1: a dedicated Live sweep reserves one of four pages and shares duplicate lookups", async t => {
  const { hub } = workspace({ credentialPages: 12 });
  let resume!: () => void;
  const gate = new Promise<void>(resolve => { resume = resolve; });
  t.after(() => { resume(); hub.close(); });
  let started = 0;
  for (let i = 0; i < 514; i++) {
    const credentials = String(i % 513);
    const principal = person(credentials);
    hub.open(principal, peer(), { channel: "page", credentials, async again() {
      started++;
      await gate;
      return principal;
    } });
  }
  const round = hub.recheck();
  await t.waitFor(() => assert.equal(started, 384));
  resume();
  await round;
  assert.equal(started, 513);
});

function holdChecks() {
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  return { held, release };
}

test("RT1: periodic renewals take the oldest due credentials in bounded waves", async t => {
  let time = 0;
  const { hub } = workspace({ credentialPages: 2, now: () => time });
  t.after(() => hub.close());
  const order: number[] = [];
  for (let i = 130; i >= 0; i--) {
    const principal = person(String(i));
    hub.open(principal, peer(), { channel: "page", checkedAt: i, credentials: String(i), async again() {
      order.push(i);
      return principal;
    } });
  }
  time = 1999;
  await hub.recheck("due");
  assert.deepEqual(order, []);
  time = 2200;
  await hub.recheck("due");
  assert.deepEqual(order, Array.from({ length: 128 }, (_, i) => i));
  await hub.recheck("due");
  assert.deepEqual(order.slice(128), [128, 129, 130]);
  await hub.recheck("due");
  assert.equal(order.length, 131);
  await hub.recheck();
  assert.equal(order.length, 262);
});

test("RT1: a due device revokes a younger sibling and a failing page yields the next tick", async t => {
  let time = 0;
  const { hub, connect } = workspace({ credentialPages: 2, now: () => time });
  t.after(() => hub.close());
  let failures = 0;
  for (let i = 0; i < 128; i++) {
    hub.open(person(String(i)), peer(), { channel: "page", credentials: String(i), async again() {
      failures++;
      throw Error("Provider unavailable");
    } });
  }
  const ada = connect(person("ada"));
  time = 2000;
  const sibling = connect(person("ada"));
  ada.now.principal = undefined;
  await hub.recheck("due");
  assert.equal(failures, 128);
  assert.equal(hub.size(), 130);
  time += 125;
  await hub.recheck("due");
  assert.equal(failures, 128);
  assert.ok(ada.end.state.closed && sibling.end.state.closed);
  assert.equal(hub.size(), 128);
  time += 1000;
  await hub.recheck("due");
  assert.equal(failures, 256);
});

test("RT1: a stalled broadcast leaves room for both a private lookup and revocation", async t => {
  let time = 0;
  const { hub, publish, readable, connect } = workspace({ credentialPages: 3, now: () => time });
  const { held, release } = holdChecks();
  t.after(() => { release(); hub.close(); });
  let checks = 0;
  for (let i = 0; i < 1024; i++) {
    const principal = person(String(i));
    const reader = hub.open(principal, peer(), { channel: "page", credentials: String(i), async again() {
      checks++;
      await held;
      return principal;
    } });
    reader!.receive(JSON.stringify({ type: "subscribe", types: ["notes.note.*"] }));
  }
  const owner = connect(person("ada"));
  owner.say({ type: "subscribe", types: ["notes.inbox.*"] });
  const revoked = connect(person("grace"));
  revoked.now.principal = undefined;
  readable.add("ada:ada");
  time = 5001;
  await publish("ada", "notes.note.changed", "large", "large");
  await t.waitFor(() => assert.ok(checks > 0));
  await publish("grace", "notes.inbox.changed", "private", "ada");
  await t.waitFor(() => assert.deepEqual(owner.end.events(), ["private"]));
  void hub.recheck("due");
  await t.waitFor(() => assert.ok(revoked.end.state.closed));
  assert.equal(checks, 128);
});

test("RT1: a blocked sweep promotes a waiting reader without duplicating its credential", async t => {
  let time = 0;
  const { hub, readable, publish } = workspace({ credentialPages: 2, now: () => time });
  const { held, release } = holdChecks();
  t.after(() => { release(); hub.close(); });
  let checked = 0;
  for (let i = 0; i < 256; i++) {
    const principal = person(String(i));
    hub.open(principal, peer(), { channel: "page", credentials: String(i), async again() {
      checked++;
      await held;
      return principal;
    } });
  }
  const end = peer();
  const principal = person("ada");
  let reads = 0;
  const reader = hub.open(principal, end, { channel: "page", credentials: "ada", async again() {
    reads++;
    return principal;
  } });
  reader!.receive(JSON.stringify({ type: "subscribe", types: ["notes.*"] }));
  readable.add("ada:n1");
  time = 5_001;
  const sweep = hub.recheck();
  assert.equal(checked, 128);
  await publish("ada", "notes.note.added", "first", "n1");
  await t.waitFor(() => assert.deepEqual(end.events(), ["first"]));
  assert.equal(checked, 128);
  release();
  await sweep;
  assert.equal(checked, 256);
  assert.equal(reads, 1);
});

test("expired live and replay readers wait and are checked again after a saturated recheck", async () => {
  let time = 0;
  const { hub, publish, connect, readable } = workspace({ now: () => time });
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  for (let i = 0; i < 128; i++) {
    const principal = person(String(i));
    hub.open(principal, peer(), { channel: "page", credentials: String(i), again: async () => { await held; return principal; } });
  }
  const live = connect(person("ada", "admin"));
  const replay = connect(person("bea"));
  readable.add("ada:n1").add("bea:n1");
  live.say({ type: "subscribe", types: ["notes.*"] });
  await publish("ada", "notes.note.added", "first", "n1");
  await settle();
  const last = (live.end.messages.at(-1) as { event: { id: string } }).event.id;
  const rechecking = hub.recheck();
  try {
    time = 5_000;
    await publish("ada", "notes.note.changed", "second", "n1");
    replay.say({ type: "subscribe", types: ["notes.note.*"], after: last });
    await settle();
    assert.deepEqual(live.end.events(), ["first"]);
    assert.deepEqual(replay.end.events(), []);
    live.now.principal = undefined;
    release();
    await rechecking;
    await settle();
    assert.equal(live.end.messages.at(-1)?.type, "error");
    assert.deepEqual(live.end.events(), ["first"]);
    assert.deepEqual(replay.end.events(), ["second"]);
  } finally {
    release();
    await rechecking;
    hub.close();
  }
});

test("an identity that expires during the resource lookup needs a new read decision", async () => {
  let time = 0, batches = 0;
  const { publish, connect } = workspace({
    now: () => time,
    readChecks(_resource, readers) {
      batches++;
      const allowed = batches === 1;
      time = 5_000;
      return readers.map(() => Promise.resolve(allowed));
    },
  });
  const readers = [connect(person("ada")), connect(person("bea"))];
  for (const reader of readers) reader.say({ type: "subscribe", types: ["notes.note.*"] });
  await publish("ada", "notes.note.changed", "after revocation", "n1");
  await settle();
  assert.equal(batches, 2);
  assert.deepEqual(readers.map(reader => reader.end.events()), [[], []]);
});

test("a stalled credential lookup times out and its waiting delivery sends no data", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let time = 0;
  const { hub, publish } = workspace({ now: () => time });
  let release!: () => void, started!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const checking = new Promise<void>(resolve => { started = resolve; });
  const end = peer();
  const ada = person("ada", "owner");
  const connection = hub.open(ada, end, { channel: "page", credentials: "ada", again: async () => {
    started(); await held; return ada;
  } })!;
  connection.receive(JSON.stringify({ type: "subscribe", types: ["notes.*"] }));
  try {
    time = 5_000;
    await publish("ada", "notes.board.cleared", "waiting for identity");
    await checking;
    t.mock.timers.tick(LIVE_PING_SECONDS * 1000);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(end.messages.map(message => message.type), ["reset"]);
    assert.equal(end.state.closed?.code, 1013);
  } finally { release(); hub.close(); }
});

test("refreshing a valid session cannot renew an older conversation read decision", async () => {
  let time = 0, batches = 0;
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const { hub, publish, connect } = workspace({
    now: () => time,
    readChecks(_resource, readers) {
      batches++;
      const allowed = batches === 1;
      return readers.map(async () => { if (allowed) await held; return allowed; });
    },
  });
  const readers = [connect(person("ada")), connect(person("bea"))];
  for (const reader of readers) reader.say({ type: "subscribe", types: ["notes.note.*"] });
  await publish("ada", "notes.note.changed", "removed during read", "n1");
  await settle();
  time = 4_000;
  await hub.recheck();
  time = 6_000;
  release();
  await settle();
  assert.equal(batches, 2);
  assert.deepEqual(readers.map(reader => reader.end.events()), [[], []]);
});

test("deliveries retry expired read decisions until a fresh result or the heartbeat deadline", async () => {
  for (const recovers of [true, false]) {
    let time = 0, batches = 0;
    const { publish, connect } = workspace({
      now: () => time,
      readChecks(_resource, readers) {
        batches++;
        if (!recovers || batches <= 2) time += 5_000;
        return readers.map(() => Promise.resolve(true));
      },
    });
    const readers = [connect(person("ada")), connect(person("bea"))];
    for (const reader of readers) reader.say({ type: "subscribe", types: ["notes.note.*"] });
    await publish("ada", "notes.note.changed", "visible", "n1");
    await settle();
    for (const reader of readers) {
      assert.deepEqual(reader.end.events(), recovers ? ["visible"] : []);
      assert.equal(reader.end.state.closed?.code, recovers ? undefined : 1013);
    }
    assert.equal(batches, recovers ? 3 : LIVE_PING_SECONDS / 5);
  }
});

test("an identity lookup admitted after a delivery deadline cannot start a resource read", async () => {
  let time = 0, release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const { hub, connect, publish, questions } = workspace({ now: () => time });
  for (let i = 0; i < 128; i++) {
    const principal = person(String(i));
    hub.open(principal, peer(), { channel: "page", credentials: String(i), again: async () => { await held; return principal; } });
  }
  const reader = connect(person("ada"));
  reader.say({ type: "subscribe", types: ["notes.*"] });
  time = 5_000;
  const rechecking = hub.recheck();
  try {
    await publish("ada", "notes.note.changed", "late", "n1");
    await settle();
    time += LIVE_PING_SECONDS * 1000;
    release();
    await rechecking;
    await settle();
    assert.equal(questions(), 0);
    assert.deepEqual(reader.end.messages.map(message => message.type), ["reset"]);
  } finally { release(); await rechecking; hub.close(); }
});

test("the last clock check follows frame preparation and the peer buffer check", async () => {
  let time = 0;
  const { hub, publish, readable, questions } = workspace({ now: () => time, gatewayPacing: true });
  const reader = peer(), ada = person("ada");
  readable.add("ada:n1");
  reader.buffered = () => { time = 3_500; readable.delete("ada:n1"); return 0; };
  const connection = hub.open(ada, reader, { channel: "page", credentials: "ada", again: async () => ada })!;
  connection.receive(JSON.stringify({ type: "subscribe", types: ["notes.*"] }));
  await publish("ada", "notes.note.changed", "withdrawn", "n1");
  await settle();
  assert.equal(questions(), 2);
  assert.deepEqual(reader.messages, []);
  hub.close();
});

test("RT1: pressure during a read discards the approval and checks revocation on drain", async () => {
  const { hub, publish, readable, questions } = workspace({ gatewayPacing: true });
  let release!: () => void, started!: () => void;
  const drained = new Promise<void>(resolve => { release = resolve; });
  const waiting = new Promise<void>(resolve => { started = resolve; });
  const approvals: string[] = [];
  let calls = 0;
  const reader = Object.assign(peer(), { queued: {
    transitMs: 500,
    writable() {
      if (++calls !== 2) return;
      started();
      return drained;
    },
    sendApproved(text: string, expires: number) {
      assert.ok(expires > Date.now() && expires <= Date.now() + 3_500);
      approvals.push(JSON.parse(text).event.data.name);
    },
  } });
  const ada = person("ada");
  const connection = hub.open(ada, reader, { channel: "page", credentials: "ada", again: async () => ada })!;
  connection.receive(JSON.stringify({ type: "subscribe", types: ["notes.*"] }));
  try {
    readable.add("ada:n1");
    await publish("ada", "notes.note.changed", "revoked", "n1");
    await waiting;
    readable.delete("ada:n1");
    release();
    await settle();
    assert.equal(questions(), 2);
    assert.deepEqual(approvals, []);
    readable.add("ada:n1");
    await publish("ada", "notes.note.changed", "allowed", "n1");
    await settle();
    assert.deepEqual(approvals, ["allowed"]);
  } finally { release(); hub.close(); }
});

test("RT1: expired socket approvals rerun the final check before later events", async () => {
  let time = 0;
  const { hub, publish, readable, questions } = workspace({ now: () => time });
  const attempts: string[] = [];
  let finish!: (result: "expired") => void;
  const first = new Promise<"expired">(resolve => { finish = resolve; });
  const reader = Object.assign(peer(), { queued: {
    transitMs: 10,
    writable() { return undefined; },
    sendApproved(text: string) {
      attempts.push(JSON.parse(text).event.data.name);
      return attempts.length === 1 ? first : Promise.resolve("written" as const);
    },
  } });
  const ada = person("ada");
  let identified = 0;
  const connection = hub.open(ada, reader, { channel: "page", credentials: "ada", again: async () => { identified++; return ada; } })!;
  connection.receive(JSON.stringify({ type: "subscribe", types: ["notes.*"] }));
  try {
    readable.add("ada:n1");
    readable.add("ada:n2");
    await publish("ada", "notes.note.changed", "revoked", "n1");
    await publish("ada", "notes.note.changed", "later", "n2");
    await settle();
    assert.deepEqual(attempts, ["revoked"]);
    readable.delete("ada:n1");
    time = 5100;
    finish("expired");
    await settle();
    assert.equal(identified, 1);
    assert.equal(questions(), 3);
    assert.deepEqual(attempts, ["revoked", "later"]);
    assert.equal(reader.state.closed, undefined);
  } finally { finish("expired"); hub.close(); }
});

test("RT1: a socket retries only a definite expiry and never an ambiguous write", async () => {
  const { hub, publish, readable, questions } = workspace();
  const attempts: string[] = [];
  let refreshes = 0;
  const ada = person("ada");
  const reader = Object.assign(peer(), { queued: {
    transitMs: 10,
    writable() { return undefined; },
    async sendApproved(text: string) {
      attempts.push(JSON.parse(text).event.data.name);
      return (["expired", "written", "closed"] as const)[attempts.length - 1];
    },
  } });
  const connection = hub.open(ada, reader, { channel: "page", credentials: "ada", again: async () => { refreshes++; return ada; } })!;
  connection.receive(JSON.stringify({ type: "subscribe", types: ["notes.*"] }));
  try {
    readable.add("ada:n1");
    for (const name of ["retry", "ambiguous", "later"]) await publish("ada", "notes.note.changed", name, "n1");
    await settle();
    assert.deepEqual(attempts, ["retry", "retry", "ambiguous"]);
    assert.equal(questions(), 3);
    assert.equal(refreshes, 1);
    assert.equal(reader.state.closed?.code, 1013);
  } finally { hub.close(); }
});

test("a connection that falls behind is told to reload and closed", async () => {
  const { publish, readable, connect } = workspace();
  readable.add("grace:n1");
  const grace = connect(person("grace"));
  grace.say({ type: "subscribe", types: ["notes.note.*"] });
  grace.end.state.buffered = 5000;
  await publish("ada", "notes.note.added", "one", "n1");
  await settle();
  assert.deepEqual(grace.end.messages.map((message) => message.type), ["reset"]);
  assert.equal(grace.end.state.closed?.code, 1013);
});

test("a stalled reader is reset when its pending application deliveries reach the limit", async () => {
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const { publish, readable, connect } = workspace({ beforeCheck: () => held });
  readable.add("grace:n1");
  const grace = connect(person("grace"));
  grace.say({ type: "subscribe", types: ["notes.note.*"] });
  try {
    for (let i = 0; i < 65; i++) await publish("ada", "notes.note.added", String(i), "n1");
    await settle();
    assert.equal(grace.end.state.closed?.code, 1013);
    assert.deepEqual(grace.end.messages.map(message => message.type), ["reset"]);
  } finally { release(); }
  await settle();
  assert.deepEqual(grace.end.events(), []);
});

test("RT1: a blocked socket waits before authorization without delaying a writable reader", async t => {
  const { hub, connect, readable, publish, questions } = workspace();
  const slow = connect(person("ada"));
  const fast = connect(person("grace"));
  let blocked = true;
  let resume!: () => void;
  const ready = new Promise<void>(resolve => { resume = resolve; });
  t.after(() => { resume(); hub.close(); });
  Object.assign(slow.end, { writable: () => blocked ? ready : undefined });
  for (const reader of [slow, fast]) reader.say({ type: "subscribe", types: ["notes.*"] });
  readable.add("ada:n1").add("grace:n1");
  await publish("ada", "notes.note.changed", "first", "n1");
  await t.waitFor(() => assert.deepEqual(fast.end.events(), ["first"]));
  assert.equal(questions(), 1);
  readable.delete("ada:n1");
  blocked = false;
  resume();
  await t.waitFor(() => assert.equal(questions(), 2));
  assert.deepEqual(slow.end.events(), []);
});

test("RT1: one stuck broadcast reader cannot hold the only page indefinitely", async t => {
  let release!: (ok: boolean) => void;
  const held = new Promise<boolean>(resolve => { release = resolve; });
  const { hub, publish, connect } = workspace({
    credentialPages: 2,
    readChecks(resource, readers) {
      return readers.map((_, i) => resource.id === "large" && !i ? held : Promise.resolve(true));
    },
  });
  t.after(() => { release(true); hub.close(); });
  const readers = Array.from({ length: 1024 }, (_, i) => connect(person(String(i))));
  for (const reader of readers) reader.say({ type: "subscribe", types: ["notes.note.changed"] });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await publish("ada", "notes.note.changed", "blocked", "large");
  await t.waitFor(() => assert.deepEqual(readers[1].end.events(), ["blocked"]));
  t.mock.timers.tick(31_000);
  t.mock.timers.reset();
  assert.ok(readers[0].end.state.closed);
  const others = Array.from({ length: 1024 }, (_, i) => connect(person("other" + i)));
  for (const reader of others) reader.say({ type: "subscribe", types: ["notes.note.added"] });
  await publish("ada", "notes.note.added", "later", "other");
  await t.waitFor(() => assert.deepEqual(others[0].end.events(), ["later"]));
  assert.deepEqual(readers[0].end.events(), []);
});

test("RT1: a private delivery proceeds while a multi-page broadcast awaits its decisions", async t => {
  let resume!: () => void;
  const gate = new Promise<void>(resolve => { resume = resolve; });
  const sizes: number[] = [];
  const { hub, publish, connect } = workspace({
    credentialPages: 2,
    async readBatch(resource, readers) {
      if (resource.id === "large") {
        sizes.push(readers.length);
        await gate;
      }
      return readers.map(() => true);
    },
  });
  t.after(() => { resume(); hub.close(); });
  const readers = Array.from({ length: 2049 }, (_, id) => connect(person(String(id))));
  for (const reader of readers) reader.say({ type: "subscribe", types: ["notes.note.*"] });
  const owner = connect(person("ada"));
  owner.say({ type: "subscribe", types: ["notes.inbox.*"] });
  await publish("ada", "notes.note.changed", "broadcast", "large");
  await t.waitFor(() => assert.ok(sizes.length));
  await publish("grace", "notes.inbox.changed", "private", "ada");
  await t.waitFor(() => assert.deepEqual(owner.end.events(), ["private"]));
  assert.deepEqual(readers[0].end.events(), []);
  assert.equal(sizes.length, 1);
  resume();
  await t.waitFor(() => assert.ok(readers.every(reader => reader.end.events().length === 1)));
  assert.equal(sizes.reduce((sum, size) => sum + size, 0), readers.length);
  assert.ok(sizes.every(size => size <= 1024));
});

test("RT1: a synchronous burst checks each event, respects denials and stops at the next resource", async t => {
  const queries: string[] = [];
  let resume!: () => void, finish!: () => void;
  const head = new Promise<void>(resolve => { resume = resolve; });
  const burst = new Promise<void>(resolve => { finish = resolve; });
  const { hub, events, publish, connect } = workspace({
    async readBatch(resource, readers) {
      const order = queries.push(resource.id);
      if (order === 1) await head;
      if (order === 2) await burst;
      return readers.map(() => order !== 3);
    },
  });
  t.after(() => { resume(); finish(); hub.close(); });
  const readers = Array.from({ length: 128 }, (_, id) => connect(person(String(id))));
  const bursts: string[][] = [];
  const last = readers.at(-1)!.end;
  Object.assign(last, { batch(write: () => void) {
    const start = last.events().length;
    write();
    bursts.push(last.events().slice(start));
  } });
  for (const reader of readers) reader.say({ type: "subscribe", types: ["notes.*"] });
  await publish("ada", "notes.note.changed", "head", "n1");
  await t.waitFor(() => assert.equal(queries.length, 1));
  let queued = 0;
  t.after(events.listen(() => { queued++; }));
  for (const name of ["a", "denied", "c"]) await publish("ada", "notes.note.changed", name, "n1");
  await publish("ada", "notes.note.changed", "other", "n2");
  await t.waitFor(() => assert.equal(queued, 4));
  resume();
  await t.waitFor(() => assert.deepEqual(queries, ["n1", "n1", "n1", "n1"]));
  for (const reader of readers) assert.deepEqual(reader.end.events(), ["head"]);
  readers[0].say({ type: "unsubscribe", types: ["notes.*"] });
  finish();
  await t.waitFor(() => assert.deepEqual(readers.at(-1)!.end.events(), ["head", "a", "c", "other"]));
  assert.deepEqual(readers[0].end.events(), ["head"]);
  assert.deepEqual(bursts, [["a", "c"]]);
  assert.equal(queries.at(-1), "n2");
});

test("RT1: a small shard can drain a shared stall without extending an individual slow socket", async t => {
  let resume!: () => void;
  const held = new Promise<void>(resolve => { resume = resolve; });
  let started = false;
  const { hub, events, publish, connect } = workspace({
    async readBatch(_resource, readers) {
      started = true;
      await held;
      return readers.map(context => context.actor.id !== "revoked");
    },
  });
  t.after(() => { resume(); hub.close(); });
  const readers = Array.from({ length: 128 }, (_, id) => connect(person(String(id))));
  const revoked = connect(person("revoked"));
  const stalled = connect(person("stalled"));
  stalled.end.state.buffered = 1;
  // Unrelated connected users do not need a share of the recovery reserve.
  for (let i = 0; i < 500; i++) connect(person("idle" + i)).say({ type: "subscribe", types: ["notes.inbox.*"] });
  for (const reader of [...readers, revoked, stalled]) reader.say({ type: "subscribe", types: ["notes.*"] });
  let delivered = 0;
  t.after(events.listen(() => { delivered++; }));
  const names = Array.from({ length: 150 }, (_, i) => String(i));
  for (const name of names) await publish("ada", "notes.note.changed", name, "n1");
  await publish("ada", "notes.inbox.changed", "private", "0");
  await t.waitFor(() => assert.ok(started && delivered === names.length + 1));
  assert.equal(stalled.end.state.closed?.code, 1013);
  assert.equal(hub.size(), 629);
  resume();
  await t.waitFor(() => assert.equal(readers.at(-1)!.end.events().length, names.length));
  await t.waitFor(() => assert.deepEqual(readers[0].end.events(), [...names, "private"]));
  for (const reader of readers.slice(1)) assert.deepEqual(reader.end.events(), names);
  assert.deepEqual(revoked.end.events(), []);
});

test("RT1: two audiences on a half-full shard recover together after a shared primary stall", async t => {
  let resume!: () => void;
  const held = new Promise<void>(resolve => { resume = resolve; });
  const { hub, events, publish, connect } = workspace({
    async readBatch(_resource, readers) {
      await held;
      return readers.map(context => context.actor.id !== "revoked");
    },
  });
  t.after(() => { resume(); hub.close(); });
  const readers = Array.from({ length: 500 }, (_, i) => connect(person(i === 0 ? "revoked" : String(i))));
  for (const [i, reader] of readers.entries()) reader.say({ type: "subscribe", types: [i % 2 ? "notes.note.added" : "notes.note.changed"] });
  let delivered = 0;
  t.after(events.listen(() => { delivered++; }));
  // A 3.5 second primary read at 50 events per second per audience.
  const names = Array.from({ length: 175 }, (_, i) => String(i));
  for (const name of names) {
    await publish("ada", "notes.note.added", "a" + name, "n1");
    await publish("ada", "notes.note.changed", "b" + name, "n2");
  }
  await t.waitFor(() => assert.equal(delivered, 350));
  assert.equal(hub.size(), 500);
  resume();
  await t.waitFor(() => assert.ok(readers.slice(1).every(reader => reader.end.events().length === names.length)), { timeout: 10_000 });
  assert.deepEqual(readers[0].end.events(), []);
  for (const [i, reader] of readers.entries()) {
    if (i) assert.deepEqual(reader.end.events(), names.map(name => (i % 2 ? "a" : "b") + name));
  }
});

test("RT1: the shared reserve returns on drain and cannot displace the normal allowance", async t => {
  let resume!: () => void;
  let held = new Promise<void>(resolve => { resume = resolve; });
  const { hub, events, publish, connect } = workspace({
    async readBatch(_resource, readers) {
      await held;
      return readers.map(() => true);
    },
  });
  t.after(() => { resume(); hub.close(); });
  // With 896 connections, the 128 unused positions cover exactly 96
  // extra entries for each of the 256 subscribers.
  for (let i = 0; i < 640; i++) connect(person("idle" + i)).say({ type: "subscribe", types: ["notes.inbox.*"] });
  const readers = Array.from({ length: 256 }, (_, id) => connect(person(String(id))));
  for (const reader of readers) reader.say({ type: "subscribe", types: ["notes.note.*"] });
  let delivered = 0;
  t.after(events.listen(() => { delivered++; }));
  for (let round = 1; round <= 2; round++) {
    for (let i = 0; i < 160; i++) await publish("ada", "notes.note.changed", String(i), "n1");
    await t.waitFor(() => assert.equal(delivered, round * 160));
    assert.equal(hub.size(), 896);
    if (round === 1) {
      resume();
      await t.waitFor(() => assert.ok(readers.every(reader => reader.end.events().length === 160)), { timeout: 10_000 });
      held = new Promise<void>(resolve => { resume = resolve; });
    }
  }
  await publish("ada", "notes.note.changed", "over capacity", "n1");
  await t.waitFor(() => assert.ok(readers.some(reader => reader.end.state.closed?.code === 1013)));
});

test("RT1: even a complete shard cannot accumulate unlimited work behind a failed primary", async t => {
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const { hub, publish, connect } = workspace({
    async readBatch(_resource, readers) {
      await held;
      return readers.map(() => true);
    },
  });
  t.after(() => { release(); hub.close(); });
  const readers = Array.from({ length: 128 }, (_, id) => connect(person(String(id))));
  for (const reader of readers) reader.say({ type: "subscribe", types: ["notes.*"] });
  for (let i = 0; i < 257; i++) await publish("ada", "notes.note.changed", String(i), "n1");
  await t.waitFor(() => assert.equal(hub.size(), 0));
  release();
  for (const reader of readers) {
    assert.equal(reader.end.state.closed?.code, 1013);
    assert.deepEqual(reader.end.events(), []);
  }
});

test("shared pressure reloads writable subscribers in order and checks access again", async t => {
  let release!: () => void, start!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const entered = new Promise<void>(resolve => { start = resolve; });
  let allowed = true;
  const rechecked = new Set<string>();
  const { hub, events, publish, connect } = workspace({
    readChecks(_resource, readers) {
      start();
      const visible = allowed;
      if (!visible) for (const reader of readers) rechecked.add(reader.actor.id);
      return readers.map(async () => { await held; return visible; });
    },
  });
  t.after(() => { release(); hub.close(); });
  const readers = Array.from({ length: 1024 }, (_, id) => connect(person(String(id))));
  for (const reader of readers) reader.say({ type: "subscribe", types: ["notes.*"] });
  await publish("ada", "notes.note.changed", "in flight", "n1");
  await entered;
  let confirmed = 0;
  const stop = events.listen(() => { confirmed++; });
  t.after(stop);
  for (let i = 0; i < 32; i++) await publish("ada", "notes.note.changed", String(i), "n1");
  await t.waitFor(() => assert.equal(confirmed, 32));
  allowed = false;
  release();
  await t.waitFor(() => assert.ok(readers.every(reader => reader.end.messages.at(-1)?.type === "reset")));
  await publish("ada", "notes.note.changed", "revoked", "n1");
  await t.waitFor(() => assert.equal(rechecked.size, readers.length));
  assert.equal(hub.size(), readers.length);
  for (const reader of readers) assert.deepEqual(reader.end.events(), ["in flight"]);
});

test("the bus is listened to while a connection is open, and the record shows what each was sent", async () => {
  const { hub, publish, readable, connect, listening } = workspace();
  assert.equal(listening(), 0);
  readable.add("grace:n1");
  const grace = connect(person("grace"));
  assert.equal(listening(), 1);
  grace.say({ type: "subscribe", types: ["notes.note.*"] });
  const event = await publish("ada", "notes.note.added", "one", "n1");
  await settle();
  assert.deepEqual(hub.records("grace", "acme"), [{ id: grace.connection!.id, types: ["notes.note.*"], sent: [{ type: "event", event: { id: event.id, type: "notes.note.added", subject: "n1" } }] }]);
  grace.connection!.end();
  assert.equal(listening(), 0);
  assert.deepEqual(hub.records("grace", "acme"), []);
  hub.close();
});

test("RT1: simultaneous reconnects share a snapshot but still check each reader", async t => {
  const { hub, publish, connect, readable, events } = workspace();
  t.after(() => hub.close());
  readable.add("ada:n1");
  const cursor = await publish("ada", "notes.note.added", "first", "n1");
  await publish("ada", "notes.note.changed", "second", "n1");
  const list = t.mock.method(events, "list");
  const ada = connect(person("ada"));
  const grace = connect(person("grace"));
  const subscribe = { type: "subscribe", types: ["notes.*"], after: cursor.id };
  ada.say(subscribe);
  grace.say(subscribe);
  await t.waitFor(() => assert.deepEqual(ada.end.events(), ["second"]));
  assert.equal(list.mock.callCount(), 1);
  assert.deepEqual(grace.end.events(), []);
  await publish("ada", "notes.note.changed", "third", "n1");
  const next = connect(person("ada"));
  next.say(subscribe);
  await t.waitFor(() => assert.deepEqual(next.end.events(), ["second", "third"]));
  assert.equal(list.mock.callCount(), 2);
});

test("RT1: a remote authority overlaps broadcast pages while retaining local read fallback", async t => {
  let waiting = true;
  let requests = 0;
  const { hub, publish, connect, readable } = workspace({
    credentialPages: 3,
    async remoteReads() {
      requests++;
      await t.waitFor(() => assert.equal(waiting, false));
      return undefined;
    },
  });
  t.after(() => { waiting = false; hub.close(); });
  readable.add("0:large");
  const readers = Array.from({ length: 2049 }, (_, i) => connect(person(String(i))));
  for (const reader of readers) reader.say({ type: "subscribe", types: ["notes.note.*"] });
  await publish("ada", "notes.note.changed", "checked", "large");
  await t.waitFor(() => assert.equal(requests, 3));
  waiting = false;
  await t.waitFor(() => assert.deepEqual(readers[0].end.events(), ["checked"]));
  assert.ok(readers.slice(1).every(reader => !reader.end.events().length));
});
