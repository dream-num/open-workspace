import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { routes } from "@open-workspace/core/api";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer } from "./testing.ts";

async function moveIntoChatFolder(context: TestContext, url?: string) {
  const { capability, call, database, person } = await accountsServer(context, {
    WORKSPACE_MODULES: "files,drive,organization,authorization,admin,chat",
    ...(url ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: url } : {}),
  });
  const ada = await person("ada", "member");
  const grace = await person("grace", "member");
  const chat = database.chat;
  await chat.putConversation({ workspace: "default", id: "room", kind: "space", name: "Planning", allowsGuests: false, discoverable: false,
    settings: { membersMayAdd: true, everyone: "members" }, createdBy: "ada", createdAt: 1, changedAt: 1, lastPosition: 0, lastActivityAt: 1, version: 1 });
  const member = { workspace: "default", conversation: "room", user: "grace", role: "member", state: "active", firstPosition: 0,
    history: { mode: "all" }, addedAt: 1, notify: "default", muted: false, starred: false, changedAt: 1 } as const;
  await chat.atomically("default", (store) => store.putMember(member));
  const folder = await call("POST", routes.files, { kind: "folder", name: "Planning", parentId: null }, ada);
  assert.equal(folder.status, 201, JSON.stringify(folder.body));
  const grant = await capability("drive.access.grant", { id: folder.body.id, subject: { kind: "chat.conversation", id: "room" }, role: "editor" }, ada);
  assert.equal(grant.status, 200, JSON.stringify(grant.body));
  const move = async (name: string) => {
    const file = await call("POST", routes.files, { kind: "folder", name, parentId: null }, grace);
    assert.equal(file.status, 201);
    const result = await call("PATCH", routes.file(file.body.id), { parentId: folder.body.id }, grace);
    return { result, file: (await call("GET", routes.file(file.body.id), undefined, grace)).body };
  };
  const allowed = await move("Before leaving");
  assert.equal(allowed.result.status, 200, JSON.stringify(allowed.result.body));
  assert.equal(allowed.file.parentId, folder.body.id);
  await chat.atomically("default", (store) => store.putMember({ ...member, state: "left", changedAt: 2 }));
  const denied = await move("After leaving");
  assert.equal(denied.result.status, 404, JSON.stringify(denied.result.body));
  assert.equal(denied.file.parentId, null);
}

test("sqlite: a move into a shared Chat folder follows current conversation membership (CHAT-041)", (context) => moveIntoChatFolder(context));
test("postgres: a move into a shared Chat folder follows current conversation membership (CHAT-041)", { skip: !process.env.WORKSPACE_TEST_DATABASE_URL }, async (context) => {
  const postgres = await startTestPostgres();
  context.after(() => postgres.stop());
  await moveIntoChatFolder(context, await postgres.database());
});
