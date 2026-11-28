import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { slackConnector } from "@open-workspace/connector-slack";
import { chatPlatformCapabilities as ops, chatPlatformEvents } from "@open-workspace/core/chat-platform-installations";
import { SYSTEM_ACTOR, type ExecutionContext } from "@open-workspace/core/context";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { queuePlatformRequest } from "@open-workspace/identity-server";
import { CHAT_PLATFORMS } from "@open-workspace/server-core/chat-platforms";
import type { ServerModule } from "@open-workspace/server-core/module";
import type { GuardedOutsideTransport } from "@open-workspace/server-core/outside-transport";
import { sendPublic } from "@open-workspace/server-core/subscriptions/webhooks";
import { TASKS, type Tasks } from "@open-workspace/server-core/tasks";
import { createLogger } from "./logs.ts";
import { installed } from "./modules.ts";
import { accountsServer } from "./testing.ts";

const token = "fixture-only-old-credential";
const replacement = "fixture-only-new-credential";
const signingSecret = "fixture-only-signing-value";
const bot = slackConnector();
const identified = { status: 200, body: JSON.stringify({ ok: true, bot_id: "fixture-bot", user_id: "fixture-user" }) };
const revoked = { status: 200, body: JSON.stringify({ ok: false, error: "token_revoked" }) };
const sent = { status: 200, body: JSON.stringify({ ok: true, ts: "123.45" }) };
const isSet = (row: { credentials: { id: string; set: boolean }[] }, id: string) => row.credentials.find(field => field.id === id)?.set;

function checkSecrets(value: unknown) {
  const output = JSON.stringify(value);
  assert.ok([token, replacement, signingSecret].every(secret => !output.includes(secret)), "A credential escaped the chat sender.");
}

async function fixture(t: TestContext, engine: "sqlite" | "postgres", transport: GuardedOutsideTransport) {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  const lines: string[] = [];
  let tasks!: Tasks;
  const probe: ServerModule = {
    manifest: { id: "sendfixture", platform: 1, testing: true, version: "0.1.0", requires: [TASKS, CHAT_PLATFORMS] },
    start(_context, services) {
      tasks = services.get(TASKS);
      const platforms = services.get(CHAT_PLATFORMS);
      for (const platform of ["stub", "manual"]) {
        const supports = { ...bot.supports, identify: platform === "stub" };
        platforms.register({ platform, supports, installation: () => undefined,
          connect: () => ({ ...bot, platform, supports, identify: () => supports.identify ? bot.identify() : { kind: "unsupported", feature: "identify" } }) });
      }
      return { capabilities: [{
        definition: {
          id: "sendfixture.reply.send", acts: [{ act: "reply", resource: "test.fixture" }], module: "sendfixture", version: 1, kind: "command", effect: "write", execution: "inline",
          channels: ["http", "mcp", "cli", "automation"], requires: { scopes: ["write"] }, openWorld: false, idempotent: false,
          description: "Send a fixed test reply through the registered sender and return its task or unsupported feature.",
          input: { type: "object", required: ["id"], properties: { id: { type: "string" }, directMessage: { type: "boolean" } }, additionalProperties: false },
          output: { type: "object", properties: { task: { type: "string" }, unsupported: { type: "string" } } },
        },
        async run(input, context) {
          const { id, directMessage } = input as { id: string; directMessage?: boolean };
          const request = bot.answer({ conversation: "fixture-channel", text: "hello", directMessage });
          const result = await queuePlatformRequest(tasks, context, id, request);
          return "id" in result ? { task: result.id } : { unsupported: result.feature };
        },
      }] };
    },
  };
  const ws = await accountsServer(t, {
    WORKSPACE_URL: "https://workspace.example.test", WORKSPACE_TESTING: "1", WORKSPACE_MODULES: "sendfixture,organization,notifications,localization",
    ...(pg ? { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() } : {}),
  }, [...installed, probe], { outsideTransport: transport, log: createLogger({ level: "debug", format: "json", write: line => lines.push(line) }) })
    .catch(async error => { await pg?.stop(); throw error; });
  if (pg) t.after(() => pg.stop());
  const owner = await ws.person("test-owner", "owner");
  const call = async (id: string, input: object, who = owner) => {
    const response = await ws.capability(id, input, who);
    checkSecrets(response);
    return response;
  };
  async function create(platform = "stub") {
    const made = await call(ops.create.id, { platform, installation: "fixture-team" });
    assert.equal(made.status, 200);
    return made.body.installation.id as string;
  }
  const drive = async () => { await tasks.tick(); await tasks.idle(); };
  const send = async (id: string) => {
    const result = await call("sendfixture.reply.send", { id });
    assert.equal(result.status, 200);
    return result.body.task as string;
  };
  t.after(() => { assert.ok(lines.length > 0); checkSecrets(lines); });
  return { ...ws, tasks, owner, create, call, send, drive };
}

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: token entry identifies the bot, protects output and permits a manual id only when unsupported`, async t => {
    const output: Buffer[] = [];
    const writers = [process.stdout, process.stderr].map(stream => t.mock.method(stream, "write", (chunk: string | Uint8Array) => {
      output.push(Buffer.from(chunk)); return true;
    }));
    t.after(() => { for (const w of writers) w.mock.restore(); checkSecrets(Buffer.concat(output).toString()); });
    let calls = 0;
    const ws = await fixture(t, engine, async request => {
      calls++;
      assert.ok(request.url.endsWith("/auth.test"));
      assert.ok(request.headers.authorization === `Bearer ${token}` || request.headers.authorization === `Bearer ${replacement}`);
      if (calls === 2) throw new Error(`fixture transport echoed ${request.headers.authorization}`);
      if (calls === 3) return { status: 200, body: JSON.stringify({ ok: true, bot_id: "bot", user_id: replacement }) };
      return identified;
    });
    const id = await ws.create();
    assert.equal((await ws.call(ops.create.id, { platform: "stub", installation: "another", botUserId: "by-hand" })).status, 400);
    assert.equal((await ws.call(ops.update.id, { id, botUserId: "by-hand" })).status, 400);
    const good = await ws.call(ops.update.id, { id, credentials: { signingSecret, botToken: token } });
    assert.equal(good.status, 200);
    assert.equal(good.body.botUserId, "fixture-user");
    assert.equal(good.body.state, "active");
    assert.equal((await ws.call(ops.update.id, { id, credentials: { botToken: replacement } })).status, 503);
    assert.equal((await ws.call(ops.update.id, { id, credentials: { botToken: replacement } })).status, 400);
    assert.deepEqual((await ws.call(ops.list.id, {})).body, [good.body]);
    const manual = await ws.create("manual");
    assert.equal((await ws.call(ops.update.id, { id: manual, credentials: { signingSecret, botToken: token } })).body.state, "pending");
    const configured = await ws.call(ops.update.id, { id: manual, botUserId: "entered", credentials: { signingSecret, botToken: token } });
    assert.equal(configured.body.botUserId, "entered");
    const unsupported = await ws.call("sendfixture.reply.send", { id: manual, directMessage: true });
    assert.deepEqual(unsupported.body, { unsupported: "directMessages" });
    await ws.drive();
    assert.equal(calls, 3);
    checkSecrets(await ws.database.work.audit.list({ workspace: "default", limit: 100 }));
    checkSecrets(await ws.database.work.outbox.list({ workspace: "default", limit: 100 }));
  });

  test(`${engine}: a rate-limited send honors Retry-After and retries with the rotated bot token`, async t => {
    let sends = 0;
    const ws = await fixture(t, engine, async request => {
      if (request.url.endsWith("/auth.test")) return identified;
      ++sends;
      assert.ok(request.headers.authorization === `Bearer ${sends === 1 ? token : replacement}`);
      if (sends === 1) return { status: 429, body: "", retryAfterMs: 100 };
      if (sends === 2) return { status: 200, body: JSON.stringify({ ok: false, error: "ratelimited" }) };
      return sent;
    });
    const id = await ws.create();
    assert.equal((await ws.call(ops.update.id, { id, credentials: { botToken: token, signingSecret } })).status, 200);
    const task = await ws.send(id);
    const first = Date.now();
    await ws.drive();
    const waiting = await ws.tasks.get(task);
    assert.equal(waiting?.state, "waiting");
    assert.ok(waiting.runAfter! >= first + 100);
    assert.equal((await ws.call(ops.update.id, { id, credentials: { botToken: replacement } })).status, 200);
    await wait(Math.max(0, waiting.runAfter! - Date.now() + 1));
    await ws.drive();
    const backedOff = await ws.tasks.get(task);
    assert.equal(backedOff?.state, "waiting");
    assert.ok(backedOff.runAfter! > Date.now());
    await wait(Math.max(0, backedOff.runAfter! - Date.now() + 1));
    await ws.drive();
    const done = await ws.tasks.get(task);
    assert.equal(done?.state, "done");
    assert.deepEqual(done.output, { message: "123.45" });
    assert.equal(done.attempts, 3);
    checkSecrets(await ws.database.work.tasks.get(task));
  });

  test(`${engine}: a late revocation for a replaced token leaves the rotation active`, async t => {
    let started!: () => void;
    const sending = new Promise<void>(resolve => { started = resolve; });
    let release!: () => void;
    const respond = new Promise<void>(resolve => { release = resolve; });
    const ws = await fixture(t, engine, async request => {
      if (request.url.endsWith("/auth.test")) return identified;
      started();
      await respond;
      return revoked;
    });
    const id = await ws.create();
    assert.equal((await ws.call(ops.update.id, { id, credentials: { botToken: token, signingSecret } })).status, 200);
    const task = await ws.send(id);
    await ws.tasks.tick();
    try {
      await sending;
      assert.equal((await ws.call(ops.update.id, { id, credentials: { botToken: replacement } })).status, 200);
    } finally {
      release();
      await ws.tasks.idle();
    }
    assert.deepEqual((await ws.tasks.get(task))?.output, { failed: "revoked" });
    assert.equal((await ws.call(ops.list.id, {})).body[0].state, "active");
    assert.deepEqual(await ws.database.work.audit.list({ workspace: "default", capability: "identity.platform.revoked", limit: 10 }), []);
  });

  test(`${engine}: a rate limit during setup keeps the installation pending until the worker identifies it`, async t => {
    let calls = 0;
    const ws = await fixture(t, engine, async () => ++calls === 1 ? { status: 429, body: "", retryAfterMs: 0 } : identified);
    const id = await ws.create();
    const pending = await ws.call(ops.update.id, { id, credentials: { botToken: token, signingSecret } });
    assert.equal(pending.body.state, "pending");
    assert.equal(pending.body.botUserId, undefined);
    await ws.drive();
    const [active] = (await ws.call(ops.list.id, {})).body;
    assert.equal(active.state, "active");
    assert.equal(active.botUserId, "fixture-user");
    assert.equal(calls, 2);
  });

  test(`${engine}: concurrent revoked sends disable once and notify only this organization's administrators`, async t => {
    let sends = 0;
    let release!: () => void;
    const both = new Promise<void>(resolve => { release = resolve; });
    const ws = await fixture(t, engine, async request => {
      if (request.url.endsWith("/auth.test")) return identified;
      if (++sends === 2) release();
      await both;
      return revoked;
    });
    const member = await ws.person("test-member", "member");
    const admin = await ws.person("test-admin", "admin");
    await ws.organization("other", "Other");
    const other = await ws.person("other-owner", "owner", "other");
    const id = await ws.create();
    assert.equal((await ws.call(ops.update.id, { id, credentials: { botToken: token, signingSecret } })).status, 200);
    const jobs = await Promise.all([ws.send(id), ws.send(id)]);
    await ws.drive();
    for (const job of jobs) assert.deepEqual((await ws.tasks.get(job))?.output, { failed: "revoked" });
    const [off] = (await ws.call(ops.list.id, {})).body;
    assert.equal(off.state, "off");
    assert.equal(isSet(off, "botToken"), false);
    assert.equal(isSet(off, "signingSecret"), true);
    assert.equal(off.reason, "revoked");
    assert.equal(typeof off.revokedAt, "number");
    assert.equal((await ws.call(ops.update.id, { id, state: "on" })).status, 400);
    const replaced = await ws.call(ops.update.id, { id, credentials: { botToken: replacement } });
    assert.equal(replaced.body.state, "off");
    assert.equal(replaced.body.revokedAt, off.revokedAt);
    const resumed = await ws.call(ops.update.id, { id, state: "on" });
    assert.equal(resumed.body.state, "active");
    assert.equal(resumed.body.reason, undefined);
    assert.equal(resumed.body.revokedAt, undefined);
    await ws.drive();
    for (const who of [ws.owner, admin, member, other]) {
      const list = await ws.call("notifications.notification.list", {}, who);
      assert.equal(list.status, 200);
      const shouldTell = who === ws.owner || who === admin;
      assert.equal(list.body.notifications.length, shouldTell ? 1 : 0);
      if (shouldTell) assert.match(list.body.notifications[0].title, /fixture-team.*revoked/);
    }
    const audit = await ws.database.work.audit.list({ workspace: "default", capability: "identity.platform.revoked", limit: 100 });
    assert.equal(audit.length, 1);
    assert.equal(audit[0].operation?.resource?.id, id);
    const events = await ws.database.work.outbox.list({ workspace: "default", type: chatPlatformEvents.changed.type, limit: 100 });
    assert.equal(events.filter(event => event.actorkind === "system").length, 1);
    checkSecrets([events, audit]);
    const secondRefusal = await ws.send(id);
    await ws.drive();
    assert.deepEqual((await ws.tasks.get(secondRefusal))?.output, { failed: "revoked" });
    await ws.drive();
    const notices = await ws.call("notifications.notification.list", {}, ws.owner);
    assert.equal(notices.body.notifications.length, 2, "revoking a replacement token sends a new notice");
    assert.equal((await ws.database.work.audit.list({ workspace: "default", capability: "identity.platform.revoked", limit: 100 })).length, 2);
  });

  test(`${engine}: a queued request to another origin than the connector's is refused before the bearer is added`, async t => {
    const seen: string[] = [];
    const ws = await fixture(t, engine, async request => {
      seen.push(request.url);
      return request.url.endsWith("/auth.test") ? identified : sent;
    });
    const id = await ws.create();
    assert.equal((await ws.call(ops.update.id, { id, credentials: { botToken: token, signingSecret } })).status, 200);
    const request = bot.answer({ conversation: "fixture-channel", text: "hello" });
    assert.equal(request.kind, "request");
    const as: ExecutionContext = { workspace: "default", actor: SYSTEM_ACTOR, scopes: [], channel: "automation", requestId: "origin-fixture" };
    // What a queued request names is stored, so a row changed while it waited is checked again by the worker.
    const elsewhere = ["https://outside.example.test/api/chat.postMessage", "http://slack.com/api/chat.postMessage",
      "https://slack.com.example.test/api/chat.postMessage", "https://slack.com:8443/api/chat.postMessage", "not a url"];
    const queued = [];
    for (const url of elsewhere) {
      const result = await queuePlatformRequest(ws.tasks, as, id, { ...request, url });
      assert.ok("id" in result);
      queued.push(result.id);
    }
    // A tick leases what one round of the queue takes, so the worker runs until every request has ended.
    for (let round = 0; round < elsewhere.length; round++) await ws.drive();
    for (const task of queued) {
      const ended = await ws.tasks.get(task);
      assert.deepEqual([ended?.state, ended?.error?.code], ["failed", "invalid_input"]);
      checkSecrets(ended);
    }
    assert.deepEqual(seen.map(url => new URL(url).pathname), ["/api/auth.test"]);
    // The connector's own origin is still served.
    const task = await ws.send(id);
    await ws.drive();
    assert.equal((await ws.tasks.get(task))?.state, "done");
    assert.deepEqual(seen, ["https://slack.com/api/auth.test", "https://slack.com/api/chat.postMessage"]);
  });

  test(`${engine}: bot identification refuses non-HTTPS and private literal destinations before connecting`, async t => {
    const urls = ["http://outside.example.test", "https://127.0.0.1"];
    const ws = await fixture(t, engine, request => sendPublic({ ...request, url: urls.shift()! }));
    const id = await ws.create();
    for (let i = 0; i < 2; i++) assert.equal((await ws.call(ops.update.id, { id, credentials: { botToken: token } })).status, 503);
    assert.equal(urls.length, 0);
    assert.equal(isSet((await ws.call(ops.list.id, {})).body[0], "botToken"), false);
  });
}
