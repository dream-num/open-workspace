import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExecutionContext } from "@open-workspace/core/context";
import { memoryTasks } from "../tasks/memory.ts";
import { createTasks } from "../tasks/queue.ts";
import { createEvents } from "./bus.ts";
import { memoryOutbox } from "./repository.ts";

/* Handing events on (bus.ts), as far as an organization's choice of services goes (EXT-11). */

const ada = (workspace: string): ExecutionContext => ({ workspace, role: "member", actor: { id: "ada", name: "Ada", kind: "person" }, scopes: ["read", "write"], channel: "http", requestId: `r-${workspace}` });

test("a subscriber whose module an organization turned off is not handed that organization's events", async () => {
  const off = new Set<string>();
  const modulesOff = async (workspace: string) => workspace === "acme" ? off : new Set<string>();
  const tasks = createTasks({ repository: memoryTasks(), modulesOff });
  const events = createEvents({ outbox: memoryOutbox(), tasks, modulesOff });
  events.declare("notes", [{ type: "notes.note.added", version: 1, description: "A note was added.", data: { type: "object" } }]);
  const handed: string[] = [];
  events.subscribe({ name: "flows.starters", types: ["notes.*"], handle: async (event) => { handed.push(event.workspace); } });

  // Turned off before the events are handed on: no delivery is made for acme.
  off.add("flows");
  await events.publish(ada("acme"), "notes.note.added", {});
  await events.publish(ada("globex"), "notes.note.added", {});
  await events.dispatch();
  // Turned off after a delivery was made: it is skipped when it runs.
  off.delete("flows");
  await events.publish(ada("acme"), "notes.note.added", {});
  await events.dispatch();
  off.add("flows");
  await tasks.tick();
  await tasks.idle();
  assert.deepEqual(handed, ["globex"]);
});

/* Listening (K2): told of each event once its change committed, in order, and never of one that was not kept. */

test("a listener hears an event once the transaction it was published in has committed, and never one that failed", async () => {
  const outbox = memoryOutbox();
  const events = createEvents({ outbox, tasks: createTasks({ repository: memoryTasks() }) });
  events.declare("notes", [{ type: "notes.note.added", version: 1, description: "A note was added.", data: { type: "object" } }]);
  const heard: string[] = [];
  const stop = events.listen((event) => heard.push((event.data as { name: string }).name));
  const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

  // Published inside a change: not heard while the change is under way, heard once it is kept.
  await outbox.atomically(async () => {
    await events.publish(ada("acme"), "notes.note.added", { name: "first" });
    await events.publish(ada("acme"), "notes.note.added", { name: "second" });
    await settle();
    assert.deepEqual(heard, [], "nothing is heard before the change is committed");
  });
  await settle();
  assert.deepEqual(heard, ["first", "second"]);

  // A change that fails takes its event with it.
  await assert.rejects(outbox.atomically(async () => {
    await events.publish(ada("acme"), "notes.note.added", { name: "dropped" });
    throw new Error("changed my mind");
  }));
  // Published on its own, it is kept at once.
  await events.publish(ada("acme"), "notes.note.added", { name: "third" });
  await settle();
  assert.deepEqual(heard, ["first", "second", "third"]);

  stop();
  await events.publish(ada("acme"), "notes.note.added", { name: "unheard" });
  await settle();
  assert.deepEqual(heard, ["first", "second", "third"]);
});
