import assert from "node:assert/strict";
import type { NotificationPage } from "@open-workspace/core/notification";
import type { StoredNotification } from "@open-workspace/notifications-server/repository";
import type { RequestRecord } from "@open-workspace/server-core/requests/repository";
import { copilotScenario } from "./copilot-testing.ts";
import { accountsServer } from "./testing.ts";

copilotScenario("the inbox resolves its agent after a rename, including old requests, without attributing another sender's work to it", async (context, db) => {
  const { capability, database, person, server } = await accountsServer(context, { ...db,
    WORKSPACE_MODULES: "files,drive,admin,organization,authorization,localization,calendar,todos,models,copilot,notifications" });
  const bob = await person("bob", "owner");
  const grace = await person("grace", "member");
  const read = async <T>(name: string, input: object, who = bob): Promise<T> => {
    const response = await capability(name, input, who);
    assert.equal(response.status, 200, `${name}: ${JSON.stringify(response.body)}`);
    return response.body as T;
  };
  const agent = await read<{ id: string; name: string; version: number }>("copilot.agent.get", {});
  const other = await read<{ id: string }>("copilot.agent.get", {}, grace);
  const at = Date.now();
  const inbox = (id: string, entry: Pick<StoredNotification, "app" | "category" | "key" | "title"> & Partial<StoredNotification>) =>
    database.notifications.add({ id, workspace: "default", user: "bob", at, urgency: "normal", ...entry });
  const asker = { id: "bob", name: "Bob", kind: "person" };
  // Pre-upgrade requests kept the visible name alone in the notification. All three apps used the same name.
  for (const [id, client, grant] of [["own", "agent:" + agent.id, ""], ["other", "agent:" + other.id, ""], ["company", "company-workflow", "company-grant"]]) {
    const request: RequestRecord = { id, workspace: "default", key: id, kind: "confirmation", state: "waiting", asker,
      app: { client, name: agent.name, grant }, route: [["person:bob"]], stage: 0, lifeMs: 60_000, createdAt: at, expiresAt: at + 60_000 };
    await database.work.requests.add(request);
    await inbox(id, { app: "requests", category: "request", key: `request:${id}:stage:0`, actor: asker,
      resource: { type: "workspace.request", id }, title: { id: "notifications.request.asked", params: { kind: "confirmation", who: agent.name, name: "", named: "no" } } });
  }
  await inbox("recorded", { app: "requests", category: "request", key: "request:archived:stage:0", actor: asker,
    resource: { type: "workspace.request", id: "archived" }, title: { id: "notifications.request.asked", params: {
      kind: "confirmation", who: agent.name, name: "", named: "no", client: "agent:" + agent.id } } });
  const conversation = { app: "copilot", category: "message", link: "/#/chat/agent" };
  await inbox("work", { ...conversation, key: "copilot.private:bob:report", title: { id: "copilot.notify.conversation.work" } });
  await inbox("due", { ...conversation, key: "copilot.private:bob:due", title: { id: "copilot.notify.conversation.due" } });
  await inbox("foreign", { ...conversation, key: "copilot.private:grace:due", title: { id: "copilot.notify.conversation.due" } });
  await inbox("failed", { app: "copilot", category: "reminder", key: "copilot.failure:blocked",
    title: { id: "copilot.notify.failure.unreadable", params: { agent: agent.name, subject: "Budget" } } });
  const report = await read<{ id: string }>("todos.item.create", { title: "Report" });
  const task = { app: "todos", category: "assignment", resource: { type: "todos.item", id: report.id } };
  await inbox("draft", { ...task, key: `todos:${report.id}:draft:1`, title: { id: "todos.notify.draft", params: { agent: agent.name, title: "Report" } } });
  await inbox("assigned", { ...task, key: `todos:${report.id}:assigned`, actor: { id: "grace", name: "Grace" },
    title: { id: "todos.notify.assigned", params: { actor: { person: "grace" }, title: "Report" } } });
  await inbox("chat", { app: "chat", category: "message", key: "chat:human", actor: { id: "grace", name: agent.name }, title: { id: "notifications.test.title" } });

  const name = "Juniper", face = { shape: "mug", color: "#a14ed1", eyes: "#122334" };
  await read("copilot.agent.update", { expectedVersion: agent.version, name, face });
  const page = await read<NotificationPage>("notifications.notification.list", { limit: 25 });
  const notice = (id: string) => page.notifications.find(row => row.id === id)!;
  for (const [id, state] of [["own", "waiting"], ["recorded", "waiting"], ["draft", "waiting"], ["due", "waiting"], ["work", "done"], ["failed", "blocked"]]) {
    assert.deepEqual(notice(id).personalAgent, { id: agent.id, name, face, state, owner: { kind: "person", id: "bob", name: "bob", state: "active" } }, id);
  }
  assert.equal(notice("own").title, "Juniper asks you to confirm an act");
  const image = (color: string) => server.app.inject({ method: "GET", url: "/workspace-api/agent-faces/v1/mug/" + color + "/122334/waiting.png" });
  const still = await image("a14ed1");
  assert.equal(still.statusCode, 200);
  assert.equal(still.headers["content-type"], "image/png");
  assert.deepEqual([...still.rawPayload.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  assert.deepEqual([still.rawPayload.readUInt32BE(16), still.rawPayload.readUInt32BE(20)], [96, 96]);
  assert.deepEqual((await image("a14ed1")).rawPayload, still.rawPayload);
  assert.notDeepEqual((await image("ff0011")).rawPayload, still.rawPayload);
  assert.equal((await image("bob")).statusCode, 400);
  assert.equal(notice("failed").title, "Juniper could not read Budget");
  for (const id of ["other", "company", "foreign", "assigned", "chat"]) assert.equal(notice(id).personalAgent, undefined, id);
  assert.equal(notice("company").title, agent.name + " asks you to confirm an act");
  assert.equal(notice("chat").actor?.id, "grace");
  assert.equal((await read<NotificationPage>("notifications.notification.list", {}, grace)).notifications.some(row => row.id === "own"), false);
});
