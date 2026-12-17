import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { gunzipSync } from "node:zlib";
import swagger from "@fastify/swagger";
import { Ajv } from "ajv";
import Fastify from "fastify";
import { routes } from "@open-workspace/core/api";
import type { CapabilityDefinition, JsonSchema } from "@open-workspace/core/capability";
import { WorkspaceError } from "@open-workspace/core/errors";
import { fileEntrySchema } from "@open-workspace/core/files";
import { localizationPreferencesCapabilities } from "@open-workspace/core/localization-settings";
import { subscriptionCapabilities } from "@open-workspace/core/subscription";
import { createRegistry, Picture, type CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import { memoryIdempotency } from "@open-workspace/server-core/idempotency";
import { localIdentity } from "@open-workspace/server-core/identity";
import { serveCapabilities } from "./http.ts";

interface Media {
  schema: JsonSchema;
  example?: unknown;
  examples?: Record<string, { value: unknown; summary?: string }>;
}
interface Operation {
  operationId: string;
  "x-workspace-scopes"?: string[];
  description: string;
  parameters?: { in: string; name: string; schema: JsonSchema; required: boolean }[];
  requestBody: { content: Record<string, Media> };
  responses: Record<number, { content: Record<string, Media> }>;
}
interface Document {
  openapi: string;
  paths: Record<string, { post?: Operation; get?: Operation }>;
}

const json = "application/json";
const specUrl = "/workspace-api/openapi.json";
const base = {
  version: 1, channels: ["http", "mcp", "cli", "automation"], execution: "inline", openWorld: false,
  kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] },
} as const;
const folder: CapabilityDefinition = {
  ...base, acts: [{ act: "create", resource: "drive.folder" }], id: "drive.folder.create", module: "drive", kind: "command", effect: "write", idempotent: false,
  requires: { scopes: ["write"] }, description: "Makes a folder.",
  input: { type: "object", properties: { name: { type: "string" } }, required: ["name"], examples: [{ name: "Plans" }] },
  output: {
    ...fileEntrySchema,
    examples: [{ id: "folder-1", name: "Plans", kind: "folder", parentId: null, createdAt: 1767225600000, modifiedAt: 1767225600000 }],
  },
};
const ajv = new Ajv({ strict: false });

function matches(schema: JsonSchema, value: unknown) {
  const validate = ajv.compile(schema);
  assert.ok(validate(value), JSON.stringify(validate.errors));
}

async function fixtures(t: TestContext, registry: CapabilityRegistry) {
  const app = Fastify();
  t.after(() => app.close());
  await app.register(swagger, { openapi: { info: { title: "Test workspace", version: "0.1.0" } } });
  const { identify } = localIdentity(async () => ({ id: "workspace-1", name: "Test workspace", role: "owner" }));
  serveCapabilities({
    app,
    identify: async (request) => request?.headers.authorization === "Bearer test" ? identify() : undefined,
  }, registry);
  app.get(specUrl, { schema: { hide: true } }, () => app.swagger());
  return {
    app,
    async openapi() {
      const answer = await app.inject({ method: "GET", url: specUrl });
      assert.equal(answer.statusCode, 200);
      return answer.json<Document>();
    },
    invoke(id: string, payload: object, headers?: Record<string, string>) {
      return app.inject({ method: "POST", url: routes.capability(id), payload, headers: { authorization: "Bearer test", ...headers } });
    },
  };
}

test("OpenAPI describes command input, saved results and HTTP refusals", async (t) => {
  const registry = createRegistry({ checkOutputs: true, idempotency: memoryIdempotency() });
  let created = 0;
  registry.register([{
    definition: folder, run: ({ name }) => ({
      id: `folder-${++created}`, name, kind: "folder", parentId: null, createdAt: 1767225600000, modifiedAt: 1767225600000, extra: "preserved",
    }),
  }]);
  const server = await fixtures(t, registry);
  const spec = await server.openapi();
  assert.equal(spec.openapi, "3.0.3");
  const url = routes.capability(folder.id);
  const command = spec.paths[url].post!;
  assert.equal(command.operationId, folder.id);
  assert.equal(command.description, folder.description);
  assert.deepEqual(command["x-workspace-scopes"], folder.requires.scopes);
  const [key] = command.parameters!;
  assert.deepEqual([key.in, key.name, key.required], ["header", "Idempotency-Key", false]);
  matches(key.schema, "folder-create-1");
  const input = command.requestBody.content[json];
  assert.deepEqual(input.example, { name: "Plans" });
  matches(input.schema, input.example);
  const success = command.responses[200].content[json];
  matches(success.schema, success.example);

  const headers = { "Idempotency-Key": "folder-create-1" };
  const first = await server.invoke(folder.id, { name: "Plans" }, headers);
  assert.equal(first.statusCode, 200);
  matches(success.schema, first.json());
  assert.equal(first.json().extra, "preserved");
  const repeat = await server.invoke(folder.id, { name: "Plans" }, headers);
  assert.deepEqual(repeat.json(), first.json());
  assert.equal(created, 1);
  const conflict = await server.invoke(folder.id, { name: "Meetings" }, headers);
  assert.equal(conflict.statusCode, 409);
  assert.equal(conflict.json().code, "conflict");
  matches(command.responses[409].content[json].schema, conflict.json());
  const invalid = await server.invoke(folder.id, {});
  assert.equal(invalid.statusCode, 400);
  assert.equal(invalid.json().code, "invalid_input");
  matches(command.responses[400].content[json].schema, invalid.json());

  const broken = await server.app.inject({ method: "POST", url, payload: "{", headers: { "content-type": json } });
  assert.equal(broken.statusCode, 400);
  matches(command.responses[400].content[json].schema, broken.json());
  const noSession = await server.app.inject({ method: "POST", url, payload: { name: "Plans" } });
  assert.equal(noSession.statusCode, 401);
  matches(command.responses[401].content[json].schema, noSession.json());
  const catalog = await server.app.inject({ method: "GET", url: routes.capabilities, headers: { authorization: "Bearer test" } });
  matches(spec.paths[routes.capabilities].get!.responses[200].content[json].schema, catalog.json());
});

test("CAP-06: scoped availability skips unrelated checks and full catalogs negotiate gzip", async t => {
  const registry = createRegistry();
  let checks = 0;
  registry.register([
    { definition: folder, run: () => ({}), availability: () => { checks++; return { state: "ready" }; } },
    { definition: subscriptionCapabilities.events, run: () => ({}), availability: () => ({ state: "not_configured", reason: "No provider" }) },
  ]);
  const { app, openapi } = await fixtures(t, registry);
  const id = subscriptionCapabilities.events.id;
  const url = routes.capabilities + "?availability=" + [id, "missing.entry.get", id].join(",");
  const headers = { authorization: "Bearer test" };
  assert.equal((await app.inject({ method: "GET", url })).statusCode, 401);
  for (const value of ["", "bad", id + ",", id + "&availability=" + id, Array(51).fill(id).join(",")]) {
    const invalid = await app.inject({ method: "GET", url: routes.capabilities + "?availability=" + value, headers });
    assert.equal(invalid.statusCode, 400);
  }
  const compact = await app.inject({ method: "GET", url, headers });
  assert.deepEqual(compact.json(), [{ id, availability: { state: "not_configured", reason: "No provider" } }]);
  assert.equal(compact.headers["cache-control"], "no-store");
  for (const query of ["ids=" + id, "prefix=" + id.split(".").slice(0, 2).join(".")]) {
    const selected = await app.inject({ method: "GET", url: routes.capabilities + "?" + query, headers });
    assert.deepEqual(selected.json().map((entry: CapabilityDefinition) => entry.id), [id]);
    assert.deepEqual(selected.json()[0].input, subscriptionCapabilities.events.input);
  }
  assert.equal(checks, 0);
  const operation = (await openapi()).paths[routes.capabilities].get!;
  assert.ok(operation.parameters?.some(p => p.in === "query" && p.name === "availability"));
  matches(operation.responses[200].content[json].schema, compact.json());
  const full = (encoding: string) => app.inject({ method: "GET", url: routes.capabilities, headers: { ...headers, "accept-encoding": encoding } });
  const plain = await full("br, gzip;q=0");
  assert.equal(plain.headers["content-encoding"], undefined);
  const compressed = await full("gzip, deflate, br");
  assert.equal(compressed.headers["content-encoding"], "gzip");
  assert.match(String(compressed.headers.vary), /Accept-Encoding/);
  assert.deepEqual(JSON.parse(gunzipSync(compressed.rawPayload).toString()), plain.json());
  assert.equal(checks, 2);
});

test("OpenAPI demonstrates following an event cursor even after an empty page", async (t) => {
  const registry = createRegistry({ checkOutputs: true });
  const definition = subscriptionCapabilities.events;
  registry.register([{
    definition,
    run({ after }) {
      if (!after) return { events: [], cursor: "event-1", more: true };
      if (after === "event-1") return { events: [], cursor: "event-2", more: false };
      throw new WorkspaceError("precondition_failed", "The cursor has expired.");
    },
  }]);
  const server = await fixtures(t, registry);
  const spec = await server.openapi();
  const operation = spec.paths[routes.capability(definition.id)].post!;
  assert.match(operation.description, /even if events is empty/);
  const input = operation.requestBody.content[json];
  const output = operation.responses[200].content[json];
  const requests = Object.values(input.examples!).map((example) => example.value as object);
  requests.forEach((request) => matches(input.schema, request));
  Object.values(output.examples!).forEach((example) => matches(output.schema, example.value));

  const first = await server.invoke(definition.id, requests[0]);
  assert.equal(first.statusCode, 200);
  matches(output.schema, first.json());
  assert.equal(first.json().more, true);
  assert.deepEqual(requests[1], { limit: 1, after: first.json().cursor });
  const second = await server.invoke(definition.id, requests[1]);
  assert.equal(second.statusCode, 200);
  matches(output.schema, second.json());
  assert.equal(second.json().more, false);
  const expired = await server.invoke(definition.id, { after: "expired" });
  assert.equal(expired.statusCode, 412);
  matches(operation.responses[412].content[json].schema, expired.json());
});

test("OpenAPI distinguishes PNG bytes and a queued task from JSON capability results", async (t) => {
  const task = subscriptionCapabilities.test;
  const queued = {
    id: "task-1", kind: "workspace.capability.run", queue: "capabilities", state: "queued", priority: "interactive",
    workspace: "workspace-1", attempts: 0, maxAttempts: 3, createdAt: 1767225600000, actor: { id: "user-1", name: "Sam", kind: "person" },
    callback: { subscription: "subscription-1" },
  };
  const registry = createRegistry({ checkOutputs: true, async defer() { return queued; } });
  const png = "office.page.render";
  const bytes = Uint8Array.of(137, 80, 78, 71);
  registry.register([
    { definition: task, run() { assert.fail("The HTTP request should enqueue the task."); } },
    {
      definition: {
        ...base, acts: [{ act: "preview", resource: "office.input" }], id: png, module: "office", description: "Draws the preview as a PNG.",
        input: { type: "object" }, output: { type: "string", description: "A PNG picture." },
      },
      run: () => new Picture(bytes, "image/png"),
    },
  ]);
  const server = await fixtures(t, registry);
  const spec = await server.openapi();
  const render = spec.paths[routes.capability(png)].post!;
  assert.deepEqual(render.responses[200].content, { "image/png": { schema: { type: "string", format: "binary" } } });
  const picture = await server.invoke(png, {});
  assert.equal(picture.statusCode, 200);
  assert.equal(picture.headers["content-type"], "image/png");
  assert.deepEqual(picture.rawPayload, Buffer.from(bytes));

  const taskCall = spec.paths[routes.capability(task.id)].post!;
  const input = { id: "subscription-1", callback: "https://example.test/callback" };
  matches(taskCall.requestBody.content[json].schema, input);
  const answer = await server.invoke(task.id, input);
  assert.equal(answer.statusCode, 200);
  const success = taskCall.responses[200].content[json];
  matches(success.schema, success.example);
  matches(success.schema, answer.json());
  assert.deepEqual(answer.json(), queued);
});

test("OpenAPI labels generated JSON shapes and uses examples from owning schemas", async (t) => {
  const registry = createRegistry();
  const definition = localizationPreferencesCapabilities.update;
  registry.register([{ definition, run() { assert.fail("This test only describes the capability."); } }]);
  const server = await fixtures(t, registry);
  const spec = await server.openapi();
  const update = spec.paths[routes.capability(definition.id)].post!;
  const input = update.requestBody.content[json];
  const example = input.examples!.shape;
  assert.equal(example.summary, "Illustrative JSON shape");
  assert.deepEqual(example.value, { changes: { uiLocale: { value: "en-US", expectedVersion: 0 } } });
  matches(input.schema, example.value);
  const output = update.responses[200].content[json];
  assert.equal(output.examples!.shape.summary, "Illustrative JSON shape");
  matches(output.schema, output.examples!.shape.value);
});
