import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import type { EventEnvelope } from "@open-workspace/core/event";
import { LIVE_PROTOCOL, LIVE_ROUTE, type LiveServerMessage } from "@open-workspace/core/live";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * To-dos (L2; CAL-001 to CAL-007, CAL-020 to CAL-032), through HTTP and MCP against the composed server on both
 * databases: the scenarios LAT-01 (with a to-do made by hand), LAT-02 to LAT-06 and LAT-09 to LAT-17 at the level of
 * the capabilities the page and programs share. What a person sees of them in the calendar and in Tasks is
 * tests/todos.spec.ts. The week is 2026-11-23 to 2026-11-29 in Tokyo: Wednesday the 25th, Thursday the 26th, Friday
 * the 27th.
 */

const MODULES = "files,drive,organization,authorization,admin,localization,notifications,calendar,todos";
const TOKYO = "Asia/Tokyo", LONDON = "Europe/London";
const WEEK = { from: "2026-11-22T15:00:00.000Z", to: "2026-11-29T15:00:00.000Z" };

interface Todo {
  id: string; list: string; owner: { id: string; name?: string }; title: string; state: string; version: number; access: string; overdue: boolean; busy: boolean; starred: boolean; position: number;
  due?: { date: string; time?: string; timeZone?: string; at?: string }; planned?: { start: string; end: string; timeZone: string; startAt: string; endAt: string; afterDue: boolean };
  repeat?: { rule: string }; series?: string; parent?: string; steps: { total: number; done: number }; related: { id: string; name?: string }[];
  assignedTo?: { id: string }; assignedBy?: { id: string }; source?: { type: string; id?: string; anchor?: object; available: boolean };
  createdBy: { kind: string; id: string; name?: string; for?: string };
}

async function until<T>(what: () => T | Promise<T>, done: (value: T) => boolean, timeout = 10_000): Promise<T> {
  const end = Date.now() + timeout;
  for (;;) {
    const value = await what();
    if (done(value)) return value;
    if (Date.now() > end) assert.fail(`Not in time: ${JSON.stringify(value)}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

for (const engine of ["sqlite", "postgres"] as const) {
  const start = async (t: Parameters<typeof accountsServer>[0]) => {
    const pg = engine === "postgres" ? await startTestPostgres() : undefined;
    const app = await accountsServer(t, {
      WORKSPACE_MODULES: MODULES, WORKSPACE_TESTING: "1", WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50",
      ...(pg && { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() }),
    });
    if (pg) t.after(() => pg.stop());
    const hedy = await app.person("hedy", "owner");
    const grace = await app.person("grace", "member");
    const ada = await app.person("ada", "member");
    const bob = await app.person("bob", "member");
    const http = async <T = Todo>(id: string, input: object, who: Headers = grace): Promise<T> => {
      const answer = await app.capability(id, input, who);
      assert.equal(answer.status, 200, `${id}: ${JSON.stringify(answer.body)}`);
      return answer.body as T;
    };
    for (const who of [grace, ada, bob, hedy]) {
      await http("localization.preferences.update", { changes: { timeZone: { value: TOKYO, expectedVersion: 0 } } }, who);
    }
    const program = await app.app("Planner", grace);
    /** A capability as an MCP tool, called by the program signed in for Grace. */
    const tool = async (id: string, input: object) => {
      const { body } = await app.mcp("tools/call", { name: id.replaceAll(".", "_"), arguments: input }, program.headers);
      assert.ok(body.result, JSON.stringify(body));
      return { refused: Boolean(body.result.isError), text: body.result.content[0].text as string, body: body.result.isError ? body.result.structuredContent : JSON.parse(body.result.content[0].text) };
    };
    const mcp = async <T = Todo>(id: string, input: object): Promise<T> => {
      let answer = await tool(id, input);
      // What cannot be undone is asked about first when an app does it (AGP-031): Grace confirms, and the same call runs.
      if (answer.refused && await app.confirm(answer.body, grace)) answer = await tool(id, input);
      assert.ok(!answer.refused, `${id}: ${answer.text}`);
      return answer.body as T;
    };
    const items = async (input: object, who: Headers = grace) => (await http<{ items: Todo[] }>("todos.item.list", input, who)).items;
    const published = async (type: string) => (await app.database.work.outbox.list({ workspace: "default", type, limit: 100 })).map((event) => event.data as Record<string, unknown>).reverse();
    return { app, hedy, grace, ada, bob, program, http, tool, mcp, items, published };
  };

  test(`${engine}: LAT-01 and LAT-11: a to-do made by an app as the person waits, is confirmed, planned, finished in the calendar and shown done in Tasks, its source opening at its place`, async (t) => {
    const { app, hedy, grace, http, mcp, tool, items, published } = await start(t);
    // The minutes it comes from, a file of Grace's here; L3 brings real minutes and their action items.
    const minutes = await http<{ id: string }>("drive.folder.create", { name: "Weekly sync minutes" });
    const anchor = { kind: "action", id: "a1", at: 61_000 };

    // An app proposes it on its own, over MCP, as Grace: it waits in her pending, nowhere in the calendar.
    const proposed = await mcp("todos.item.create", { title: "Finish the weekly report", due: "2026-11-27", source: { type: "drive.file", id: minutes.id, anchor }, proposed: true });
    assert.deepEqual([proposed.state, proposed.owner.id, proposed.list, proposed.due], ["pending", "grace", "primary:grace", { date: "2026-11-27" }]);
    assert.deepEqual([proposed.createdBy.kind, proposed.createdBy.name, proposed.createdBy.for], ["app", "Planner", "grace"]);
    assert.deepEqual((await items({ view: "pending" })).map((item) => item.id), [proposed.id]);
    assert.deepEqual(await items(WEEK), []);
    assert.deepEqual(await mcp("todos.item.get", { item: proposed.id }), await http("todos.item.get", { item: proposed.id }));

    // Grace confirms it, plans it on Thursday 14:00 to 15:00, and sees both in the calendar's week.
    const confirmed = await http("todos.item.confirm", { item: proposed.id });
    assert.equal(confirmed.state, "open");
    const planned = await http("todos.item.schedule", { item: proposed.id, start: "2026-11-26T14:00", end: "2026-11-26T15:00" });
    assert.deepEqual(planned.planned, { start: "2026-11-26T14:00:00", end: "2026-11-26T15:00:00", timeZone: TOKYO, startAt: "2026-11-26T05:00:00.000Z", endAt: "2026-11-26T06:00:00.000Z", afterDue: false });
    assert.deepEqual(planned.due, { date: "2026-11-27" });
    const [inWeek] = await items(WEEK);
    assert.deepEqual([inWeek.id, inWeek.due?.date, inWeek.planned?.startAt], [proposed.id, "2026-11-27", "2026-11-26T05:00:00.000Z"]);

    // Finished from the calendar; Tasks shows the same to-do done, in the calendar still, struck through by the page.
    const { item: done } = await http<{ item: Todo }>("todos.item.complete", { item: proposed.id });
    assert.equal(done.state, "done");
    assert.deepEqual((await items({ view: "done" })).map((item) => [item.id, item.state]), [[proposed.id, "done"]]);
    assert.deepEqual((await items(WEEK)).map((item) => item.state), ["done"]);
    // Its source opens the minutes at the action item, under Grace's own access.
    assert.deepEqual(done.source, { type: "drive.file", id: minutes.id, anchor, available: true });
    assert.equal((await app.capability("drive.file.read", { id: minutes.id }, grace)).status, 200);

    // LAT-11: the audit names the app that made it as Grace; every change is a declared event (CAL-031).
    const audited = (await http<{ actor: { id: string }; delegation?: { name: string } }[]>("admin.audit.list", { capability: "todos.item.create" }, hedy));
    assert.deepEqual(audited.map((record) => [record.actor.id, record.delegation?.name]), [["grace", "Planner"]]);
    assert.deepEqual((await published("todos.item.created")).map((data) => [data.item, data.state, data.by]), [[proposed.id, "pending", "app"]]);
    for (const type of ["todos.item.confirmed", "todos.item.scheduled", "todos.item.completed"]) assert.deepEqual((await published(type)).map((data) => data.item), [proposed.id], type);
    // The command line's `todos item create --title … --due …` fills these fields: the catalog serves it there.
    const catalog = await app.call("GET", "/workspace-api/capabilities", undefined, grace);
    const entry = (catalog.body as { id: string; channels: string[]; input: { properties: Record<string, { type: unknown }> } }[]).find((capability) => capability.id === "todos.item.create");
    assert.deepEqual([entry?.channels, entry?.input.properties.title.type, entry?.input.properties.due.type], [["http", "mcp", "cli", "automation"], "string", ["string", "null"]]);
    // Nobody else sees it.
    assert.equal((await app.capability("todos.item.get", { item: proposed.id }, hedy)).status, 404);
    const refused = await tool("todos.item.get", { item: "nothing" });
    assert.equal(refused.refused, true);
  });

  test(`${engine}: LAT-02 to LAT-05: confirmed without a date it is nowhere in the calendar; the block and the due date move apart, and the block goes and comes back`, async (t) => {
    const { app, grace, http, mcp, items } = await start(t);
    // LAT-02.
    const pending = await mcp("todos.item.create", { title: "Book the venue", proposed: true });
    const confirmed = await http("todos.item.confirm", { item: pending.id });
    assert.equal(confirmed.due, undefined);
    assert.deepEqual((await items({ view: "undated" })).map((item) => item.id), [pending.id]);
    assert.deepEqual(await items(WEEK), []);
    const dated = await http("todos.item.update", { item: pending.id, due: "2026-11-27", expectedVersion: confirmed.version });
    assert.deepEqual((await items(WEEK)).map((item) => [item.id, item.due]), [[pending.id, { date: "2026-11-27" }]]);
    // A change from a version read before is refused.
    const stale = await app.capability("todos.item.update", { item: pending.id, title: "Late", expectedVersion: confirmed.version }, grace);
    assert.deepEqual([stale.status, stale.body.code], [409, "conflict"]);

    // LAT-03: planned Thursday 14:00, dragged to Wednesday 10:00, stretched to two hours; due stays Friday.
    await http("todos.item.schedule", { item: pending.id, start: "2026-11-26T14:00", end: "2026-11-26T15:00", expectedVersion: dated.version });
    await mcp("todos.item.schedule", { item: pending.id, start: "2026-11-25T10:00", end: "2026-11-25T11:00" });
    const stretched = await http("todos.item.schedule", { item: pending.id, start: "2026-11-25T10:00", end: "2026-11-25T12:00" });
    assert.deepEqual([stretched.planned?.start, stretched.planned?.end, stretched.due], ["2026-11-25T10:00:00", "2026-11-25T12:00:00", { date: "2026-11-27" }]);

    // LAT-04: back on Thursday, then the due date moves to Wednesday in the panel: the block stays, after the due date.
    await http("todos.item.schedule", { item: pending.id, start: "2026-11-26T14:00", end: "2026-11-26T15:00" });
    const moved = await http("todos.item.update", { item: pending.id, due: "2026-11-25" });
    assert.deepEqual([moved.due, moved.planned?.start, moved.planned?.afterDue], [{ date: "2026-11-25" }, "2026-11-26T14:00:00", true]);

    // LAT-05: "Remove from calendar" takes the block and nothing else; it can be planned again.
    const removed = await mcp("todos.item.unschedule", { item: pending.id });
    assert.deepEqual([removed.planned, removed.due, removed.state, removed.list], [undefined, { date: "2026-11-25" }, "open", "primary:grace"]);
    assert.deepEqual((await items({ list: "primary:grace" })).map((item) => item.id), [pending.id]);
    const again = await http("todos.item.schedule", { item: pending.id, start: "2026-11-24T09:00", end: "2026-11-24T10:00" });
    assert.equal(again.planned?.afterDue, false);
  });

  test(`${engine}: LAT-06: finishing in one place reaches the person's other open views through the live channel within two seconds, and undoing it too`, async (t) => {
    const { app, grace, http } = await start(t);
    await app.server.app.listen({ port: 0, host: "127.0.0.1" });
    const { port } = app.server.app.server.address() as AddressInfo;
    const made = await http("todos.item.create", { title: "Send the slides", due: "2026-11-26" });
    // The calendar open on another device: its live channel, subscribed as the page subscribes.
    const socket = new WebSocket(`ws://127.0.0.1:${port}${LIVE_ROUTE}`, { protocols: [LIVE_PROTOCOL], headers: grace } as unknown as string[]);
    const received: EventEnvelope[] = [];
    socket.onmessage = (message) => { const parsed = JSON.parse(String(message.data)) as LiveServerMessage; if (parsed.type === "event") received.push(parsed.event as EventEnvelope); };
    await new Promise<void>((resolve, reject) => { socket.onopen = () => resolve(); socket.onerror = () => reject(new Error("The live channel did not open.")); });
    t.after(() => socket.close());
    socket.send(JSON.stringify({ type: "subscribe", types: ["todos.*"] }));
    await new Promise((resolve) => setTimeout(resolve, 150));
    const finished = Date.now();
    await http("todos.item.complete", { item: made.id });
    await until(() => received, (events) => events.some((event) => event.type === "todos.item.completed" && event.subject === made.id), 2_000);
    assert.ok(Date.now() - finished < 2_000);
    await http("todos.item.reopen", { item: made.id });
    await until(() => received, (events) => events.some((event) => event.type === "todos.item.reopened" && event.subject === made.id), 2_000);
    assert.equal((await http("todos.item.get", { item: made.id })).state, "open");
  });

  test(`${engine}: LAT-09 and LAT-10: a source the person can no longer read shows nothing of itself; asked-for and proposed to-dos land apart`, async (t) => {
    const { app, hedy, grace, http, mcp, items } = await start(t);
    // Hedy's minutes, shared with Grace; a to-do of Grace's points at them.
    const minutes = await http<{ id: string }>("drive.folder.create", { name: "Board minutes" }, hedy);
    await http("drive.access.grant", { id: minutes.id, subject: { kind: "user", id: "grace" }, role: "viewer" }, hedy);
    const made = await http("todos.item.create", { title: "Prepare the budget", source: { type: "drive.file", id: minutes.id, anchor: { kind: "action", id: "a7" } } });
    assert.equal(made.source?.available, true);
    // Without access, a source cannot be put on a to-do.
    const secret = await http<{ id: string }>("drive.folder.create", { name: "Secret" }, hedy);
    assert.equal((await app.capability("todos.item.create", { title: "Peek", source: { type: "drive.file", id: secret.id } }, grace)).status, 404);
    await http("drive.access.revoke", { id: minutes.id, subject: { kind: "user", id: "grace" } }, hedy);
    const after = await http("todos.item.get", { item: made.id });
    assert.deepEqual([after.state, after.source], ["open", { type: "drive.file", available: false }]);
    assert.ok(!JSON.stringify(await items({})).includes(minutes.id));

    // LAT-10: "remind me to send the contract tomorrow", asked in that moment, goes into the list; one proposed waits.
    const asked = await mcp("todos.item.create", { title: "Send the contract", due: "2026-11-25" });
    const offered = await mcp("todos.item.create", { title: "Renew the domain", proposed: true });
    assert.deepEqual([asked.state, offered.state], ["open", "pending"]);
    assert.deepEqual((await items({ view: "pending" })).map((item) => item.id), [offered.id]);
    assert.ok((await items({ view: "open" })).some((item) => item.id === asked.id));
    // Dismissed, a proposal is gone from every view and not offered again.
    await http("todos.item.dismiss", { item: offered.id });
    assert.ok(!(await items({})).some((item) => item.id === offered.id));
  });

  test(`${engine}: LAT-12 to LAT-14: a planned block is busy with no title, a due time takes no time, and a move abroad keeps the date and the instant`, async (t) => {
    const { app, ada, grace, http, items } = await start(t);
    const report = await http("todos.item.create", { title: "Finish the weekly report", due: "2026-11-27", planned: { start: "2026-11-26T14:00", end: "2026-11-26T15:00" } });
    const timed = await http("todos.item.create", { title: "Submit expenses", due: "2026-11-27T17:00" });
    assert.deepEqual(timed.due, { date: "2026-11-27", time: "17:00:00", timeZone: TOKYO, at: "2026-11-27T08:00:00.000Z" });

    // LAT-12 and LAT-14: Ada asks for Grace's free and busy on Thursday and Friday: the block, never what it is; the due time nothing.
    const asked = await http<{ calendars: { busy?: { start: string; end: string }[] }[] }>("calendar.freebusy.query", { people: ["grace"], from: "2026-11-25T15:00:00.000Z", to: "2026-11-27T15:00:00.000Z", timeZone: TOKYO }, ada);
    assert.deepEqual(asked.calendars[0].busy, [{ start: "2026-11-26T05:00:00.000Z", end: "2026-11-26T06:00:00.000Z" }]);
    assert.ok(!JSON.stringify(asked).includes("weekly report"));
    // Marked free, it leaves free and busy; done, too.
    await http("todos.item.update", { item: report.id, busy: false });
    const free = await http<{ calendars: { busy?: object[] }[] }>("calendar.freebusy.query", { people: ["grace"], from: "2026-11-25T15:00:00.000Z", to: "2026-11-27T15:00:00.000Z" }, ada);
    assert.deepEqual(free.calendars[0].busy, []);
    await http("todos.item.update", { item: report.id, busy: true });

    // LAT-13: Grace moves from Tokyo to London: the due date is still Friday, the block at the same instant.
    await http("localization.preferences.update", { changes: { timeZone: { value: LONDON, expectedVersion: 1 } } });
    const abroad = await http("todos.item.get", { item: report.id });
    assert.deepEqual([abroad.due, abroad.planned?.startAt, abroad.planned?.endAt], [{ date: "2026-11-27" }, "2026-11-26T05:00:00.000Z", "2026-11-26T06:00:00.000Z"]);
    // The week in London: the date-only due falls on Friday there, the block on Thursday at 05:00 London.
    const london = await items({ from: "2026-11-23T00:00:00.000Z", to: "2026-11-30T00:00:00.000Z", timeZone: LONDON });
    assert.deepEqual(london.map((item) => item.id).sort(), [report.id, timed.id].sort());

    // LAT-14: a reminder comes before a due time, as the person's settings say (30 minutes by default).
    const soon = new Date(Date.now() + 10 * 60_000);
    const local = new Date(soon.getTime() + 9 * 3_600_000).toISOString().slice(0, 16);
    const nearly = await http("todos.item.create", { title: "Call the bank", due: local, dueTimeZone: TOKYO });
    const told = await until(() => http<{ notifications: { app: string; category: string; title: string; resource?: { id: string } }[] }>("notifications.notification.list", {}), (page) => page.notifications.some((entry) => entry.category === "reminder" && entry.resource?.id === nearly.id));
    // The fixed dates above may fall near today, so another item's reminder may come too: this one is looked for by its id.
    const reminder = told.notifications.find((entry) => entry.category === "reminder" && entry.resource?.id === nearly.id)!;
    assert.deepEqual([reminder.app, reminder.resource?.id], ["todos", nearly.id]);
    assert.match(reminder.title, /Call the bank/);
    void app; void grace;
  });

  test(`${engine}: LAT-15: a repeating to-do makes its next occurrence with its due time and block, and a new rule moves only what is still to come`, async (t) => {
    const { app, grace, http, mcp, items } = await start(t);
    const first = await http("todos.item.create", {
      title: "Send the weekly report", due: "2026-11-20T17:00", repeat: "FREQ=WEEKLY;BYDAY=FR", planned: { start: "2026-11-20T15:00", end: "2026-11-20T16:00" },
    });
    assert.deepEqual(first.repeat, { rule: "FREQ=WEEKLY;BYDAY=FR" });
    const { item: done, next } = await http<{ item: Todo; next: Todo }>("todos.item.complete", { item: first.id });
    assert.equal(done.state, "done");
    assert.deepEqual([next.due?.date, next.due?.time, next.planned?.start, next.planned?.end, next.series, next.state], ["2026-11-27", "17:00:00", "2026-11-27T15:00:00", "2026-11-27T16:00:00", first.id, "open"]);
    // To Thursdays: next week's occurrence moves to Thursday; the one done stays on its Friday.
    const changed = await mcp("todos.item.update", { item: next.id, repeat: "FREQ=WEEKLY;BYDAY=TH" });
    assert.deepEqual([changed.due?.date, changed.due?.time, changed.planned?.start, changed.planned?.end], ["2026-11-26", "17:00:00", "2026-11-26T15:00:00", "2026-11-26T16:00:00"]);
    assert.equal((await http("todos.item.get", { item: first.id })).due?.date, "2026-11-20");
    // Skipping one leaves the others: it moves on to the Thursday after.
    const { item: skipped } = await http<{ item: Todo }>("todos.item.complete", { item: next.id, skip: true });
    assert.deepEqual([skipped.id, skipped.state, skipped.due?.date, skipped.planned?.start], [next.id, "open", "2026-12-03", "2026-12-03T15:00:00"]);
    assert.deepEqual((await items({ view: "done" })).map((item) => item.id), [first.id]);
    // A repetition needs a due date.
    const refused = await app.capability("todos.item.create", { title: "Water the plants", repeat: "FREQ=DAILY" }, grace);
    assert.deepEqual([refused.status, refused.body.code], [400, "invalid_input"]);
  });

  test(`${engine}: LAT-16: steps are counted, finishing asks about the open one, and a step with its own due date has its own mark`, async (t) => {
    const { app, grace, http, mcp, items } = await start(t);
    const parent = await http("todos.item.create", { title: "Plan the offsite", due: "2026-11-27" });
    const steps = [];
    for (const [index, title] of ["Pick a date", "Book rooms", "Send invitations"].entries()) {
      steps.push(await mcp("todos.item.create", { title, parent: parent.id, ...(index === 2 ? { due: "2026-11-25" } : {}) }));
    }
    assert.deepEqual(steps.map((step) => [step.parent, step.list, step.position]), [[parent.id, "primary:grace", 0], [parent.id, "primary:grace", 1], [parent.id, "primary:grace", 2]]);
    await http("todos.item.complete", { item: steps[0].id });
    await http("todos.item.complete", { item: steps[1].id });
    assert.deepEqual((await http("todos.item.get", { item: parent.id })).steps, { total: 3, done: 2 });
    // Finishing every step leaves the to-do open; finishing it with one open asks.
    const asked = await app.capability("todos.item.complete", { item: parent.id }, grace);
    assert.deepEqual([asked.status, asked.body.code, asked.body.detail], [400, "invalid_input", { openSteps: 1, choices: ["complete", "leave"] }]);
    const { item: finished } = await http<{ item: Todo }>("todos.item.complete", { item: parent.id, steps: "complete" });
    assert.deepEqual([finished.state, finished.steps], ["done", { total: 3, done: 3 }]);
    // The step due Wednesday is in the calendar with its own date.
    const week = await items(WEEK);
    assert.deepEqual(week.map((item) => [item.title, item.due?.date]).sort(), [["Plan the offsite", "2026-11-27"], ["Send invitations", "2026-11-25"]]);
    // Steps go one level deep; a step becomes a to-do of its own, and back.
    assert.equal((await app.capability("todos.item.create", { title: "Deeper", parent: steps[0].id }, grace)).status, 400);
    const own = await http("todos.item.update", { item: steps[0].id, parent: null });
    assert.equal(own.parent, undefined);
    const back = await http("todos.item.update", { item: own.id, parent: parent.id });
    assert.equal(back.parent, parent.id);
  });

  test(`${engine}: LAT-17 and CAL-032: a related member picked with @ sees it and is told; an assignee owns it once she confirms; neither reaches its source`, async (t) => {
    const { app, hedy, ada, bob, grace, http, items, published } = await start(t);
    const minutes = await http<{ id: string }>("drive.folder.create", { name: "Ada's minutes" }, ada);
    const made = await http("todos.item.create", { title: "Draft the press release", due: "2026-11-27", source: { type: "drive.file", id: minutes.id } }, ada);
    // Ada picks Bob with @: he is a related member, told by the mention, and sees it under "Shared with me".
    const related = await http("todos.item.update", { item: made.id, related: ["bob"] }, ada);
    assert.deepEqual(related.related, [{ id: "bob", name: "bob" }]);
    assert.deepEqual((await published("todos.mention.created")).map((data) => [(data.mention as { id: string }).id, (data.mention as { resource: { id: string } }).resource.id, data.readable]), [["bob", made.id, true]]);
    const shared = await items({ view: "shared" }, bob);
    assert.deepEqual(shared.map((item) => [item.id, item.access]), [[made.id, "read"]]);
    assert.deepEqual(shared[0].source, { type: "drive.file", available: false });
    assert.equal((await app.capability("drive.file.read", { id: minutes.id }, bob)).status, 404);
    // He cannot change it, until Ada lets related members.
    assert.equal((await app.capability("todos.item.update", { item: made.id, title: "Mine" }, bob)).status, 403);
    await http("todos.item.update", { item: made.id, membersCanEdit: true }, ada);
    assert.equal((await http("todos.item.update", { item: made.id, notes: "Two paragraphs" }, bob)).access, "edit");
    // Told of its changes: a new due date reaches him.
    await http("todos.item.update", { item: made.id, due: "2026-11-26" }, ada);
    await until(() => http<{ notifications: { app: string; category: string }[] }>("notifications.notification.list", {}, bob), (page) => page.notifications.some((entry) => entry.app === "todos" && entry.category === "change"));

    // Ada assigns it to Grace: it waits in Grace's pending; once she confirms it is hers, Ada stays related.
    const assigned = await http("todos.item.assign", { item: made.id, to: "grace" }, ada);
    assert.deepEqual([assigned.state, assigned.assignedTo?.id, assigned.owner.id], ["pending", "grace", "ada"]);
    assert.deepEqual((await items({ view: "pending" }, grace)).map((item) => item.id), [made.id]);
    assert.deepEqual(await items({ view: "pending" }, ada), []);
    const mine = await http("todos.item.confirm", { item: made.id }, grace);
    assert.deepEqual([mine.state, mine.owner.id, mine.list, mine.related.map((person) => person.id).sort(), mine.assignedTo], ["open", "grace", "primary:grace", ["ada", "bob"], undefined]);
    assert.deepEqual((await items({ view: "assigned" }, grace)).map((item) => item.id), [made.id]);
    assert.deepEqual((await items({ view: "shared" }, ada)).map((item) => item.id), [made.id]);
    assert.equal(mine.source?.available, false);
    assert.equal((await app.capability("drive.file.read", { id: minutes.id }, grace)).status, 404);

    // Nobody else sees it; an administrator does not read it in passing.
    assert.equal((await app.capability("todos.item.get", { item: made.id }, hedy)).status, 404);
    assert.ok(!(await items({}, hedy)).some((item) => item.id === made.id));
  });

  test(`${engine}: lists are a person's and those they share them with, at read or write, and "My tasks" stays`, async (t) => {
    const { app, hedy, grace, http, mcp, items } = await start(t);
    const [mine] = await http<{ id: string; primary: boolean; title: string; access: string; version: number }[]>("todos.list.list", {});
    assert.deepEqual([mine.id, mine.primary, mine.title, mine.access, mine.version], ["primary:grace", true, "My tasks", "manage", 0]);
    const team = await mcp<{ id: string; title: string; version: number }>("todos.list.create", { title: "Team" });
    const renamed = await http<{ title: string; version: number }>("todos.list.update", { list: team.id, title: "Team chores", expectedVersion: 1 });
    assert.deepEqual([renamed.title, renamed.version], ["Team chores", 2]);
    const chore = await http("todos.item.create", { title: "Water the plants", list: team.id });
    assert.equal((await app.capability("todos.item.list", { list: team.id }, hedy)).status, 404);

    const shared = await http<{ entries: { subject: { id: string }; level: string }[] }>("todos.list.share", { list: team.id, subject: { kind: "user", id: "hedy" }, level: "read" });
    assert.deepEqual(shared.entries.map((entry) => [entry.subject.id, entry.level]), [["hedy", "read"]]);
    assert.deepEqual((await items({ list: team.id }, hedy)).map((item) => [item.id, item.access]), [[chore.id, "read"]]);
    assert.ok((await http<{ id: string }[]>("todos.list.list", {}, hedy)).some((list) => list.id === team.id));
    assert.equal((await app.capability("todos.item.create", { title: "Mine", list: team.id }, hedy)).status, 403);
    assert.equal((await app.capability("todos.item.complete", { item: chore.id }, hedy)).status, 403);
    await http("todos.list.share", { list: team.id, subject: { kind: "user", id: "hedy" }, level: "write" });
    const hers = await http("todos.item.create", { title: "Buy soil", list: team.id }, hedy);
    assert.equal(hers.owner.id, "grace");
    await http("todos.item.complete", { item: chore.id }, hedy);
    await http("todos.list.unshare", { list: team.id, subject: { kind: "user", id: "hedy" } });
    assert.equal((await app.capability("todos.item.get", { item: chore.id }, hedy)).status, 404);

    assert.equal((await app.capability("todos.list.delete", { list: "primary:grace" }, grace)).status, 403);
    assert.deepEqual(await http("todos.list.delete", { list: team.id }), { list: team.id, deleted: true });
    assert.equal((await app.capability("todos.item.get", { item: chore.id }, grace)).status, 404);
  });

  test(`${engine}: starring and unstarring personal tasks works over HTTP and MCP with filters, events, and owner isolation`, async (t) => {
    const { app, grace, ada, hedy, http, mcp, items, published } = await start(t);
    const secondList = await http<{ id: string }>("todos.list.create", { title: "Projects" });
    const plain = await http("todos.item.create", { title: "Review Q4 numbers" });
    const initiallyStarred = await mcp("todos.item.create", { title: "Prepare board slides", list: secondList.id, starred: true });
    const doneStarred = await http("todos.item.create", { title: "Archive Q3 deck", starred: true });
    await http("todos.item.complete", { item: doneStarred.id });
    assert.deepEqual([plain.starred, initiallyStarred.starred, doneStarred.starred], [false, true, true]);

    // Filter by view: "starred" returns open starred tasks across lists; starred: true includes completed ones too.
    assert.deepEqual((await items({ view: "starred" })).map((item) => item.id), [initiallyStarred.id]);
    assert.deepEqual((await items({ starred: true })).map((item) => item.id).sort(), [doneStarred.id, initiallyStarred.id].sort());
    assert.deepEqual((await items({ starred: false })).map((item) => item.id), [plain.id]);
    // Same filter works over MCP.
    const mcpStarred = await mcp<{ items: Todo[] }>("todos.item.list", { starred: true, view: "open" });
    assert.deepEqual(mcpStarred.items.map((item) => item.id), [initiallyStarred.id]);

    // Star via HTTP and unstar via MCP; both emit todos.item.changed with fields: ["starred"].
    const starred = await http("todos.item.update", { item: plain.id, starred: true, expectedVersion: plain.version });
    assert.equal(starred.starred, true);
    assert.deepEqual((await items({ view: "starred" })).map((item) => item.id).sort(), [initiallyStarred.id, plain.id].sort());
    const unstarred = await mcp("todos.item.update", { item: initiallyStarred.id, starred: false });
    assert.equal(unstarred.starred, false);
    assert.deepEqual((await items({ view: "starred" })).map((item) => item.id), [plain.id]);
    const changedEvents = (await published("todos.item.changed")).filter((entry) => entry.item === plain.id || entry.item === initiallyStarred.id);
    assert.deepEqual(changedEvents.map((entry) => [entry.item, entry.fields]), [[plain.id, ["starred"]], [initiallyStarred.id, ["starred"]]]);

    // Owner isolation: Ada and admin Hedy cannot see or star Grace's private task; a read-only shared list viewer gets 403.
    assert.equal((await app.capability("todos.item.update", { item: plain.id, starred: false }, ada)).status, 404);
    assert.equal((await app.capability("todos.item.update", { item: plain.id, starred: false }, hedy)).status, 404);
    assert.deepEqual(await items({ view: "starred" }, ada), []);
    await http("todos.list.share", { list: secondList.id, subject: { kind: "user", id: "ada" }, level: "read" });
    assert.equal((await app.capability("todos.item.update", { item: initiallyStarred.id, starred: true }, ada)).status, 403);
  });
}
