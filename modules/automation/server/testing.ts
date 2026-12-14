import assert from "node:assert/strict";
import { test } from "node:test";
export { send as sendOutside } from "./outside.ts";
export { mentionableConnectors } from "./mentionable.ts";
import { flowDslVersion } from "@open-workspace/automation-contracts";
import type { Approval, AutomationRepository, CallbackWait, Connection, Connector, ConnectorLink, DocumentFlow, DocumentRun, Flow, FlowRevisionRecord, FlowRun, RunWait, StepRecord, StoredMentionTask, TableWatch, AgentWatch } from "./repository.ts";

/* What every store of flows does, run against each (memory here, both databases in platform/database). */

const flow = (id: string, change: Partial<Flow> = {}): Flow => ({
  id, workspace: "default", name: `Flow ${id}`, owner: { id: "ada", name: "Ada" }, starter: { event: "files.file.created", where: { kind: "sheet" } },
  steps: [{ capability: "office.document.create", input: { name: "Notes for {{event.data.name}}", kind: "doc" } }], enabled: true, createdAt: 100, ...change,
});
const run = (id: string, change: Partial<FlowRun> = {}): FlowRun => {
  const made: FlowRun = { id, flow: "f1", workspace: "default", event: `e-${id}`, correlationId: "c1", task: `t-${id}`, at: 100, ...change };
  if (made.task === undefined) delete made.task;
  return made;
};

export function automationRepositoryContract(name: string, make: () => AutomationRepository | Promise<AutomationRepository>) {
  test(`${name}: one task per Chat mention and connector survives redelivery and stale state changes (CAT-60, CAT-61)`, async () => {
    const store = await make();
    const task: StoredMentionTask = {
      workspace: "default", id: "task", author: "ada", message: "source", thread: "root", conversation: "room", connector: "agent",
      state: "waiting_for_input", waitReason: "grant", sequence: 0, createdAt: 10, grantExpiresAt: 20, files: [],
      reach: { channel: "automation", capability: "automation.mentiontask.send", items: [], uses: [], targets: [] },
    };
    const race = await Promise.all(["first", "replay"].map(id => store.addMentionTask({ ...task, id })));
    assert.equal(race.filter(Boolean).length, 1);
    const kept = await store.mentionTaskFor(task.workspace, task.message, task.connector);
    assert.ok(kept);
    assert.deepEqual(await store.mentionTask(task.workspace, kept.id), { ...task, id: kept.id });
    assert.equal(await store.mentionTask("other", kept.id), undefined);
    assert.equal(await store.addMentionTask({ ...task, workspace: "other", id: "other-room-task" }), true);
    assert.equal(await store.addMentionTask({ ...task, connector: "another-agent", id: "other-agent-task" }), true);
    const { waitReason: _grant, ...source } = kept;
    const next = { ...source, state: "running" as const, remoteId: "remote", sequence: kept.sequence + 1 };
    assert.equal(await store.updateMentionTask(next, kept.sequence), true);
    assert.equal(await store.updateMentionTask({ ...next, state: "cancelled" }, kept.sequence), false);
    assert.deepEqual(await store.mentionTask(task.workspace, kept.id), next);
    assert.equal((await store.mentionTaskFor("other", task.message, task.connector))?.state, "waiting_for_input");
  });

  test(`${name}: flows are kept as given, per organization, and the enabled ones an event starts are found`, async () => {
    const store = await make();
    await store.putFlow(flow("f1"));
    await store.putFlow(flow("f2", { createdAt: 200, enabled: false }));
    await store.putFlow(flow("f3", { createdAt: 300, starter: { event: "files.file.saved" } }));
    await store.putFlow(flow("f4", { workspace: "other" }));
    if (store.eventInterests) {
      const types = ["files.file.created", "files.file.saved", "notes.note.added"];
      assert.deepEqual((await store.eventInterests("default", types)).flows, new Set(types.slice(0, 2)));
      assert.deepEqual((await store.eventInterests("other", types)).flows, new Set([types[0]]));
      assert.deepEqual((await store.eventInterests("default", [types[2]])).flows, new Set());
    }
    assert.deepEqual(await store.flow("default", "f1"), flow("f1"));
    assert.equal(await store.flow("other", "f1"), undefined);
    assert.deepEqual((await store.flows("default")).map((entry) => entry.id), ["f1", "f2", "f3"]);
    assert.deepEqual((await store.starting("default", "files.file.created")).map((entry) => entry.id), ["f1"]);
    await store.putFlow({ ...flow("f2", { createdAt: 200 }), enabled: true, name: "Renamed" });
    assert.deepEqual((await store.starting("default", "files.file.created")).map((entry) => [entry.id, entry.name]), [["f1", "Flow f1"], ["f2", "Renamed"]]);
    await store.removeFlow("other", "f1");
    await store.removeFlow("default", "f2");
    assert.deepEqual((await store.flows("default")).map((entry) => entry.id), ["f1", "f3"]);
  });

  test(`${name}: a run is added once per event, and a flow's chain and pace are known`, async () => {
    const store = await make();
    await store.putFlow(flow("f1"));
    assert.equal(await store.addRun(run("r1")), true);
    assert.equal(await store.addRun(run("r1b", { event: "e-r1" })), false);
    assert.equal(await store.addRun(run("r2", { correlationId: "c2", at: 200 })), true);
    assert.equal(await store.addRun(run("r3", { correlationId: "c1", at: 300, suppressed: "loop", task: undefined })), true);
    assert.equal(await store.ranInChain("f1", "c1", "e-r1"), false, "its own event is not another run in the chain");
    assert.equal(await store.ranInChain("f1", "c1", "e-other"), true);
    assert.equal(await store.ranInChain("f1", "c3", "e-other"), false);
    assert.equal(await store.runsSince("f1", 150), 1, "a suppressed run is not counted");
    assert.deepEqual((await store.runs("default", { limit: 10 })).map((entry) => entry.id), ["r3", "r2", "r1"]);
    assert.deepEqual((await store.runs("default", { limit: 10 }))[0], run("r3", { correlationId: "c1", at: 300, suppressed: "loop", task: undefined }));
    assert.deepEqual(await store.runs("default", { flow: "f9", limit: 10 }), []);
  });

  const documentFlow = (id: string, change: Partial<DocumentFlow> = {}): DocumentFlow => ({
    id, workspace: "default", name: `Flow ${id}`, owner: { id: "ada", name: "Ada" }, createdAt: 100, enabled: false, ...change,
  });
  const definition = { document: { dsl: flowDslVersion, namespace: "default", name: "notes", version: "1.0.0" }, do: [{ notes: { call: "office.document.create:1@default", with: { kind: "doc" } } }] };
  const revision = (flow: string, number: number, change: Partial<FlowRevisionRecord> = {}): FlowRevisionRecord =>
    ({ flow, workspace: "default", revision: number, definition: definition as FlowRevisionRecord["definition"], savedAt: number, by: { id: "ada", name: "Ada" }, verified: false, ...change });
  const documentRun = (id: string, change: Partial<DocumentRun> = {}): DocumentRun =>
    ({ id, flow: "d1", workspace: "default", revision: 10, mode: "live", state: "queued", at: 100, correlationId: "c1", actor: { id: "ada", name: "Ada" }, ...change });

  test(`${name}: a flow's schedule is kept as it was fixed, and the schedules that are on are found across organizations (GAT-16)`, async () => {
    const store = await make();
    const schedule: NonNullable<DocumentFlow["schedule"]> = {
      cron: "0 9 * * 1-5", timeZone: "America/New_York", dst: { skipped: "skip", repeated: "earlier" }, calendar: { id: "company", version: 2 }, expired: "cancel",
      defaults: ["dst", "expired"], revision: 20, tzdb: "2026a", armedAt: 1_000, task: "t1", next: { occurrence: "2026-03-09T09:00:00", at: "2026-03-09T13:00:00.000Z" },
    };
    const on = documentFlow("s1", { enabled: true, activeRevision: 20, enabledBy: { id: "ada", name: "Ada" }, schedule });
    await store.putDocumentFlow(on);
    await store.putDocumentFlow(documentFlow("s2", { createdAt: 200, enabled: false, activeRevision: 5, schedule: { ...schedule, revision: 5 } }));
    await store.putDocumentFlow(documentFlow("s3", { createdAt: 300, workspace: "other", enabled: true, activeRevision: 7, enabledBy: { id: "bob", name: "Bob" }, schedule: { ...schedule, revision: 7, timeZone: "Asia/Tokyo" } }));
    await store.putDocumentFlow(documentFlow("e1", { createdAt: 400, enabled: true, starterEvent: "files.file.created" }));
    if (store.eventInterests) {
      const types = ["files.file.created", "notes.note.added"];
      assert.deepEqual((await store.eventInterests("default", types)).documents, new Set([types[0]]));
    }
    assert.deepEqual(await store.documentFlow("default", "s1"), on);
    assert.deepEqual((await store.scheduledDocuments()).map((entry) => [entry.workspace, entry.id, entry.schedule?.timeZone]), [["default", "s1", "America/New_York"], ["other", "s3", "Asia/Tokyo"]]);
    // The next occurrence moves on, and a flow turned off keeps what it ran by without being planned.
    const { task: _task, ...rest } = schedule;
    const moved = { ...on, schedule: { ...rest, next: { occurrence: "2026-03-10T09:00:00", at: "2026-03-10T13:00:00.000Z" } } };
    await store.putDocumentFlow(moved);
    assert.deepEqual(await store.documentFlow("default", "s1"), moved);
    await store.putDocumentFlow({ ...moved, enabled: false });
    assert.deepEqual((await store.scheduledDocuments()).map((entry) => entry.id), ["s3"]);
    const { schedule: _schedule, ...without } = moved;
    await store.putDocumentFlow(without);
    assert.deepEqual(await store.documentFlow("default", "s1"), without);
  });

  test(`${name}: flows kept as files, their revisions and whom they run as are kept, and the enabled ones an event starts are found`, async () => {
    const store = await make();
    await store.putDocumentFlow(documentFlow("d1"));
    const on = documentFlow("d2", {
      createdAt: 200, enabled: true, activeRevision: 20, enabledBy: { id: "bob", name: "Bob" }, starterEvent: "files.file.created",
      failing: { since: 150, runs: 2, error: { code: "forbidden", message: "No.", hint: "Ask for access." } },
    });
    await store.putDocumentFlow(on);
    await store.putDocumentFlow(documentFlow("d3", { workspace: "other", enabled: true, starterEvent: "files.file.created" }));
    assert.deepEqual(await store.documentFlow("default", "d2"), on);
    assert.equal(await store.documentFlow("other", "d2"), undefined);
    assert.deepEqual((await store.documentFlows("default")).map((entry) => entry.id), ["d1", "d2"]);
    assert.deepEqual((await store.startingDocuments("default", "files.file.created")).map((entry) => entry.id), ["d2"]);
    const paused = { ...on, enabled: false, paused: { reason: "It kept failing.", at: 300 }, failing: undefined };
    delete paused.failing;
    await store.putDocumentFlow(paused);
    assert.deepEqual(await store.documentFlow("default", "d2"), paused);
    assert.deepEqual(await store.startingDocuments("default", "files.file.created"), []);

    await store.putRevision(revision("d1", 10));
    await store.putRevision(revision("d1", 20));
    await store.putRevision(revision("d1", 10, { verified: true }));
    assert.deepEqual(await store.revision("default", "d1", 10), revision("d1", 10, { verified: true }));
    assert.deepEqual((await store.revisions("default", "d1")).map((entry) => entry.revision), [20, 10]);
    assert.equal(await store.revision("other", "d1", 10), undefined);
    await store.removeDocumentFlow("default", "d1");
    assert.deepEqual((await store.documentFlows("default")).map((entry) => entry.id), ["d2"]);
  });

  test(`${name}: runs of flows kept as files are added once per event, filtered, and keep their steps in order`, async () => {
    const store = await make();
    assert.equal(await store.addDocumentRun(documentRun("r1", { event: "e1", task: "t1" })), true);
    assert.equal(await store.addDocumentRun(documentRun("r1b", { event: "e1" })), false);
    assert.equal(await store.addDocumentRun(documentRun("r2", { at: 200, mode: "test", actor: { id: "bob", name: "Bob" }, input: { amount: 3 }, confirmed: ["/do/0/send"] })), true);
    assert.equal(await store.addDocumentRun(documentRun("r3", { at: 300, flow: "d2", event: "e3", correlationId: "c1" })), true);
    assert.equal(await store.addDocumentRun(documentRun("r4", { at: 400, flow: "d2", event: "e4", correlationId: "c9", state: "suppressed", reason: "loop" })), true);
    const failed = { ...documentRun("r1", { event: "e1", task: "t1" }), state: "failed" as const, endedAt: 150, error: { code: "forbidden" as const, message: "Ada can no longer edit Invoices.", hint: "Ask for access." } };
    await store.putDocumentRun(failed);
    assert.deepEqual(await store.documentRun("default", "r1"), failed);
    assert.deepEqual(await store.documentRun("default", "r2"), documentRun("r2", { at: 200, mode: "test", actor: { id: "bob", name: "Bob" }, input: { amount: 3 }, confirmed: ["/do/0/send"] }));
    assert.deepEqual((await store.documentRuns("default", { limit: 10 })).map((run) => run.id), ["r4", "r3", "r2", "r1"]);
    assert.deepEqual((await store.documentRuns("default", { flow: "d1", limit: 10 })).map((run) => run.id), ["r2", "r1"]);
    assert.deepEqual((await store.documentRuns("default", { flows: ["d2"], limit: 1 })).map((run) => run.id), ["r4"]);
    assert.deepEqual((await store.documentRuns("default", { state: "failed", limit: 10 })).map((run) => run.id), ["r1"]);
    assert.deepEqual((await store.documentRuns("default", { after: 150, before: 350, limit: 10 })).map((run) => run.id), ["r3", "r2"]);
    assert.deepEqual((await store.documentRuns("default", { actor: "bob", limit: 10 })).map((run) => run.id), ["r2"]);
    assert.equal(await store.documentRanInChain("d2", "c1", "e9"), true);
    assert.equal(await store.documentRanInChain("d2", "c1", "e3"), false);
    assert.equal(await store.documentRunsSince("d1", 50), 1, "a test run does not count against the flow's pace");
    assert.equal(await store.documentRunsSince("d2", 50), 1, "a suppressed run does not count");

    const step = (key: string, position: number, change: Partial<StepRecord> = {}): StepRecord =>
      ({ run: "r1", key, position, pointer: key.split("#")[0], name: "addRow", iteration: [], state: "done", attempt: 1, ...change });
    await store.putStep(step("/do/1/addRow#0", 2, { iteration: [0], input: { row: { Amount: 3 } }, output: { row: 4 }, startedAt: 120, durationMs: 5 }));
    await store.putStep(step("/do/0/extract", 1, { name: "extract", preview: true, path: "yes" }));
    await store.putStep(step("/do/1/addRow#0", 2, { iteration: [0], state: "failed", attempt: 2, error: { code: "forbidden", message: "No.", hint: "Ask." } }));
    await store.putStep(step("/do/2/send", 3, { name: "send", state: "waiting", confirm: true }));
    assert.deepEqual(await store.steps("r1"), [
      step("/do/0/extract", 1, { name: "extract", preview: true, path: "yes" }),
      step("/do/1/addRow#0", 2, { iteration: [0], state: "failed", attempt: 2, error: { code: "forbidden", message: "No.", hint: "Ask." } }),
      step("/do/2/send", 3, { name: "send", state: "waiting", confirm: true }),
    ]);
    assert.deepEqual(await store.steps("r9"), []);

    const assignments = [1, 2, 3].map(i => step(`/do/${i}/copy`, i, { run: "r2", name: "copy", output: { index: i } }));
    await store.putSteps([]);
    await store.putSteps(assignments.slice(0, 2));
    await store.putSteps(assignments);
    assert.deepEqual(await store.steps("r2"), assignments, "a replayed group keeps one history record per step");
    assert.equal((await store.steps("r1")).length, 3);
  });
  const connection = (id: string, change: Partial<Connection> = {}): Connection => ({
    id, workspace: "default", name: `Service ${id}`, address: "https://erp.example.com/api", proof: { kind: "key", header: "X-Api-Key" }, secretRef: "secret:00000000-0000-4000-8000-000000000001",
    signingRef: "secret:00000000-0000-4000-8000-000000000002", operations: [{ name: "orders.create", method: "POST", path: "/orders", writes: true }],
    users: { everyone: false, people: ["ada"], groups: ["finance"] }, data: { kinds: ["mail"], private: false, region: "eu" }, approval: { firstUse: true, kinds: ["drive"] },
    signedCallbacks: true, limits: { timeoutMs: 30_000 }, enabled: true, version: 1, createdAt: 100, changedAt: 100, changedBy: "hedy", ...change,
  });
  const approval = (id: string, change: Partial<Approval> = {}): Approval =>
    ({ id, workspace: "default", connection: "c1", flow: "d1", scope: "flow", owner: { id: "ada", name: "Ada" }, state: "pending", requestedAt: 100, ...change });
  const wait = (id: string, change: Partial<CallbackWait> = {}): CallbackWait =>
    ({ id, workspace: "default", run: "r1", flow: "d1", step: "/do/0/order", connection: "c1", tokenHash: `hash-${id}`, state: "pending", createdAt: 100, expiresAt: 500, status: 202, ...change });

  test(`${name}: connections are kept per organization as given, with the references of their secrets, and go with their approvals`, async () => {
    const store = await make();
    await store.putConnection(connection("c1"));
    await store.putConnection(connection("c2", { name: "A service", proof: { kind: "oauth", tokenUrl: "https://id.example.com/token", clientId: "workspace", scope: "orders" }, description: "Orders" }));
    await store.putConnection(connection("c3", { workspace: "other" }));
    assert.deepEqual(await store.connection("default", "c1"), connection("c1"));
    assert.equal(await store.connection("other", "c1"), undefined);
    assert.deepEqual((await store.connections("default")).map((entry) => entry.id), ["c2", "c1"], "by name");
    const changed: Connection = { ...connection("c1"), version: 2, enabled: false, changedAt: 200, previousSigningRef: "secret:00000000-0000-4000-8000-000000000003", previousSigningUntil: 900,
      health: { at: 150, ok: false, status: 401, message: "The service refused the proof (401)." }, proof: { kind: "signed" } };
    delete changed.secretRef;
    await store.putConnection(changed);
    assert.deepEqual(await store.connection("default", "c1"), changed);

    assert.equal(await store.addApproval(approval("a1")), true);
    assert.equal(await store.addApproval(approval("a1b")), false, "one approval for a connection, a flow and a scope");
    assert.equal(await store.addApproval(approval("a2", { scope: "run:r1:/do/0/order", run: "r1", kinds: ["drive"], requestedAt: 200 })), true);
    assert.equal(await store.addApproval(approval("a3", { connection: "c2", requestedAt: 300 })), true);
    assert.equal(await store.addApproval(approval("a4", { workspace: "other", connection: "c3" })), true);
    assert.deepEqual((await store.approvalFor("default", "c1", "d1", "flow"))?.id, "a1");
    assert.equal(await store.approvalFor("default", "c1", "d2", "flow"), undefined);
    const decided = approval("a1", { state: "approved", decidedAt: 250, decidedBy: { id: "hedy", name: "Hedy" }, note: "Reviewed." });
    await store.putApproval(decided);
    assert.deepEqual(await store.approval("default", "a1"), decided);
    assert.equal(await store.approval("other", "a1"), undefined);
    assert.deepEqual((await store.approvals("default")).map((entry) => entry.id), ["a3", "a2", "a1"], "newest first");
    assert.deepEqual((await store.approvals("default", { state: "pending" })).map((entry) => entry.id), ["a3", "a2"]);
    assert.deepEqual((await store.approvals("default", { connection: "c1", flow: "d1" })).map((entry) => entry.id), ["a2", "a1"]);
    assert.deepEqual(await store.approval("default", "a2"), approval("a2", { scope: "run:r1:/do/0/order", run: "r1", kinds: ["drive"], requestedAt: 200 }));

    await store.removeConnection("other", "c1");
    await store.removeConnection("default", "c1");
    assert.deepEqual((await store.connections("default")).map((entry) => entry.id), ["c2"]);
    assert.deepEqual((await store.approvals("default")).map((entry) => entry.id), ["a3"], "a connection's approvals go with it");
    assert.equal((await store.approvals("other")).length, 1);
  });

  test(`${name}: a step's wait for a callback is found by its token's hash and ends once`, async () => {
    const store = await make();
    await store.putCallback(wait("w1", { schema: { type: "object", required: ["order"] } }));
    await store.putCallback(wait("w2", { run: "r2", expiresAt: 900 }));
    assert.deepEqual(await store.callbackByToken("hash-w1"), wait("w1", { schema: { type: "object", required: ["order"] } }));
    assert.equal(await store.callbackByToken("hash-none"), undefined);
    assert.deepEqual((await store.callbackOf("r2", "/do/0/order"))?.id, "w2");
    assert.equal(await store.callbackOf("r3", "/do/0/order"), undefined);
    assert.equal(await store.settleCallback("w1", "received", 300, { order: 7 }), true);
    assert.equal(await store.settleCallback("w1", "received", 310, { order: 8 }), false, "a second callback does not end it again");
    assert.equal(await store.settleCallback("w1", "expired", 600), false);
    assert.deepEqual(await store.callbackByToken("hash-w1"), wait("w1", { schema: { type: "object", required: ["order"] }, state: "received", settledAt: 300, body: { order: 7 } }));
    assert.equal(await store.settleCallback("w2", "expired", 950), true);
    assert.deepEqual(await store.callbackOf("r2", "/do/0/order"), wait("w2", { run: "r2", expiresAt: 900, state: "expired", settledAt: 950 }));
    assert.equal(await store.settleCallback("w9", "cancelled", 1), false);

    const step: StepRecord = { run: "r1", key: "/do/0/order", position: 1, pointer: "/do/0/order", name: "order", iteration: [], state: "waiting", attempt: 1,
      wait: { for: "callback", connection: "c1", reason: "Waiting for Service c1 to call back.", until: 500 } };
    await store.putStep(step);
    assert.deepEqual(await store.steps("r1"), [step]);
  });

  test(`${name}: a decision page filters reviewers before its limit and retains live announcement candidates`, async () => {
    const store = await make();
    const wait = (id: string, change: Partial<RunWait> = {}): RunWait => ({
      id, workspace: "default", run: "r1", flow: "d1", step: id, kind: "decision", state: "pending",
      createdAt: 100, until: 500, approvers: [{ id: "ada" }, { id: "bob" }], ...change,
    });
    await store.addWait(wait("a"));
    await store.addWait(wait("zero", { message: "Review\u0000budget", state: "expired" }));
    await store.addWait(wait("b", { announcement: "digest", approvers: [] }));
    await store.addWait(wait("c", { approvers: [{ id: "bobby", name: "bob" }] }));
    const longId = "reviewer".repeat(1250);
    await store.addWait(wait("long", { approvers: [{ id: longId }] }));
    assert.equal((await store.waits("default", { kind: "decision", state: "pending", reviewer: longId, limit: 1 }))[0].id, "long");
    await store.addWait(wait("d", { workspace: "other" }));
    const filter = { kind: "decision", state: "pending", reviewer: "bob", limit: 1 } as const;
    const page = await store.waits("default", filter);
    assert.deepEqual(page[0].inbox, { waiting: false });
    await store.putDocumentFlow(documentFlow("d1"));
    await store.addDocumentRun(documentRun("r1", { state: "waiting" }));
    assert.deepEqual((await store.waits("default", filter))[0].inbox, { waiting: true, name: "Flow d1" });
    assert.deepEqual((await store.waits("other", filter))[0].inbox, { waiting: false });
    assert.deepEqual((await store.waits("default", { ...filter, state: "expired" })).map(row => row.id), ["zero"]);
    assert.deepEqual(page.map(row => row.id), ["b"]);
    assert.deepEqual((await store.waits("default", { ...filter, before: { at: 100, id: "b" } })).map(row => row.id), ["a"]);
    await store.settleWait("a", "received", 200, { approved: true });
    assert.deepEqual((await store.waits("default", { ...filter, state: "received" })).map(row => row.id), ["a"]);
    assert.deepEqual(await store.waits("default", { ...filter, before: { at: 100, id: "b" } }), []);
  });

  test(`${name}: what the steps of durable runs wait for is kept once per step, found by kind and event, and ends once (F3, EVT-04)`, async () => {
    const store = await make();
    const hold = (id: string, change: Partial<RunWait> = {}): RunWait =>
      ({ id, workspace: "default", run: "r1", flow: "d1", step: `/do/0/${id}`, kind: "time", state: "pending", createdAt: 100, until: 500, ...change });
    assert.equal(await store.addWait(hold("w1")), true);
    assert.equal(await store.addWait(hold("w1b", { step: "/do/0/w1" })), false, "one wait per step of a run");
    const listen = hold("w2", { kind: "event", eventType: "flowsfixture.mail.received", filter: { data: { from: "ada@example.com" } }, createdAt: 200 });
    const decision = hold("w3", { kind: "decision", approvers: [{ id: "bob", name: "Bob" }, { id: "hedy" }], message: "Pay the invoice?", actor: { id: "sa1", name: "Invoices", kind: "service" }, createdAt: 300, until: 900 });
    await store.addWait(listen);
    if (store.eventInterests) {
      const types = ["flowsfixture.mail.received", "files.file.created"];
      assert.deepEqual((await store.eventInterests("default", types)).waits, new Set([types[0]]));
      assert.deepEqual((await store.eventInterests("other", types)).waits, new Set());
    }
    await store.addWait(decision);
    await store.addWait(hold("w4", { workspace: "other", run: "r9", kind: "event", eventType: "flowsfixture.mail.received" }));
    assert.deepEqual(await store.waitOf("r1", "/do/0/w2"), listen);
    assert.deepEqual(await store.wait("default", "w3"), decision);
    assert.equal(await store.wait("other", "w3"), undefined);
    assert.deepEqual((await store.waits("default", { limit: 10 })).map((entry) => entry.id), ["w3", "w2", "w1"], "newest first");
    assert.deepEqual((await store.waits("default", { kind: "event", state: "pending", eventType: "flowsfixture.mail.received", limit: 10 })).map((entry) => entry.id), ["w2"]);
    assert.equal(await store.settleWait("w3", "received", 400, { approved: true }, { id: "bob", name: "Bob" }), true);
    assert.equal(await store.settleWait("w3", "received", 410, { approved: false }, { id: "hedy", name: "Hedy" }), false, "the first answer decides");
    assert.equal(await store.settleWait("w3", "expired", 950), false);
    assert.deepEqual(await store.wait("default", "w3"), { ...decision, state: "received", settledAt: 400, body: { approved: true }, settledBy: { id: "bob", name: "Bob" } });
    assert.equal(await store.settleWait("w1", "expired", 500), true);
    assert.deepEqual(await store.waitOf("r1", "/do/0/w1"), hold("w1", { state: "expired", settledAt: 500 }));
    assert.deepEqual((await store.waits("default", { state: "pending", limit: 10 })).map((entry) => entry.id), ["w2"]);

    // Ending one run leaves settled requests, other runs and other organizations alone.
    for (const wait of [hold("pending"), hold("received"), hold("later", { run: "r2" }), hold("elsewhere", { workspace: "other" })]) {
      await store.addWait({ ...wait, kind: "request" });
    }
    await store.settleWait("received", "received", 510);
    await store.atomically("default", tx => tx.cancelRequestWaits("default", "r1", 520));
    assert.deepEqual(await store.wait("default", "pending"), hold("pending", { kind: "request", state: "cancelled", settledAt: 520 }));
    assert.equal((await store.wait("default", "received"))?.state, "received");
    assert.equal((await store.wait("default", "later"))?.state, "pending");
    assert.equal((await store.wait("other", "elsewhere"))?.state, "pending");
    assert.deepEqual(await store.wait("default", "w2"), listen);

    // A step keeps what it waits for and the failure its catch took; an organization's flow keeps whom it runs as and who chose that.
    const step: StepRecord = { run: "r1", key: "/do/1/approve", position: 2, pointer: "/do/1/approve", name: "approve", iteration: [], state: "waiting", attempt: 1,
      awaiting: { for: "decision", reason: "Waiting for Bob to approve.", until: 900, decision: "w3", approvers: [{ id: "bob", name: "Bob" }] } };
    const caught: StepRecord = { run: "r1", key: "/do/0/guard", position: 1, pointer: "/do/0/guard", name: "guard", iteration: [], state: "done", attempt: 1, path: "catch",
      caught: { key: "/do/0/guard/try/0/addRow", error: { code: "forbidden", message: "No.", hint: "Ask." } } };
    await store.putStep(step);
    await store.putStep(caught);
    assert.deepEqual(await store.steps("r1"), [caught, step]);
    const organization: DocumentFlow = { id: "o1", workspace: "default", name: "Invoices", owner: { id: "ada", name: "Ada" }, createdAt: 100, enabled: true, activeRevision: 3,
      enabledBy: { id: "sa1", name: "Invoices", kind: "service" }, service: { by: { id: "hedy", name: "Hedy" }, at: 150 } };
    await store.putDocumentFlow(organization);
    assert.deepEqual(await store.documentFlow("default", "o1"), organization);
    const run: DocumentRun = { id: "r5", flow: "o1", workspace: "default", revision: 3, mode: "live", state: "queued", at: 100, correlationId: "c5", actor: { id: "sa1", name: "Invoices", kind: "service" } };
    await store.addDocumentRun(run);
    assert.deepEqual(await store.documentRun("default", "r5"), run);
  });

  test(`${name}: what a flow that starts on a table has seen of it is kept per flow, found by the spreadsheet, and moved on once per version (F4)`, async () => {
    const store = await make();
    const watch = (flow: string, change: Partial<TableWatch> = {}): TableWatch => ({
      workspace: "default", flow, revision: 3, file: "sheet1", target: { file: "sheet1", sheet: "s1", table: "t1" }, seen: 2, added: 0, armedAt: 100, checkedAt: 100, version: 1, ...change,
    });
    await store.putTableWatch(watch("f1"));
    await store.putTableWatch(watch("f2", { armedAt: 200, target: { file: "sheet1", sheet: "s1", name: "n1" } }));
    await store.putTableWatch(watch("f3", { file: "sheet2", target: { file: "sheet2", sheet: "s1", table: "t9" } }));
    await store.putTableWatch(watch("f1", { workspace: "other" }));
    assert.deepEqual(await store.tableWatch("default", "f2"), watch("f2", { armedAt: 200, target: { file: "sheet1", sheet: "s1", name: "n1" } }));
    assert.deepEqual((await store.tableWatches("default", "sheet1")).map((entry) => entry.flow), ["f1", "f2"]);
    assert.deepEqual((await store.tableWatches("other", "sheet1")).map((entry) => entry.flow), ["f1"]);
    assert.equal(await store.advanceTableWatch("default", "f1", 1, { seen: 4, added: 2, checkedAt: 300 }), true);
    assert.equal(await store.advanceTableWatch("default", "f1", 1, { seen: 5, added: 3, checkedAt: 310 }), false, "a second read of the same version moves nothing");
    assert.deepEqual(await store.tableWatch("default", "f1"), watch("f1", { seen: 4, added: 2, checkedAt: 300, version: 2 }));
    assert.equal((await store.tableWatch("other", "f1"))?.seen, 2);
    // Turned on again, a flow's watch starts over.
    await store.putTableWatch(watch("f1", { revision: 4, seen: 7, armedAt: 400, checkedAt: 400 }));
    assert.deepEqual(await store.tableWatch("default", "f1"), watch("f1", { revision: 4, seen: 7, armedAt: 400, checkedAt: 400 }));
    await store.removeTableWatch("default", "f1");
    assert.equal(await store.tableWatch("default", "f1"), undefined);
    assert.deepEqual((await store.tableWatches("default", "sheet1")).map((entry) => entry.flow), ["f2"]);
  });

  test(`${name}: a flow on its agent's judgment keeps what it watches, what waits and what was decided, changed once per version (WA4)`, async () => {
    const store = await make();
    const watch = (flow: string, change: Partial<AgentWatch> = {}): AgentWatch => ({
      workspace: "default", flow, revision: 3, armed: true, starter: { condition: "When the customer has signed.", window: { hours: 24 } },
      filters: [{ type: "files.file.saved", subject: "contract" }], armedAt: 100, pending: [], judgments: [], version: 1, ...change,
    });
    const event = { specversion: "1.0", id: "e1", source: "/workspaces/default/modules/files", type: "files.file.saved", subject: "contract", time: "2026-11-25T10:00:00.000Z",
      datacontenttype: "application/json", data: { id: "contract" }, typeversion: 1, workspace: "default", module: "files", actorid: "grace", actorkind: "person", requestid: "q1", correlationid: "c1" } as const;
    assert.equal(await store.putAgentWatch(watch("f2")), true);
    if (store.eventInterests) {
      assert.equal((await store.eventInterests("default", ["files.file.created"])).watches, true);
      assert.equal((await store.eventInterests("other", ["files.file.created"])).watches, false);
    }
    assert.equal(await store.putAgentWatch(watch("f1")), true);
    assert.equal(await store.putAgentWatch(watch("f3", { armed: false })), true);
    assert.equal(await store.putAgentWatch(watch("f1", { workspace: "other" })), true);
    assert.deepEqual((await store.agentWatches("default")).map((entry) => entry.flow), ["f1", "f2"], "the armed ones, by flow");
    const waiting = watch("f1", { pending: [event], version: 2 });
    assert.equal(await store.putAgentWatch(waiting, 1), true);
    assert.equal(await store.putAgentWatch(watch("f1", { version: 2 }), 1), false, "a change read at another version is refused");
    assert.deepEqual(await store.agentWatch("default", "f1"), waiting);
    const decided = watch("f1", {
      version: 3, askedAt: 300, planned: { judgment: "j1", at: 900, input: [event] },
      judgments: [{ id: "j1", flow: "f1", revision: 3, at: 300, decision: "at", startAt: 900, reasons: "Both hold.", sources: [{ workspace: "default", type: "drive.file", id: "contract" }], changes: 1, agent: { id: "agent-ada", name: "Mochi · Ada's agent" } }],
    });
    assert.equal(await store.putAgentWatch(decided, 2), true);
    assert.deepEqual(await store.agentWatch("default", "f1"), decided);
    assert.equal((await store.agentWatch("other", "f1"))?.version, 1);
    await store.removeAgentWatch("default", "f1");
    assert.equal(await store.agentWatch("default", "f1"), undefined);
    assert.deepEqual((await store.agentWatches("default")).map((entry) => entry.flow), ["f2"]);
  });

  test(`${name}: connectors and their connections are kept per organization, changed once per version, one of a person's per connector (X8)`, async () => {
    const store = await make();
    const connector = (id: string, change: Partial<Connector> = {}): Connector => ({
      id, workspace: "default", name: `Service ${id}`, address: "https://mcp.example.com/mcp", signIn: { kind: "oauth", clientId: "workspace" }, clientSecretRef: "secret-1",
      kind: "mcp", audience: { everyone: false, people: [], groups: ["sales"], places: [] }, data: { kinds: ["*"], private: false, region: "eu-west" }, enabled: true,
      operations: [{ name: "list_opportunities", description: "Lists opportunities.", input: { type: "object" }, reads: true, state: "allowed", seenAt: 100 }],
      version: 1, createdAt: 100, changedAt: 100, changedBy: "hedy", ...change,
    });
    const link = (id: string, change: Partial<ConnectorLink> = {}): ConnectorLink => ({
      id, workspace: "default", connector: "c1", kind: "personal", person: { id: "ada", name: "Ada" }, state: "connected", secretRef: "token-1", account: "ada@sales.example",
      uses: { flows: [] }, version: 1, changedAt: 100, ...change,
    });
    assert.equal(await store.putConnector(connector("c2", { name: "Zeta" })), true);
    assert.equal(await store.putConnector(connector("c1", { name: "Alpha" })), true);
    assert.equal(await store.putConnector(connector("c1", { workspace: "other" })), true);
    assert.equal(await store.putConnector(connector("c1", { name: "Again" })), false, "a connector is added once");
    assert.deepEqual((await store.connectors("default")).map((entry) => entry.id), ["c1", "c2"], "by name");
    const held = connector("c1", { name: "Alpha", version: 2, operations: [{ ...connector("c1").operations[0], state: "changed", allowedAs: { description: "Lists.", input: { type: "object" }, reads: true } }] });
    assert.equal(await store.putConnector(held, 1), true);
    assert.equal(await store.putConnector(connector("c1", { version: 2 }), 1), false, "a change read at another version is refused");
    assert.deepEqual(await store.connector("default", "c1"), held);

    assert.equal(await store.putConnectorLink(link("l1")), true);
    assert.equal(await store.putConnectorLink(link("l2")), false, "one connection of a person's per connector");
    assert.equal(await store.putConnectorLink(link("l3", { kind: "organization", person: undefined, name: "Sales team", users: { everyone: false, people: [], groups: ["sales"], flows: ["f1"] }, changedAt: 200 })), true);
    assert.equal(await store.putConnectorLink(link("l4", { kind: "organization", person: undefined, name: "Support", changedAt: 300 })), true, "several of the organization's");
    assert.equal(await store.putConnectorLink(link("l5", { connector: "c2", person: { id: "bob", name: "Bob" }, state: "pending", pending: { stateHash: "h1", verifierRef: "v1", redirectUrl: "https://w/signed-in", until: 900, by: "bob" } })), true);
    assert.deepEqual((await store.connectorLinks("default", { connector: "c1" })).map((entry) => entry.id), ["l1", "l3", "l4"]);
    assert.deepEqual((await store.connectorLinks("default", { person: "bob" })).map((entry) => entry.id), ["l5"]);
    assert.equal((await store.connectorLinkBySignIn("h1"))?.id, "l5");
    const lapsed = link("l1", { state: "lapsed", reason: "The service ended the sign-in.", version: 2, changedAt: 400 });
    assert.equal(await store.putConnectorLink(lapsed, 1), true);
    assert.equal(await store.putConnectorLink(link("l1", { version: 2 }), 1), false);
    assert.deepEqual(await store.connectorLink("default", "l1"), lapsed);
    await store.removeConnectorLink("default", "l4");
    assert.equal(await store.connectorLink("default", "l4"), undefined);
    await store.removeConnector("default", "c1");
    assert.equal(await store.connector("default", "c1"), undefined);
    assert.deepEqual((await store.connectorLinks("default")).map((entry) => entry.id), ["l5"], "a connector's connections go with it");
    assert.equal((await store.connector("other", "c1"))?.id, "c1");
  });
}
