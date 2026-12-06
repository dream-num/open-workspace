import assert from "node:assert/strict";
import { test } from "node:test";
import type { AuditRepository } from "@open-workspace/server-core/audit";
import { writeVoiceSessionAudit } from "./voice-audit.ts";
import type { ModelBudgetReservation, ModelConnection, ModelEntry, ModelsRepository, UsageRecord, UseSetting } from "./repository.ts";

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

  const month = Date.UTC(2026, 11, 1);
  const hold = (id: string, estimateMicros: number, change: Partial<ModelBudgetReservation> = {}): ModelBudgetReservation => ({
    id, workspace: "default", actor: "ada", meter: "conversation", month, at: month + 1, expiresAt: month + 100, estimateMicros, ...change,
  });

  test(`${name}: model budgets count existing usage and unexpired reservations by organization, person, line and UTC month`, async () => {
    const store = await make();
    const grace = { id: "grace", name: "Grace", kind: "person" as const };
    await store.addUsage(record("november", { at: month - 1, meter: "conversation", costMicros: 500 }));
    await store.addUsage(record("ada-chat", { at: month, meter: "conversation", costMicros: 25 }));
    await store.addUsage(record("grace-chat", { at: month, actor: grace, meter: "conversation", costMicros: 10 }));
    await store.addUsage(record("ada-work", { at: month, meter: "onItsOwn", costMicros: 20 }));
    await store.addUsage(record("neighbor", { at: month, workspace: "other", meter: "conversation", costMicros: 900 }));
    assert.equal(await store.spent("default", month, "ada", "conversation"), 25);
    assert.equal(await store.spent("default", month, undefined, "conversation"), 35);

    const limits = { organization: 95, person: 70, line: 40 };
    const chat = hold("chat", 15);
    assert.equal(await store.reserveBudget(chat, limits), undefined, "the last exact-fit estimate is admitted");
    assert.equal(await store.reserveBudget({ ...chat }, limits), undefined, "retrying the same reservation spends nothing twice");
    assert.equal(await store.reserveBudget(hold("zero", 0), limits), "line");
    assert.equal(await store.reserveBudget(hold("work", 10, { meter: "onItsOwn" }), limits), undefined);
    assert.equal(await store.reserveBudget(hold("full-person", 0, { meter: "onItsOwn" }), limits), "person");
    assert.equal(await store.reserveBudget(hold("grace", 15, { actor: "grace" }), limits), undefined);
    assert.equal(await store.reserveBudget(hold("full-org", 0, { actor: "grace" }), limits), "organization");
    assert.equal(await store.reserveBudget(hold("expires-now", 15, { at: chat.expiresAt, expiresAt: chat.expiresAt + 5 }), limits), undefined);

    const jan = Date.UTC(2027, 0, 1);
    const january = hold("january", 40, { at: jan, month: jan, expiresAt: jan + 100 });
    assert.equal(await store.reserveBudget(january, limits), undefined);
    await store.settleBudget(january.id, record("january-charge", { at: jan, meter: "conversation", costMicros: 40 }));
    assert.equal(await store.reserveBudget(hold("december-late", 15, { at: month + 200, expiresAt: jan + 100 }), limits), undefined, "later months do not count against December");
    assert.equal(await store.reserveBudget({ ...january, id: "full-january", estimateMicros: 1 }, limits), "line");
    assert.equal(await store.reserveBudget(hold("no-budget", 0), { organization: 0 }), "organization");
  });

  test(`${name}: model budget admission, settlement and retry cannot double-charge, lose a paid attempt or keep a failed hold`, async () => {
    const store = await make();
    const limits = { organization: 20 };
    const choices = [hold("request-a", 20), hold("request-b", 20)];
    const admitted = await Promise.all(choices.map(reservation => store.reserveBudget(reservation, limits)));
    assert.deepEqual(admitted.filter(Boolean), ["organization"]);
    const winner = choices[admitted.indexOf(undefined)];
    const paid = record("one-charge", { at: winner.at, meter: winner.meter, costMicros: 8 });
    await assert.rejects(store.atomically(async inside => {
      await inside.settleBudget(winner.id, paid);
      throw new Error("Connection failed before commit.");
    }), /before commit/);
    assert.equal(await store.spent("default", month), 0);
    assert.equal(await store.reserveBudget(hold("blocked", 1), limits), "organization");
    await assert.rejects(store.settleBudget(winner.id, { ...paid, meter: "onItsOwn" }), /does not match/);
    await Promise.all([store.settleBudget(winner.id, paid), store.settleBudget(winner.id, paid)]);
    assert.equal(await store.spent("default", month), 8);
    assert.equal((await store.usage("default", { limit: 10 })).length, 1);
    await assert.rejects(store.settleBudget(winner.id, { ...paid, costMicros: 5 }), /different usage/);
    await assert.rejects(store.reserveBudget(winner, limits), /already settled/);

    const fallback = hold("fallback", 12);
    assert.equal(await store.reserveBudget(fallback, limits), undefined);
    await assert.rejects(store.settleBudget(fallback.id, paid), "an existing usage id cannot pay two reservations");
    assert.equal(await store.reserveBudget(hold("still-held", 1), limits), "organization");
    const failure = record("provider-declined", { at: fallback.at, meter: fallback.meter, costMicros: undefined, outcome: "failed" });
    await store.settleBudget(fallback.id, failure);
    await store.settleBudget(fallback.id, failure);
    assert.equal(await store.spent("default", month), 8);
    assert.equal(await store.reserveBudget(hold("after-failure", 12), limits), undefined);
    assert.equal((await store.usage("default", { outcome: "failed", limit: 10 })).length, 1);
  });

  test(`${name}: per-person allowances count completed usage and live reservations atomically within each period (GEN-013)`, async () => {
    const store = await make();
    const decStart = Date.UTC(2026, 11, 1);
    const janStart = Date.UTC(2027, 0, 1);
    const febStart = Date.UTC(2027, 1, 1);
    const limitOne = { allowance: { id: "docStyleImitation" as const, limit: 1, periodStart: decStart, periodEnd: janStart } };
    const allowanceHold = (id: string, change: Partial<ModelBudgetReservation> = {}): ModelBudgetReservation => ({
      id, workspace: "default", actor: "ada", meter: "service", month: decStart, at: decStart + 1_000, expiresAt: janStart, estimateMicros: 0,
      allowance: "docStyleImitation", ...change,
    });

    // Two concurrent attempts for the same person with allowance = 1 admit only one.
    const pair = [allowanceHold("allow-a"), allowanceHold("allow-b")];
    const results = await Promise.all(pair.map((entry) => store.reserveBudget(entry, limitOne)));
    assert.deepEqual(results.filter(Boolean), ["allowance"]);
    const winner = pair[results.indexOf(undefined)];
    assert.equal(await store.allowanceUsed("default", "ada", "docStyleImitation", decStart, janStart, decStart + 2_000), 1);

    // Another person in the same org, another allowance, and another org are unaffected.
    assert.equal(await store.allowanceUsed("default", "grace", "docStyleImitation", decStart, janStart, decStart + 2_000), 0);
    assert.equal(await store.allowanceUsed("default", "ada", "imageGeneration", decStart, janStart, decStart + 2_000), 0);
    assert.equal(await store.allowanceUsed("other", "ada", "docStyleImitation", decStart, janStart, decStart + 2_000), 0);
    assert.equal(await store.reserveBudget(allowanceHold("grace-a", { actor: "grace" }), limitOne), undefined);

    // A failed settlement releases the person's slot; a done settlement consumes it.
    await store.settleBudget(winner.id, record("allow-failed", { at: winner.at, outcome: "failed", allowance: "docStyleImitation", costMicros: undefined }));
    assert.equal(await store.allowanceUsed("default", "ada", "docStyleImitation", decStart, janStart, decStart + 3_000), 0);
    const retry = allowanceHold("allow-retry", { at: decStart + 3_000 });
    assert.equal(await store.reserveBudget(retry, limitOne), undefined);
    await store.settleBudget(retry.id, record("allow-done", { at: retry.at, outcome: "done", allowance: "docStyleImitation" }));
    assert.equal(await store.allowanceUsed("default", "ada", "docStyleImitation", decStart, janStart, decStart + 4_000), 1);
    assert.equal(await store.reserveBudget(allowanceHold("allow-second", { at: decStart + 4_000 }), limitOne), "allowance");

    // Next month starts at zero again.
    assert.equal(await store.allowanceUsed("default", "ada", "docStyleImitation", janStart, febStart, janStart + 100), 0);
    const nextMonthLimit = { allowance: { id: "docStyleImitation" as const, limit: 1, periodStart: janStart, periodEnd: febStart } };
    assert.equal(await store.reserveBudget(allowanceHold("allow-jan", { month: janStart, at: janStart + 100, expiresAt: febStart }), nextMonthLimit), undefined);
  });

  test(`${name}: model role bindings, use role-following metadata, and per-use usage summaries round-trip cleanly (Part R)`, async () => {
    const store = await make();
    await store.putConnection(connection("c1"));
    await store.putConnection(connection("c2"));
    await store.putModel(model("c1", "main-a"));
    await store.putModel(model("c2", "fallback-b"));

    await store.putRole({
      workspace: "default", role: "chat", model: { connection: "c1", model: "main-a" },
      fallback: { connection: "c2", model: "fallback-b" }, version: 1, updatedBy: "ada", updatedAt: 500,
    });
    await store.putRole({
      workspace: "other", role: "chat", model: { connection: "c2", model: "fallback-b" },
      version: 1, updatedBy: "bob", updatedAt: 600,
    });
    assert.deepEqual(await store.role("default", "chat"), {
      workspace: "default", role: "chat", model: { connection: "c1", model: "main-a" },
      fallback: { connection: "c2", model: "fallback-b" }, version: 1, updatedBy: "ada", updatedAt: 500,
    });
    assert.deepEqual((await store.roles("default")).map((entry) => entry.role), ["chat"]);
    assert.deepEqual((await store.roles("other")).map((entry) => entry.model?.model), ["fallback-b"]);

    // Removing c1 clears primary on default's chat role while preserving c2 fallback; intentionally unset roles in
    // another workspace remain intact instead of being deleted by unrelated connection/model removals.
    await store.putRole({ workspace: "other", role: "fast", version: 2, updatedBy: "bob", updatedAt: 610 });
    await store.removeConnection("c1");
    assert.deepEqual(await store.role("default", "chat"), {
      workspace: "default", role: "chat", fallback: { connection: "c2", model: "fallback-b" },
      version: 1, updatedBy: "ada", updatedAt: 500,
    });
    assert.deepEqual(await store.role("other", "fast"), {
      workspace: "other", role: "fast", version: 2, updatedBy: "bob", updatedAt: 610,
    });
    await store.removeModel("c2", "fallback-b");
    assert.deepEqual(await store.role("default", "chat"), {
      workspace: "default", role: "chat", version: 1, updatedBy: "ada", updatedAt: 500,
    });
    assert.deepEqual(await store.role("other", "chat"), {
      workspace: "other", role: "chat", version: 1, updatedBy: "bob", updatedAt: 600,
    });
    assert.deepEqual(await store.role("other", "fast"), {
      workspace: "other", role: "fast", version: 2, updatedBy: "bob", updatedAt: 610,
    });

    // Role-following vs explicit override metadata on uses.
    await store.putUse({ workspace: "default", use: "copilot.chat", enabled: true, followsRole: true, fallbacks: [], version: 1, changedAt: 700, changedBy: "ada" });
    await store.putUse({
      workspace: "default", use: "mail.writing", enabled: true, followsRole: false, model: { connection: "c2", model: "custom" },
      fallbacks: [], overrideReason: "Compliance requirement", overrideBy: "ada", overrideAt: 710, version: 1, changedAt: 710, changedBy: "ada",
    });
    assert.equal((await store.use("default", "copilot.chat"))?.followsRole, true);
    assert.equal((await store.use("default", "copilot.chat"))?.model, undefined);
    assert.deepEqual(await store.use("default", "mail.writing"), {
      workspace: "default", use: "mail.writing", enabled: true, model: { connection: "c2", model: "custom" },
      fallbacks: [], overrideReason: "Compliance requirement", overrideBy: "ada", overrideAt: 710, version: 1, changedAt: 710, changedBy: "ada",
    });

    // Usage summary per use aggregates calls, cost, inputTokens, and outputTokens since timestamp.
    await store.addUsage(record("sum-1", { at: 100, use: "copilot.chat", inputTokens: 100, outputTokens: 50, costMicros: 600 }));
    await store.addUsage(record("sum-2", { at: 200, use: "copilot.chat", inputTokens: 200, outputTokens: 100, costMicros: 1200 }));
    await store.addUsage(record("sum-3", { at: 250, use: "mail.writing", inputTokens: 50, outputTokens: 25, costMicros: 300 }));
    assert.deepEqual(await store.usageSummaryByUse("default", 150), {
      "copilot.chat": { calls: 1, costMicros: 1200, inputTokens: 200, outputTokens: 100 },
      "mail.writing": { calls: 1, costMicros: 300, inputTokens: 50, outputTokens: 25 },
    });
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
