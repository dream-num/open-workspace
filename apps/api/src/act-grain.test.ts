import assert from "node:assert/strict";
import { test } from "node:test";
import { authorizationDetailType, type AuthorizationDetail } from "@open-workspace/core/grant";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * What AGP-025 asks to be granted apart is granted apart at a call, not only declared apart (AP1, step 4): an app
 * holds an item on one calendar, one list and one to-do, and the pipeline lets through that and nothing beside it.
 * The declarations themselves, Chat's and Mail's among them, are asserted in module-acts.test.ts.
 */

const item = (kind: string, id: string | undefined, ...actions: string[]): AuthorizationDetail =>
  ({ type: authorizationDetailType, actions, resource: { kind, ...(id ? { id } : {}) } });

for (const engine of ["sqlite", "postgres"] as const) test(engine + ": an app's item on one resource covers that resource's act and no other (AGP-021, AGP-025)", async t => {
  const postgres = engine === "postgres" ? await startTestPostgres() : undefined;
  if (postgres) t.after(() => postgres.stop());
  const api = await accountsServer(t, { WORKSPACE_DATABASE: engine, ...(postgres ? { WORKSPACE_DATABASE_URL: await postgres.database() } : {}), WORKSPACE_TESTING: "1" });
  const ada = await api.person("ada", "member", "default", 600_000);
  await api.person("bob", "member", "default", 600_000);
  const own = async <T>(id: string, input: object): Promise<T> => {
    const response = await api.capability(id, input, ada);
    assert.equal(response.status, 200, `${id}: ${JSON.stringify(response.body)}`);
    return response.body as T;
  };
  const mine = await own<{ id: string }>("todos.list.create", { title: "Launch" });
  const other = await own<{ id: string }>("todos.list.create", { title: "Elsewhere" });
  const task = await own<{ id: string }>("todos.item.create", { title: "Write the plan", list: mine.id });
  const beside = await own<{ id: string }>("todos.item.create", { title: "Book the room", list: mine.id });
  await own("calendar.event.create", { title: "Private review", time: { kind: "zoned", start: "2027-06-01T15:00", end: "2027-06-01T15:30", timeZone: "UTC" } });
  const day = { from: "2027-06-01T00:00:00Z", to: "2027-06-02T00:00:00Z" };

  // One item each: Ada's own calendar for free and busy, one list to read, one to-do to read.
  const app = await api.app("Scheduler", ada, { items: [
    item("calendar.calendar", "primary:ada", "read_freebusy"), item("todos.list", mine.id, "read"), item("todos.todo", task.id, "read"),
  ] });

  for (const channel of ["http", "mcp"] as const) await t.test(channel, async () => {
    const call = async (id: string, input: object, who: Headers = app.headers) => {
      if (channel === "http") {
        const response = await api.capability(id, input, who);
        return response.status === 200 ? { value: response.body } : { error: response.body };
      }
      const response = await api.mcp("tools/call", { name: id.replaceAll(".", "_"), arguments: input }, who);
      assert.equal(response.status, 200, JSON.stringify(response.body));
      const result = response.body.result;
      return result.isError ? { error: result.structuredContent } : { value: JSON.parse(result.content[0].text) };
    };
    const asks = async (id: string, input: object, act: string) => {
      const { error } = await call(id, input);
      assert.deepEqual([error?.code, error?.detail?.resolution, error?.detail?.act], ["forbidden", "approve_yourself", act], id);
    };

    // Free and busy of the calendar granted, by its id or as its person's own: spans, and nothing of the event.
    for (const input of [{ calendars: ["primary:ada"] }, { people: ["ada"] }]) {
      const { value, error } = await call("calendar.freebusy.query", { ...input, ...day });
      assert.equal(error, undefined, JSON.stringify(error));
      assert.equal(value.calendars.length, 1);
      assert.deepEqual(value.calendars[0].busy.map((span: object) => Object.keys(span).sort()), [["end", "start"]]);
      assert.ok(!JSON.stringify(value).includes("Private review"));
    }
    // Not another calendar's, alone or beside the one granted, and not the events themselves.
    await asks("calendar.freebusy.query", { calendars: ["primary:bob"], ...day }, "read_freebusy");
    await asks("calendar.freebusy.query", { people: ["ada", "bob"], ...day }, "read_freebusy");
    await asks("calendar.event.list", day, "read");

    // The one list and the one to-do, and not those beside them; reading is not assigning, changing or deleting.
    const access = await call("todos.list.access", { list: mine.id });
    assert.equal(access.error, undefined, JSON.stringify(access.error));
    await asks("todos.list.access", { list: other.id }, "read");
    const read = await call("todos.item.get", { item: task.id });
    assert.equal(read.error, undefined, JSON.stringify(read.error));
    assert.equal(read.value.title, "Write the plan");
    await asks("todos.item.get", { item: beside.id }, "read");
    await asks("todos.item.assign", { item: task.id, to: "bob" }, "assign");
    await asks("todos.item.delete", { item: task.id }, "delete");
    await asks("todos.list.delete", { list: mine.id }, "delete");
  });
});
