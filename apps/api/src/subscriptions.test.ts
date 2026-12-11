import assert from "node:assert/strict";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import { flowDslVersion, type FlowFunction } from "@open-workspace/automation-server/flows";
import type { ExecutionContext } from "@open-workspace/core/context";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { CAPABILITIES, type CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import { EVENTS, type Events } from "@open-workspace/server-core/events";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { TASKS, type Tasks } from "@open-workspace/server-core/tasks";
import { installed } from "./server.ts";
import type { EventEnvelope } from "@open-workspace/core/event";
import type { DeliveryView, EventPage, SubscriptionView, SubscriptionWithSecret } from "@open-workspace/core/subscription";
import type { WorkspaceRequest } from "@open-workspace/core/request";
import type { TaskView } from "@open-workspace/core/task";
import { verify } from "@open-workspace/server-core/subscriptions/webhooks";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * Outside subscriptions through the server as it is put together (X1): an app signed in for a person subscribes over
 * MCP or HTTP, the worker delivers signed CloudEvents to a receiver on this machine (allowed by WORKSPACE_TESTING),
 * and what the person may read, and the app's grant, decide what is delivered (AGT-03, AGT-04, AGT-06's callback).
 */

interface Received { path: string; headers: IncomingHttpHeaders; body: string; event: EventEnvelope }

/** A receiver on this machine: keeps what it is sent, answers what the test says, and can hold a request until released. */
async function receiver(context: TestContext) {
  const received: Received[] = [];
  let answer: (path: string) => { status: number; headers?: Record<string, string> } = () => ({ status: 204 });
  const held: (() => void)[] = [];
  let holding = (_path: string) => false;
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => { body += chunk; });
    request.on("end", () => {
      const reply = () => {
        received.push({ path: request.url ?? "", headers: request.headers, body, event: JSON.parse(body) });
        const { status, headers } = answer(request.url ?? "");
        response.writeHead(status, headers).end();
      };
      if (holding(request.url ?? "")) held.push(reply);
      else reply();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  context.after(() => { for (const reply of held) reply(); server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    received, url: (path: string) => `${base}${path}`,
    answer: (next: typeof answer) => { answer = next; },
    hold: (which: (path: string) => boolean) => { holding = which; },
    release: () => { holding = () => false; for (const reply of held.splice(0)) reply(); },
  };
}

async function until<T>(what: () => T | Promise<T>, done: (value: T) => boolean, timeout = 10_000): Promise<T> {
  const end = Date.now() + timeout;
  for (;;) {
    const value = await what();
    if (done(value)) return value;
    if (Date.now() > end) throw new Error(`Waited ${timeout} ms in vain; last: ${JSON.stringify(value)}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
const settled = (ms = 600) => new Promise((resolve) => setTimeout(resolve, ms));
const signedBy = (secret: string, entry: Received) => verify(secret, entry.headers, entry.body);

async function workspace(context: TestContext, variables: Record<string, string> = {}) {
  const server = await accountsServer(context, { WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50", WORKSPACE_TESTING: "1", ...variables });
  const tool = async <T>(name: string, input: object, headers: Headers): Promise<{ isError?: boolean; value: T }> => {
    const result = (await server.mcp("tools/call", { name, arguments: input }, headers)).body.result as { isError?: boolean; content: { text: string }[] };
    return { ...(result.isError ? { isError: true } : {}), value: (result.isError ? result.content[0].text : JSON.parse(result.content[0].text)) as T };
  };
  const ok = async <T>(id: string, input: object, headers: Headers): Promise<T> => {
    const answer = await server.capability(id, input, headers);
    assert.equal(answer.status, 200, `${id}: ${JSON.stringify(answer.body)}`);
    return answer.body as T;
  };
  /**
   * Sending events to an outside address is asked about first when an app does it for its person (AGP-031): the
   * person confirms signed in, and the same call then runs. These answer the call as made again after that.
   */
  const confirming = async (refusal: { detail?: { request?: { id: string; state: string } } } | undefined, who: Headers) => {
    assert.equal(refusal?.detail?.request?.state, "waiting", `it was not asked about first: ${JSON.stringify(refusal)}`);
    await ok("workspace.request.get", { id: refusal!.detail!.request!.id }, who);
    await ok("workspace.request.decide", { id: refusal!.detail!.request!.id, decision: "approve" }, who);
  };
  const confirmedOk = async <T>(id: string, input: object, headers: Headers, who: Headers): Promise<T> => {
    const asked = await server.capability(id, input, headers);
    assert.equal(asked.status, 403, `${id}: ${JSON.stringify(asked.body)}`);
    await confirming(asked.body, who);
    return ok<T>(id, input, headers);
  };
  const confirmedTool = async <T>(name: string, input: object, headers: Headers, who: Headers) => {
    await confirming((await server.mcp("tools/call", { name, arguments: input }, headers)).body.result?.structuredContent, who);
    return tool<T>(name, input, headers);
  };
  return { ...server, tool, ok, confirmedOk, confirmedTool };
}

test("an app subscribes to new files in a folder: signed deliveries, nothing once its person loses the folder, nothing pending once its grant goes (AGT-03)", async (context) => {
  const { person, app, tool, ok, capability, confirmedTool } = await workspace(context);
  const hook = await receiver(context);
  const ada = await person("ada", "member");
  const bob = await person("bob", "member");
  const bobs = await app("Bob's sync", bob);

  // People subscribe through an app; Bob on the page cannot.
  const plans = await ok<{ id: string }>("drive.folder.create", { name: "Plans" }, ada);
  assert.equal((await capability("workspace.subscription.create", { address: hook.url("/bob"), types: ["files.file.created"] }, bob)).status, 403);
  // Before Ada shares the folder, it is not one Bob's app may narrow a subscription to.
  const early = await tool<string>("workspace_subscription_create", { address: hook.url("/bob"), types: ["files.file.created"], resource: { type: "drive.file", id: plans.id } }, bobs.headers);
  assert.equal(early.isError, true);
  await ok("drive.access.grant", { id: plans.id, subject: { kind: "user", id: "bob" }, role: "viewer" }, ada);

  // Over MCP, Bob's app subscribes to the files made in Ada's folder, and is shown its secret once.
  const { value: subscription } = await confirmedTool<SubscriptionWithSecret>("workspace_subscription_create", {
    address: hook.url("/bob"), types: ["files.file.created"], resource: { type: "drive.file", id: plans.id }, description: "Plans as they come",
  }, bobs.headers, bob);
  assert.match(subscription.secret, /^whsec_/);
  assert.deepEqual(subscription.owner, { kind: "app", user: { id: "bob", name: "bob" }, app: { client: bobs.client, name: "Bob's sync" } });
  assert.equal("secret" in await ok<SubscriptionView>("workspace.subscription.get", { id: subscription.id }, bobs.headers), false);

  const budget = await ok<{ id: string }>("drive.folder.create", { name: "Budget", folder: plans.id }, ada);
  await ok("drive.folder.create", { name: "Elsewhere" }, ada);
  const [first] = await until(() => hook.received, (all) => all.length >= 1);
  await settled();
  assert.equal(hook.received.length, 1, "only what is made in the folder");
  assert.equal(first.headers["content-type"], "application/cloudevents+json; charset=utf-8");
  assert.deepEqual([first.event.specversion, first.event.type, first.event.subject, first.headers["webhook-id"]], ["1.0", "files.file.created", budget.id, first.event.id]);
  assert.equal(signedBy(subscription.secret, first), true);
  assert.equal(verify(subscription.secret, first.headers, first.body.replace("Budget", "Butget")), false, "a changed body fails the receiver's check");
  const log = await ok<DeliveryView[]>("workspace.delivery.list", { subscription: subscription.id }, bobs.headers);
  assert.deepEqual(log.map((entry) => [entry.event, entry.outcome, entry.status]), [[first.event.id, "delivered", 204]]);

  // Ada takes the folder back: Bob's app hears nothing more about it.
  await ok("drive.access.revoke", { id: plans.id, subject: { kind: "user", id: "bob" } }, ada);
  await ok("drive.folder.create", { name: "Secret", folder: plans.id }, ada);
  await settled(1000);
  assert.equal(hook.received.length, 1);

  // Shared again, and the receiver slow to answer: Bob takes his app's access back, and what was pending stops.
  await ok("drive.access.grant", { id: plans.id, subject: { kind: "user", id: "bob" }, role: "viewer" }, ada);
  hook.answer(() => ({ status: 503, headers: { "retry-after": "1" } }));
  await ok("drive.folder.create", { name: "Pending", folder: plans.id }, ada);
  await until(() => hook.received.length, (count) => count >= 2);
  const grant = (await ok<{ grant: string; name: string }[]>("identity.app.list", {}, bob)).find((entry) => entry.name === "Bob's sync")!.grant;
  await ok("identity.app.revoke", { grant }, bob);
  hook.answer(() => ({ status: 204 }));
  await settled(2500);
  assert.ok(hook.received.slice(1).every((entry) => entry.event.subject !== budget.id && entry.headers["webhook-id"] === hook.received[1].headers["webhook-id"]));
  const count = hook.received.length;
  await settled(1500);
  assert.equal(hook.received.length, count, "nothing more once the grant is gone");
  const hedy = await person("hedy", "admin");
  const stopped = await ok<SubscriptionView>("workspace.subscription.get", { id: subscription.id }, hedy);
  assert.deepEqual([stopped.state, stopped.paused?.reason], ["paused", "lapsed"]);
});

test("an address away for a while is tried again with the same id, and the cursor gives what it missed once each (AGT-04)", async (context) => {
  const { person, app, ok, confirmedOk } = await workspace(context);
  const hook = await receiver(context);
  const ada = await person("ada", "member");
  const sync = await app("Ada's sync", ada);
  const subscription = await confirmedOk<SubscriptionWithSecret>("workspace.subscription.create", { address: hook.url("/ada"), types: ["files.*"] }, sync.headers, ada);
  await ok("drive.folder.create", { name: "Before" }, ada);
  const [before] = await until(() => hook.received, (all) => all.length >= 1);

  // Away: every attempt is refused, with Retry-After.
  hook.answer(() => ({ status: 503, headers: { "retry-after": "1" } }));
  const missed = [await ok<{ id: string }>("drive.folder.create", { name: "Missed 1" }, ada), await ok<{ id: string }>("drive.folder.create", { name: "Missed 2" }, ada)];
  await until(() => hook.received.filter((entry) => entry.event.subject === missed[1].id).length, (attempts) => attempts >= 2);
  // Back: the deliveries go through, each with the id it had from the first attempt.
  hook.answer(() => ({ status: 204 }));
  const delivered = async () => (await ok<DeliveryView[]>("workspace.delivery.list", { subscription: subscription.id, limit: 50 }, sync.headers)).filter((entry) => entry.outcome === "delivered");
  await until(delivered, (entries) => entries.length >= 3);
  for (const file of missed) {
    const attempts = hook.received.filter((entry) => entry.event.subject === file.id);
    assert.ok(attempts.length >= 2);
    assert.equal(new Set(attempts.map((entry) => entry.headers["webhook-id"])).size, 1, "every attempt keeps the event's id");
    assert.ok(attempts.every((entry) => signedBy(subscription.secret, entry)));
  }
  const log = await ok<DeliveryView[]>("workspace.delivery.list", { subscription: subscription.id, limit: 50 }, sync.headers);
  assert.ok(log.some((entry) => entry.outcome === "retrying" && entry.status === 503 && entry.retryAt! - entry.at === 1000), "the log keeps what the address asked for");

  const newest = await ok<EventPage>("workspace.event.list", { subscription: subscription.id, newestFirst: true, limit: 2 }, sync.headers);
  assert.deepEqual(newest.events.map(event => event.subject), missed.map(file => file.id).reverse());

  // The cursor: from the last event the receiver had before it went away, each missed event once, oldest first.
  const page = await ok<EventPage>("workspace.event.list", { subscription: subscription.id, after: before.event.id }, sync.headers);
  assert.deepEqual(page.events.map((event) => event.subject), missed.map((file) => file.id));
  assert.equal(page.cursor, page.events[1].id);
  assert.equal(page.more, false);
  assert.deepEqual((await ok<EventPage>("workspace.event.list", { subscription: subscription.id, after: page.cursor }, sync.headers)).events, []);
});

test("a task asked for with a callback, over HTTP and over MCP, has its end delivered there once, signed; one cancelled says so (AGT-06)", async (context) => {
  const { person, app, ok, capability, confirmedOk, confirmedTool } = await workspace(context);
  const hook = await receiver(context);
  const ada = await person("ada", "member");
  const sync = await app("Ada's sync", ada);
  const subscription = await confirmedOk<SubscriptionWithSecret>("workspace.subscription.create", { address: hook.url("/slow"), types: ["files.file.saved"] }, sync.headers, ada);

  // Over HTTP: a test delivery, which runs as a task, with a callback address.
  const asked = await confirmedOk<TaskView>("workspace.subscription.test", { id: subscription.id, callback: hook.url("/done-http") }, sync.headers, ada);
  assert.equal(asked.state, "queued");
  assert.match(asked.callback!.secret!, /^whsec_/);
  const done = await until(() => hook.received.filter((entry) => entry.path === "/done-http"), (all) => all.length >= 1);
  assert.deepEqual([done[0].event.type, done[0].event.subject], ["workspace.task.completed", asked.id]);
  assert.deepEqual(done[0].event.data, { id: asked.id, kind: "workspace.capability.run", state: "done", capability: "workspace.subscription.test" });
  assert.equal(signedBy(asked.callback!.secret!, done[0]), true);
  assert.equal(signedBy(subscription.secret, done[0]), false, "the callback has a secret of its own");
  const test = hook.received.find((entry) => entry.path === "/slow")!;
  assert.equal(test.event.type, "workspace.subscription.tested");
  assert.equal(signedBy(subscription.secret, test), true);
  const output = (await ok<TaskView>("workspace.task.get", { id: asked.id }, sync.headers)).output as { delivered: boolean; status: number; event: string };
  assert.deepEqual([output.delivered, output.status, output.event], [true, 204, test.event.id]);

  // Over MCP, the same; a callback that is not https is refused, once its person has said yes to the call: the address
  // is checked where the task is made, after the call was confirmed, and nothing is queued for it.
  const unsafe = { id: subscription.id, callback: "http://hooks.example.com/done" };
  const queuedBefore = (await ok<TaskView[]>("workspace.task.list", {}, sync.headers)).length;
  const refused = await confirmedOk<unknown>("workspace.subscription.test", unsafe, sync.headers, ada).then(() => assert.fail("it was not refused"),
    (error: Error) => error.message);
  assert.match(refused, /invalid_input/);
  assert.equal((await ok<TaskView[]>("workspace.task.list", {}, sync.headers)).length, queuedBefore);
  hook.hold((path) => path === "/slow");
  const viaMcp = await confirmedTool<TaskView>("workspace_subscription_test", { id: subscription.id, callback: hook.url("/done-mcp") }, sync.headers, ada);
  assert.match(viaMcp.value.callback!.secret!, /^whsec_/);
  // Two tests wait on the held receiver, as many as an organization runs at once; a third waits its turn, and is
  // cancelled: its callback says so.
  const second = await confirmedOk<TaskView>("workspace.subscription.test", { id: subscription.id }, sync.headers, ada);
  const state = async (id: string) => (await ok<TaskView>("workspace.task.get", { id }, sync.headers)).state;
  await until(async () => [await state(viaMcp.value.id), await state(second.id)], (states) => states.every((each) => each === "running"));
  const third = await confirmedOk<TaskView>("workspace.subscription.test", { id: subscription.id, callback: hook.url("/done-cancelled") }, sync.headers, ada);
  assert.equal(third.state, "queued");
  assert.equal((await ok<TaskView>("workspace.task.cancel", { id: third.id }, sync.headers)).state, "cancelled");
  const cancelled = await until(() => hook.received.filter((entry) => entry.path === "/done-cancelled"), (all) => all.length >= 1);
  assert.deepEqual([cancelled[0].event.type, cancelled[0].event.subject], ["workspace.task.cancelled", third.id]);
  assert.equal(signedBy(third.callback!.secret!, cancelled[0]), true);
  hook.release();
  const viaMcpDone = await until(() => hook.received.filter((entry) => entry.path === "/done-mcp"), (all) => all.length >= 1);
  assert.equal(signedBy(viaMcp.value.callback!.secret!, viaMcpDone[0]), true);
  await settled();
  assert.equal(hook.received.filter((entry) => entry.path.startsWith("/done")).length, 3, "each callback once");

  // The callbacks are Ada's app's, listed as such, and have ended.
  const callbacks = await ok<SubscriptionView[]>("workspace.subscription.list", { kind: "callback" }, sync.headers);
  assert.equal(callbacks.length, 3);
  assert.ok(callbacks.every((entry) => entry.state === "ended"));
});

const realMailInstalled = installed.some(module => module.manifest.id === "mail" && module.manifest.state !== "planned");

for (const engine of ["sqlite", "postgres"] as const) test(`${engine}: turning real Mail off removes discovery, denies existing calls and suppresses pending deliveries (AGT-08)`, { skip: !realMailInstalled && "Mail is not installed in this deployment." }, async context => {
  // The test drives real services deterministically: dispatch each outbox event and drain its real tasks.
  let events!: Events, tasks!: Tasks, registry!: CapabilityRegistry;
  const driver: ServerModule = {
    manifest: { id: "mailofffixture", platform: PLATFORM_API, version: "0.1.0", requires: [EVENTS, TASKS, CAPABILITIES] },
    start(_context, services) {
      events = services.get(EVENTS); tasks = services.get(TASKS); registry = services.get(CAPABILITIES);
      return {};
    },
  };
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  const { call, capability, person, app, mcp } = await accountsServer(context, {
    WORKSPACE_TESTING: "1", WORKSPACE_DATABASE: engine, ...(pg ? { WORKSPACE_DATABASE_URL: await pg.database() } : {}),
  }, [...installed, driver]);
  if (pg) context.after(() => pg.stop());
  const admin = await person("mail-owner", "owner");
  const client = await app("Mail assistant", admin);
  const step: ExecutionContext = {
    channel: "automation", actor: { id: "mail-owner", name: "Mail Owner", kind: "person" },
    role: "owner", scopes: ["read", "write"], workspace: "default", requestId: "test-mail-step",
  };
  const tool = "mail_mailbox_list", command = "mail.mailbox.list";
  async function mailTools() {
    const names: string[] = [];
    let cursor: string | undefined;
    do {
      const { result } = (await mcp("tools/list", cursor ? { cursor } : {}, client.headers)).body;
      const page = result.tools as { name: string }[];
      names.push(...page.map(({ name }) => name).filter(name => name.startsWith("mail_")));
      cursor = result.nextCursor;
    } while (cursor);
    return names;
  }
  async function drain() {
    for (let i = 0; i < 6; i++) { await events.dispatch(); await tasks.tick(); await tasks.idle(); }
  }
  const hook = await receiver(context);
  const subscription = await capability("workspace.subscription.create", { address: hook.url("/mail"), types: ["mail.connection.tested"] }, admin);
  assert.equal(subscription.status, 200, JSON.stringify(subscription.body));
  const announce = () => events.publish(step, "mail.connection.tested", { mode: "test", ok: true });
  const before = await announce();
  await drain();
  assert.deepEqual(hook.received.map(row => row.event.id), [before.id]);
  assert.ok((await mailTools()).includes(tool));
  assert.deepEqual(await registry.execute(command, {}, step), { mailboxes: [] });
  const functions = await capability("automation.function.list", {}, admin);
  const mailbox = (functions.body as FlowFunction[]).find(fn => fn.id === command);
  assert.ok(mailbox);
  const made = await capability("automation.flow.create", { definition: {
    document: { dsl: flowDslVersion, namespace: "default", name: "mailboxes", version: "1.0.0" },
    do: [{ readMailboxes: { call: mailbox.name, with: {} } }],
  } }, admin);
  assert.equal(made.status, 200, JSON.stringify(made.body));
  assert.equal((await capability("automation.flow.turnon", { id: made.body.id, revision: made.body.draftRevision }, admin)).status, 200);
  const queued = await capability("automation.flow.run", { id: made.body.id, mode: "live" }, admin);
  assert.equal(queued.status, 200, JSON.stringify(queued.body));
  const pending = await announce();
  assert.equal((await capability("workspace.module.turn", { module: "mail", on: false }, admin)).status, 200);
  assert.deepEqual(await mailTools(), []);
  const stale = (await mcp("tools/call", { name: tool, arguments: {} }, client.headers)).body.result;
  assert.equal(stale.isError, true);
  assert.match(stale.content[0].text, /turned mail off/i);
  // Mail's other calls are refused the same way (E1 serves the administrators' overview; reading messages comes with E2).
  const refused = await capability("mail.admin.overview.get", {}, admin);
  assert.deepEqual([refused.status, refused.body.code], [403, "not_enabled"]);
  assert.match(refused.body.message, /turned mail off/i);
  await assert.rejects(registry.execute(command, {}, step), { code: "not_enabled", message: /turned mail off/i });
  await drain();
  const run = await capability("automation.run.get", { id: queued.body.run }, admin);
  assert.equal(run.status, 200);
  assert.equal(run.body.state, "failed", JSON.stringify(run.body));
  assert.equal(run.body.steps[0].error.code, "not_enabled");
  assert.match(run.body.steps[0].error.message, /turned mail off/i);
  assert.ok(await events.get(pending.id), "the pending event remains in the durable outbox");
  assert.deepEqual(hook.received.map(row => row.event.id), [before.id]);
  const read = await capability("workspace.event.list", { subscription: subscription.body.id }, admin);
  assert.equal(read.status, 200);
  assert.deepEqual(read.body.events, []);
  assert.equal((await capability("workspace.module.turn", { module: "mail", on: true }, admin)).status, 200);
  assert.ok((await mailTools()).includes(tool));
  const resumed = await announce();
  await drain();
  assert.deepEqual(hook.received.map(row => row.event.id), [before.id, resumed.id]);
});

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: a test or an update confirmed for an address goes nowhere else, over HTTP and MCP (AGP-031, issue #479)`, { skip: engine === "postgres" && !process.env.WORKSPACE_TEST_DATABASE_URL }, async (context) => {
    const pg = engine === "postgres" ? await startTestPostgres() : undefined;
    if (pg) context.after(() => pg.stop());
    const { person, app, ok, capability, mcp, confirmedOk } = await workspace(context, pg ? { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() } : {});
    const hook = await receiver(context);
    const ada = await person("ada", "member");
    const sync = await app("Ada's sync", ada);
    const call = async (channel: "http" | "mcp", id: string, input: object) => {
      if (channel === "http") return (await capability(id, input, sync.headers)).body;
      const result = (await mcp("tools/call", { name: id.replaceAll(".", "_"), arguments: input }, sync.headers)).body.result;
      return result.isError ? result.structuredContent : JSON.parse(result.content[0].text);
    };
    const asked = async (channel: "http" | "mcp", id: string, input: object) => {
      const request = (await call(channel, id, input) as { detail?: { request?: { id: string; state: string } } }).detail?.request;
      assert.equal(request?.state, "waiting", `${id} was not asked about`);
      return ok<WorkspaceRequest>("workspace.request.get", { id: request!.id }, ada);
    };
    const tested = () => hook.received.filter((entry) => entry.event.type === "workspace.subscription.tested").map((entry) => entry.path);

    for (const channel of ["http", "mcp"] as const) {
      const subscription = await confirmedOk<SubscriptionWithSecret>("workspace.subscription.create", { address: hook.url(`/${channel}-first`), types: ["files.file.saved"] }, sync.headers, ada);
      // Ada is shown where the test goes, which the input only points at, and says yes to that.
      const first = await asked(channel, "workspace.subscription.test", { id: subscription.id });
      assert.deepEqual(first.shown?.recipients, [hook.url(`/${channel}-first`)]);
      await ok("workspace.request.decide", { id: first.id, decision: "approve" }, ada);
      // An update is shown the address it sets, as the subscription will keep it.
      const moving = await asked(channel, "workspace.subscription.update", { id: subscription.id, address: hook.url(`/${channel}-second`) });
      assert.deepEqual(moving.shown?.recipients, [hook.url(`/${channel}-second`)]);
      await ok("workspace.request.decide", { id: moving.id, decision: "approve" }, ada);
      // Before the update runs, the address is changed again elsewhere: the approved update asks again.
      const elsewhere = await confirmedOk<SubscriptionView>("workspace.subscription.update", { id: subscription.id, description: "Changed first" }, sync.headers, ada);
      assert.equal(elsewhere.address, hook.url(`/${channel}-first`), "a description changes nothing of where it sends");
      assert.equal((await confirmedOk<SubscriptionView>("workspace.subscription.update", { id: subscription.id, address: hook.url(`/${channel}-third`) }, sync.headers, ada)).address, hook.url(`/${channel}-third`));
      const again = await asked(channel, "workspace.subscription.update", { id: subscription.id, address: hook.url(`/${channel}-second`) });
      assert.notEqual(again.id, moving.id);
      // The test approved for the first address does not go to the third.
      const retest = await asked(channel, "workspace.subscription.test", { id: subscription.id });
      assert.notEqual(retest.id, first.id);
      assert.deepEqual(retest.shown?.recipients, [hook.url(`/${channel}-third`)]);
      await settled(300);
      assert.deepEqual(tested(), [], "no test was sent anywhere");
      // Approved as it is now, the test goes there.
      await ok("workspace.request.decide", { id: retest.id, decision: "approve" }, ada);
      const queued = await call(channel, "workspace.subscription.test", { id: subscription.id }) as TaskView;
      assert.equal(typeof queued.id, "string", JSON.stringify(queued));
      await until(tested, (paths) => paths.length === 1);
      assert.deepEqual(tested(), [`/${channel}-third`]);
      hook.received.length = 0;
    }
  });
}
