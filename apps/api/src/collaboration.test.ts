import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { ErrorCode, UnitAction, UniverType } from "@univerjs/protocol";
import { readConfig } from "@open-workspace/server-core/config";
import { compose } from "./server.ts";

/*
 * The editors' documents on the collaboration service (W8), as the server puts it together: a file's unit is made
 * from Drive when it is first opened, a program's change goes through the service as a participant's, Drive gets the
 * newest content a moment later, and Univer's own questions about what someone may do are answered by the workspace.
 */

function settings(context: TestContext, more: Record<string, string> = {}) {
  const data = mkdtempSync(join(tmpdir(), "workspace-collaboration-"));
  context.after(() => rmSync(data, { recursive: true, force: true }));
  return readConfig({ WORKSPACE_DATA: data, WORKSPACE_EXCHANGE_UNIT_RUNTIME: "in-process", ...more });
}

test("a program's change goes through collaboration, and Drive gets the newest content (AT-08)", async (context) => {
  const server = await compose(settings(context, { WORKSPACE_METRICS: "127.0.0.1:0" }));
  context.after(() => server.close());
  const call = async (method: "GET" | "POST", url: string, payload?: object) => {
    const response = await server.app.inject({ method, url, payload });
    return { status: response.statusCode, body: response.body ? JSON.parse(response.body) : undefined };
  };
  const made = await call("POST", "/workspace-api/files", { kind: "sheet", name: "Budget", parentId: null });
  assert.equal(made.status, 201);
  const id = made.body.id as string;

  // Opened for the first time, the file becomes a unit at its first revision.
  assert.deepEqual(await call("POST", `/workspace-api/files/${id}/unit`, {}), { status: 200, body: { type: 2, revision: 1 } });
  assert.deepEqual((await call("POST", `/workspace-api/files/${id}/unit`, {})).body, { type: 2, revision: 1 });

  // A program writes; the change is a changeset of the service, under the caller's name.
  const written = await call("POST", "/workspace-api/capabilities/office.sheet.write", { id, rows: [["Item", "Cost"], ["Paper", 12], ["Total", "=B2*2"]] });
  assert.equal(written.status, 200, JSON.stringify(written.body));
  assert.deepEqual(written.body.values, [["Item", "Cost"], ["Paper", 12], ["Total", 24]]);
  assert.deepEqual((await call("POST", `/workspace-api/files/${id}/unit`, {})).body, { type: 2, revision: 2 });
  const read = await call("POST", "/workspace-api/capabilities/office.sheet.read", { id, range: "A1:B3" });
  assert.deepEqual(read.body.values, [["Item", "Cost"], ["Paper", 12], ["Total", 24]]);

  // The change is counted and timed as it was kept (N7): Prometheus reads the rate and the persistence lag.
  const where = (await server.notes()).map((note) => /Metrics for Prometheus at (http:\S+\/metrics)\./.exec(note)?.[1]).find(Boolean);
  const metrics = await (await fetch(where!)).text();
  assert.match(metrics, /^workspace_collaboration_changes_total\{outcome="committed"\} [1-9]\d*$/m);
  assert.match(metrics, /^workspace_collaboration_persist_seconds_count [1-9]\d*$/m);
  assert.match(metrics, /^workspace_collaboration_rooms 0$/m, "no editor has a WebSocket open here");

  // Drive's copy follows a moment later.
  let content: { sheets?: Record<string, { cellData?: Record<number, Record<number, { v?: unknown }>> }> } | undefined;
  for (let tries = 0; tries < 40; tries++) {
    await wait(100);
    content = (await call("GET", `/workspace-api/files/${id}/content`)).body;
    if (content?.sheets) break;
  }
  const cells = Object.values(content?.sheets ?? {})[0]?.cellData;
  assert.equal(cells?.[1]?.[0]?.v, "Paper");
  const listed = (await call("GET", "/workspace-api/files")).body.find((file: { id: string }) => file.id === id);
  assert.match(listed.preview, /Item\tCost/);

  // Univer's own menus ask the workspace what the person may do there.
  const asked = await call("POST", "/universer-api/authz/-/object/-/batch_allowed", {
    requests: [{ unitID: id, objectID: id, objectType: 1, actions: [UnitAction.View, UnitAction.Edit, UnitAction.Comment, UnitAction.ManageCollaborator] }],
  });
  assert.deepEqual(asked.body.objectActions, [{ unitID: id, objectID: id, actions: [
    { action: UnitAction.View, allowed: true }, { action: UnitAction.Edit, allowed: true },
    { action: UnitAction.Comment, allowed: true }, { action: UnitAction.ManageCollaborator, allowed: true },
  ] }]);
  // A unit nobody made a file for answers nothing allowed.
  const stranger = await call("POST", "/universer-api/authz/-/object/-/batch_allowed", { requests: [{ unitID: "elsewhere", objectID: "elsewhere", objectType: 1, actions: [UnitAction.View] }] });
  assert.deepEqual(stranger.body.objectActions[0].actions, [{ action: UnitAction.View, allowed: false }]);

  // A document with text replaced keeps its format and says what it says now.
  const doc = (await call("POST", "/workspace-api/files", { kind: "doc", name: "Notes", parentId: null })).body.id as string;
  assert.equal((await call("POST", "/workspace-api/capabilities/office.doc.write", { id: doc, text: "First line" })).status, 200);
  const replaced = await call("POST", "/workspace-api/capabilities/office.doc.write", { id: doc, text: "# Plan\nSecond", mode: "replace" });
  assert.equal(replaced.status, 200, JSON.stringify(replaced.body));
  assert.equal(replaced.body, "# Plan\nSecond");
  assert.equal((await call("POST", "/workspace-api/capabilities/office.doc.read", { id: doc })).body, "# Plan\nSecond");
});

test("a document's changes outlive a restart of the server, and work goes on from where they stopped (AT-09)", async (context) => {
  const config = settings(context);
  const call = (server: Awaited<ReturnType<typeof compose>>) => async (method: "GET" | "POST", url: string, payload?: object) => {
    const response = await server.app.inject({ method, url, payload });
    return { status: response.statusCode, body: response.body ? JSON.parse(response.body) : undefined };
  };
  const first = await compose(config);
  const before = call(first);
  const id = (await before("POST", "/workspace-api/files", { kind: "sheet", name: "Ledger", parentId: null })).body.id as string;
  assert.equal((await before("POST", "/workspace-api/capabilities/office.sheet.write", { id, rows: [["Opening", 100]] })).status, 200);
  assert.deepEqual((await before("POST", `/workspace-api/files/${id}/unit`, {})).body, { type: 2, revision: 2 });
  await first.close();

  // The same data, a new process: the unit is where it was, and the next change follows the last.
  const second = await compose(config);
  context.after(() => second.close());
  const after = call(second);
  assert.deepEqual((await after("POST", `/workspace-api/files/${id}/unit`, {})).body, { type: 2, revision: 2 });
  assert.deepEqual((await after("POST", "/workspace-api/capabilities/office.sheet.read", { id, range: "A1:B1" })).body.values, [["Opening", 100]]);
  assert.equal((await after("POST", "/workspace-api/capabilities/office.sheet.write", { id, cell: "A2", rows: [["Closing", 120]] })).status, 200);
  assert.deepEqual((await after("POST", `/workspace-api/files/${id}/unit`, {})).body, { type: 2, revision: 3 });
  assert.deepEqual((await after("POST", "/workspace-api/capabilities/office.sheet.read", { id, range: "A1:B2" })).body.values, [["Opening", 100], ["Closing", 120]]);
});

test("an export is a task of the workspace's queue, which the person sees and the SDK's routes answer for (W14)", async (context) => {
  const server = await compose(settings(context));
  context.after(() => server.close());
  // The SDK's routes are on the HTTP server itself, beside the workspace's.
  const address = await server.app.listen({ port: 0, host: "127.0.0.1" });
  const call = async (method: "GET" | "POST", url: string, payload?: object) => {
    const response = await fetch(address + url, { method, headers: payload ? { "Content-Type": "application/json" } : {}, body: payload ? JSON.stringify(payload) : undefined });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return { status: response.status, body: await response.json() as any };
  };
  const id = (await call("POST", "/workspace-api/files", { kind: "sheet", name: "Budget", parentId: null })).body.id as string;
  assert.equal((await call("POST", "/workspace-api/capabilities/office.sheet.write", { id, rows: [["Paper", 12]] })).status, 200);

  const asked = await call("POST", `/universer-api/exchange/${UniverType.UNIVER_SHEET}/export`, { unitID: id, format: "xlsx" });
  assert.equal(asked.status, 200, JSON.stringify(asked.body));
  const taskID = asked.body.taskID as string;
  let answer: { status?: string; fileID?: string } = {};
  for (let tries = 0; tries < 100 && answer.status !== "done"; tries++) {
    answer = (await call("GET", `/universer-api/exchange/task/${taskID}`)).body;
    if (answer.status === "failed") assert.fail(JSON.stringify(answer));
    if (answer.status !== "done") await wait(100);
  }
  assert.equal(answer.status, "done");
  // The same conversion, as the workspace's task: listed with the person's tasks, with the file it made.
  const task = (await call("POST", "/workspace-api/capabilities/workspace.task.get", { id: taskID })).body;
  assert.equal(task.kind, "exchange.file.export");
  assert.equal(task.queue, "exchange");
  assert.equal(task.state, "done");
  assert.equal(typeof task.output.fileID, "string");
  // Nobody else's conversion is there to read.
  assert.notEqual((await call("GET", "/universer-api/exchange/task/elsewhere")).body.error?.code, ErrorCode.OK);
});
