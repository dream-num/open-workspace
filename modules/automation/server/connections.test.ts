import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import { test } from "node:test";
import { flowDslVersion, flowEvents, type FlowDocument, type FlowTask } from "@open-workspace/automation-contracts";
import { connectionEvents, connectionOperations as ops, connectionSteps, type ConnectionView, type ConnectionWithSecret } from "@open-workspace/automation-contracts/connections";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { WorkspaceError } from "@open-workspace/core/errors";
import { memoryAudit } from "@open-workspace/server-core/audit";
import { memoryConfig } from "@open-workspace/server-core/config/memory";
import { sealedSecrets, sealer } from "@open-workspace/server-core/config/secrets";
import { createEvents } from "@open-workspace/server-core/events";
import { memoryOutbox } from "@open-workspace/server-core/events/repository";
import { createTasks } from "@open-workspace/server-core/tasks";
import { memoryTasks } from "@open-workspace/server-core/tasks/memory";
import { startConnections } from "./connections.ts";
import { memoryAutomation } from "./memory.ts";
import type { OutsideAnswer, OutsideRequest } from "./outside.ts";
import type { DocumentRun } from "./repository.ts";
import type { EngineStepResult } from "./runner.ts";

/*
 * The rules of outside connections (X6), asked of the module's own parts with stores in memory and a transport that
 * answers what the test says: who may use a connection and what it may receive, where a kept secret may go, how a
 * rotated signing secret is still taken, and a callback that comes before the call's answer. The scenarios through
 * the composed server, over HTTP and MCP on both databases, are in apps/api/src/connections.test.ts.
 */

const DAY = 24 * 60 * 60 * 1000;
// A literal address on the public Internet, so that no name has to be resolved to check it.
const ADDRESS = "https://93.184.216.34/api";
const sign = (secret: string, id: string, timestamp: number, body: string) =>
  `v1,${createHmac("sha256", Buffer.from(secret.replace(/^whsec_/, ""), "base64")).update(`${id}.${timestamp}.${body}`).digest("base64")}`;

function setup(settings: { privateOnly?: boolean; callbackSeconds?: number } = {}) {
  const clock = { time: Date.UTC(2026, 10, 24, 9) };
  const repository = memoryAutomation();
  const tasks = createTasks({ repository: memoryTasks() });
  tasks.defineQueue({ name: "automation", concurrency: 1, organizationShare: 1, timeoutMs: 1000, maxWaiting: 100, maxWaitingPerOrganization: 100 });
  const events = createEvents({ outbox: memoryOutbox(), tasks });
  events.declare("automation", [...Object.values(flowEvents), ...Object.values(connectionEvents)]);
  const secrets = sealedSecrets(memoryConfig(), sealer(randomBytes(32)));
  const audit = memoryAudit();
  const sent: OutsideRequest[] = [];
  const outside = { answer: (_request: OutsideRequest): Partial<OutsideAnswer> | Promise<Partial<OutsideAnswer>> => ({}) };
  const woken: string[] = [];
  const context = (id: string, role?: ExecutionContext["role"]): ExecutionContext =>
    ({ workspace: "default", actor: { id, name: id[0].toUpperCase() + id.slice(1), kind: "person" }, scopes: ["read", "write"], channel: "http", requestId: `r-${id}`, ...(role ? { role } : {}) });
  const connections = startConnections({
    repository, secrets, events, tasks, audit, memberships: { groupsOf: async (_workspace, user) => user === "bob" ? ["finance"] : [] },
    settings: { callbackSeconds: async () => settings.callbackSeconds ?? 86_400, privateOnly: async () => settings.privateOnly ?? false },
    runner: { wake: async (_workspace, run) => { woken.push(run); }, runContext: (run) => ({ ...context(run.actor.id), channel: "automation" }) },
    rules: async () => ({ privateNetworks: false, loopback: false }), origin: () => "https://workspace.example.com", now: () => clock.time,
    transport: async (request) => { sent.push(request); return { status: 202, headers: { "content-type": "application/json" }, text: "{\"accepted\":true}", truncated: false, ...await outside.answer(request) }; },
  });
  const call = async <T>(id: string, input: object, who = context("hedy", "admin")): Promise<T> => {
    const capability = connections.capabilities.find((entry) => entry.definition.id === id)!;
    return await capability.run(input as Record<string, unknown>, who) as T;
  };
  const create = (input: object = {}) => call<ConnectionWithSecret>(ops.adminCreate.id, {
    name: "ERP", address: ADDRESS, proof: { kind: "signed" }, operations: [{ name: "orders.create", method: "POST", path: "/orders" }, { name: "orders.list", method: "GET", path: "/orders" }],
    users: { everyone: true }, data: { kinds: ["*"] }, approval: { firstUse: false }, ...input,
  });
  /** One step of one run of a flow, as the runner hands it to the engine: the last task of the definition. */
  async function step(kind: "call" | "wait", owner: string, input: Record<string, unknown>, more: { run?: string; before?: FlowDocument["do"] } = {}): Promise<EngineStepResult> {
    const id = connectionSteps[kind].id;
    const task = { call: `${id}:1@default`, with: input } as FlowTask;
    const before = more.before ?? [];
    const definition: FlowDocument = { document: { dsl: flowDslVersion, namespace: "default", name: "orders", version: "1.0.0" }, do: [...before, { order: task }] };
    const pointer = `/do/${before.length}/order`;
    const run: DocumentRun = { id: more.run ?? "run1", flow: "flow1", workspace: "default", revision: 1, mode: "live", state: "running", at: clock.time, correlationId: "chain1", actor: context(owner).actor };
    if (!await repository.documentRun("default", run.id)) await repository.putDocumentRun(run);
    return connections.steps[id]({ run, key: pointer, pointer, name: "order", task, input, definition, context: { ...context(owner), channel: "automation" }, signal: new AbortController().signal });
  }
  const refused = (code: string, message: RegExp) => (error: WorkspaceError) => { assert.equal(error.code, code, error.message); assert.match(error.message, message); return true; };
  const callback = (token: string, secret: string | undefined, body: string, id = `cb-${randomBytes(4).toString("hex")}`) => {
    const timestamp = Math.floor(clock.time / 1000);
    return connections.receive(token, secret ? { "webhook-id": id, "webhook-timestamp": String(timestamp), "webhook-signature": sign(secret, id, timestamp, body) } : {}, body);
  };
  const tokenOf = (request: OutsideRequest) => new URL(request.headers["workspace-callback-url"]).pathname.split("/").pop()!;
  return { clock, repository, secrets, audit, sent, outside, woken, context, connections, call, create, step, refused, callback, tokenOf };
}

test("a step calls only through a connection its owner may use, an operation it allows, with data it may receive", async () => {
  const { create, step, refused, sent, audit } = setup();
  const erp = await create({ users: { people: ["ada"], groups: ["finance"] }, data: { kinds: ["input"] } });
  const body = { item: "${ $workflow.input.item }" };

  const done = await step("call", "ada", { connection: erp.id, operation: "orders.create", body });
  assert.deepEqual(done, { output: { status: 202, body: { accepted: true } } });
  assert.deepEqual([sent[0].method, sent[0].url], ["POST", `${ADDRESS}/orders`]);
  assert.ok("output" in await step("call", "bob", { connection: erp.id, operation: "orders.list" }), "Bob is in a group that may use it");
  await assert.rejects(step("call", "carol", { connection: erp.id, operation: "orders.create", body }), refused("forbidden", /Carol is not among the people who may use the connection ERP/));
  await assert.rejects(step("call", "ada", { connection: erp.id, operation: "orders.delete" }), refused("forbidden", /does not allow the operation orders.delete/));
  await assert.rejects(step("call", "ada", { connection: "cn-none", operation: "orders.create" }), refused("not_found", /There is no connection cn-none/));
  // What a step would send is read from its expressions: a file's name is not what this connection may receive.
  const read = [{ read: { call: "drive.file.get:1@default", with: { id: "f1" }, export: { as: "${ $context + { read: . } }" } } as FlowTask }];
  await assert.rejects(step("call", "ada", { connection: erp.id, operation: "orders.create", body: { name: "${ $context.read.name }" } }, { before: read }),
    refused("forbidden", /The connection ERP may not receive drive data, which this step would send/));
  assert.equal(sent.length, 2, "nothing was sent for what was refused");

  // Every step is in the audit log with the flow, whom it ran as, the connection and how it ended; never what was sent.
  const records = (await audit.list({ workspace: "default", limit: 50 })).reverse();
  assert.deepEqual(records.map((record) => [record.capability, record.outcome, record.operation?.connection, record.operation?.onBehalfOf, record.operation?.resource?.id]), [
    ["automation.connection.call", "done", erp.id, "ada", "flow1"], ["automation.connection.call", "done", erp.id, "bob", "flow1"], ["automation.connection.call", "forbidden", erp.id, "carol", "flow1"],
    ["automation.connection.call", "forbidden", erp.id, "ada", "flow1"], ["automation.connection.call", "not_found", "cn-none", "ada", "flow1"], ["automation.connection.call", "forbidden", erp.id, "ada", "flow1"],
  ]);
  assert.equal(JSON.stringify(records).includes("item"), false);
});

test("an organization that keeps its flows to its own services refuses any other connection, by the setting's name", async () => {
  const { create, step, refused, sent } = setup({ privateOnly: true });
  const outsideCompany = await create();
  const own = await create({ name: "Warehouse", data: { kinds: ["*"], private: true, region: "eu" } });
  await assert.rejects(step("call", "ada", { connection: outsideCompany.id, operation: "orders.list" }), refused("forbidden", /automation\.connectionsPrivateOnly/));
  assert.ok("output" in await step("call", "ada", { connection: own.id, operation: "orders.list" }));
  assert.equal(sent.length, 1);
});

test("a connection's secrets are sealed, shown once or never, and a kept one goes only where it was given for", async () => {
  const { create, call, context, refused, secrets, repository, sent, step } = setup();
  const made = await create({ name: "Billing", proof: { kind: "key", header: "X-Api-Key" }, secret: "k-first" });
  assert.match(made.signingSecret, /^whsec_/);
  assert.equal(made.secretSet, true);
  const kept = (await repository.connection("default", made.id))!;
  assert.deepEqual([await secrets.read(kept.secretRef!), await secrets.read(kept.signingRef)], ["k-first", made.signingSecret]);
  assert.equal(JSON.stringify(kept).includes("k-first"), false, "the row keeps references, never a secret");
  const [listed] = await call<ConnectionView[]>(ops.adminList.id, {});
  assert.deepEqual(["signingSecret" in listed, JSON.stringify(listed).includes("k-first"), listed.secretSet], [false, false, true]);

  await assert.rejects(call(ops.adminList.id, {}, context("ada", "member")), refused("forbidden", /owners and administrators/));
  await assert.rejects(call(ops.adminCreate.id, { name: "No key", address: ADDRESS, proof: { kind: "key" } }), refused("invalid_input", /needs the key/));
  await assert.rejects(call(ops.adminCreate.id, { name: "Plain", address: "http://93.184.216.34/api", proof: { kind: "signed" } }), refused("invalid_input", /https/));
  await assert.rejects(call(ops.adminCreate.id, { name: "Near", address: "https://10.1.2.3/api", proof: { kind: "signed" } }), refused("invalid_input", /private network/));
  await assert.rejects(call(ops.adminCreate.id, { name: "Twice", address: ADDRESS, proof: { kind: "signed" }, operations: [{ name: "a", method: "GET", path: "/a" }, { name: "a", method: "POST", path: "/b" }] }), refused("invalid_input", /Two operations are named a/));

  // Moved to another address, the kept key is not sent there: it has to be given again.
  await assert.rejects(call(ops.adminUpdate.id, { id: made.id, expectedVersion: 1, address: "https://93.184.216.35/api" }), refused("invalid_input", /needs its secret again/));
  await assert.rejects(call(ops.adminUpdate.id, { id: made.id, expectedVersion: 1, proof: { kind: "key" } }), refused("invalid_input", /needs its secret again/));
  await assert.rejects(call(ops.adminUpdate.id, { id: made.id, expectedVersion: 7, name: "Late" }), refused("conflict", /changed by someone else/));
  const moved = await call<ConnectionView>(ops.adminUpdate.id, { id: made.id, expectedVersion: 1, address: "https://93.184.216.35/api", secret: "k-second" });
  assert.deepEqual([moved.address, moved.version, moved.secretSet], ["https://93.184.216.35/api", 2, true]);
  assert.equal(await secrets.read(kept.secretRef!), "", "the key before is forgotten");
  await step("call", "ada", { connection: made.id, operation: "orders.list" });
  assert.deepEqual([sent[0].url, sent[0].headers["x-api-key"]], ["https://93.184.216.35/api/orders", "k-second"]);

  // Proved by signatures from now on, it needs no key, and the one kept is forgotten.
  const signed = await call<ConnectionView>(ops.adminUpdate.id, { id: made.id, expectedVersion: 2, proof: { kind: "signed" } });
  assert.deepEqual([signed.proof, signed.secretSet], [{ kind: "signed" }, false]);
  const after = (await repository.connection("default", made.id))!;
  assert.equal(after.secretRef, undefined);

  // Removed, its secrets are forgotten with it.
  assert.deepEqual(await call(ops.adminRemove.id, { id: made.id }), { removed: made.id });
  assert.equal(await secrets.read(after.signingRef), "");
  assert.equal(await repository.connection("default", made.id), undefined);
});

test("a test asks the service with the proof, sends nothing of the organization, and records how it went", async () => {
  const { create, call, sent, outside, refused } = setup();
  const erp = await create();
  const first = await call<{ ok: boolean; status?: number; connection: ConnectionView }>(ops.adminTest.id, { id: erp.id });
  assert.deepEqual([first.ok, first.status, first.connection.health?.ok, sent[0].method, sent[0].url, sent[0].body], [true, 202, true, "GET", ADDRESS, undefined]);
  outside.answer = () => ({ status: 401 });
  const second = await call<{ ok: boolean; message?: string; connection: ConnectionView }>(ops.adminTest.id, { id: erp.id, operation: "orders.list" });
  assert.deepEqual([second.ok, second.message, second.connection.health?.status, sent[1].url], [false, "The service refused the workspace's proof (401).", 401, `${ADDRESS}/orders`]);
  await assert.rejects(call(ops.adminTest.id, { id: erp.id, operation: "orders.create" }), refused("invalid_input", /A test only reads/));
});

test("a waiting step gives the service an address valid once, until its time, and takes a callback signed with the connection's secret", async () => {
  const { create, step, callback, tokenOf, sent, woken, clock, call, repository } = setup({ callbackSeconds: 3600 });
  const erp = await create();
  const input = { connection: erp.id, operation: "orders.create", body: { item: "Pens" }, timeoutSeconds: 7200, schema: { type: "object", required: ["order"] } };
  const first = await step("wait", "ada", input);
  assert.ok("waiting" in first);
  assert.deepEqual([first.waiting.for, first.waiting.connection, first.waiting.until], ["callback", erp.id, clock.time + 3600_000], "no longer than the organization allows");
  const request = sent[0];
  const token = tokenOf(request);
  assert.deepEqual(JSON.parse(request.body!), { item: "Pens", callback: { url: `https://workspace.example.com/workspace-api/automation/callbacks/${token}`, expiresAt: new Date(clock.time + 3600_000).toISOString() } });
  assert.equal(request.headers["workspace-callback-expires"], new Date(clock.time + 3600_000).toISOString());
  const wait = (await repository.callbackOf("run1", "/do/0/order"))!;
  assert.notEqual(wait.tokenHash, token, "the token is kept only as its hash");
  assert.equal(await first.waiting.came!(), false);
  // Asked again while it waits, the step does not call the service a second time.
  assert.ok("waiting" in await step("wait", "ada", input));
  assert.equal(sent.length, 1);

  const body = JSON.stringify({ order: 7 });
  assert.equal((await callback(token, erp.signingSecret, JSON.stringify({ nothing: true }))).status, 400);
  // A rotated secret: the one before is taken for a day, then no longer.
  const rotated = await call<ConnectionWithSecret>(ops.adminRotate.id, { id: erp.id });
  assert.notEqual(rotated.signingSecret, erp.signingSecret);
  clock.time += 60_000;
  assert.equal((await callback("x".repeat(43), erp.signingSecret, body)).status, 404);
  const taken = await callback(token, erp.signingSecret, body);
  assert.deepEqual([taken.status, taken.body], [202, { accepted: true }]);
  assert.deepEqual(woken, ["run1"]);
  assert.equal(await first.waiting.came!(), true);
  assert.equal((await callback(token, rotated.signingSecret, body)).status, 409, "valid once");
  assert.deepEqual(await step("wait", "ada", input), { output: { state: "received", status: 202, body: { order: 7 } } });
  assert.equal(sent.length, 1);

  // Another run, after the day of overlap: the old secret signs nothing any more, the new one does.
  const second = await step("wait", "ada", input, { run: "run2" });
  assert.ok("waiting" in second);
  clock.time += DAY;
  const later = await step("wait", "ada", { ...input, timeoutSeconds: 60 }, { run: "run3" });
  assert.ok("waiting" in later);
  const fresh = tokenOf(sent[2]);
  assert.equal((await callback(fresh, erp.signingSecret, body)).status, 401);
  assert.equal((await callback(fresh, rotated.signingSecret, body)).status, 202);
  // The second run's time ran out during that day: its callback is late, and the run goes on along its timeout branch.
  const late = await callback(tokenOf(sent[1]), rotated.signingSecret, body);
  assert.deepEqual([late.status, late.body.code], [410, "precondition_failed"]);
  assert.deepEqual(woken, ["run1", "run3", "run2"]);
  assert.deepEqual(await step("wait", "ada", input, { run: "run2" }), { output: { state: "timeout", status: 202 } });
});

test("a callback that comes before the call's answer was read ends the step at once, and an unsigned one is taken only where the connection says so", async () => {
  const { create, step, callback, tokenOf, outside, connections, sent, repository, woken } = setup();
  const open = await create({ signedCallbacks: false });
  // The service calls back while it is still answering the call.
  outside.answer = async (request) => {
    const answered = await connections.receive(tokenOf(request), { "content-type": "application/json" }, JSON.stringify({ order: 1 }));
    assert.equal(answered.status, 202);
    return { status: 200 };
  };
  assert.deepEqual(await step("wait", "ada", { connection: open.id, operation: "orders.create" }), { output: { state: "received", status: 200, body: { order: 1 } } });
  assert.deepEqual(JSON.parse(sent[0].body!).callback.url.startsWith("https://workspace.example.com/workspace-api/automation/callbacks/"), true);

  outside.answer = () => ({});
  const strict = await create({ name: "Strict" });
  const waiting = await step("wait", "ada", { connection: strict.id, operation: "orders.create" }, { run: "run2" });
  assert.ok("waiting" in waiting);
  const token = tokenOf(sent[1]);
  assert.equal((await callback(token, undefined, "{}")).status, 401);
  assert.equal((await callback(token, strict.signingSecret, "not json")).status, 400);
  assert.equal((await callback(token, strict.signingSecret, "")).status, 202, "a callback without a body is taken where the step asks for no shape");

  // A run that was cancelled while it waited is not resumed by a callback that comes afterwards.
  assert.ok("waiting" in await step("wait", "ada", { connection: strict.id, operation: "orders.create" }, { run: "run3" }));
  await repository.putDocumentRun({ ...(await repository.documentRun("default", "run3"))!, state: "cancelled" });
  const gone = await callback(tokenOf(sent[2]), strict.signingSecret, "{}");
  assert.deepEqual([gone.status, gone.body.code, woken.includes("run3")], [410, "precondition_failed", false]);
});

test("a use that needs approval waits, is asked for once, and goes on or fails by what an administrator answers", async () => {
  const { create, step, call, refused, sent, woken, repository, context, audit } = setup();
  const crm = await create({ name: "CRM", approval: { firstUse: true, kinds: [] } });
  const input = { connection: crm.id, operation: "orders.create", body: { name: "Grace" } };
  const first = await step("call", "ada", input);
  assert.ok("waiting" in first);
  assert.deepEqual([first.waiting.for, first.waiting.reason], ["approval", "Waiting for an administrator to approve this flow's use of CRM."]);
  await step("call", "ada", input, { run: "run2" });
  const asked = await repository.approvals("default");
  assert.equal(asked.length, 1, "asked for once per flow and connection");
  assert.equal(sent.length, 0);
  // The runs that wait are woken when it is decided.
  await repository.putDocumentRun({ ...(await repository.documentRun("default", "run1"))!, state: "waiting" });
  await assert.rejects(call(ops.approvalDecide.id, { id: asked[0].id, decision: "approve" }, context("ada", "member")), refused("forbidden", /owners and administrators/));
  await call(ops.approvalDecide.id, { id: asked[0].id, decision: "decline", note: "Not yet." });
  assert.deepEqual(woken, ["run1"]);
  await assert.rejects(step("call", "ada", input), refused("forbidden", /An administrator declined this flow's use of CRM: Not yet\./));
  // Decided again, the other way.
  await call(ops.approvalDecide.id, { id: asked[0].id, decision: "approve" });
  assert.ok("output" in await step("call", "ada", input));
  assert.equal(sent.length, 1);
  const decisions = (await audit.list({ workspace: "default", limit: 50 })).filter((record) => record.capability.startsWith("automation.approval."));
  assert.deepEqual(decisions.map((record) => [record.capability, record.actor.id, record.operation?.connection, record.operation?.onBehalfOf]).reverse(),
    [["automation.approval.declined", "hedy", crm.id, "ada"], ["automation.approval.approved", "hedy", crm.id, "ada"]]);
});
