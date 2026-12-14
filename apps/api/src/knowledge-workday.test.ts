import assert from "node:assert/strict";
import { test } from "node:test";
import type { KnowledgeSearchPage } from "@open-workspace/core/knowledge";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer, type Headers } from "./testing.ts";

test("built-in Chat serves people with Knowledge, Office and external services left out (AT-25)", async t => {
  const api = await accountsServer(t, { WORKSPACE_MODULES: "organization,authorization,localization,files,drive,chat" });
  const ada = await api.person("ada", "member"), bob = await api.person("bob", "member");
  const room = await api.capability("chat.conversation.create", { kind: "space", name: "Launch", people: ["bob"] }, ada);
  assert.equal(room.status, 200);
  const conversation = room.body.id;
  const post = await api.capability("chat.message.send", { conversation, text: "Glacierworkday" }, ada);
  assert.equal(post.status, 200);
  const page = await api.capability("chat.message.list", { conversation, limit: 10 }, bob);
  assert.equal(page.status, 200);
  assert.ok(page.body.messages.some((entry: { id: string }) => entry.id === post.body.id));
  const search = await api.capability("knowledge.search", { query: "Glacierworkday" }, bob);
  assert.equal(search.status, 404);
});

for (const engine of ["sqlite", "postgres"] as const) test(engine + ": global search rechecks shared lists alongside private results after revocation (KAT-01)", async t => {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  const api = await accountsServer(t, {
    WORKSPACE_MODULES: "organization,authorization,localization,calendar,todos,knowledge",
    WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50", WORKSPACE_SEARCH_ENGINE: "database",
    ...(pg && { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() }),
  }).finally(() => { if (pg) t.after(() => pg.stop()); });
  const ada = await api.person("ada", "member", "default", 180_000);
  const bob = await api.person("bob", "member", "default", 180_000);
  const ok = async (operation: string, input: object, person: Headers = ada) => {
    const result = await api.capability(operation, input, person);
    assert.equal(result.status, 200, operation + " " + JSON.stringify(result.body));
    return result.body;
  };
  const query = "Glacierworkday";
  const list = (await ok("todos.list.create", { title: "Team" })).id;
  const shared = await ok("todos.item.create", { list, title: query });
  const secret = await ok("todos.item.create", { title: query });
  const mine = await ok("todos.item.create", { title: query }, bob);
  const time = { kind: "instant", start: "2031-05-01T09:00:00.000Z", end: "2031-05-01T09:30:00.000Z" };
  const event = async (person: Headers) => {
    const calendar = (await ok("calendar.calendar.list", {}, person))[0].id;
    return ok("calendar.event.create", { calendar, title: query, time }, person);
  };
  const privateEvent = await event(ada), myEvent = await event(bob);
  async function ids(person: Headers) {
    const hits: KnowledgeSearchPage = await ok("knowledge.search", { query, ranking: "keyword" }, person);
    assert.ok(!hits.unavailableModules?.length && !hits.nextCursor);
    return hits.passages.map(p => p.resource.id).sort();
  }
  await t.waitFor(async () => {
    assert.deepEqual(await ids(ada), [secret.id, shared.id, privateEvent.id].sort());
    assert.deepEqual(await ids(bob), [mine.id, myEvent.id].sort());
  }, { timeout: 20_000 });
  const subject = { kind: "user", id: "bob" };
  await ok("todos.list.share", { list, subject, level: "read" });
  assert.deepEqual(await ids(bob), [mine.id, myEvent.id, shared.id].sort());
  await ok("todos.list.unshare", { list, subject });
  assert.deepEqual(await ids(bob), [mine.id, myEvent.id].sort());
  assert.equal((await api.capability("todos.item.get", { item: shared.id }, bob)).status, 404);
});
