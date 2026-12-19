import assert from "node:assert/strict";
import { test } from "node:test";
import type { TodoListRecord, TodoRecord, TodoRepository } from "./repository.ts";

/* What every store of lists and to-dos does, run against each (memory here, both databases in platform/database). */

const list = (id: string, change: Partial<TodoListRecord> = {}): TodoListRecord =>
  ({ id, workspace: "default", owner: "ada", title: `List ${id}`, primary: false, version: 1, createdAt: 100, updatedAt: 100, ...change });
const todo = (id: string, change: Partial<TodoRecord> = {}): TodoRecord => ({
  id, workspace: "default", list: "mine", owner: "ada", title: `To-do ${id}`, state: "open", busy: true, starred: false, position: 0, related: [], membersCanEdit: false,
  createdBy: { kind: "person", id: "ada" }, version: 1, createdAt: 100, updatedAt: 100, ...change,
});
const ids = (found: { id: string }[]) => found.map((entry) => entry.id).sort();

export function todoRepositoryContract(name: string, make: () => TodoRepository | Promise<TodoRepository>) {
  test(`${name}: a person's lists are kept per organization, "My tasks" first, changed whole and removed with their to-dos`, async () => {
    const store = await make();
    await store.putList(list("work", { createdAt: 50 }));
    await store.putList(list("mine", { primary: true, title: "My tasks", createdAt: 200 }));
    await store.putList(list("hers", { owner: "grace" }));
    await store.putList(list("work", { workspace: "other" }));
    assert.deepEqual((await store.lists("default", "ada")).map((entry) => entry.id), ["mine", "work"]);
    assert.deepEqual(await store.list("default", "mine"), list("mine", { primary: true, title: "My tasks", createdAt: 200 }));
    assert.equal(await store.list("default", "nothing"), undefined);
    await store.putList(list("work", { title: "Renamed", version: 2, createdAt: 50, updatedAt: 300 }));
    assert.deepEqual(await store.list("default", "work"), list("work", { title: "Renamed", version: 2, createdAt: 50, updatedAt: 300 }));
    await store.putTodo(todo("t1", { list: "work" }));
    await store.putTodo(todo("t2", { list: "mine" }));
    await store.removeList("default", "work");
    assert.equal(await store.list("default", "work"), undefined);
    assert.equal(await store.todo("default", "t1"), undefined);
    assert.ok(await store.todo("default", "t2"));
    assert.equal((await store.list("other", "work"))?.title, "List work");
  });

  test(`${name}: a to-do is kept whole and found by owner, list, parent and whom it involves`, async () => {
    const store = await make();
    const full = todo("full", {
      notes: "From the minutes", due: { date: "2026-11-27", time: "17:00:00", timeZone: "Asia/Tokyo" },
      planned: { start: "2026-11-26T14:00:00", end: "2026-11-26T15:00:00", timeZone: "Asia/Tokyo" }, plannedFrom: 5_000, plannedTo: 8_600,
      repeat: { rule: "FREQ=WEEKLY;BYDAY=FR", start: "2026-11-20T17:00:00", after: "2026-11-20T17:00:00" }, series: "first", position: 3,
      related: ["bob"], membersCanEdit: true, assignedTo: "grace", assignedBy: "ada", source: { type: "drive.file", id: "minutes", anchor: { kind: "action", id: "a1", at: 61_000 } },
      createdBy: { kind: "app", id: "planner", name: "Planner", for: "ada" }, completedAt: 900, completedBy: "ada", state: "done", busy: false, starred: true,
    });
    await store.putTodo(full);
    await store.putTodo(todo("step", { parent: "full", position: 1 }));
    await store.putTodo(todo("other", { owner: "grace", list: "hers", related: ["ada"] }));
    await store.putTodo(todo("elsewhere", { workspace: "other" }));
    assert.deepEqual(await store.todo("default", "full"), full);
    assert.deepEqual(ids(await store.itemsAndSteps("default", ["full", "full", "elsewhere"])), ["full", "step"]);
    assert.deepEqual(ids(await store.itemsAndSteps("default", ["step"])), ["step"]);
    assert.deepEqual(await store.itemsAndSteps("default", []), []);
    assert.deepEqual(ids(await store.owned("default", "ada")), ["full", "step"]);
    assert.deepEqual(ids(await store.inLists("default", ["mine", "hers"])), ["full", "other", "step"]);
    assert.deepEqual(ids(await store.inLists("default", [])), []);
    assert.deepEqual(ids(await store.steps("default", "full")), ["step"]);
    assert.deepEqual(ids(await store.involving("default", "bob")), ["full"]);
    assert.deepEqual(ids(await store.involving("default", "grace")), ["full"]);
    assert.deepEqual(ids(await store.involving("default", "ada")), ["other"]);

    // Replaced whole: fields left out are gone, and whom it involves follows.
    const { notes: _notes, source: _source, assignedTo: _to, ...rest } = full;
    await store.putTodo({ ...rest, starred: false, related: [], version: 2 });
    assert.deepEqual(await store.todo("default", "full"), { ...rest, starred: false, related: [], version: 2 });
    assert.deepEqual(ids(await store.involving("default", "bob")), []);
    assert.deepEqual(ids(await store.involving("default", "grace")), []);

    await store.removeTodo("default", "full");
    assert.equal(await store.todo("default", "full"), undefined);
    assert.equal(await store.todo("default", "step"), undefined, "its steps go with it");
    assert.ok(await store.todo("other", "elsewhere"));
  });

  test(`${name}: the planned blocks of a range are those of open to-dos that overlap it`, async () => {
    const store = await make();
    const block = (id: string, from: number, to: number, change: Partial<TodoRecord> = {}) =>
      todo(id, { planned: { start: "2026-11-26T14:00:00", end: "2026-11-26T15:00:00", timeZone: "UTC" }, plannedFrom: from, plannedTo: to, ...change });
    await store.putTodo(block("inside", 1_000, 2_000));
    await store.putTodo(block("across", 500, 1_500));
    await store.putTodo(block("before", 0, 1_000));
    await store.putTodo(block("done", 1_000, 2_000, { state: "done" }));
    await store.putTodo(block("pending", 1_000, 2_000, { state: "pending" }));
    await store.putTodo(block("hers", 1_000, 2_000, { owner: "grace" }));
    await store.putTodo(todo("unplanned"));
    assert.deepEqual(ids(await store.planned("default", ["ada"], 1_000, 3_000)), ["across", "inside"]);
    assert.deepEqual(ids(await store.planned("default", ["ada", "grace"], 1_000, 3_000)), ["across", "hers", "inside"]);
    assert.deepEqual(ids(await store.planned("default", [], 0, 3_000)), []);
  });

  test(`${name}: what is changed together is kept together or not at all`, async () => {
    const store = await make();
    await store.putList(list("mine", { primary: true }));
    await assert.rejects(store.atomically(async (inside) => {
      await inside.putTodo(todo("lost"));
      throw new Error("stop");
    }), /stop/);
    assert.equal(await store.todo("default", "lost"), undefined);
    await store.atomically(async (inside) => { await inside.putTodo(todo("kept", { related: ["bob"] })); });
    assert.deepEqual(ids(await store.involving("default", "bob")), ["kept"]);
  });
}
