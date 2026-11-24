import assert from "node:assert/strict";
import { test } from "node:test";
import { flowDslVersion } from "@open-workspace/automation-contracts";
import type { AutomationRepository, DocumentFlow, DocumentRun, Flow, FlowRevisionRecord, FlowRun, StepRecord } from "./repository.ts";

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
  test(`${name}: flows are kept as given, per organization, and the enabled ones an event starts are found`, async () => {
    const store = await make();
    await store.putFlow(flow("f1"));
    await store.putFlow(flow("f2", { createdAt: 200, enabled: false }));
    await store.putFlow(flow("f3", { createdAt: 300, starter: { event: "files.file.saved" } }));
    await store.putFlow(flow("f4", { workspace: "other" }));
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
  });
}
