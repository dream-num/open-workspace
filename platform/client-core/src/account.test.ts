import assert from "node:assert/strict";
import { test } from "node:test";
import type { Session } from "@open-workspace/core/api";
import { fileIdInRoute } from "@open-workspace/core/navigation";
import { createSessionReader, invitationRoute } from "./account.ts";

const methods: Session["methods"] = [{ id: "oidc", kind: "oidc", name: "Directory" }];
const signedIn = (id: string): Session => ({
  methods,
  principal: {
    user: { id: "person", name: "Person" }, kind: "person", scopes: ["read", "write"],
    workspace: { id, name: id, role: "member" },
  },
});

test("a temporary session error keeps the workspace open and the next call can recover", async () => {
  const responses = [
    () => Promise.resolve(Response.json(signedIn("first"))),
    () => Promise.reject(new Error("Network unavailable")),
    () => Promise.resolve(new Response(null, { status: 503 })),
    () => Promise.resolve(new Response("temporarily unavailable")),
    () => Promise.resolve(Response.json(signedIn("second"))),
    () => Promise.resolve(new Response(null, { status: 401 })),
  ];
  const reader = createSessionReader(() => responses.shift()!());
  assert.deepEqual(await reader.read(), signedIn("first"));
  const checked = reader.refresh();
  const shown = reader.read();
  assert.equal(await checked, undefined);
  assert.deepEqual(await shown, signedIn("first"));
  assert.deepEqual(await reader.read(), signedIn("first"));
  assert.deepEqual(await reader.read(), signedIn("first"));
  assert.deepEqual(await reader.read(), signedIn("second"));
  assert.deepEqual(await reader.refresh(), { principal: null, methods });
});

test("a stale session response cannot restore an identity after sign-out", async () => {
  let answer!: (response: Response) => void;
  const older = new Promise<Response>((resolve) => { answer = resolve; });
  const responses = [older, Promise.resolve(Response.json({ principal: null, methods }))];
  const reader = createSessionReader(() => responses.shift()!);
  const beforeSignOut = reader.read();
  const signedOut = await reader.refresh();
  answer(Response.json(signedIn("first")));
  assert.deepEqual(signedOut, { principal: null, methods });
  assert.deepEqual(await beforeSignOut, signedOut);
  assert.deepEqual(await reader.read(), signedOut);
});

test("revalidate keeps the cached reference when unchanged and reports true when modelsConfigured flips", async () => {
  const withoutModel: Session = { ...signedIn("first"), modelsConfigured: false };
  const withModel: Session = { ...signedIn("first"), modelsConfigured: true };
  const responses = [
    () => Promise.resolve(Response.json(withoutModel)),
    () => Promise.resolve(Response.json(withoutModel)),
    () => Promise.resolve(Response.json(withModel)),
  ];
  const reader = createSessionReader(() => responses.shift()!());
  assert.equal(await reader.revalidate(), false);
  const initial = await reader.read();
  assert.equal(initial?.modelsConfigured, false);
  assert.equal(await reader.revalidate(), false);
  assert.equal(await reader.read(), initial);
  assert.equal(await reader.revalidate(), true);
  const updated = await reader.read();
  assert.notEqual(updated, initial);
  assert.equal(updated?.modelsConfigured, true);
});

test("an invitation uses only an encoded resource in the organization that was joined", () => {
  const workspace = { id: "target", name: "Target", role: "member" as const };
  const id = "notes/a%2Fb?#remote";
  const file = invitationRoute({ workspace, destination: { type: "drive.file", id } }, workspace.id);
  assert.equal(file, "/file/notes%2Fa%252Fb%3F%23remote");
  assert.equal(fileIdInRoute(file.slice("/file/".length)), id);
  assert.equal(invitationRoute({ workspace, destination: { type: "chat.conversation", id: "//elsewhere.test" } }, workspace.id), "/chat/c/%2F%2Felsewhere.test");
  assert.equal(invitationRoute({ workspace, destination: { type: "drive.file", id } }, "previous"), "/");
  assert.equal(invitationRoute({ workspace }, workspace.id), "/");
  assert.equal(invitationRoute({ workspace: null }, workspace.id), "/");
});
