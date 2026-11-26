import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { createTimeService, fixedClock } from "@open-workspace/automation-server/flows";
import { slackConnector } from "@open-workspace/connector-slack";
import { toolName } from "@open-workspace/core/capability";
import { chatPlatformCapabilities as installations } from "@open-workspace/core/chat-platform-installations";
import { platformSendTask } from "@open-workspace/core/chat-platform-runs";
import { platformScheduleCapabilities as ops, platformScheduleEvents, platformScheduleRunTask } from "@open-workspace/core/chat-platform-schedules";
import { serviceAccountCapabilities } from "@open-workspace/core/service-account";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { CHAT_PLATFORMS } from "@open-workspace/server-core/chat-platforms";
import type { ServerModule } from "@open-workspace/server-core/module";
import { TASKS, type Tasks } from "@open-workspace/server-core/tasks";
import { TIME } from "@open-workspace/server-core/time";
import { createLogger } from "./logs.ts";
import { installed } from "./modules.ts";
import { accountsServer, type Headers } from "./testing.ts";

const start = "2026-10-30T09:00";
const first = "2026-10-30T13:00:00Z", second = "2026-11-06T14:00:00Z", third = "2026-11-13T14:00:00Z";
const botToken = "test-only-schedule-bearer", signingSecret = "test-only-schedule-signing";
const room = "team-room";

async function fixture(t: TestContext, engine: "sqlite" | "postgres") {
  const clock = fixedClock("2026-10-30T00:00:00Z");
  // The platform task queue and session expiry use Date.now; keep them on the injected scheduler clock.
  t.mock.method(Date, "now", () => Date.parse(clock.now()));
  const secrets = [botToken, signingSecret];
  function noSecrets(value: unknown) {
    const output = JSON.stringify(value);
    assert.ok(secrets.every(secret => !output.includes(secret)), "a credential escaped the weekly report");
  }
  const lines: unknown[] = [];
  for (const method of ["log", "info", "warn", "error", "debug"] as const) {
    t.mock.method(console, method, (...args: unknown[]) => { lines.push(args); });
  }
  t.after(() => noSecrets(lines));
  let tasks!: Tasks;
  const posted: { channel: string; text: string }[] = [];
  const probe: ServerModule = {
    manifest: { id: "schedulefixture", version: "0.1.0", platform: 1, testing: true, requires: [TASKS, CHAT_PLATFORMS], provides: [TIME] },
    start(_context, services) {
      tasks = services.get(TASKS);
      services.provide(TIME, createTimeService({ clock }));
      // The browser stand-in normally discards answer bodies. Route its answers through the recording transport.
      const bot = services.get(CHAT_PLATFORMS).get("test-chat")!;
      const connect = bot.connect;
      t.mock.method(bot, "connect", (id?: string) => ({ ...connect(id), answer: slackConnector(id).answer }));
      return {};
    },
  };
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  let api: Awaited<ReturnType<typeof accountsServer>>;
  try {
    api = await accountsServer(t, { WORKSPACE_URL: "https://workspace.example.test", WORKSPACE_TESTING: "1",
      ...(pg && { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() }) }, [...installed, probe], {
      log: createLogger({ level: "debug", format: "json", write: line => lines.push(line) }),
      outsideTransport: async request => {
        assert.equal(request.url, "https://slack.com/api/chat.postMessage");
        assert.ok(request.headers.authorization === `Bearer ${botToken}`);
        noSecrets(request.body);
        posted.push(JSON.parse(request.body));
        return { status: 200, body: '{"ok":true,"ts":"123.45"}' };
      },
    });
  } finally {
    if (pg) t.after(pg.stop);
  }
  const admin = await api.person("owner", "owner", "default", 60 * 86_400_000);
  const http = async (id: string, input: object, who: Headers = admin) => {
    const reply = await api.capability(id, input, who);
    noSecrets(reply.body);
    return reply;
  };
  const setting = (key: string, value: string | boolean, who = admin) => http("admin.setting.change", { key, value, expectedVersion: 0 }, who);
  assert.equal((await setting("localization.timeZone", "America/New_York")).status, 200);
  async function service(scopes: string[], responsible = "owner", who = admin) {
    const result = await api.capability(serviceAccountCapabilities.create.id, { name: "Weekly reporter", purpose: "Posts the weekly report", responsible, scopes }, who);
    assert.equal(result.status, 200);
    secrets.push(result.body.credential.secret);
    return result.body.account.id as string;
  }
  const made = await http(installations.create.id, { platform: "test-chat", installation: "team" });
  assert.equal(made.status, 200);
  const installationId: string = made.body.installation.id;
  assert.equal((await http(installations.update.id, { id: installationId, botToken, signingSecret })).body.state, "active");
  const input = (serviceAccount: string) => ({ installationId, serviceAccount, kind: "weekly_report", conversation: room, schedule: { start, recurrence: "FREQ=WEEKLY" } });
  const add = async (serviceAccount: string) => {
    const result = await http(ops.add.id, input(serviceAccount));
    assert.equal(result.status, 200, JSON.stringify(result.body));
    return { id: result.body.id as string, installationId };
  };
  const tick = async () => { await tasks.tick(); await tasks.idle(); };
  const drive = async (at: string) => { clock.set(at); await tick(); await tick(); await tick(); };
  const records = async () => {
    const rows = await api.database.work.tasks.list({ workspace: "default", limit: 100 });
    noSecrets(rows);
    noSecrets(await api.database.work.audit.list({ workspace: "default", limit: 100 }));
    noSecrets(await api.database.work.outbox.list({ workspace: "default", limit: 100 }));
    return rows;
  };
  return { api, admin, input, add, service, http, setting, posted, installationId, clock, tick, drive, records, noSecrets, tasks };
}

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: administrators add, list and remove weekly work over HTTP and MCP in their own organization`, async t => {
    const ws = await fixture(t, engine);
    const id = await ws.service(["read"]);
    const input = ws.input(id), key = { installationId: ws.installationId };
    const member = await ws.api.person("member", "member");
    await ws.api.organization("other", "Other");
    const other = await ws.api.person("other-admin", "owner", "other");
    const foreign = await ws.service(["read"], "other-admin", other);
    const mcp = async (name: string, args: object, who: Headers = ws.admin) => {
      const reply = await ws.api.mcp("tools/call", { name: toolName(name), arguments: args }, who);
      ws.noSecrets(reply.body);
      return reply.body;
    };
    const unavailable = await mcp(ops.add.id, input);
    assert.ok(unavailable.error || unavailable.result?.isError);
    assert.equal((await ws.setting("workspace.mcpAdministration", true)).status, 200);
    assert.equal((await ws.setting("workspace.mcpAdministration", true, other)).status, 200);
    const app = await ws.api.app("Schedule reader", member, "read write administer");
    assert.ok(!app.tokens.scope.split(" ").includes("administer"));
    assert.equal((await ws.http(ops.list.id, key, app.headers)).status, 403);
    assert.equal((await ws.http(ops.add.id, { ...input, serviceAccount: foreign })).status, 404);
    assert.equal((await ws.http(ops.add.id, { ...input, serviceAccount: "owner" })).status, 404);
    assert.equal((await ws.http(ops.add.id, { ...input, schedule: { ...input.schedule, timeZone: "Bad/Zone" } })).status, 400);
    assert.equal((await ws.http(ops.add.id, { ...input, schedule: { ...input.schedule, start: "2026-02-30T12:00" } })).status, 400);
    const firstKey = await ws.add(id);
    const result = await mcp(ops.list.id, key);
    const listed = JSON.parse(result.result.content[0].text);
    assert.deepEqual(listed, [{ ...input, id: firstKey.id, schedule: { ...input.schedule, timeZone: "America/New_York", dst: { skipped: "skip", repeated: "earlier" } } }]);
    for (const [name, args] of [[ops.list.id, key], [ops.add.id, input], [ops.remove.id, firstKey]] as const) {
      assert.equal((await ws.http(name, args, member)).status, 403);
      assert.equal((await ws.http(name, args, other)).status, 404);
      assert.equal((await mcp(name, args, other)).result.structuredContent.code, "not_found");
    }
    const removed = await mcp(ops.remove.id, firstKey);
    assert.deepEqual(JSON.parse(removed.result.content[0].text), { removed: true });
    const explicit = { ...input, schedule: { ...input.schedule, timeZone: "Asia/Tokyo", dst: { skipped: "shiftForward", repeated: "later" } } };
    const made = JSON.parse((await mcp(ops.add.id, explicit)).result.content[0].text);
    assert.deepEqual((await ws.http(ops.list.id, key)).body, [made]);
    assert.deepEqual(made.schedule, explicit.schedule);
    assert.deepEqual((await ws.http(ops.remove.id, { ...key, id: made.id })).body, { removed: true });
    assert.deepEqual((await ws.http(ops.remove.id, firstKey)).body, { removed: false });
    for (const { type } of Object.values(platformScheduleEvents)) {
      const events = await ws.api.database.work.outbox.list({ workspace: "default", type, limit: 10 });
      assert.equal(events.length, 2);
      for (const expected of [firstKey, { ...key, id: made.id }]) {
        assert.deepEqual(events.find(event => event.subject === expected.id)?.data, expected);
      }
    }
    await ws.records();
  });

  test(`${engine}: a queued weekly report refuses a personal principal before reading or posting`, async t => {
    const ws = await fixture(t, engine);
    const key = await ws.add(await ws.service(["read"]));
    const queued = await ws.tasks.enqueue(platformScheduleRunTask, { ...key, occurrence: first }, {
      workspace: "default", actor: { kind: "person", id: "owner", name: "owner" }, scopes: ["read"], channel: "automation", requestId: "personal-report",
    });
    await ws.tick();
    const task = await ws.tasks.get(queued.id);
    assert.equal(task?.state, "failed");
    assert.equal(task.error?.code, "forbidden");
    assert.equal((await ws.api.database.work.audit.list({ workspace: "default", capability: "drive.file.list", limit: 5 })).length, 0);
    assert.equal(ws.posted.length, 0);
  });

  test(`${engine}: weekly reports use the selected local hour across repeated and missing times`, async t => {
    const ws = await fixture(t, engine);
    const input = ws.input(await ws.service(["write"]));
    const folded = { ...input.schedule, start: "2026-11-01T01:30" };
    const add = (schedule: object) => ws.http(ops.add.id, { ...input, schedule });
    assert.equal((await add({ ...folded, dst: { skipped: "skip", repeated: "reject" } })).status, 400);
    const earlier = await add(folded);
    const later = await add({ ...folded, dst: { skipped: "skip", repeated: "later" } });
    const spring = await add({ ...input.schedule, start: "2027-03-07T02:30", dst: { skipped: "reject", repeated: "earlier" } });
    for (const row of [earlier, later, spring]) assert.equal(row.status, 200);
    const waiting = async (id: string) => (await ws.records()).filter(row => row.state === "queued"
      && (row.input as { id?: string }).id === id).map(row => row.runAfter);
    assert.deepEqual(await waiting(earlier.body.id), [Date.parse("2026-11-01T05:30:00Z")]);
    assert.deepEqual(await waiting(later.body.id), [Date.parse("2026-11-01T06:30:00Z")]);
    assert.deepEqual(await waiting(spring.body.id), [Date.parse("2027-03-07T07:30:00Z")]);
    await ws.drive("2027-03-07T07:30:00Z");
    assert.deepEqual(await waiting(spring.body.id), [Date.parse("2027-03-21T06:30:00Z")]);
  });

  test(`${engine}: AGP-061 posts only the Drive count granted to the scheduled service account`, async t => {
    const ws = await fixture(t, engine);
    const id = await ws.service(["read"]);
    const folder = await ws.http("drive.folder.create", { name: "Shared with the reporter" });
    assert.equal(folder.status, 200);
    assert.equal((await ws.http("drive.folder.create", { name: "Owner only" })).status, 200);
    assert.equal((await ws.http("drive.access.grant", { id: folder.body.id, subject: { kind: "user", id }, role: "viewer" })).status, 200);
    await ws.add(id);
    await ws.drive(first);
    const records = await ws.records();
    const run = records.find(row => row.kind === platformScheduleRunTask);
    assert.equal(run?.actor.kind, "service");
    assert.equal(run.actor.id, id);
    assert.equal(run.state, "done", JSON.stringify(run.error));
    assert.equal(ws.posted.length, 1);
    assert.equal(ws.posted[0].channel, room);
    assert.equal(ws.posted[0].text, "Weekly report. The reporting account can see 1 Drive file.");
    const send = records.find(row => row.kind === platformSendTask);
    assert.equal(send?.actor.id, id);
    assert.equal(send.state, "done");
  });

  test(`${engine}: a refused service read is audited and posts only a localized notice, once per local week`, async t => {
    const ws = await fixture(t, engine);
    const id = await ws.service(["write"]);
    assert.equal((await ws.setting("localization.uiLocale", "zh-CN")).status, 200);
    const key = await ws.add(id);
    await ws.drive("2026-10-30T12:59:59Z");
    assert.equal(ws.posted.length, 0);
    await ws.drive(first);
    assert.deepEqual(ws.posted.map(post => [post.channel, post.text]), [[room, "此服务账号没有读取每周报告的权限。"]]);
    const rows = await ws.records();
    const report = rows.find(row => row.kind === platformScheduleRunTask);
    assert.equal(report?.error?.code, "forbidden");
    assert.equal(report.attempts, 1);
    assert.equal((await ws.http("admin.task.retry", { id: report.id })).status, 200);
    await ws.drive(first);
    const retried = await ws.tasks.get(report.id);
    assert.equal(retried?.state, "failed");
    assert.deepEqual(retried.error, report.error);
    assert.equal(ws.posted.length, 1);
    const audit = await ws.api.database.work.audit.list({ workspace: "default", capability: "drive.file.list", limit: 5 });
    assert.deepEqual(audit.map(entry => [entry.actor.kind, entry.actor.id, entry.delegation?.client, entry.taskId, entry.outcome]),
      [["service", id, id, report.id, "forbidden"]]);
    assert.equal(rows.find(row => row.kind === platformSendTask)?.actor.id, id);
    await ws.drive("2026-11-06T13:00:00Z");
    assert.equal(ws.posted.length, 1);
    await ws.drive(second);
    assert.equal(ws.posted.length, 2);
    assert.equal((await ws.http(ops.remove.id, key)).body.removed, true);
    await ws.drive(third);
    assert.equal(ws.posted.length, 2);
    assert.equal((await ws.records()).filter(row => row.kind === platformScheduleRunTask).length, 2);
  });

  test(`${engine}: queued reports stop after removal, disabling an installation or disabling its service account`, async t => {
    const ws = await fixture(t, engine);
    const id = await ws.service(["write"]);
    const removed = await ws.add(id);
    await ws.add(id);
    ws.clock.set(first);
    await ws.tick();
    assert.equal((await ws.records()).filter(row => row.kind === platformScheduleRunTask).length, 2);
    assert.equal((await ws.http(ops.remove.id, removed)).body.removed, true);
    await ws.drive(first);
    assert.equal(ws.posted.length, 1);
    ws.clock.set(second);
    await ws.tick();
    assert.equal((await ws.records()).filter(row => row.kind === platformScheduleRunTask).length, 3);
    assert.equal((await ws.http(installations.update.id, { id: ws.installationId, state: "off" })).body.state, "off");
    await ws.drive(second);
    await ws.drive(third);
    assert.equal(ws.posted.length, 1);
    assert.equal((await ws.records()).filter(row => row.kind === platformScheduleRunTask).length, 3);
    const signedIn = await ws.api.person("owner", "owner", "default", 14 * 86_400_000);
    assert.equal((await ws.http(installations.update.id, { id: ws.installationId, state: "on" }, signedIn)).body.state, "active");
    const fourth = "2026-11-20T14:00:00Z";
    ws.clock.set(fourth);
    await ws.tick();
    assert.equal((await ws.records()).filter(row => row.kind === platformScheduleRunTask).length, 4);
    assert.equal((await ws.http(serviceAccountCapabilities.update.id, { id, expectedVersion: 1, state: "disabled" }, signedIn)).status, 200);
    await ws.drive(fourth);
    assert.equal((await ws.http(ops.add.id, ws.input(id), signedIn)).status, 404);
    await ws.drive("2026-11-27T14:00:00Z");
    assert.equal(ws.posted.length, 1);
    assert.equal((await ws.records()).filter(row => row.kind === platformScheduleRunTask).length, 4);
  });
}
