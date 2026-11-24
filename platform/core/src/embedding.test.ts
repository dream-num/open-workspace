import assert from "node:assert/strict";
import { test } from "node:test";
import { Ajv } from "ajv";
import { appAudience, appOfAudience, createAppEmbedSession, EMBED_LIMITS, embedRoutes, isAppAudience, isEmbedOrigin, issueEmbedSession } from "./embedding.ts";

const accepts = new Ajv().compile(issueEmbedSession.input);
const picker = { audience: "https://portal.example", entry: "picker", access: "read", resourceIds: [] };

test("a picker can be empty, an editor addresses exactly one resource, and access stays explicit", () => {
  assert.ok(accepts(picker));
  assert.ok(accepts(issueEmbedSession.input.examples[0]));
  assert.ok(accepts({ ...picker, resourceIds: ["first", "second"] }));
  assert.ok(accepts({ ...picker, entry: "editor", access: "edit", resourceIds: ["first"], lifetimeSeconds: 1 }));
  assert.equal(accepts({ ...picker, entry: "editor" }), false);
  assert.equal(accepts({ ...picker, entry: "editor", resourceIds: ["first", "second"] }), false);
  assert.equal(accepts({ ...picker, access: "edit" }), false);
  assert.equal(accepts({ ...picker, resourceIds: ["first", "first"] }), false);
  assert.equal(accepts({ ...picker, userId: "other" }), false);
  assert.equal(accepts({ ...picker, lifetimeSeconds: EMBED_LIMITS.lifetimeSeconds + 1 }), false);
  assert.equal(embedRoutes.page("editor"), "/embed/editor");
  assert.equal(embedRoutes.page("picker"), "/embed/picker");
});

test("both sides use an exact HTTPS origin or an explicit local development origin", () => {
  for (const value of ["https://portal.example", "https://portal.example:8443", "http://localhost:4111", "http://127.0.0.1", "http://[::1]:4411"]) assert.ok(isEmbedOrigin(value), value);
  for (const value of ["*", "null", "data:text/html,Hello", "http://portal.example", "https://user@portal.example", "https://portal.example/", "https://portal.example?mode=1", "https://portal.example#section"]) assert.equal(isEmbedOrigin(value), false, value);
});

test("an app's session names one file, and its audience names the app, never an origin (K5)", () => {
  const accepts = new Ajv().compile(createAppEmbedSession.input);
  for (const example of createAppEmbedSession.input.examples) assert.ok(accepts(example));
  assert.ok(accepts({ fileId: "report", access: "edit", lifetimeSeconds: EMBED_LIMITS.lifetimeSeconds }));
  assert.equal(accepts({}), false);
  assert.equal(accepts({ fileId: "" }), false);
  assert.equal(accepts({ fileId: "report", resourceIds: ["other"] }), false);
  assert.equal(accepts({ fileId: "report", access: "comment" }), false);
  assert.equal(accepts({ fileId: "report", lifetimeSeconds: EMBED_LIMITS.lifetimeSeconds + 1 }), false);
  assert.equal(appAudience("client-1"), "app:client-1");
  assert.equal(appOfAudience("app:client-1"), "client-1");
  assert.equal(appOfAudience("https://portal.example"), undefined);
  for (const value of ["app:", "app", "https://portal.example", 7]) assert.equal(isAppAudience(value), false, String(value));
  // Neither kind of audience passes for the other, so a portal's origin check never admits an app and the reverse.
  assert.equal(isEmbedOrigin(appAudience("client-1")), false);
  assert.equal(embedRoutes.app.startsWith(embedRoutes.page("editor") + "?"), true);
  assert.deepEqual(createAppEmbedSession.channels, ["http", "cli"]);
});
