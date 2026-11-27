import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { contextFor, createRegistry } from "@open-workspace/server-core/capabilities";
import { memoryIdempotency } from "@open-workspace/server-core/idempotency";
import { createRequests } from "@open-workspace/server-core/requests";
import { memoryRequests } from "@open-workspace/server-core/requests/memory";
import { modelCapabilitiesOf } from "./admin.ts";
import type { Calls } from "./calls.ts";
import { memoryModels } from "./memory.ts";
import type { Provider } from "./providers/index.ts";
import type { ModelsRepository } from "./repository.ts";

/*
 * models.connection.test names a connection and sends its key to the provider's address (AGP-031, issue #479): an app's
 * test, confirmed by its person, shows that address, asks again once it changed, and sends the key to the address it
 * was approved for or nowhere, also when the change lands after the pipeline's last check.
 */

test("an app's connection test goes where its person approved, or nowhere", async () => {
  const stored = memoryModels();
  // What lands right before the run reads the connection: another address, written by someone else.
  let landing: { after: number; change: () => Promise<void> } | undefined;
  let reads = 0;
  const repository: ModelsRepository = {
    ...stored,
    async connection(id) {
      reads++;
      if (landing && reads === landing.after) { const { change } = landing; landing = undefined; await change(); }
      return stored.connection(id);
    },
  };
  const secrets = new Map<string, string>();
  const asked: string[] = [];
  const capabilities = modelCapabilitiesOf({
    repository, uses: new Map(), calls: { queue: () => undefined } as unknown as Calls,
    secrets: { async write(value, reference) { const key = reference ?? `key-${secrets.size}`; secrets.set(key, value); return key; }, read: async (reference) => secrets.get(reference) },
    providerFor: (endpoint) => ({ listModels: async () => { asked.push(endpoint.address!); return []; } }) as unknown as Provider,
  });
  const requests = createRequests({ repository: memoryRequests() });
  const registry = createRegistry({ requests, idempotency: memoryIdempotency() });
  registry.register(capabilities);
  // The console was given testing connections, and nothing asks it about that but the rule for what leaves.
  registry.registerGrantStore({
    items: async () => [{ id: "item", grant: "console-grant", acts: ["test_connection"], resource: { kind: "models.connection" }, confirm: false, source: "consent", grantedBy: "olga", createdAt: 0 }],
    consume: async () => undefined, bindTask: async () => undefined,
  });
  // Olga administers the deployment; her app was given administration for her.
  const olga = (): ExecutionContext => contextFor({ user: { id: "olga", name: "Olga" }, kind: "person", scopes: ["read", "write", "admin"], workspace: { id: "default", name: "Test", role: "admin" } }, "http");
  const app = (): ExecutionContext => ({ ...olga(), requestId: `r${Math.random()}`, delegation: { grant: "console-grant", client: "console", name: "Olga's console" } });
  const refused = async (work: Promise<unknown>) => {
    try { await work; } catch (error) { if (error instanceof WorkspaceError) return error.toBody() as unknown as { code: string; detail: { resolution: string; request?: { id: string; state: string } } }; throw error; }
    return assert.fail("it was not refused");
  };
  const connect = async (address: string) => (await registry.execute("models.connection.create", { preset: "openai-compatible", name: "Stand-in", address, key: "secret" }, olga()) as { id: string; version: number }).id;
  const point = async (id: string, address: string) => {
    const now = await stored.connection(id);
    await registry.execute("models.connection.update", { id, address, key: "secret", expectedVersion: now!.version }, olga());
  };
  const ask = async (id: string) => {
    const refusal = await refused(registry.execute("models.connection.test", { id }, app()));
    assert.deepEqual([refusal.code, refusal.detail.resolution, refusal.detail.request?.state], ["forbidden", "approve_yourself", "waiting"], JSON.stringify(refusal));
    return requests.get(olga(), refusal.detail.request!.id);
  };

  // Shown where the key goes, and approved for that.
  const first = await connect("https://models.example.com/v1");
  const request = await ask(first);
  assert.deepEqual(request.shown, { audience: "https://models.example.com/v1" });
  await requests.decide(olga(), request.id, "approve");
  // Pointed elsewhere before the app tests it: asked again, for the new address, and nothing was sent.
  await point(first, "https://elsewhere.example.com/v1");
  const again = await ask(first);
  assert.notEqual(again.id, request.id);
  assert.deepEqual(again.shown, { audience: "https://elsewhere.example.com/v1" });
  assert.deepEqual(asked, []);
  // Approved as it is, the test goes there; how many reads of the connection a call makes, the last being the run's.
  await requests.decide(olga(), again.id, "approve");
  reads = 0;
  assert.equal((await registry.execute("models.connection.test", { id: first }, app()) as { ok: boolean }).ok, true);
  const perCall = reads;
  assert.deepEqual(asked, ["https://elsewhere.example.com/v1"]);

  // Pointed elsewhere after the pipeline's last check and before the run reads it: nothing is sent, and the person is
  // asked about the address it would now go to.
  const second = await connect("https://models.example.com/v1");
  await requests.decide(olga(), (await ask(second)).id, "approve");
  reads = 0;
  landing = { after: perCall, change: () => point(second, "https://late.example.com/v1") };
  const late = await refused(registry.execute("models.connection.test", { id: second }, app()));
  assert.deepEqual([late.code, late.detail.request?.state], ["forbidden", "waiting"]);
  assert.deepEqual((await requests.get(olga(), late.detail.request!.id)).shown, { audience: "https://late.example.com/v1" });
  assert.deepEqual(asked, ["https://elsewhere.example.com/v1"]);
});
