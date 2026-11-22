import assert from "node:assert/strict";
import { test } from "node:test";
import swagger from "@fastify/swagger";
import { Ajv } from "ajv";
import fastify from "fastify";
import type { CapabilityDefinition } from "@open-workspace/core/capability";
import { WorkspaceError } from "@open-workspace/core/errors";
import { createRegistry, type Capability } from "@open-workspace/server-core/capabilities";
import type { ServerContext } from "@open-workspace/server-core/module";
import { describeCapabilities, exampleOf, serveCapabilities, type OpenApiDocument } from "./http.ts";

/*
 * The capabilities over HTTP and the description programs are written from (X3, AGF-002, AGF-019): each operation
 * named by its capability, with its examples, the Idempotency-Key a command takes, and every refusal it can answer
 * with; a refusal on the wire with its detail, hint and whether to retry.
 */

const definition = (overrides: Partial<CapabilityDefinition>): CapabilityDefinition => ({
  id: "notes.note.add", version: 1, module: "notes", kind: "command", effect: "write", idempotent: false, openWorld: false, execution: "inline",
  description: "Adds a note to a folder of notes. Answers with the note and its id.", channels: ["http", "mcp", "cli", "automation"], requires: { scopes: ["write"] },
  input: {
    type: "object", required: ["folderId", "text"], additionalProperties: false,
    properties: { folderId: { type: "string" }, text: { type: "string", minLength: 1 }, color: { enum: ["red", "blue"] } },
  },
  output: { type: "object", required: ["id"], properties: { id: { type: "string" }, text: { type: "string" } } },
  ...overrides,
});

async function server(capabilities: Capability[]) {
  const app = fastify();
  await app.register(swagger, { openapi: { info: { title: "Test", version: "0.0.0" } } });
  const registry = createRegistry();
  registry.register(capabilities);
  const principal = { user: { id: "u1", name: "Ada" }, kind: "person" as const, scopes: ["read", "write"] as ("read" | "write")[], workspace: { id: "default", name: "Test", role: "owner" as const } };
  serveCapabilities({ app, identify: async () => principal } as unknown as ServerContext, registry);
  app.get("/openapi.json", () => describeCapabilities(app.swagger() as unknown as OpenApiDocument, registry.definitions(), "1.2.3"));
  await app.ready();
  return app;
}

test("the description names each operation by its capability, with examples, its key and every refusal (X3)", async (context) => {
  const app = await server([
    { definition: definition({ examples: [{ summary: "A note in red", input: { folderId: "f1", text: "Buy milk", color: "red" }, output: { id: "n1", text: "Buy milk" } }] }), run: () => ({ id: "n1" }) },
    { definition: definition({ id: "notes.note.count", kind: "query", effect: "none", idempotent: true, input: { type: "object", properties: {} }, output: { type: "integer" }, errors: ["precondition_failed"] }), run: () => 1 },
  ]);
  context.after(() => app.close());
  const document = (await app.inject("/openapi.json")).json() as OpenApiDocument;
  assert.equal(document.info.version, "1.2.3");
  assert.deepEqual(Object.keys(document.components?.schemas ?? {}), ["Error"]);
  const add = document.paths["/workspace-api/capabilities/notes.note.add"].post;
  assert.equal(add.operationId, "notes.note.add");
  assert.deepEqual(add["x-open-workspace"], {
    capability: "notes.note.add", version: 1, kind: "command", effect: "write", idempotent: false, execution: "inline", openWorld: false,
    channels: ["http", "mcp", "cli", "automation"], scopes: ["write"],
  });
  assert.deepEqual((add.parameters as { name: string; in: string }[]).map(({ name, in: where }) => `${where} ${name}`), ["header Idempotency-Key"]);
  assert.deepEqual(add.requestBody?.content?.["application/json"].examples, { example1: { summary: "A note in red", value: { folderId: "f1", text: "Buy milk", color: "red" } } });
  const responses = add.responses as Record<string, { content: Record<string, { schema: unknown; examples?: Record<string, { value: { code?: string } }> }>; headers?: object }>;
  // A field that names something may not find it, and a command's key may have been used for another call.
  assert.deepEqual(Object.keys(responses), ["200", "400", "401", "403", "404", "409", "429", "500", "503"]);
  assert.deepEqual(responses[200].content["application/json"].examples, { example1: { summary: "A note in red", value: { id: "n1", text: "Buy milk" } } });
  assert.deepEqual(Object.keys(responses[403].content["application/json"].examples ?? {}), ["forbidden", "not_enabled"]);
  assert.deepEqual(responses[503].content["application/json"].schema, { $ref: "#/components/schemas/Error" });
  assert.ok(responses[429].headers, "a limit reached says when to send it again");
  // A query takes no key; the refusals a capability names are there too; an example is made from the schema when none is given.
  const count = document.paths["/workspace-api/capabilities/notes.note.count"].post;
  assert.deepEqual(count.parameters, []);
  assert.deepEqual(Object.keys(count.responses ?? {}), ["200", "400", "401", "403", "412", "429", "500", "503"]);
  assert.deepEqual(count.requestBody?.content?.["application/json"].examples, { example1: { summary: "An input its schema allows", value: {} } });
  // Every example given fits its schema.
  const ajv = new Ajv({ allowUnionTypes: true, strict: false });
  const given = add.requestBody?.content?.["application/json"].examples as Record<string, { value: unknown }>;
  assert.ok(ajv.validate(definition({}).input, given.example1.value));
});

test("an example made from a schema takes its values, defaults and required fields", () => {
  const schema = definition({}).input;
  const made = exampleOf(schema);
  assert.deepEqual(made, { folderId: "f_2Jq8sYbW", text: "text" });
  assert.ok(new Ajv({ allowUnionTypes: true, strict: false }).validate(schema, made));
  assert.deepEqual(exampleOf({ type: "object", required: ["at", "hook", "tags", "n"], properties: {
    at: { type: "string", format: "date-time" }, hook: { type: "string", format: "uri" }, tags: { type: "array", minItems: 1, items: { enum: ["a", "b"] } }, n: { type: ["integer", "null"], minimum: 3 },
  } }), { at: "2026-11-22T09:00:00Z", hook: "https://example.com/hooks/workspace", tags: ["a"], n: 3 });
});

test("a refusal carries what is at fault, what to do and whether to retry, and a limit says when (AGF-019)", async (context) => {
  const app = await server([
    { definition: definition({}), run: () => ({ id: "n1" }) },
    { definition: definition({ id: "notes.note.busy" }), run: () => { throw new WorkspaceError("rate_limited", "Too many notes at once.", { retryAfter: 2.5 }); } },
  ]);
  context.after(() => app.close());
  const post = (id: string, payload: object, headers: Record<string, string> = {}) => app.inject({ method: "POST", url: `/workspace-api/capabilities/${id}`, payload, headers });
  const invalid = await post("notes.note.add", { folderId: "f1", color: "green" });
  assert.equal(invalid.statusCode, 400);
  assert.deepEqual(invalid.json(), {
    code: "invalid_input", message: "text is needed. color must be one of red, blue.", detail: { fields: ["text", "color"], allowed: { color: ["red", "blue"] } },
    hint: "Send it again with the fields fixed; the input's schema is in the catalog entry of `notes.note.add`.", retryable: false,
  });
  const busy = await post("notes.note.busy", { folderId: "f1", text: "x" });
  assert.equal(busy.statusCode, 429);
  assert.equal(busy.headers["retry-after"], "3");
  assert.deepEqual(busy.json(), { code: "rate_limited", message: "Too many notes at once.", retryable: true, retryAfter: 2.5 });
  const badKey = await post("notes.note.add", { folderId: "f1", text: "x" }, { "idempotency-key": "has spaces" });
  assert.deepEqual(badKey.json(), { code: "invalid_input", message: "An Idempotency-Key is 1 to 200 letters, digits and the marks - _ . : /.", detail: { fields: ["Idempotency-Key"] }, retryable: false });
});
