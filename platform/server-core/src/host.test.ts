import assert from "node:assert/strict";
import { test } from "node:test";
import { Bindings, ModuleError, startModules } from "./host.ts";
import { PLATFORM_API, token, type ModuleManifest, type ServerContext, type ServerModule, type Services } from "./module.ts";

/* The checks before the modules start, their order, and closing (host.ts). */

const STORE = token<{ name: string }>("test.store", "the store");
const NOTES = token<{ count: () => number }>("test.notes", "the notes service");
const SEARCH = token<{ find: () => string }>("test.search", "the search service");
const context = {} as ServerContext;

function module(manifest: Partial<ModuleManifest> & { id: string }, start?: (services: Services, log: string[]) => void, log: string[] = []): ServerModule {
  return {
    manifest: { version: "1.0.0", platform: PLATFORM_API, ...manifest },
    start(_context, services) {
      log.push(`start ${manifest.id}`);
      start?.(services, log);
      return { close: () => { log.push(`close ${manifest.id}`); } };
    },
  };
}
const failure = async (promise: Promise<unknown>) => {
  try { await promise; } catch (error) { if (error instanceof ModuleError) return error.message; throw error; }
  assert.fail("it started");
};

test("modules start in the order their needs give, get what they declared, and close in reverse", async () => {
  const log: string[] = [];
  const bindings = new Bindings().bind(STORE, { name: "sqlite" });
  const notes = module({ id: "notes", requires: [STORE], provides: [NOTES] }, (services, out) => {
    out.push(`notes uses ${services.get(STORE).name}`);
    services.provide(NOTES, { count: () => 3 });
  }, log);
  const office = module({ id: "office", requires: [NOTES], optional: [SEARCH] }, (services, out) => {
    out.push(`office counts ${services.get(NOTES).count()}, search ${services.find(SEARCH) ? "there" : "absent"}`);
  }, log);
  // Listed the wrong way round: the order comes from the needs.
  const host = await startModules([office, notes], bindings, context);
  assert.deepEqual(host.started.map(({ module: started }) => started.manifest.id), ["notes", "office"]);
  await host.close();
  assert.deepEqual(log, ["start notes", "notes uses sqlite", "start office", "office counts 3, search absent", "close office", "close notes"]);
});

test("every module is told which modules the server loaded, so one can serve what the others declare", async () => {
  const seen: string[][] = [];
  const minutes: ServerModule = { manifest: { id: "minutes", version: "1.0.0", platform: PLATFORM_API, models: [{ id: "minutes.summary", kind: "chat", label: "Summary", description: "Summarizes a meeting." }],
    aiFeatures: [{ id: "minutes.notes", name: "Meeting notes", description: "Summarizes meetings.", uses: ["minutes.summary"], sends: ["recordings"], runs: "itself" }] }, start: () => ({}) };
  const models: ServerModule = {
    manifest: { id: "models", version: "1.0.0", platform: PLATFORM_API },
    start(started) {
      seen.push((started.modules ?? []).flatMap((manifest) => (manifest.models ?? []).map((use) => use.id)));
      return {};
    },
  };
  await startModules([models, minutes], new Bindings(), context);
  assert.deepEqual(seen, [["minutes.summary"]]);
});

test("what cannot start is refused before anything starts, with every reason", async () => {
  const log: string[] = [];
  const message = await failure(startModules([
    module({ id: "notes", requires: [STORE], provides: [NOTES] }, undefined, log),
    module({ id: "notes", provides: [NOTES] }, undefined, log),
    module({ id: "old", platform: PLATFORM_API + 1 }, undefined, log),
    module({ id: "office", requires: [SEARCH] }, undefined, log),
  ], new Bindings(), context, [token("test.identity", "who is asking")]));
  assert.deepEqual(log, []);
  assert.match(message, /notes: two modules have this id/);
  assert.match(message, /notes: provides the notes service \(test\.notes\), which notes provides too/);
  assert.match(message, /old: built for version 2 of the module contract, and this server has version 1/);
  assert.match(message, /the server needs who is asking \(test\.identity\), and nothing provides it/);
  assert.match(message, /notes: needs the store \(test\.store\), and no module that is loaded provides it/);
  assert.match(message, /office: needs the search service \(test\.search\), and no module that is loaded provides it/);
});

test("modules that need each other in a circle are refused, and named", async () => {
  const message = await failure(startModules([
    module({ id: "notes", requires: [SEARCH], provides: [NOTES] }),
    module({ id: "search", requires: [NOTES], provides: [SEARCH] }),
  ], new Bindings(), context));
  assert.match(message, /modules that need each other: (notes -> search -> notes|search -> notes -> search)/);
});

test("a module gets only what its manifest names, and must provide what it says it provides", async () => {
  const bindings = new Bindings().bind(STORE, { name: "sqlite" });
  assert.match(await failure(startModules([module({ id: "sneaky" }, (services) => services.get(STORE))], bindings, context)),
    /sneaky asks for the store \(test\.store\), which its manifest does not require/);
  assert.match(await failure(startModules([module({ id: "liar", provides: [NOTES] })], new Bindings(), context)),
    /liar started without providing the notes service \(test\.notes\)/);
  // A module that fails to start closes the ones that started before it.
  const log: string[] = [];
  await failure(startModules([module({ id: "first" }, undefined, log), module({ id: "liar", provides: [NOTES] }, undefined, log)], new Bindings(), context));
  assert.deepEqual(log, ["start first", "start liar", "close liar", "close first"]);
  assert.throws(() => new Bindings().bind(STORE, { name: "a" }).bind(STORE, { name: "b" }), /the store \(test\.store\) is bound twice/);
});
