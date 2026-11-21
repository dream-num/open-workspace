import assert from "node:assert/strict";
import { test } from "node:test";
import type { AutomationRepository, Flow, FlowRun } from "./repository.ts";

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
}
