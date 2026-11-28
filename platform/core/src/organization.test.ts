import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import fastify from "fastify";
import { createInvitationInput, invitationAnswerSchema, invitationArrival } from "./organization.ts";

/** Validate the wire contract with the HTTP server's schema compiler, without a running listener. */
function statusFor(context: TestContext, schema: object) {
  const server = fastify({ ajv: { customOptions: { removeAdditional: false, coerceTypes: false } } });
  context.after(() => server.close());
  server.post("/", { schema: { body: schema } }, async () => ({ ok: true }));
  return async (payload: object) => (await server.inject({ method: "POST", url: "/", payload })).statusCode;
}

test("a partner invitation names a document or a Chat space within the organization being joined", async (context) => {
  const status = statusFor(context, createInvitationInput);
  const email = "partner@example.test";
  assert.equal(await status({ email }), 200);
  for (const type of ["drive.file", "chat.conversation"]) {
    assert.equal(await status({ email, role: "member", link: true, destination: { type, id: "sample" } }), 200);
  }
  for (const destination of [
    { type: "calendar.event", id: "meeting" }, { type: "drive.file", id: "" },
    { type: "drive.file", id: "sample", workspace: "another-organization" }, { url: "https://example.test" },
  ]) assert.equal(await status({ email, destination }), 400);
});

test("only acceptance can carry a destination and an ordinary invitation needs none", async (context) => {
  const status = statusFor(context, invitationAnswerSchema);
  const workspace = { id: "studio", name: "Studio", role: "member" };
  const destination = { type: "drive.file", id: "guide" };
  assert.equal(await status({ workspace }), 200);
  assert.equal(await status({ workspace, destination }), 200);
  assert.equal(await status({ workspace: null }), 200);
  assert.equal(await status({ workspace: null, destination }), 400);
  assert.equal(await status({ workspace, destination, link: "one-use-link" }), 400);
});

test("the short welcome reads only its own current destination", async (context) => {
  const ask = statusFor(context, invitationArrival.input);
  const answer = statusFor(context, invitationArrival.output);
  assert.equal(await ask({}), 200);
  for (const key of ["workspace", "user", "invitation"]) assert.equal(await ask({ [key]: "other" }), 400);
  assert.equal(await answer({ workspace: "joined" }), 200);
  assert.equal(await answer({}), 400);
  assert.equal(await answer({ workspace: "joined", destination: { type: "chat.conversation", id: "shared" } }), 200);
  assert.equal(await answer({ workspace: "joined", destination: { type: "drive.file", id: "guide", title: "Private" } }), 400);
});
