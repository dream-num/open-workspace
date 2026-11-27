import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { accountsServer } from "./testing.ts";

async function setup(context: TestContext) {
  const { capability, database } = await accountsServer(context, {
    WORKSPACE_AUTH: "local", WORKSPACE_TESTING: "1", WORKSPACE_WORKER: "embedded",
    WORKSPACE_WORKER_INTERVAL: "50", WORKSPACE_MODULES: "admin,models,modelsfixture",
  });
  const call = (id: string, input: object = {}) => capability(id, input, {});
  const made = await call("models.connection.create", { preset: "openai-compatible", address: "https://provider.example/v1", key: "fixture-key" });
  assert.equal(made.status, 200);
  return { call, database, id: made.body.id as string, version: made.body.version as number };
}

const catalog = () => Response.json({ data: [{ id: "gpt-4.1", context_length: 32_000 }] });

function pauseProvider(context: TestContext) {
  let started!: () => void;
  let answer!: (response: Response) => void;
  const requested = new Promise<void>((resolve) => { started = resolve; });
  const response = new Promise<Response>((resolve) => { answer = resolve; });
  context.mock.method(globalThis, "fetch", () => { started(); return response; });
  return { requested, answer };
}

for (const action of ["remove", "update"] as const) {
  test(`a provider test cannot publish results after an administrator chooses to ${action} the connection`, { timeout: 10_000 }, async (context) => {
    const { call, database, id, version } = await setup(context);
    const provider = pauseProvider(context);
    const testConnection = call("models.connection.test", { id });
    await provider.requested;
    const change = action === "remove" ? { id } : { id, expectedVersion: version, address: "https://changed.example/v1", key: "next-fixture-key" };
    assert.equal((await call(`models.connection.${action}`, change)).status, 200);
    provider.answer(catalog());
    assert.equal((await testConnection).status, action === "remove" ? 404 : 409);
    const current = await database.models.connection(id);
    if (action === "remove") assert.equal(current, undefined);
    else {
      assert.equal(current?.address, change.address);
      assert.equal(current?.version, version + 1);
      assert.equal(current?.health, undefined);
    }
    assert.deepEqual(await database.models.models(id), []);
    const events = await call("admin.event.list", { type: "models.connection.changed" });
    assert.deepEqual(events.body.map((event: { data: { change: string } }) => event.data.change).sort(),
      ["created", action === "remove" ? "removed" : "updated"]);
  });
}

test("a provider refresh preserves corrections made while its catalog was in flight", { timeout: 10_000 }, async (context) => {
  const { call, database, id } = await setup(context);
  const first = context.mock.method(globalThis, "fetch", catalog);
  assert.equal((await call("models.connection.test", { id })).body.ok, true);
  first.mock.restore();
  const provider = pauseProvider(context);
  const refresh = call("models.connection.test", { id });
  await provider.requested;
  const edits = { name: "Local model", enabled: false, capabilities: ["tools"], price: { input: 5, output: 12 }, contextLength: 12_000 };
  assert.equal((await call("models.model.update", { connection: id, model: "gpt-4.1", ...edits })).status, 200);
  provider.answer(catalog());
  assert.equal((await refresh).body.ok, true);
  assert.deepEqual(await database.models.models(id), [{ connection: id, model: "gpt-4.1", corrected: true, ...edits }]);
});

test("connection health retains safe diagnostics when a provider returns private text", async (context) => {
  const { call, database, id } = await setup(context);
  const marker = "fixture-key";
  const provider = context.mock.method(globalThis, "fetch", catalog);
  await call("models.connection.test", { id });
  const faults: [() => Response, string][] = [
    [() => new Response("", { status: 400, statusText: marker }), "The provider did not accept the request (400)."],
    [() => new Response(marker), "The provider returned an invalid model list."],
    [() => Response.json({ error: marker }), "The provider returned an invalid model list."],
    [() => { throw new Error(marker); }, "The provider could not be reached."],
  ];
  for (const [fault, message] of faults) {
    provider.mock.mockImplementation(fault);
    const tested = await call("models.connection.test", { id });
    assert.equal(tested.status, 200);
    assert.deepEqual([tested.body.ok, tested.body.message, tested.body.connection.health.message], [false, message, message]);
    assert.equal((await database.models.connection(id))?.health?.message, message);
    assert.ok(!JSON.stringify((await call("models.connection.list")).body).includes(marker));
    assert.deepEqual((await database.models.models(id)).map((model) => model.model), ["gpt-4.1"]);
  }
});

test("a rejected model call keeps provider error text out of its answer and usage", async (context) => {
  const { call, database, id } = await setup(context);
  const provider = context.mock.method(globalThis, "fetch", catalog);
  await call("models.connection.test", { id });
  assert.equal((await call("models.default.set", { kind: "chat", model: { connection: id, model: "gpt-4.1" } })).status, 200);
  assert.equal((await call("models.feature.enable", { feature: "modelsfixture.summaries", expectedVersion: 0 })).status, 200);
  const prompt = "private-fixture-prompt";
  provider.mock.mockImplementation(() => Response.json({ error: { message: "fixture-key " + prompt, type: "invalid_request_error" } }, { status: 400 }));
  const refused = await call("modelsfixture.text.summarize", { text: prompt });
  assert.equal(refused.status, 503);
  const safe = "The provider did not accept the request (400).";
  assert.ok(refused.body.message.endsWith(safe));
  const usage = (await call("models.usage.list")).body;
  assert.equal(usage[0].detail, safe);
  assert.equal((await database.models.usage("default", { limit: 1 }))[0].detail, safe);
  for (const text of [prompt, "fixture-key"]) assert.ok(!JSON.stringify([refused.body, usage]).includes(text));
});

test("reading earlier connection health and failed usage exposes only recognizable diagnostics", async (context) => {
  const { call, database, id } = await setup(context);
  const connection = (await database.models.connection(id))!;
  const marker = "private-legacy-fixture";
  const failures = [
    [`The provider did not accept the request (422): ${marker}`, "The provider did not accept the request (422)."],
    [`The provider could not be reached: ${marker}`, "The provider could not be reached."],
    [marker, "The provider could not complete the request."],
    ["The provider refused the key (401).", "The provider refused the key (401)."],
    ["The provider failed (503).", "The provider failed (503)."],
  ];
  for (const [index, [detail, safe]] of failures.entries()) {
    await database.models.putConnection({ ...connection, health: { at: index, ok: false, message: detail } });
    await database.models.addUsage({
      id: String(index), workspace: "default", at: index, actor: { id: "ada", name: "Ada", kind: "person" }, module: "modelsfixture",
      use: "modelsfixture.summary", connection: id, model: "gpt-4.1", operation: "generate", durationMs: 2, outcome: "failed", requestId: "fixture", attempt: 0, meter: "service", detail,
    });
    assert.equal((await call("models.connection.list")).body[0].health.message, safe);
    assert.equal((await call("models.usage.list", { outcome: "failed", limit: 1 })).body[0].detail, safe);
  }
});
