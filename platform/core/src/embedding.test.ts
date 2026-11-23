import assert from "node:assert/strict";
import { test } from "node:test";
import { Ajv } from "ajv";
import { EMBED_LIMITS, embedRoutes, isEmbedOrigin, issueEmbedSession } from "./embedding.ts";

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
