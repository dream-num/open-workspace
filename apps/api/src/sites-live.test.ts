import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import type { EventEnvelope } from "@open-workspace/core/event";
import { LIVE_PROTOCOL, LIVE_ROUTE, type LiveServerMessage } from "@open-workspace/core/live";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * Sites bound to sheets, live (S3; docs/design/sites.md, section 5): the page and the sheet change the same data in
 * both directions through the one change pipeline, an open page is told when the workbook behind a binding changed and
 * reads it again as its visitor, and a record can be worked out with the sheet's formulas without being saved
 * (SAT-07, SAT-15 step 2 with the page open). The workspace's page is played here by what it sends: the frame-data
 * route, and the live channel it listens to. What it does with them in a browser is tests/sites-live.spec.ts.
 */

const ORIGIN = "http://sites.localhost:4997";
/** The events the workspace's page listens to for a frame: `bindingLiveEvents` of the sites contracts. */
const bindingLiveEvents = ["files.file.saved", "office.document.changed"];
type Answer = { status: number; body: any };

async function server(context: TestContext, database: "sqlite" | "postgres") {
  const pg = database === "postgres" ? await startTestPostgres() : undefined;
  let made: Awaited<ReturnType<typeof accountsServer>>;
  try {
    made = await accountsServer(context, {
      WORKSPACE_MODULES: "files,drive,authorization,organization,admin,sites,office,exchange", WORKSPACE_SITES_ORIGIN: ORIGIN,
      WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50",
      ...(pg ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() } : {}),
    });
  } catch (error) {
    await pg?.stop();
    throw error;
  }
  if (pg) context.after(() => pg.stop());
  await made.server.app.listen({ port: 0, host: "127.0.0.1" });
  const { port } = made.server.app.server.address() as AddressInfo;
  const { capability, call } = made;
  const ok = async (id: string, input: object, who: Headers) => {
    const answer = await capability(id, input, who);
    assert.equal(answer.status, 200, `${id}: ${JSON.stringify(answer.body)}`);
    return answer.body;
  };
  const frame = async (site: string, who: Headers) => {
    const opened = await call("POST", "/workspace-api/sites/frame", { site }, who);
    assert.equal(opened.status, 200, JSON.stringify(opened.body));
    const ticket = new URL(opened.body.url).pathname.split("/")[2];
    const ask = (action: string, asked?: object, as: Headers = who): Promise<Answer> =>
      call("POST", "/workspace-api/sites/frame-data", { site, ticket, action, ...(asked ? { input: asked } : {}) }, as);
    return { ask };
  };
  /** The live channel as the workspace's page of `who` listens to it for a frame: the events that tell a workbook changed. */
  const listen = async (who: Headers) => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}${LIVE_ROUTE}`, { protocols: [LIVE_PROTOCOL], headers: who });
    const received: LiveServerMessage[] = [];
    socket.onmessage = (message) => { received.push(JSON.parse(String(message.data))); };
    await new Promise<void>((resolve, reject) => { socket.onopen = () => resolve(); socket.onerror = () => reject(new Error("The live channel did not open.")); });
    context.after(() => socket.close());
    socket.send(JSON.stringify({ type: "subscribe", types: [...bindingLiveEvents] }));
    await new Promise((resolve) => setTimeout(resolve, 100));
    const about = (file: string) => received.filter((message) => message.type === "event").map((message) => (message as { event: EventEnvelope }).event).filter((event) => event.subject === file);
    return {
      about,
      /** Waits until the channel told of a change of `file` after `count` such events, or fails. */
      async next(file: string, count: number, ms = 8000) {
        const end = Date.now() + ms;
        while (about(file).length <= count) {
          if (Date.now() > end) assert.fail(`No event about ${file} within ${ms} ms`);
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
      },
    };
  };
  const ada = await made.person("ada", "member");
  const eve = await made.person("eve", "member");
  const grace = await made.person("grace", "member");
  const alan = await made.person("alan", "member");
  return { ...made, ok, frame, listen, ada, eve, grace, alan };
}

const settle = (ms = 1800) => new Promise((resolve) => setTimeout(resolve, ms));

for (const database of ["sqlite", "postgres"] as const) {
test(`${database}: the page and the sheet change the same data in both directions, once each, and an open page is told (SAT-07, SAT-15 step 2)`, async (context) => {
  const { ok, capability, mcp, app, frame, listen, ada, eve, grace, alan } = await server(context, database);

  // Ada's quotes: the last record computes its cost, and the Site's form adds quotes to them.
  const quotes = (await ok("office.document.create", { kind: "sheet", name: "Quotes", rows: [["Device", "Days", "Rate", "Cost", "Submitted by"], ["Laptop", 2, 10, "=B2*C2", "ada"]] }, ada)).id as string;
  const site = (await ok("sites.project.create", { name: "Equipment Quotes", files: [{ path: "index.html", content: "<div data-workspace-list=\"quotes\"></div><form data-workspace-form=\"quotes\" data-workspace-try></form>" }] }, ada)).id as string;
  const bound = await ok("sites.binding.create", { site, baseVersion: 1, binding: {
    name: "quotes", source: quotes, target: { range: "A1:E2", as: "Quotes" }, operations: ["list", "append"],
    fields: [{ header: "Device", required: true }, { header: "Days", type: "number" }, { header: "Rate", type: "number" }, { header: "Cost", type: "number", writable: false }, { header: "Submitted by", filledBy: "submitter" }],
  } }, ada);
  await ok("sites.release.publish", { site }, ada);
  for (const who of ["eve", "grace", "alan"]) await ok("sites.access.grant", { site, subject: { kind: "user", id: who }, role: "viewer" }, ada);
  await ok("drive.access.grant", { id: quotes, subject: { kind: "user", id: "eve" }, role: "editor" }, ada);
  await ok("drive.access.grant", { id: quotes, subject: { kind: "user", id: "grace" }, role: "viewer" }, ada);

  // The workspace's page learns which workbook to listen for, and only for someone who may read it.
  const eveFrame = await frame(site, eve);
  const watched = await eveFrame.ask("binding.watch");
  assert.equal(watched.status, 200, JSON.stringify(watched.body));
  assert.deepEqual(watched.body.bindings.map((entry: { id: string; source?: string; access: { read: boolean; append: boolean } }) => [entry.id, entry.source, entry.access.read, entry.access.append]), [[bound.binding.id, quotes, true, true]]);
  const alanFrame = await frame(site, alan);
  const alanWatch = (await alanFrame.ask("binding.watch")).body;
  assert.deepEqual([alanWatch.bindings[0].access.read, "source" in alanWatch.bindings[0]], [false, false], "a visitor who may not read the workbook is not told which it is");
  assert.equal((await eveFrame.ask("binding.watch", undefined, grace)).status, 403, "a frame's watch is its own visitor's");
  // The page in the frame is never told where the data is: binding.list says nothing of the workbook.
  assert.equal(JSON.stringify((await eveFrame.ask("binding.list")).body).includes(quotes), false);

  const eveLive = await listen(eve);
  const adaLive = await listen(ada);
  const alanLive = await listen(alan);
  const records = async () => (await eveFrame.ask("binding.query", { binding: "quotes", fields: ["Device", "Days", "Rate", "Cost"] })).body.records as Record<string, unknown>[];
  assert.deepEqual(await records(), [{ Device: "Laptop", Days: 2, Rate: 10, Cost: 20 }]);

  // The sheet changes: the open page is told, and reads the new value, worked out, as Eve (SAT-15 step 2 without a reload).
  let seen = eveLive.about(quotes).length;
  await ok("office.sheet.write", { id: quotes, cell: "B2", rows: [[5]] }, ada);
  await eveLive.next(quotes, seen);
  assert.deepEqual(await records(), [{ Device: "Laptop", Days: 5, Rate: 10, Cost: 50 }]);

  // Values tried on the page are worked out by the sheet's formulas and kept nowhere, also for someone who may only read.
  await settle();
  seen = eveLive.about(quotes).length;
  const tried = await eveFrame.ask("binding.try", { binding: "quotes", values: { Device: "Camera", Days: 3, Rate: 5 } });
  assert.equal(tried.status, 200, JSON.stringify(tried.body));
  assert.deepEqual(tried.body, { binding: bound.binding.id, state: "unsaved", record: { Device: "Camera", Days: 3, Rate: 5, Cost: 15, "Submitted by": "eve <eve@example.com>" } });
  const graceTried = await (await frame(site, grace)).ask("binding.try", { binding: "quotes", values: { Days: 1, Rate: 7 } });
  assert.equal(graceTried.status, 200, JSON.stringify(graceTried.body));
  assert.equal(graceTried.body.record.Cost, 7);
  assert.equal((await ok("sites.binding.try", { site, binding: "quotes", values: { Device: "=A2", Days: 1 } }, eve)).record.Device, "=A2", "what a page sends is text, never a formula");
  assert.equal((await alanFrame.ask("binding.try", { binding: "quotes", values: { Days: 1 } })).status, 403, "trying needs to read the workbook");
  // A program tries the same way over MCP, as its person; and the office tool under it is a program's to call too.
  const program = await app("Claude", eve);
  const overMcp = await mcp("tools/call", { name: "sites_binding_try", arguments: { site, binding: "quotes", values: { Days: 4, Rate: 3 } } }, program.headers);
  assert.equal(overMcp.body.result.isError, undefined, JSON.stringify(overMcp.body));
  assert.equal(JSON.parse(overMcp.body.result.content[0].text).record.Cost, 12);
  const sheetId = bound.binding.sheet.id as string, nameId = bound.binding.target.name.id as string;
  const officeTry = await mcp("tools/call", { name: "office_range_try", arguments: { id: quotes, sheet: sheetId, name: nameId, record: { Days: 2, Rate: 2 } } }, program.headers);
  assert.deepEqual(JSON.parse(officeTry.body.result.content[0].text).record.Cost, 4);
  const officeTried = await ok("office.range.try", { id: quotes, sheet: sheetId, name: nameId, record: { Device: "Desk", Days: 1, Rate: 9 } }, grace);
  assert.deepEqual([officeTried.state, officeTried.row, officeTried.rows.length, officeTried.record.Cost], ["tried", 3, 2, 9]);
  assert.equal((await capability("office.range.try", { id: quotes, sheet: sheetId, name: nameId, record: { Days: 1 } }, alan)).status, 404, "the office tool asks Drive too");
  for (const outside of [{ Cost: 1 }, { "Submitted by": "someone" }, { Serial: "x" }]) {
    assert.equal((await eveFrame.ask("binding.try", { binding: "quotes", values: outside })).status, 403, JSON.stringify(outside));
  }
  assert.equal((await eveFrame.ask("binding.try", { binding: "quotes", values: {}, range: "A1:Z9" })).status, 400, "a try reaches the binding and nothing else");
  await settle();
  assert.equal(eveLive.about(quotes).length, seen, "trying changed nothing anyone is told of");
  assert.equal((await ok("office.sheet.read", { id: quotes }, ada)).values.length, 2, "and nothing in the workbook");

  // The page adds a record: the sheet has it once, worked out by its formula, and the page and the sheet's people are told once.
  const adaSeen = adaLive.about(quotes).length;
  const added = await eveFrame.ask("binding.append", { binding: "quotes", values: { Device: "Camera", Days: 3, Rate: 5 }, submission: "quote-camera-0001" });
  assert.equal(added.status, 200, JSON.stringify(added.body));
  assert.deepEqual(added.body.record, { Device: "Camera", Days: 3, Rate: 5, Cost: 15, "Submitted by": "eve <eve@example.com>" });
  await adaLive.next(quotes, adaSeen);
  await eveLive.next(quotes, seen);
  const sheet = await ok("office.sheet.read", { id: quotes }, ada);
  assert.deepEqual(sheet.values.slice(1).map((row: unknown[]) => row.slice(0, 4)), [["Laptop", 5, 10, 50], ["Camera", 3, 5, 15]]);
  assert.equal(sheet.formulas?.D3, "=B3*C3", "the new record computes as the last one did");

  // No echo: reading again after a notice changes nothing, and a retried submission is the same record, told of no more.
  await settle();
  const quiet = eveLive.about(quotes).length;
  for (let round = 0; round < 3; round++) await records();
  assert.equal((await eveFrame.ask("binding.append", { binding: "quotes", values: { Device: "Camera", Days: 3, Rate: 5 }, submission: "quote-camera-0001" })).body.record.Cost, 15);
  await settle();
  assert.equal(eveLive.about(quotes).length, quiet, "reading and a retried submission start no change");
  assert.equal((await ok("office.sheet.read", { id: quotes }, ada)).values.length, 3);

  // Concurrent: the page adds a record while the sheet's owner changes a rate and adds one of her own. Each answer says
  // which record it added, and the sheet holds all three changes, each record once, after the ones before it.
  const [fromPage, fromSheet, fromOwner] = await Promise.all([
    eveFrame.ask("binding.append", { binding: "quotes", values: { Device: "Tripod", Days: 1, Rate: 2 }, submission: "quote-tripod-0001" }),
    capability("office.sheet.write", { id: quotes, cell: "C2", rows: [[20]] }, ada),
    capability("sites.binding.mutate", { site, binding: "quotes", operation: "append", values: { Device: "Lamp", Days: 2, Rate: 4 }, submission: "quote-lamp-00001" }, ada),
  ]);
  for (const answer of [fromPage, fromSheet, fromOwner]) assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.deepEqual([fromPage.body.record.Cost, fromOwner.body.record.Cost], [2, 8]);
  const after = await records();
  assert.deepEqual(after[0], { Device: "Laptop", Days: 5, Rate: 20, Cost: 100 });
  assert.deepEqual(after.slice(1).map((record) => record.Device).sort(), ["Camera", "Lamp", "Tripod"]);
  assert.equal(after.length, 4);

  // Someone the workbook is not shared with hears nothing of it, and access taken away ends what Eve hears at once.
  assert.equal(alanLive.about(quotes).length, 0);
  await ok("drive.access.revoke", { id: quotes, subject: { kind: "user", id: "eve" } }, ada);
  const lost = (await eveFrame.ask("binding.watch")).body.bindings[0];
  assert.deepEqual([lost.access.read, "source" in lost], [false, false]);
  await settle();
  const before = eveLive.about(quotes).length;
  await ok("office.sheet.write", { id: quotes, cell: "B2", rows: [[6]] }, ada);
  await adaLive.next(quotes, adaLive.about(quotes).length - 1);
  await settle();
  assert.equal(eveLive.about(quotes).length, before, "no event about the workbook reaches Eve once she may not read it");
  assert.equal((await eveFrame.ask("binding.query", { binding: "quotes" })).status, 403);
  assert.equal((await eveFrame.ask("binding.try", { binding: "quotes", values: { Days: 1 } })).status, 403);
});
}
