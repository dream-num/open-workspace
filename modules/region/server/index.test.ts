import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { WorkspaceError } from "@open-workspace/core/errors";
import { memoryAudit } from "@open-workspace/server-core/audit";
import { memoryConfiguration } from "@open-workspace/server-core/config/memory";
import { createEvents } from "@open-workspace/server-core/events";
import { memoryOutbox } from "@open-workspace/server-core/events/repository";
import type { ResidencyDecision } from "@open-workspace/server-core/region";
import { createTasks } from "@open-workspace/server-core/tasks";
import { memoryTasks } from "@open-workspace/server-core/tasks/memory";
import { implicitRegion, regionCapabilities, regionEvents, regionOperations as ops, regionSettings, tellPolicyChanges, type MigrationView, type RegionView } from "./index.ts";
import { memoryRegions } from "./memory.ts";
import { createMoves, MOVE_TASK, OLD_COPIES_TASK } from "./moves.ts";
import { createOperations, type OperationsReport } from "./operations.ts";
import { createResidency, hostOf, RESIDENCY_CHECK } from "./policy.ts";
import type { MigrationFinding, RegionRepository } from "./repository.ts";
import type { RegionMove, RegionTransport } from "./transport.ts";

/*
 * The region module's own rules, asked of its parts with stores in memory and a second region stood in by the test
 * (G9; GLB-054 to GLB-060; GAT-30 to GAT-32). The same scenarios through the composed server, over HTTP and MCP on
 * both databases, are in apps/api/src/regions.test.ts.
 */

const DAY = 24 * 60 * 60 * 1000;
const person = (id: string, role: ExecutionContext["role"], admin = false): ExecutionContext => ({
  workspace: "default", role, actor: { id, name: id[0].toUpperCase() + id.slice(1), kind: "person" }, scopes: admin ? ["read", "write", "admin"] : ["read", "write"], channel: "http", requestId: `r-${id}`,
});
/** Hedy owns the organization, Olga operates the deployment, Grace is a member. */
const hedy = person("hedy", "owner"), olga = person("olga", "admin", true), grace = person("grace", "member");
const refused = (code: string, message?: RegExp) => (error: WorkspaceError) => {
  assert.equal(error.code, code, error.message);
  if (message) assert.match(error.message, message);
  return true;
};

/** A second region, stood in: it counts what it was asked, copies in three parts, and fails where a test says. */
function standIn() {
  const calls: string[] = [];
  const fail = { copies: 0, verify: false, final: false };
  const hooks: { onFreeze?: () => Promise<void>; onCopy?: (part: number) => Promise<void> } = {};
  const transport: RegionTransport = {
    async inspect() {
      calls.push("inspect");
      return { findings: [{ check: "storage", state: "passed", message: "The target's stores answer." }], inventory: [{ kind: "database", items: 30 }] };
    },
    async copy(_move: RegionMove, checkpoint, { final }) {
      if (final) {
        if (fail.final) { calls.push("copy:final:failed"); throw new Error("The target region stopped answering."); }
        calls.push("copy:final");
        return { done: true, checkpoint: { part: 3, final: true }, copied: { database: 31 } };
      }
      const part = ((checkpoint as { part?: number } | undefined)?.part ?? 0) + 1;
      await hooks.onCopy?.(part);
      if (fail.copies > 0) { fail.copies -= 1; calls.push(`copy:${part}:failed`); throw Object.assign(new Error("The target region did not answer."), {}); }
      calls.push(`copy:${part}`);
      return { done: part >= 3, checkpoint: { part }, copied: { database: part * 10 } };
    },
    async freeze(move) { calls.push("freeze"); await hooks.onFreeze?.(); return { id: `mark-${move.id.slice(0, 4)}` }; },
    async verify(): Promise<MigrationFinding[]> {
      calls.push("verify");
      return fail.verify ? [{ check: "verify", state: "blocked", message: "The target holds 30 of 31 rows." }] : [{ check: "verify", state: "passed", message: "The target holds what the source held." }];
    },
    async discard() { calls.push("discard"); },
    async removeOldCopies() { calls.push("removeOldCopies"); },
  };
  return { transport, calls, fail, hooks };
}

async function setup(options: { env?: Record<string, string>; transport?: RegionTransport | false; repository?: RegionRepository } = {}) {
  const clock = { time: Date.UTC(2026, 10, 24, 9) };
  const now = () => clock.time;
  const repository = options.repository ?? memoryRegions();
  const configuration = await memoryConfiguration(regionSettings, options.env ?? {});
  const tasks = createTasks({ repository: memoryTasks(), now, leaseMs: 60_000 });
  const events = createEvents({ outbox: memoryOutbox(), tasks, now });
  events.declare("region", regionEvents);
  tellPolicyChanges(configuration, events);
  const audit = memoryAudit();
  const home = (await configuration.value<string>("region.id"))!;
  const second = standIn();
  const transport = options.transport === false ? undefined : options.transport ?? second.transport;
  // eslint-disable-next-line prefer-const
  let moves: ReturnType<typeof createMoves> | undefined;
  const residency = createResidency({ repository, configuration, audit, home, now, settle: (migration) => moves!.settle(migration) });
  moves = createMoves({ repository, configuration, tasks, events, audit, residency, transport, home, now, describe: async (id) => await repository.region(id) ?? (id === home ? implicitRegion(home) : undefined) });
  const operations = createOperations({ repository, configuration, residency, home, moves: Boolean(transport) });
  const capabilities = regionCapabilities({ repository, events, residency, moves, home, operations, now });
  const call = async <T>(definition: { id: string }, input: object = {}, who: ExecutionContext = hedy): Promise<T> =>
    await capabilities.find((entry) => entry.definition.id === definition.id)!.run(input as Record<string, unknown>, who) as T;
  /** The organization's own setting of one policy line, saved against the version it has. */
  const limit = async (key: string, value: unknown, workspace = "default") => {
    const { version } = await configuration.stored(key, "organization", { organization: workspace });
    await configuration.change(key, "organization", { organization: workspace }, { value, expectedVersion: version, actor: "hedy" }, { ...hedy, workspace });
  };
  /** One pass of the worker, to its end. */
  const work = async () => { await tasks.tick(); await tasks.idle(); };
  const register = (id: string, more: object = {}) => call<RegionView>(ops.registerRegion, { id, name: `Region ${id}`, expectedVersion: 0, ...more }, olga);
  const eventTypes = async (workspace = "default") => (await events.list({ workspace, limit: 100 })).map((event) => event.type).reverse();
  const recorded = async (workspace = "default") => audit.list({ workspace, limit: 100 });
  return { clock, repository, configuration, tasks, events, audit, residency, moves, call, limit, work, register, eventTypes, recorded, second, home };
}

test("a deployment without regions configured is local-primary, every check passes inside it, and nothing limits it (GLB-055)", async () => {
  const { call, residency, home } = await setup();
  assert.equal(home, "local-primary");
  const listed = await call<{ home: string; regions: RegionView[] }>(ops.listRegions);
  assert.deepEqual(listed, { home: "local-primary", regions: [{ id: "local-primary", name: "local-primary", storage: ["database", "objects"], processing: ["api", "worker"], home: true, registered: false, version: 0, organizations: 0 }] });
  const assignment = await call<{ region: RegionView; version: number; since?: string; policy: Record<string, { limited: boolean }>; unknown: string[] }>(ops.getAssignment, {}, grace);
  assert.deepEqual([assignment.region.id, assignment.version, assignment.since, assignment.unknown], ["local-primary", 0, undefined, []]);
  assert.deepEqual(Object.values(assignment.policy).map((line) => line.limited), [false, false, false]);
  // Inside the deployment, and anywhere else while no policy says otherwise: a single machine needs nothing more.
  for (const action of ["store", "process"] as const) await residency.check(grace, action, { service: "search" });
  await residency.check(grace, "process", { service: "models", region: "us-east" });
  await residency.check(grace, "send", { service: "connection", destination: "api.example.com" });
  assert.equal(await residency.regionOf("default"), "local-primary");
});

test("the deployment's region comes from WORKSPACE_REGION_ID, and an id that is not one stops the server's settings", async () => {
  const { home, call } = await setup({ env: { WORKSPACE_REGION_ID: "eu-central" } });
  assert.equal(home, "eu-central");
  assert.equal((await call<{ region: RegionView }>(ops.getAssignment)).region.id, "eu-central");
  await assert.rejects(setup({ env: { WORKSPACE_REGION_ID: "eu-central-1.amazonaws.com" } }), /A region's id is lower-case letters, digits and hyphens/);
  await assert.rejects(setup({ env: { WORKSPACE_REGION_STORE_REGIONS: "EU Central" } }), /is not a region's id/);
});

test("regions are registered by the deployment's administrators alone, against their version, and one in use is not removed", async () => {
  const { call, register, repository, eventTypes } = await setup();
  await assert.rejects(call(ops.registerRegion, { id: "eu-central", name: "Frankfurt", expectedVersion: 0 }, hedy), refused("forbidden", /Only the deployment's administrators register/));
  const made = await register("EU-Central", { place: "Frankfurt, Germany", storage: ["database", "objects", "search", "backups"], processing: ["api", "worker", "models"] });
  assert.deepEqual(made, { id: "eu-central", name: "Region EU-Central", place: "Frankfurt, Germany", storage: ["database", "objects", "search", "backups"], processing: ["api", "worker", "models"], home: false, registered: true, version: 1, organizations: 0 });
  await assert.rejects(register("eu-central"), refused("conflict", /is at version 1/));
  await assert.rejects(call(ops.registerRegion, { id: "eu central", name: "x", expectedVersion: 0 }, olga), refused("invalid_input"));
  const changed = await call<RegionView>(ops.registerRegion, { id: "eu-central", name: "Frankfurt", expectedVersion: 1 }, olga);
  assert.deepEqual([changed.name, changed.version, changed.storage], ["Frankfurt", 2, ["database", "objects", "search", "backups"]]);
  // The deployment's own region can be described; it cannot be removed, nor can a region an organization belongs to.
  const home = await call<RegionView>(ops.registerRegion, { id: "local-primary", name: "Our server room", place: "Shenzhen", expectedVersion: 0 }, olga);
  assert.deepEqual([home.home, home.registered, home.version], [true, true, 1]);
  await assert.rejects(call(ops.removeRegion, { id: "local-primary", expectedVersion: 1 }, olga), refused("conflict", /the one this deployment runs in/));
  await repository.putAssignment({ workspace: "other", region: "eu-central", version: 1, assignedAt: 1, assignedBy: { id: "olga", name: "Olga" } });
  await assert.rejects(call(ops.removeRegion, { id: "eu-central", expectedVersion: 2 }, olga), refused("conflict", /1 organization belongs to region eu-central/));
  await register("us-east");
  await assert.rejects(call(ops.removeRegion, { id: "us-east", expectedVersion: 1 }, hedy), refused("forbidden"));
  await assert.rejects(call(ops.removeRegion, { id: "us-east", expectedVersion: 4 }, olga), refused("conflict"));
  assert.deepEqual(await call(ops.removeRegion, { id: "us-east", expectedVersion: 1 }, olga), { id: "us-east", removed: true });
  await assert.rejects(call(ops.removeRegion, { id: "us-east", expectedVersion: 1 }, olga), refused("not_found"));
  assert.deepEqual((await call<{ regions: RegionView[] }>(ops.listRegions)).regions.map((region) => [region.id, region.organizations]), [["eu-central", 1], ["local-primary", 0]]);
  assert.deepEqual(await eventTypes(), ["region.region.registered", "region.region.registered", "region.region.registered", "region.region.registered", "region.region.removed"]);
});

test("GAT-30: storing, processing and sending are limited separately, refused before anything runs, and each refusal is recorded", async () => {
  const { residency, limit, recorded, call, register } = await setup({ env: { WORKSPACE_REGION_ID: "eu-central" } });
  await register("eu-west");
  await register("us-east");
  await limit("region.storeRegions", ["eu-west"]);
  await limit("region.processRegions", ["eu-west", "us-east"]);
  await limit("region.sendDestinations", ["eu-west", "api.example.com", "*.partner.example"]);
  const ask = (action: "store" | "process" | "send", target: { region?: string; destination?: string }) => call<ResidencyDecision>(ops.checkResidency, { action, ...target }, grace);

  // Each service asks for what it does. What one line allows says nothing about another.
  await residency.check(grace, "store", { service: "search" });
  await residency.check(grace, "store", { service: "backup", region: "eu-west" });
  await residency.check(grace, "process", { service: "models", region: "us-east" });
  await assert.rejects(residency.check(grace, "store", { service: "backup", region: "us-east", resources: [{ workspace: "default", type: "drive.file", id: "f1" }] }),
    (error: WorkspaceError) => {
      refused("forbidden", /may not be stored in region us-east\. Its residency policy allows its own region, eu-central, and eu-west\./)(error);
      assert.deepEqual(error.toBody().detail, { allowed: false, limited: true, action: "store", organizationRegion: "eu-central", region: "us-east", permitted: ["eu-west"] });
      assert.equal(error.toBody().retryable, false);
      return true;
    });
  await assert.rejects(residency.check(grace, "process", { service: "recording", region: "ap-south" }), refused("forbidden", /may not be processed in region ap-south/));
  // Sending: a region the policy names, a host it names, a name under a host it names with a star, and nothing else.
  await residency.check(grace, "send", { service: "connection", region: "eu-west" });
  await residency.check(grace, "send", { service: "connection", destination: "https://api.example.com/v1/orders" });
  await residency.check(grace, "send", { service: "connection", destination: "hooks.partner.example" });
  await assert.rejects(residency.check(grace, "send", { service: "connection", destination: "partner.example" }), refused("forbidden", /may not be sent to partner\.example/));
  await assert.rejects(residency.check(grace, "send", { service: "models", region: "us-east", destination: "api.models.example" }), refused("forbidden", /may not be sent to api\.models\.example/));
  // A provider that does not say where it is cannot be checked against a limit, so it is not let through.
  await assert.rejects(residency.check(grace, "send", { service: "connection" }), refused("forbidden", /Nothing says where this would send/));

  // Asking is not doing: the capability answers the same decisions and records nothing.
  assert.deepEqual(await ask("store", { region: "us-east" }), {
    allowed: false, limited: true, action: "store", organizationRegion: "eu-central", region: "us-east", permitted: ["eu-west"], code: "forbidden",
    reason: "This organization's data may not be stored in region us-east. Its residency policy allows its own region, eu-central, and eu-west.",
  });
  assert.deepEqual(await ask("process", { region: "us-east" }), { allowed: true, limited: true, action: "process", organizationRegion: "eu-central", region: "us-east", permitted: ["eu-west", "us-east"] });
  assert.deepEqual(await ask("store", {}), { allowed: true, limited: true, action: "store", organizationRegion: "eu-central", region: "eu-central", permitted: ["eu-west"] });
  assert.equal((await ask("send", { destination: "API.Example.com" })).allowed, true);

  // Five refusals, each with who asked, for which service, what it was about to do and where.
  const records = (await recorded()).reverse();
  assert.deepEqual(records.map((record) => [record.capability, record.outcome, record.actor.id, record.operation?.service, record.operation?.residency?.action, record.operation?.residency?.region ?? record.operation?.residency?.destination]), [
    [RESIDENCY_CHECK, "forbidden", "grace", "backup", "store", "us-east"], [RESIDENCY_CHECK, "forbidden", "grace", "recording", "process", "ap-south"],
    [RESIDENCY_CHECK, "forbidden", "grace", "connection", "send", "partner.example"], [RESIDENCY_CHECK, "forbidden", "grace", "models", "send", "us-east"],
    [RESIDENCY_CHECK, "forbidden", "grace", "connection", "send", undefined],
  ]);
  assert.deepEqual(records[0].operation?.resource, { workspace: "default", type: "drive.file", id: "f1" });
  assert.equal(records[0].operation?.residency?.organizationRegion, "eu-central");
});

test("the policy is what the deployment and the organization both allow: an organization narrows and never widens (GLB-056)", async () => {
  const { residency, limit, configuration, call, eventTypes } = await setup({ env: { WORKSPACE_REGION_PROCESS_REGIONS: "eu-west,us-east", WORKSPACE_REGION_SEND_DESTINATIONS: "api.example.com" } });
  const lines = async (workspace = "default") => residency.policyOf(workspace);
  assert.deepEqual((await lines()).process, { limited: true, permitted: ["eu-west", "us-east"], source: "environment" });
  assert.deepEqual((await lines()).store, { limited: false, permitted: [], source: "default" });
  await limit("region.processRegions", ["eu-west"]);
  assert.deepEqual((await lines()).process, { limited: true, permitted: ["eu-west"], source: "organization" });
  // Another organization keeps the deployment's limit; this one cannot reach past it.
  assert.deepEqual((await lines("other")).process.permitted, ["eu-west", "us-east"]);
  await assert.rejects(limit("region.processRegions", ["eu-west", "ap-south"]), refused("forbidden", /may only be made stricter here/));
  await assert.rejects(limit("region.sendDestinations", ["api.example.com", "files.example.com"]), refused("forbidden"));
  await assert.rejects(limit("region.storeRegions", ["Not A Region"]), refused("invalid_input", /is not a region's id/));
  await residency.check(hedy, "process", { service: "models", region: "eu-west" });
  await assert.rejects(residency.check(hedy, "process", { service: "models", region: "us-east" }), refused("forbidden"));
  await residency.check({ ...hedy, workspace: "other" }, "process", { service: "models", region: "us-east" });
  // Nothing at all: an empty list allows the organization's own region and no other.
  await limit("region.storeRegions", []);
  await residency.check(hedy, "store", { service: "search" });
  await assert.rejects(residency.check(hedy, "store", { service: "backup", region: "eu-west" }), refused("forbidden", /and no other/));
  // What a policy names and nobody registered is said, since it matches nothing an operator knows.
  assert.deepEqual((await call<{ unknown: string[] }>(ops.getAssignment)).unknown, ["eu-west"]);
  assert.deepEqual(await eventTypes(), ["region.policy.changed", "region.policy.changed"]);
  assert.equal((await configuration.resolve("region.id")).source, "default");
  assert.equal(hostOf("https://API.example.com:8443/v1"), "api.example.com");
});

/** A deployment with a second region registered and an organization ready to move there. */
async function ready(options: Parameters<typeof setup>[0] = {}) {
  const made = await setup(options);
  await made.register("eu-central", { place: "Frankfurt, Germany" });
  return made;
}

test("GAT-31: a move is planned, authorized, copied, switched in one step and followed by its old copies; nothing else moves an organization", async () => {
  const { call, work, clock, second, residency, eventTypes, recorded, repository, tasks, limit, configuration } = await ready();
  const assignment = () => call<{ region: RegionView; version: number; since?: string; migration?: { id: string; state: string; target: string } }>(ops.getAssignment);
  // Neither a setting, nor another id written by hand into a plan, is a move.
  await limit("region.oldCopiesDays", 7);
  assert.deepEqual([(await assignment()).region.id, (await assignment()).version, await repository.migrations("default", 10)], ["local-primary", 0, []]);

  // Planning is the organization's, and moves nothing.
  await assert.rejects(call(ops.planMigration, { target: "eu-central" }, grace), refused("forbidden", /Only the organization's administrators plan/));
  await assert.rejects(call(ops.planMigration, { target: "nowhere" }), refused("not_found", /No region nowhere is registered/));
  await assert.rejects(call(ops.planMigration, { target: "local-primary" }), refused("conflict", /already belongs/));
  const plan = await call<MigrationView>(ops.planMigration, { target: "eu-central", note: "Before the audit" });
  assert.deepEqual([plan.state, plan.source, plan.target, plan.ready, plan.version, plan.oldCopiesDays, plan.note, plan.requestedBy], ["planned", "local-primary", "eu-central", true, 1, 7, "Before the audit", { id: "hedy", name: "Hedy" }]);
  assert.deepEqual(plan.findings.map((finding) => [finding.check, finding.state]), [["source", "passed"], ["target", "passed"], ["policy", "passed"], ["tasks", "passed"], ["providers", "passed"], ["storage", "passed"]]);
  assert.deepEqual(plan.inventory, [{ kind: "database", items: 30 }]);
  assert.deepEqual([(await assignment()).region.id, (await assignment()).migration], ["local-primary", { id: plan.id, state: "planned", target: "eu-central" }]);
  await assert.rejects(call(ops.planMigration, { target: "eu-central" }), refused("conflict", /A move to region eu-central is planned/));

  // Starting it is the deployment's, at the version that was reviewed.
  await assert.rejects(call(ops.executeMigration, { id: plan.id, expectedVersion: 1 }, hedy), refused("forbidden", /Only the deployment's administrators start/));
  await assert.rejects(call(ops.executeMigration, { id: plan.id, expectedVersion: 3 }, olga), refused("conflict", /The plan changed since it was read/));
  const queued = await call<MigrationView>(ops.executeMigration, { id: plan.id, expectedVersion: 1 }, olga);
  assert.deepEqual([queued.state, queued.authorizedBy, typeof queued.task], ["queued", { id: "olga", name: "Olga" }, "string"]);
  assert.equal((await assignment()).region.id, "local-primary", "authorizing is not moving");

  // In the cut-over nothing of the organization is stored, processed or sent; before it, work goes on.
  const during: string[] = [];
  second.hooks.onCopy = async () => { during.push(`copying:${(await residency.decide(hedy, "store", { service: "search" })).allowed}`); };
  second.hooks.onFreeze = async () => {
    for (const action of ["store", "process", "send"] as const) {
      const decision = await residency.decide(hedy, action, { service: "search", destination: "api.example.com" });
      during.push(`cutover:${action}:${decision.code}`);
    }
    await assert.rejects(call(ops.cancelMigration, { id: plan.id }), refused("conflict", /The switch is under way/));
    await assert.rejects(residency.check(hedy, "store", { service: "search" }), (error: WorkspaceError) => refused("unavailable", /is being moved to region eu-central/)(error) && error.toBody().retryable === true);
  };
  await work();
  assert.deepEqual(during, ["copying:true", "copying:true", "copying:true", "cutover:store:unavailable", "cutover:process:unavailable", "cutover:send:unavailable"]);
  assert.deepEqual(second.calls, ["inspect", "inspect", "copy:1", "copy:2", "copy:3", "freeze", "copy:final", "verify"]);

  const done = await call<MigrationView>(ops.getMigration, { id: plan.id });
  assert.deepEqual([done.state, done.copied, done.recoveryPoint?.id, done.oldCopies?.state, done.switchedAt, done.endedAt], ["completed", { database: 31 }, `mark-${plan.id.slice(0, 4)}`, "kept", "2026-11-24T09:00:00.000Z", "2026-11-24T09:00:00.000Z"]);
  assert.equal(done.oldCopies?.until, "2026-12-01T09:00:00.000Z");
  assert.deepEqual(done.history.map((entry) => entry.state), ["planned", "queued", "checking", "copying", "cutover", "verifying", "completed"]);
  const moved = await assignment();
  assert.deepEqual([moved.region.id, moved.version, moved.since, moved.migration], ["eu-central", 1, "2026-11-24T09:00:00.000Z", undefined]);
  assert.deepEqual(await repository.assignment("default"), { workspace: "default", region: "eu-central", version: 1, assignedAt: clock.time, assignedBy: { id: "olga", name: "Olga" }, migration: plan.id });

  // The new routes: this deployment no longer keeps or computes the organization's data, and says where it lives.
  await assert.rejects(residency.check(hedy, "store", { service: "search" }), refused("forbidden", /lives in region eu-central, and this deployment is region local-primary/));
  await residency.check(hedy, "store", { service: "search", region: "eu-central" });
  await assert.rejects(call(ops.planMigration, { target: "local-primary" }), refused("forbidden", /lives in region eu-central/));

  // The old copies are kept for as long as the plan said, then removed by a task of their own.
  await work();
  assert.ok(!second.calls.includes("removeOldCopies"));
  clock.time += 7 * DAY + 1000;
  await work();
  assert.equal(second.calls.at(-1), "removeOldCopies");
  const after = await call<MigrationView>(ops.getMigration, { id: plan.id });
  assert.deepEqual([after.state, after.oldCopies?.state, typeof after.oldCopies?.removedAt, after.history.at(-1)?.note], ["completed", "removed", "string", "The old copies in region local-primary were removed."]);

  assert.deepEqual(await eventTypes(), ["region.region.registered", "region.migration.changed", "region.migration.changed", "region.migration.changed", "region.assignment.changed", "region.migration.changed"]);
  const trail = (await recorded()).filter((record) => record.capability === MOVE_TASK).reverse();
  assert.deepEqual(trail.map((record) => [record.outcome, record.operation?.ending, record.taskId]), [["done", "cutover", queued.task], ["done", "completed", queued.task], ["done", "completed", queued.task]]);
  assert.deepEqual((await tasks.list({ workspace: "default", limit: 10 })).map((task) => [task.kind, task.state]).sort(), [[MOVE_TASK, "done"], [OLD_COPIES_TASK, "done"]]);
  assert.equal((await configuration.resolve("region.id")).value, "local-primary");
});

test("GAT-31: a move the policy forbids is refused before a plan is made, and one the policy stops allowing is stopped when it runs", async () => {
  const { call, limit, recorded, register, work, second, repository } = await ready();
  await register("us-east");
  await limit("region.storeRegions", ["eu-central"]);
  await assert.rejects(call(ops.planMigration, { target: "us-east" }), refused("forbidden", /may not be stored in region us-east/));
  assert.deepEqual((await recorded()).map((record) => [record.capability, record.outcome, record.operation?.service, record.operation?.residency?.region]), [[RESIDENCY_CHECK, "forbidden", "region.migration", "us-east"]]);
  assert.deepEqual(await repository.migrations("default", 10), []);

  const plan = await call<MigrationView>(ops.planMigration, { target: "eu-central" });
  await call(ops.executeMigration, { id: plan.id, expectedVersion: plan.version }, olga);
  // Between the authorization and the run, the organization shortens its policy.
  await limit("region.storeRegions", []);
  await work();
  const stopped = await call<MigrationView>(ops.getMigration, { id: plan.id });
  assert.deepEqual([stopped.state, stopped.error?.code], ["failed", "forbidden"]);
  assert.ok(!second.calls.some((entry) => entry.startsWith("copy")), "nothing was copied");
  assert.equal(await repository.assignment("default"), undefined);
});

test("GAT-31: a copy that fails waits and goes on from where it stood; a comparison that fails takes the cut-over back", async () => {
  const { call, work, clock, second, tasks, residency, repository } = await ready();
  const plan = await call<MigrationView>(ops.planMigration, { target: "eu-central" });
  const queued = await call<MigrationView>(ops.executeMigration, { id: plan.id, expectedVersion: plan.version }, olga);
  // The second part fails once: the task waits, the move stays where it is, and work goes on meanwhile.
  second.hooks.onCopy = async (part) => { if (part === 2 && !second.calls.includes("copy:2:failed")) second.fail.copies = 1; };
  await work();
  assert.deepEqual(second.calls, ["inspect", "inspect", "copy:1", "copy:2:failed"]);
  assert.deepEqual([(await call<MigrationView>(ops.getMigration, { id: plan.id })).state, (await tasks.get(queued.task!))?.state], ["copying", "retrying"]);
  await residency.check(hedy, "store", { service: "search" });
  clock.time += 60_000;
  // The comparison then finds a difference: the switch is taken back at once and the organization is where it was.
  second.fail.verify = true;
  await work();
  assert.deepEqual(second.calls.slice(4), ["copy:2", "copy:3", "freeze", "copy:final", "verify", "discard"], "the first part was not copied again");
  const failed = await call<MigrationView>(ops.getMigration, { id: plan.id });
  assert.deepEqual([failed.state, failed.error?.code, failed.recoveryPoint?.id], ["failed", "precondition_failed", `mark-${plan.id.slice(0, 4)}`]);
  assert.match(failed.error!.message, /The target does not hold what the source holds: The target holds 30 of 31 rows\./);
  assert.deepEqual([(await tasks.get(queued.task!))?.state, await repository.assignment("default")], ["failed", undefined]);
  await residency.check(hedy, "store", { service: "search" });
  // It can be planned and carried out again.
  second.fail.verify = false;
  const again = await call<MigrationView>(ops.planMigration, { target: "eu-central" });
  await call(ops.executeMigration, { id: again.id, expectedVersion: again.version }, olga);
  await work();
  assert.equal((await call<MigrationView>(ops.getMigration, { id: again.id })).state, "completed");
});

test("GAT-31: a move is cancelled while it is planned or copying, and what was copied is removed", async () => {
  const { call, work, second, repository, tasks } = await ready();
  const first = await call<MigrationView>(ops.planMigration, { target: "eu-central" });
  await assert.rejects(call(ops.cancelMigration, { id: first.id }, grace), refused("forbidden"));
  assert.equal((await call<MigrationView>(ops.cancelMigration, { id: first.id })).state, "cancelled");
  await assert.rejects(call(ops.cancelMigration, { id: first.id }), refused("conflict", /has ended/));
  await assert.rejects(call(ops.executeMigration, { id: first.id, expectedVersion: 2 }, olga), refused("conflict", /only a planned one is started/));

  const plan = await call<MigrationView>(ops.planMigration, { target: "eu-central" });
  const queued = await call<MigrationView>(ops.executeMigration, { id: plan.id, expectedVersion: plan.version }, olga);
  second.hooks.onCopy = async (part) => { if (part === 2) await call(ops.cancelMigration, { id: plan.id }); };
  await work();
  const cancelled = await call<MigrationView>(ops.getMigration, { id: plan.id });
  assert.deepEqual([cancelled.state, cancelled.history.at(-1)?.by?.id], ["cancelled", "hedy"]);
  assert.deepEqual(second.calls.filter((entry) => !entry.startsWith("inspect")), ["copy:1", "copy:2", "discard"]);
  assert.equal(await repository.assignment("default"), undefined);
  assert.ok(["cancelled", "done"].includes((await tasks.get(queued.task!))!.state));
  assert.deepEqual((await call<MigrationView[]>(ops.listMigrations)).map((move) => move.state), ["cancelled", "cancelled"]);
});

test("GAT-31: a deployment of one region plans a move and says what is missing; nothing starts", async () => {
  const { call, tasks } = await ready({ transport: false });
  const plan = await call<MigrationView>(ops.planMigration, { target: "eu-central" });
  assert.equal(plan.ready, false);
  assert.deepEqual(plan.findings.filter((finding) => finding.state === "blocked").map((finding) => finding.check), ["transport"]);
  await assert.rejects(call(ops.executeMigration, { id: plan.id, expectedVersion: plan.version }, olga), refused("precondition_failed", /has nothing that carries data to another region/));
  assert.deepEqual(await tasks.list({ workspace: "default", limit: 10 }), []);
  // A region that cannot hold an organization is said too.
  await call(ops.cancelMigration, { id: plan.id });
  await call(ops.registerRegion, { id: "edge", name: "Edge cache", storage: ["objects"], expectedVersion: 0 }, olga);
  const edge = await call<MigrationView>(ops.planMigration, { target: "edge" });
  assert.match(edge.findings.find((finding) => finding.check === "target")!.message, /is not registered as keeping database/);
});

test("GAT-32: a check that cannot be made stops the work and is recorded; it never lets anything through", async () => {
  const broken = memoryRegions();
  let down = false;
  const repository: RegionRepository = { ...broken, assignment: async (workspace) => { if (down) throw new Error("The database does not answer."); return broken.assignment(workspace); } };
  const { residency, recorded, call } = await setup({ repository });
  await residency.check(grace, "store", { service: "search" });
  down = true;
  for (const action of ["store", "process", "send"] as const) {
    await assert.rejects(residency.check(grace, action, { service: "backup", region: "local-primary", destination: "api.example.com" }),
      (error: WorkspaceError) => refused("unavailable", /could not be checked, so the work stops: The database does not answer\./)(error) && error.toBody().retryable === true);
  }
  assert.deepEqual((await call<ResidencyDecision>(ops.checkResidency, { action: "store" }, grace)).code, "unavailable");
  assert.deepEqual((await recorded()).map((record) => [record.outcome, record.operation?.residency?.action]).reverse(), [["unavailable", "store"], ["unavailable", "process"], ["unavailable", "send"]]);
  down = false;
  await residency.check(grace, "store", { service: "search" });
});

test("GAT-32: after a rollback, an organization whose region this code does not know is frozen, not guessed", async () => {
  const { residency, repository, call, register } = await setup();
  // A newer release registered a region and moved the organization there; the release was taken back, the data was not.
  await repository.putAssignment({ workspace: "default", region: "ap-south", version: 3, assignedAt: 1, assignedBy: { id: "olga", name: "Olga" } });
  for (const action of ["store", "process", "send"] as const) {
    await assert.rejects(residency.check(hedy, action, { service: "search", destination: "api.example.com" }), refused("unavailable", /belongs to region ap-south, which this deployment does not know/));
  }
  const shown = await call<{ region: RegionView; version: number }>(ops.getAssignment);
  assert.deepEqual([shown.region.id, shown.region.registered, shown.version], ["ap-south", false, 3]);
  // Another organization is untouched, and registering the region puts this one right: it lives there, not here.
  await residency.check({ ...hedy, workspace: "other" }, "store", { service: "search" });
  await register("ap-south");
  await assert.rejects(residency.check(hedy, "store", { service: "search" }), refused("forbidden", /lives in region ap-south/));
  await residency.check(hedy, "store", { service: "search", region: "ap-south" });
});

test("GAT-32: a move whose task is gone does not leave the organization frozen", async () => {
  const { call, work, second, residency, tasks, repository } = await ready();
  const plan = await call<MigrationView>(ops.planMigration, { target: "eu-central" });
  const queued = await call<MigrationView>(ops.executeMigration, { id: plan.id, expectedVersion: plan.version }, olga);
  // The last pass fails in the cut-over: nothing waits there, the switch is taken back.
  second.fail.final = true;
  await work();
  assert.deepEqual(second.calls.slice(-3), ["freeze", "copy:final:failed", "discard"]);
  const back = await call<MigrationView>(ops.getMigration, { id: plan.id });
  assert.deepEqual([back.state, (await tasks.get(queued.task!))?.state], ["failed", "failed"]);
  assert.match(back.error!.message, /The target region stopped answering/);
  await residency.check(hedy, "store", { service: "search" });

  // A process that died in the cut-over left the move frozen and its task ended by someone: the next check ends the move.
  second.fail.final = false;
  const next = await call<MigrationView>(ops.planMigration, { target: "eu-central" });
  const started = await call<MigrationView>(ops.executeMigration, { id: next.id, expectedVersion: next.version }, olga);
  const record = (await repository.migration("default", next.id))!;
  await repository.putMigration({ ...record, state: "cutover", version: record.version + 1 });
  await tasks.cancel(started.task!);
  assert.equal((await residency.decide(hedy, "store", { service: "search" })).allowed, true);
  const settled = await call<MigrationView>(ops.getMigration, { id: next.id });
  assert.deepEqual([settled.state, settled.error?.code], ["failed", "precondition_failed"]);
  assert.match(settled.error!.message, /stopped before the switch and the organization stays in region local-primary/);
});

test("GAT-32: the operations view says what the server runs on, and which shortcomings only show and which stop work", async () => {
  const { call, residency, limit } = await setup({ env: { WORKSPACE_REGION_ID: "eu-central" } });
  await assert.rejects(call(ops.getOperations, {}, hedy), refused("forbidden", /Only the deployment's administrators see/));
  residency.declareProviders("models", async () => [
    { id: "models.openai", name: "OpenAI", kind: "model", region: "us-east", stores: false, processes: true },
    { id: "models.local", name: "Local models", kind: "model", region: "eu-central", stores: false, processes: true, private: true },
    { id: "models.unknown", name: "Somewhere", kind: "model", stores: true, processes: true },
  ]);
  assert.throws(() => residency.declareProviders("models", async () => []), /twice/);
  residency.declareProviders("automation", async () => { throw new Error("The connections could not be read."); });
  await limit("region.processRegions", ["eu-west"]);
  const report = await call<OperationsReport>(ops.getOperations, {}, olga);
  assert.deepEqual(report.region, { id: "eu-central", registered: false, moves: true });
  assert.equal(report.runtime.node, process.version);
  assert.equal(report.runtime.tzdb, process.versions.tz);
  assert.equal(report.languages.length, 19);
  assert.deepEqual(report.languages.slice(0, 3).map((language) => [language.tag, language.texts]), [["en-US", "complete"], ["zh-CN", "complete"], ["zh-TW", "fallback"]]);
  assert.deepEqual(report.fonts, { managed: false, families: [] });
  // Where each provider keeps and computes data, and whether the organization's policy allows it.
  assert.deepEqual(report.providers.map((provider) => [provider.id, provider.region, provider.allowed]), [["models.openai", "us-east", false], ["models.local", "eu-central", true], ["models.unknown", undefined, false]]);
  const checks = Object.fromEntries(report.checks.map((check) => [check.id, [check.state, check.affects]]));
  // What only changes how something looks is declared as that; what stops work is never a degradation.
  assert.deepEqual([checks.languages, checks.fonts], [["degraded", "display"], ["degraded", "display"]]);
  assert.deepEqual([checks.residency, checks.timeZones, checks.providers], [["ok", "business"], ["ok", "business"], ["failed", "business"]]);
  assert.match(report.checks.find((check) => check.id === "providers")!.message, /automation could not say where its providers keep and compute data/);
  assert.ok(report.checks.every((check) => check.affects === "business" ? check.state !== "degraded" : check.state !== "failed"));
  assert.deepEqual(report.pending, []);
});

test("GAT-32: the operations view shows a residency check that cannot be made as failed", async () => {
  const broken = memoryRegions();
  const repository: RegionRepository = { ...broken, region: async () => { throw new Error("The database does not answer."); } };
  const { call } = await setup({ repository });
  const report = await call<OperationsReport>(ops.getOperations, {}, olga);
  const check = report.checks.find((entry) => entry.id === "residency")!;
  assert.deepEqual([check.state, check.affects], ["failed", "business"]);
  assert.match(check.message, /cannot be made, so work that stores, processes or sends an organization's data stops/);
});
