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
