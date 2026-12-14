import assert from "node:assert/strict";
import { test } from "node:test";
import type { Principal } from "@open-workspace/core/api";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { LiveServerMessage } from "@open-workspace/core/live";
import { createBusNetwork } from "../bus/bus.ts";
import { memoryTasks } from "../tasks/memory.ts";
import { createTasks } from "../tasks/queue.ts";
import { createEvents } from "./bus.ts";
import { createLiveHub } from "./live.ts";
import { memoryOutbox, type OutboxRepository } from "./repository.ts";

/*
 * The live channel across machines (N3): an event committed on one machine reaches the connections another holds,
 * through the bus between them; with the bus down nothing is lost, and once it is back what was missed is sent (CL-06).
 * The machines share an outbox, as they share PostgreSQL.
 */

const settle = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));
const owner: Principal = { user: { id: "olga", name: "Olga" }, kind: "person", scopes: ["read", "write"], workspace: { id: "acme", name: "Acme", role: "owner" } };
const ada: ExecutionContext = { workspace: "acme", role: "member", actor: { id: "ada", name: "Ada", kind: "person" }, scopes: ["read", "write"], channel: "http", requestId: "r-ada" };

function machine(name: string, outbox: OutboxRepository, network: ReturnType<typeof createBusNetwork>) {
  const bus = network.connect();
  const events = createEvents({ outbox, tasks: createTasks({ repository: memoryTasks() }), bus: { bus, node: name } });
  events.declare("notes", [{ type: "notes.board.cleared", version: 1, description: "The board was cleared.", data: { type: "object", properties: { name: { type: "string" } } } }]);
  const hub = createLiveHub({ source: events, history: events, definitions: () => events.definitions() });
  return { bus, events, hub };
}

function connect(hub: ReturnType<typeof createLiveHub>) {
  const messages: LiveServerMessage[] = [];
  const connection = hub.open(owner, { send: (text) => { messages.push(JSON.parse(text)); }, buffered: () => 0, close: () => {} },
    { channel: "page", credentials: "olga", again: async () => owner })!;
  connection.receive(JSON.stringify({ type: "subscribe", types: ["notes.*"] }));
  const names = () => messages.flatMap((message) => message.type === "event" ? [(message.event.data as { name: string }).name] : []);
  return { messages, names };
}

test("private routing hints cross the bus outside the event and legacy publications still reach subscribers", async () => {
  const network = createBusNetwork();
  const outbox = memoryOutbox();
  const first = machine("first", outbox, network);
  const second = machine("second", outbox, network);
  const olga = connect(second.hub);
  const observed: (readonly string[] | undefined)[] = [];
  second.events.listen((_event, candidates) => observed.push(candidates));
  const event = await first.events.publish(ada, "notes.board.cleared", { name: "Live" }, { liveCandidates: ["olga"] });
  await first.events.publish(ada, "notes.board.cleared", { name: "Legacy" });
  await settle();
  assert.deepEqual(observed, [["olga"], undefined]);
  assert.deepEqual(olga.names(), ["Live", "Legacy"]);
  assert.ok(!Object.hasOwn((await first.events.get(event.id))!, "liveCandidates"));
  assert.ok(!JSON.stringify(olga.messages).includes("liveCandidates"));
});

test("an event committed on one machine reaches the live connections another machine holds, once", async () => {
  const network = createBusNetwork();
  const outbox = memoryOutbox();
  const api = machine("api", outbox, network);
  const worker = machine("worker", outbox, network);
  const olga = connect(api.hub);
  // The worker holds no connection and listens to nothing: it relays what it commits all the same.
  await worker.events.publish(ada, "notes.board.cleared", { name: "from the worker" });
  await api.events.publish(ada, "notes.board.cleared", { name: "from the api" });
  await settle();
  assert.deepEqual(olga.names().sort(), ["from the api", "from the worker"]);
});

test("CL-06: with the bus stopped, nothing committed is lost and new collaboration sessions are refused; once it starts again, connections catch up", async () => {
  const network = createBusNetwork();
  const outbox = memoryOutbox();
  const first = machine("first", outbox, network);
  const second = machine("second", outbox, network);
  const olga = connect(second.hub);
  await first.events.publish(ada, "notes.board.cleared", { name: "before" });
  await settle();
  assert.deepEqual(olga.names(), ["before"]);

  network.stop();
  await first.events.publish(ada, "notes.board.cleared", { name: "while down" });
  await second.events.publish(ada, "notes.board.cleared", { name: "on the same machine" });
  await settle();
  assert.deepEqual(olga.names(), ["before", "on the same machine"], "what the same machine commits still arrives; what another commits waits");
  assert.ok(await first.events.get((await outbox.list({ workspace: "acme", limit: 10 })).find((event) => (event.data as { name: string }).name === "while down")!.id), "nothing committed is lost");
  assert.throws(() => second.bus.ready(), /not answering/, "a new collaboration session is refused, to be tried again");

  network.start();
  await settle();
  assert.deepEqual(olga.names(), ["before", "on the same machine", "while down"], "what was missed is sent once the bus is back, and nothing twice");
  await first.events.publish(ada, "notes.board.cleared", { name: "after" });
  await settle();
  assert.deepEqual(olga.names().at(-1), "after");
  assert.equal(new Set(olga.names()).size, olga.names().length);
  second.bus.ready();
});

test("CL-06: a publisher that alone lost its link asks connected peers to catch up", async () => {
  const network = createBusNetwork();
  const outbox = memoryOutbox();
  const publisher = network.connect();
  const publish = publisher.publish.bind(publisher);
  let online = false;
  let resume!: (since: number) => void;
  publisher.publish = async (channel, message) => online && publish(channel, message);
  publisher.onResume = listener => { resume = listener; return () => {}; };
  const first = createEvents({ outbox, tasks: createTasks({ repository: memoryTasks() }), bus: { bus: publisher, node: "first" } });
  const second = machine("second", outbox, network);
  first.declare("notes", second.events.definitions());
  const reader = connect(second.hub);
  const since = Date.now();
  await first.publish(ada, "notes.board.cleared", { name: "lost link" });
  await settle();
  assert.deepEqual(reader.names(), []);
  online = true;
  resume(since);
  await settle();
  assert.deepEqual(reader.names(), ["lost link"]);
  resume(since);
  await settle();
  assert.deepEqual(reader.names(), ["lost link"]);
});

test("RT1: a gap rebuilds one candidate set per subject and falls back on incomplete or failed lookups", async () => {
  const network = createBusNetwork();
  const outbox = memoryOutbox();
  const api = machine("api", outbox, network);
  const writer = createEvents({ outbox, tasks: createTasks({ repository: memoryTasks() }) });
  writer.declare("notes", api.events.definitions());
  const queries: string[] = [];
  api.events.registerReplayAudience!("notes.board.cleared", async (workspace, subject) => {
    queries.push(workspace + "/" + subject);
    if (subject === "busy") throw new Error("Lookup unavailable");
    if (subject === "large") return undefined;
    return subject === "ours" ? ["olga"] : ["someone-else"];
  });
  const reader = connect(api.hub);
  network.stop();
  for (const name of ["ours", "other", "ours", "busy", "large"]) {
    await writer.publish(ada, "notes.board.cleared", { name }, { subject: name });
  }
  network.start();
  await settle();
  assert.deepEqual(queries.sort(), ["acme/busy", "acme/large", "acme/other", "acme/ours"]);
  assert.deepEqual(reader.names(), ["ours", "ours", "busy", "large"]);
});

test("CL-06: replay narrows private inbox events and keeps overlapping live hints private", async () => {
  const network = createBusNetwork();
  const outbox = memoryOutbox();
  const first = machine("first", outbox, network);
  const second = machine("second", outbox, network);
  const inbox = [{ type: "notes.inbox.changed", version: 1, description: "Private", liveRecipient: "subject" as const, data: { type: "object" as const } }];
  first.events.declare("notes", inbox);
  second.events.declare("notes", inbox);
  const reader = connect(second.hub);
  const other = connect(second.hub);
  await first.events.publish(ada, "notes.board.cleared", { name: "Other recipients" }, { liveCandidates: ["someone-else"] });
  await settle();
  network.stop();
  await first.events.publish(ada, "notes.inbox.changed", { name: "Private" }, { subject: "ada" });
  await first.events.publish(ada, "notes.inbox.changed", { name: "Mine" }, { subject: "olga" });
  await settle();
  network.start();
  await settle();
  assert.deepEqual(reader.names(), ["Mine"]);
  assert.deepEqual(other.names(), ["Mine"]);
});

test("a machine that cannot catch up everything it missed tells its connections to reload", async () => {
  const network = createBusNetwork();
  const outbox = memoryOutbox();
  const first = machine("first", outbox, network);
  const bus = network.connect();
  const events = createEvents({ outbox, tasks: createTasks({ repository: memoryTasks() }), bus: { bus, node: "second" } });
  events.declare("notes", first.events.definitions());
  const hub = createLiveHub({ source: events, history: events, definitions: () => events.definitions(), maxReplay: 2 });
  const olga = connect(hub);
  network.stop();
  for (const name of ["a", "b", "c"]) await first.events.publish(ada, "notes.board.cleared", { name });
  await settle();
  network.start();
  await settle();
  assert.deepEqual(olga.names(), []);
  assert.equal(olga.messages.at(-1)?.type, "reset");
});

test("bus recovery replays a full page in order even when it overlaps earlier deliveries", async () => {
  const network = createBusNetwork();
  const outbox = memoryOutbox();
  const first = machine("first", outbox, network);
  const second = machine("second", outbox, network);
  const reader = connect(second.hub);
  await first.events.publish(ada, "notes.board.cleared", { name: "already received" });
  await settle();
  network.stop();
  for (let i = 0; i < 205; i++) await first.events.publish(ada, "notes.board.cleared", { name: String(i) });
  const expected = (await outbox.list({ workspace: "acme", limit: 300 })).reverse()
    .map(event => (event.data as { name: string }).name).filter(name => name !== "already received");
  network.start();
  await settle();
  assert.deepEqual(reader.names(), ["already received", ...expected]);
  assert.ok(reader.messages.every(message => message.type === "event"));
});
