import assert from "node:assert/strict";
import { test } from "node:test";
import type { AuditRepository } from "@open-workspace/server-core/audit";
import { writeVoiceSessionAudit } from "./voice-audit.ts";
import type { ModelConnection, ModelEntry, ModelsRepository, UsageRecord, UseSetting } from "./repository.ts";

/* What every store of the models module does, run against each (memory here, both databases in platform/database). */

const connection = (id: string, change: Partial<ModelConnection> = {}): ModelConnection => ({
  id, name: `Connection ${id}`, preset: "openai-compatible", address: "http://127.0.0.1:9/v1", keyRef: "secret:00000000-0000-4000-8000-000000000001",
  region: "eu", private: false, limits: { concurrency: 2, requestsPerMinute: 60, timeoutMs: 30_000 }, enabled: true,
  health: { at: 150, ok: true, models: 2 }, version: 1, createdAt: 100, changedAt: 150, changedBy: "ada", ...change,
});
const model = (connectionId: string, id: string, change: Partial<ModelEntry> = {}): ModelEntry => ({
  connection: connectionId, model: id, name: id.toUpperCase(), capabilities: ["chat", "tools"], corrected: false, contextLength: 128_000,
  price: { input: 0.15, output: 0.6 }, enabled: true, ...change,
});
const record = (id: string, change: Partial<UsageRecord> = {}): UsageRecord => ({
  id, workspace: "default", at: 100, actor: { id: "ada", name: "Ada", kind: "person" }, module: "minutes", use: "minutes.summary",
  connection: "c1", model: "small", operation: "generate", inputTokens: 12, outputTokens: 30, costMicros: 20, durationMs: 840,
  outcome: "done", requestId: "r1", attempt: 0, meter: "service", ...change,
});

export function modelsRepositoryContract(name: string, make: () => ModelsRepository | Promise<ModelsRepository>) {
  test(`${name}: connections and their models are kept as given, and a connection goes with its models and defaults`, async () => {
    const store = await make();
    const bare: ModelConnection = { id: "c2", name: "Own server", preset: "openai-compatible", private: true, limits: { concurrency: 1, timeoutMs: 60_000 }, enabled: false, version: 3, createdAt: 200, changedAt: 200, changedBy: "ada" };
    await store.putConnection(connection("c1"));
    await store.putConnection(bare);
    assert.deepEqual(await store.connections(), [connection("c1"), bare]);
    assert.deepEqual(await store.connection("c2"), bare);
    assert.equal(await store.connection("c9"), undefined);
    await store.putConnection(connection("c1", { name: "Renamed", health: { at: 300, ok: false, message: "The key was refused." }, version: 2 }));
    assert.deepEqual((await store.connection("c1"))?.health, { at: 300, ok: false, message: "The key was refused." });

    const embedding = model("c1", "embed", { capabilities: ["embedding"], corrected: true, contextLength: undefined, price: undefined, enabled: false });
    delete embedding.contextLength;
    delete embedding.price;
    await store.putModel(model("c1", "small"));
    await store.putModel(embedding);
    await store.putModel(model("c2", "local"));
    assert.deepEqual((await store.models()).map((entry) => `${entry.connection}/${entry.model}`), ["c1/embed", "c1/small", "c2/local"]);
    assert.deepEqual(await store.models("c1"), [embedding, model("c1", "small")]);
    await store.putModel(model("c1", "small", { capabilities: ["chat"], corrected: true }));
    assert.deepEqual((await store.models("c1"))[1].capabilities, ["chat"]);

    await store.putDefault({ kind: "chat", model: { connection: "c1", model: "small" }, changedAt: 400, changedBy: "ada" });
    await store.putDefault({ kind: "embedding", model: { connection: "c1", model: "embed" }, changedAt: 400, changedBy: "ada" });
    await store.putDefault({ kind: "fast", model: { connection: "c2", model: "local" }, changedAt: 400, changedBy: "ada" });
    assert.deepEqual((await store.defaults()).map((entry) => `${entry.kind} ${entry.model.connection}/${entry.model.model}`), ["chat c1/small", "embedding c1/embed", "fast c2/local"]);
    await store.removeModel("c1", "embed");
    assert.deepEqual((await store.defaults()).map((entry) => entry.kind), ["chat", "fast"], "a default goes with its model");
    await store.removeDefault("fast");
    await store.putDefault({ kind: "fast", model: { connection: "c2", model: "local" }, changedAt: 500, changedBy: "ada" });
    await store.removeConnection("c1");
    assert.deepEqual((await store.connections()).map((entry) => entry.id), ["c2"]);
    assert.deepEqual((await store.models()).map((entry) => entry.model), ["local"]);
    assert.deepEqual((await store.defaults()).map((entry) => entry.kind), ["fast"]);
  });

  test(`${name}: each organization's uses are its own, and a change replaces the setting`, async () => {
    const store = await make();
    const use = (workspace: string, id: string, change: Partial<UseSetting> = {}): UseSetting => ({
      workspace, use: id, enabled: true, model: { connection: "c1", model: "small" }, fallbacks: [{ connection: "c2", model: "local" }], version: 1, changedAt: 100, changedBy: "ada", ...change,
    });
    const off: UseSetting = { workspace: "default", use: "copilot.chat", enabled: false, fallbacks: [], version: 1, changedAt: 100, changedBy: "ada" };
    await store.putUse(use("default", "minutes.summary"));
    await store.putUse(off);
    await store.putUse(use("other", "minutes.summary", { enabled: false }));
    assert.deepEqual(await store.uses("default"), [off, use("default", "minutes.summary")]);
    assert.deepEqual(await store.use("other", "minutes.summary"), use("other", "minutes.summary", { enabled: false }));
    assert.equal(await store.use("other", "copilot.chat"), undefined);
    await store.putUse(use("default", "minutes.summary", { fallbacks: [], version: 2 }));
    assert.deepEqual((await store.use("default", "minutes.summary"))?.fallbacks, []);
  });

  test(`${name}: usage is each organization's, newest first, by use and outcome, a page at a time`, async () => {
    const store = await make();
    const bare = record("u3", { at: 300, outcome: "failed", detail: "The provider answered 500.", inputTokens: undefined, outputTokens: undefined, costMicros: undefined, attempt: 1 });
    delete bare.inputTokens;
    delete bare.outputTokens;
    delete bare.costMicros;
    await store.addUsage(record("u1"));
    await store.addUsage(record("u2", { at: 200, use: "copilot.chat", module: "copilot" }));
    await store.addUsage(bare);
    await store.addUsage(record("u4", { workspace: "other", at: 400 }));
    assert.deepEqual(await store.usage("default", { limit: 10 }), [bare, record("u2", { at: 200, use: "copilot.chat", module: "copilot" }), record("u1")]);
    assert.deepEqual((await store.usage("default", { limit: 10, use: "minutes.summary" })).map((entry) => entry.id), ["u3", "u1"]);
    assert.deepEqual((await store.usage("default", { limit: 10, outcome: "failed" })).map((entry) => entry.id), ["u3"]);
    assert.deepEqual((await store.usage("default", { limit: 1, before: 300 })).map((entry) => entry.id), ["u2"]);
    assert.deepEqual((await store.usage("other", { limit: 10 })).map((entry) => entry.id), ["u4"]);
    await store.addUsage(record("u5", { at: 300, outcome: "failed" }));
    await store.addUsage(record("u6", { at: 300, outcome: "failed" }));
    const first = await store.usage("default", { outcome: "failed", limit: 2 });
    assert.deepEqual(first.map((entry) => entry.id), ["u6", "u5"]);
    const last = first[1];
    assert.deepEqual((await store.usage("default", { outcome: "failed", before: { at: last.at, id: last.id }, limit: 2 })).map((entry) => entry.id), ["u3"]);
    assert.deepEqual((await store.usage("default", { before: 300, limit: 10 })).map((entry) => entry.id), ["u2", "u1"]);
  });

  test(`${name}: speech is counted in seconds of audio, summed for an organization since a time`, async () => {
    const store = await make();
    const spoken = (id: string, at: number, audioSeconds: number, workspace = "default") => {
      const entry = record(id, { at, workspace, operation: "transcribe", use: "copilot.voice", module: "copilot", audioSeconds });
      delete entry.inputTokens;
      delete entry.outputTokens;
      delete entry.costMicros;
      return entry;
    };
    await store.addUsage(spoken("s1", 100, 12.5));
    await store.addUsage(spoken("s2", 200, 30));
    await store.addUsage(spoken("s3", 300, 7.25, "other"));
    await store.addUsage(record("u1", { at: 250 }));
    assert.deepEqual((await store.usage("default", { limit: 10, use: "copilot.voice" }))[0], spoken("s2", 200, 30));
    for (const seconds of [-1, Infinity, -Infinity, NaN]) {
      await assert.rejects(async () => store.addUsage(spoken("invalid", 300, seconds)), /finite, nonnegative/);
    }
    await store.addUsage(spoken("s4", 200, 0));
    const [first] = await store.usage("default", { use: "copilot.voice", limit: 1 });
    assert.deepEqual([first.id, first.audioSeconds], ["s4", 0]);
    const rest = await store.usage("default", { use: "copilot.voice", limit: 4, before: { at: first.at, id: first.id } });
    assert.deepEqual(rest.map(row => [row.id, row.audioSeconds]), [["s2", 30], ["s1", 12.5]]);
    assert.equal(await store.audioSeconds("default", 0), 42.5);
    assert.equal(await store.audioSeconds("default", 150), 30);
    assert.equal(await store.audioSeconds("other", 0), 7.25);
    assert.equal(await store.audioSeconds("nobody", 0), 0);
  });

  test(`${name}: an organization's features, the features the deployment has had, the organizations to introduce them to, and calls counted by use`, async () => {
    const store = await make();
    assert.deepEqual(await store.features("default"), []);
    assert.equal(await store.feature("default", "minutes.notes"), undefined);
    const on = { workspace: "default", feature: "minutes.notes", enabled: true, noticed: true, version: 1, changedAt: 500, changedBy: "upgrade" };
    await store.putFeature(on);
    await store.putFeature({ ...on, feature: "chat.dictation", enabled: false, noticed: false, version: 0, changedBy: "ada" });
    assert.deepEqual(await store.feature("default", "minutes.notes"), on);
    assert.deepEqual((await store.features("default")).map((entry) => `${entry.feature} ${entry.enabled} ${entry.noticed} ${entry.version}`), ["chat.dictation false false 0", "minutes.notes true true 1"]);
    await store.putFeature({ ...on, enabled: false, version: 2, changedAt: 600, changedBy: "ada" });
    assert.deepEqual(await store.feature("default", "minutes.notes"), { ...on, enabled: false, version: 2, changedAt: 600, changedBy: "ada" });

    await store.putArrival({ feature: "minutes.notes", arrivedAt: 100, announced: false });
    await store.putArrival({ feature: "chat.dictation", arrivedAt: 200, announced: true });
    assert.deepEqual(await store.arrivals(), [{ feature: "chat.dictation", arrivedAt: 200, announced: true }, { feature: "minutes.notes", arrivedAt: 100, announced: false }]);

    for (const workspace of await store.pendingMoves()) await store.moved(workspace);
    assert.deepEqual(await store.pendingMoves(), []);

    await store.addUsage(record("u1", { at: 100 }));
    await store.addUsage(record("u2", { at: 200, outcome: "failed" }));
    await store.addUsage(record("u3", { at: 300, use: "minutes.title" }));
    assert.deepEqual(await store.calls("default", 150), { "minutes.summary": 1, "minutes.title": 1 });
    assert.deepEqual(await store.calls("default", 0), { "minutes.summary": 2, "minutes.title": 1 });
    assert.deepEqual(await store.calls("nobody", 0), {});
  });

  test(`${name}: what calls cost is summed for an organization, or for one person in it, since a time (A2)`, async () => {
    const store = await make();
    const grace = { id: "grace", name: "Grace", kind: "person" as const };
    await store.addUsage(record("p1", { at: 100, costMicros: 1_000 }));
    await store.addUsage(record("p2", { at: 200, costMicros: 2_500 }));
    await store.addUsage(record("p3", { at: 300, costMicros: 4_000, actor: grace }));
    await store.addUsage(record("p4", { at: 300, costMicros: undefined, outcome: "failed" }));
    await store.addUsage(record("p5", { at: 300, costMicros: 8_000, workspace: "other" }));
    assert.equal(await store.spent("default", 0), 7_500);
    assert.equal(await store.spent("default", 150), 6_500);
    assert.equal(await store.spent("default", 0, "ada"), 3_500);
    assert.equal(await store.spent("default", 150, "grace"), 4_000);
    assert.equal(await store.spent("default", 0, "nobody"), 0);
    assert.equal(await store.spent("other", 0), 8_000);
    assert.equal(await store.spent("nobody", 0), 0);
  });

  test(`${name}: each call keeps whose cost it is and the app it came through, listed and summed by that line (AGP-073)`, async () => {
    const store = await make();
    const app = { id: "client-1", name: "OpenClaw" };
    const agent = { id: "ada", name: "Ada", kind: "person" as const, agent: { id: "agent-ada", name: "Mochi" } };
    await store.addUsage(record("m1", { at: 100, costMicros: 1_000, meter: "conversation", use: "copilot.chat", module: "copilot" }));
    await store.addUsage(record("m2", { at: 200, costMicros: 2_500, meter: "onItsOwn", use: "copilot.autonomous", module: "copilot", actor: agent }));
    await store.addUsage(record("m3", { at: 300, costMicros: 4_000, app }));
    await store.addUsage(record("m4", { at: 300, costMicros: undefined, outcome: "failed", meter: "organizationAgent", actor: { id: "svc", name: "Reports", kind: "service" } }));
    await store.addUsage(record("m5", { at: 300, costMicros: 8_000, meter: "conversation", workspace: "other" }));
    assert.deepEqual(await store.usage("default", { meter: "service", limit: 10 }), [record("m3", { at: 300, costMicros: 4_000, app })]);
    assert.deepEqual((await store.usage("default", { meter: "onItsOwn", limit: 10 }))[0]?.actor, agent);
    assert.deepEqual((await store.usage("default", { meter: "organizationAgent", outcome: "failed", limit: 10 })).map((entry) => entry.id), ["m4"]);
    assert.deepEqual(await store.spentByMeter("default", 0), { conversation: 1_000, onItsOwn: 2_500, service: 4_000, organizationAgent: 0 });
    assert.deepEqual(await store.spentByMeter("default", 150), { onItsOwn: 2_500, service: 4_000, organizationAgent: 0 });
    assert.deepEqual(await store.spentByMeter("other", 0), { conversation: 8_000 });
    assert.deepEqual(await store.spentByMeter("nobody", 0), {});
    assert.equal(await store.spent("default", 0), 7_500, "every line counts against the organization's budget");
  });

  test(`${name}: what is changed together is kept together, or not at all`, async () => {
    const store = await make();
    await assert.rejects(store.atomically(async (inside) => {
      await inside.putConnection(connection("c1"));
      await inside.putModel(model("c1", "small"));
      throw new Error("The test of the connection failed.");
    }), /The test of the connection failed/);
    assert.deepEqual(await store.connections(), []);
    await store.atomically(async (inside) => {
      await inside.putConnection(connection("c1"));
      await inside.putModel(model("c1", "small"));
    });
    assert.deepEqual((await store.models()).map((entry) => entry.model), ["small"]);
  });
}

export function voiceAuditContract(name: string, make: () => AuditRepository | Promise<AuditRepository>) {
  test(`${name}: voice duration outside the wire range cannot add an audit record`, async () => {
    const store = await make();
    const context = { workspace: "default", actor: { id: "reader", name: "Reader", kind: "person" as const },
      requestId: "voice-request", scopes: [], channel: "page" as const };
    const session = { use: "copilot.voice", engine: "device" as const };
    for (const seconds of [0, 3600]) {
      await writeVoiceSessionAudit(store, context, { ...session, id: `valid-${seconds}` }, { seconds, outcome: "reviewed" });
    }
    // A restart or an uncertain commit leaves the original terminal metadata intact.
    await writeVoiceSessionAudit(store, context, { ...session, id: "valid-0" }, { seconds: 8, outcome: "failed" });
    for (const seconds of [-0.1, 3600.01, Number.MAX_VALUE, Infinity, NaN]) {
      await assert.rejects(writeVoiceSessionAudit(store, context, { ...session, id: "invalid" }, { seconds, outcome: "reviewed" }),
        /Invalid voice session audit metadata/);
    }
    const rows = await store.list({ workspace: "default", limit: 10 });
    assert.deepEqual(rows.map(row => [row.id, row.operation?.seconds]), [["valid-3600", 3600], ["valid-0", 0]]);
  });
}
