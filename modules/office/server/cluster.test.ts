import assert from "node:assert/strict";
import { test } from "node:test";
import { createBusNetwork } from "@open-workspace/server-core/bus";
import { busPubSub, busTickets } from "./cluster.ts";

/*
 * The Univer Server SDK's pub/sub and session tickets on the workspace's bus (N4, cluster.ts), between two machines
 * of a bus in memory that stands for Valkey. The whole service on several machines is apps/api/src/collaboration-nodes.test.ts's.
 */

const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

test("a ticket handed out on one machine opens one session on any machine, keeps its caller's context whole, and runs out", async () => {
  let clock = 1_000;
  const network = createBusNetwork({ now: () => clock });
  const [first, second] = [busTickets(network.connect()), busTickets(network.connect())];
  const context = { workspace: "default", actor: { id: "ada", kind: "user", name: "Ada" }, scopes: ["read", "write"], channel: "page", requestId: "r1" };
  const ticket = await first.issue({ userID: "ada", customData: { context } }, 60_000);
  assert.match(ticket, /^[A-Za-z0-9_-]{43}$/, "an opaque ticket that names nobody");
  assert.deepEqual(await second.consume(ticket), { userID: "ada", customData: { context } });
  assert.equal(await first.consume(ticket), null, "a ticket opens one session");

  const late = await second.issue({ userID: "grace", customData: {} }, 5_000);
  clock += 5_000;
  assert.equal(await first.consume(late), null, "a ticket not used in time runs out");
  assert.equal(await first.consume("not a ticket at all"), null);
});

test("while the bus is down no ticket is handed out or taken, so that no session begins (CL-06)", async () => {
  const network = createBusNetwork();
  const tickets = busTickets(network.connect());
  const ticket = await tickets.issue({ userID: "ada", customData: {} }, 60_000);
  network.stop();
  await assert.rejects(tickets.issue({ userID: "ada", customData: {} }, 60_000), /not answering/);
  await assert.rejects(tickets.consume(ticket), /not answering/);
  network.start();
  assert.equal((await tickets.consume(ticket))?.userID, "ada", "a ticket handed out before is good once the bus is back");
});

test("the SDK's channels are the bus's under office.collab., heard on every machine; a message lost while the bus is down fails nothing", async () => {
  const network = createBusNetwork();
  const [one, two] = [network.connect(), network.connect()];
  const [first, second] = [busPubSub(one), busPubSub(two)];
  const heard: string[] = [];
  const subscription = await second.subscribe("unit:abc", (payload) => heard.push(payload));
  const raw: string[] = [];
  two.subscribe("office.collab.unit:abc", (payload) => raw.push(payload));
  await first.publish("unit:abc", "changeset 2");
  await settle();
  assert.deepEqual(heard, ["changeset 2"]);
  assert.deepEqual(raw, ["changeset 2"], "the channel is the SDK's under the module's prefix");

  network.stop();
  await first.publish("unit:abc", "lost");
  network.start();
  subscription.dispose();
  await first.publish("unit:abc", "changeset 3");
  await settle();
  assert.deepEqual(heard, ["changeset 2"], "a subscription disposed hears nothing more");

  await second.subscribe("unit:def", (payload) => heard.push(payload));
  await second.dispose?.();
  await first.publish("unit:def", "after");
  await settle();
  assert.deepEqual(heard, ["changeset 2"], "disposing the adapter stops every subscription it made");
});
