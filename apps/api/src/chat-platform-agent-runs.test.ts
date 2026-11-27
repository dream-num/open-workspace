import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { botUserId, mention, signed, testSecret } from "@open-workspace/connector-slack/testing";
import { routes } from "@open-workspace/core/api";
import { toolName } from "@open-workspace/core/capability";
import type { DelegatedPlatformMention } from "@open-workspace/core/chat-platform-grants";
import { chatPlatformCapabilities, chatPlatformEvents } from "@open-workspace/core/chat-platform-installations";
import { platformAgentRunTask, platformTaskCapabilities as taskOps, type PlatformTaskView } from "@open-workspace/core/chat-platform-runs";
import type { ExecutionContext } from "@open-workspace/core/context";
import { finished, type TaskView } from "@open-workspace/core/task";
import { privateTaskCapabilities } from "@open-workspace/identity-server/chat-platform-task-page";
import { CHAT_PLATFORM_REPOSITORY } from "@open-workspace/identity-server/chat-platform-repository";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { AGENT_RUNS, type AgentRunRequest, type AgentRuns } from "@open-workspace/server-core/agent-runs";
import { EVENTS, type Events } from "@open-workspace/server-core/events";
import type { ServerModule } from "@open-workspace/server-core/module";
import { TASKS, type Tasks } from "@open-workspace/server-core/tasks";
import { createLogger } from "./logs.ts";
import { installed } from "./modules.ts";
import { withoutProviders } from "./task-stand-in.testing.ts";
import { accountsServer, type Headers } from "./testing.ts";

const botToken = "fixture-only-agent-bot-token";
const modelKey = "fixture-only-provider-secret";
const privateQuestion = "fixture private approval question";
const origin = "https://workspace.example.test";
const thread = "1800000000.120000";
const workspace = "default";

function safe(value: unknown) {
  const output = JSON.stringify(value);
  assert.ok([botToken, testSecret, modelKey, privateQuestion].every(secret => !output.includes(secret)), "Private data appeared in output.");
}

async function fixture(t: TestContext, engine: "sqlite" | "postgres", start: AgentRuns["start"], limitFirstPost = false,
  answer?: Parameters<typeof privateTaskCapabilities>[3]) {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  const logs: string[] = [];
  const calls: { request: AgentRunRequest; context: ExecutionContext }[] = [];
  const messages: { method: string; channel: string; text: string; thread_ts?: string; ts?: string; user?: string }[] = [];
  const invitations = new Map<string, string>();
  let events!: Events, tasks!: Tasks;
  const fixtureModule: ServerModule = {
    manifest: { id: "agentfixture", platform: 1, version: "0.1.0", testing: true, requires: [TASKS, EVENTS], provides: [AGENT_RUNS] },
    start(_context, services) {
      events = services.get(EVENTS);
      tasks = services.get(TASKS);
      services.provide(AGENT_RUNS, { start: async (request, as, report, signal) => {
        calls.push({ request, context: as });
        return start(request, as, report, signal);
      } });
      return {};
    },
  };
  const pages: ServerModule = {
    manifest: { id: "identityplatformtasks", platform: 1, version: "0.1.0", testing: true, requires: [TASKS, CHAT_PLATFORM_REPOSITORY] },
    start(_context, services) {
      return { capabilities: privateTaskCapabilities({ get: id => ws.database.work.tasks.get(id) },
        services.get(CHAT_PLATFORM_REPOSITORY), services.get(TASKS), answer) };
    },
  };
  let throttled = false;
  const ws: Awaited<ReturnType<typeof accountsServer>> = await accountsServer(t, { WORKSPACE_TESTING: "1", WORKSPACE_URL: origin, WORKSPACE_COPILOT_AGENT_EXTERNAL_ACTIONS: "allowed",
    WORKSPACE_MODULES: "identityplatformtasks,agentfixture,slack,authorization,organization,localization,files,drive,models,copilot",
    ...(pg && { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() }) }, [...withoutProviders(AGENT_RUNS)(installed), fixtureModule, pages], {
    log: createLogger({ level: "debug", format: "json", write: line => logs.push(line) }),
    async outsideTransport(request) {
      assert.ok(request.headers.authorization === `Bearer ${botToken}`);
      const method = new URL(request.url).pathname;
      if (method === "/api/auth.test") return { status: 200, body: JSON.stringify({ ok: true, user_id: botUserId, bot_id: "fixture-bot" }) };
      safe(request.body);
      const body = JSON.parse(request.body);
      const address = method === "/api/chat.postEphemeral" && /#\/platform-link\/([\w-]{43})$/.exec(body.text);
      if (address) {
        invitations.set(body.user, address[1]);
        return { status: 200, body: JSON.stringify({ ok: true, message_ts: "100.1" }) };
      }
      if (limitFirstPost && !throttled) {
        throttled = true;
        return { status: 429, body: "", retryAfterMs: 10 };
      }
      messages.push({ method, ...body });
      return { status: 200, body: JSON.stringify({ ok: true, ts: `123.${messages.length}` }) };
    },
  }).catch(async error => { await pg?.stop(); throw error; });
  if (pg) t.after(() => pg.stop());
  const admin = await ws.person("fixture-admin", "owner");
  const created = await ws.capability(chatPlatformCapabilities.create.id, { platform: "slack", installation: mention.team_id }, admin);
  assert.equal(created.status, 200);
  const installation = created.body.installation;
  const configured = await ws.capability(chatPlatformCapabilities.update.id, { id: installation.id, credentials: { botToken, signingSecret: testSecret } }, admin);
  assert.equal(configured.status, 200);
  safe([created.body, configured.body]);
  const client: string = installation.id;
  const botName: string = installation.appName;
  async function member(account: string, once = false) {
    const headers = await ws.person(account, "member");
    const policy = await ws.capability("copilot.policy.update", { key: "copilot.agentAutonomy", value: "forMeAndOthers", expectedVersion: 0 }, headers);
    assert.equal(policy.status, 200);
    await post(account, "invite-" + account);
    const token = invitations.get(account + "-speaker");
    assert.ok(token, "the unlinked speaker received a private invitation");
    const preview = await ws.call("POST", routes.platformLinkRequest, { token }, headers);
    assert.equal(preview.status, 200);
    const confirmed = await ws.call("POST", routes.platformLinkConfirm, { token, selected: [{ index: 0, duration: once ? "once" : "P7D" }] },
      { ...headers, "if-match": String(preview.headers.etag) });
    assert.equal(confirmed.status, 204);
    return headers;
  }
  async function post(account: string, id: string, type = "app_mention") {
    const body = JSON.stringify({ ...mention, event_id: id, event: { ...mention.event, type, user: account + "-speaker", text: "Prompt for " + id, thread_ts: thread } });
    const signature = signed(body, String(Math.floor(Date.now() / 1000)));
    const response = await ws.call("POST", new URL(installation.requestUrl).pathname, body, { "content-type": "application/json", ...signature.headers as Headers });
    assert.equal(response.status, 200);
    safe(response.body);
  }
  async function handOver(account: string, id: string) {
    await post(account, id);
    const rows = await events.list({ workspace, type: chatPlatformEvents.mention.type, limit: 100 });
    const original = rows.find(event => (event.data as DelegatedPlatformMention).deliveryId === id);
    assert.ok(original);
    const data = original.data as DelegatedPlatformMention;
    assert.equal(original.subject, client);
    assert.equal(data.account, account);
    assert.equal(data.delegation.client, client);
    assert.equal((await ws.database.platformGrants.deliveryItem(client, id))?.grant, data.delegation.grant);
  }
  async function dispatch() {
    await events.dispatch();
    await tasks.tick();
  }
  async function done(count: number) {
    let runs: TaskView[] = [];
    await t.waitFor(async () => {
      await tasks.tick();
      const all = await tasks.list({ workspace, limit: 150 });
      const refused = all.find(task => task.kind === "workspace.event.deliver" && task.state === "failed");
      assert.ok(!refused, refused?.error?.message);
      runs = all.filter(task => task.kind === platformAgentRunTask);
      assert.equal(runs.length, count);
      assert.ok(runs.every(task => finished(task.state)));
    }, { timeout: 10000, interval: 15 });
    await tasks.idle();
    await checkOutput();
    return runs;
  }
  async function checkOutput() {
    const records = await ws.database.work.tasks.list({ workspace, limit: 150 });
    safe([logs, records, await ws.database.work.audit.list({ workspace, limit: 150 }), await events.list({ workspace, limit: 150 }), messages]);
  }
  return { ...ws, member, post, handOver, dispatch, done, calls, messages, client, botName, installation, events, tasks,
    throttled: () => throttled };
}

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: AGP-090 and AGP-AT-03 run once per signed delivery with the speaker's grant and private task history`, async t => {
    let fileUrl: string;
    const ws = await fixture(t, engine, async (request, as, report) => {
      await Promise.all([report({ state: "queued" }), report({ state: "running" })]);
      await report({ state: "completed", answer: as.actor.id + " answered " + request.prompt + " " + fileUrl });
    }, true);
    const ada = await ws.member("ada"), grace = await ws.member("grace");
    const created = await ws.call("POST", routes.files, { name: "Fixture report", kind: "upload", parentId: null }, ada);
    assert.ok(created.status >= 200 && created.status < 300);
    const file: string = created.body.id;
    fileUrl = new URL(routes.fileLink(file), origin).href;
    await ws.handOver("ada", "one");
    await ws.handOver("ada", "one");
    await ws.handOver("grace", "two");
    await ws.dispatch();
    const ended = await ws.done(2);
    assert.deepEqual(ended.map(task => task.state), ["done", "done"]);
    assert.equal(ws.calls.length, 2);
    assert.ok(ws.throttled());
    for (const [account, delivery, who] of [["ada", "one", ada], ["grace", "two", grace]] as const) {
      const task = ended.find(task => task.actor.id === account)!;
      const call = ws.calls.find(call => call.context.actor.id === account)!;
      assert.deepEqual(call.request, { task: task.id, prompt: "Prompt for " + delivery, tools: "own" });
      assert.equal(call.context.workspace, workspace);
      assert.equal(call.context.actor.kind, "person");
      const grant = await ws.database.apps.grantOf(workspace, account, ws.client);
      assert.ok(grant);
      // The bot's delegation admits the task and its replies; the agent runs as its person, on that person's own asking.
      assert.equal(call.context.delegation, undefined);
      const stored = await ws.database.work.tasks.get(task.id);
      assert.equal(stored?.grantId, grant.id);
      assert.deepEqual(stored?.input, { installationId: ws.installation.id, deliveryId: delivery });
      const items = await ws.database.apps.grantItems(grant.id);
      assert.equal(items.length, 1);
      assert.deepEqual(stored?.actor.reach?.items, [items[0].id]);
      const http = await ws.capability("workspace.task.list", {}, who);
      const mcp = await ws.mcp("tools/call", { name: toolName("workspace.task.list"), arguments: {} }, who);
      for (const history of [http.body, JSON.parse(mcp.body.result.content[0].text)] as TaskView[][]) {
        assert.ok(history.every(entry => entry.actor.id === account));
        assert.deepEqual(history.filter(entry => entry.kind === platformAgentRunTask).map(entry => entry.id), [task.id]);
      }
      assert.equal((await ws.capability("workspace.task.get", { id: ended.find(entry => entry.actor.id !== account)!.id }, who)).status, 404);
    }
    const posts = ws.messages.filter(message => message.method === "/api/chat.postMessage");
    assert.equal(posts.length, 4);
    assert.ok(posts.every(post => post.thread_ts === thread));
    assert.ok(ws.messages.every(message => message.channel === mention.event.channel));
    const firstStates = posts.filter(post => post.text === "Your Workspace Agent is queued.");
    assert.equal(firstStates.length, 2);
    for (const post of firstStates) {
      const id = `123.${ws.messages.indexOf(post) + 1}`;
      const edits = ws.messages.filter(message => message.method === "/api/chat.update" && message.ts === id);
      assert.deepEqual(edits.map(message => message.text), ["Your Workspace Agent is working.", "Your Workspace Agent finished the task."]);
    }
    assert.deepEqual(posts.filter(post => post.text.includes(" answered ")).map(post => post.text).sort(), ["ada answered Prompt for one " + fileUrl, "grace answered Prompt for two " + fileUrl]);
    for (const reader of [ada, grace]) {
      const link = await ws.call("GET", new URL(fileUrl).pathname, undefined, reader);
      assert.equal(link.headers.location, `/#/open/${file}`);
      const opened = await ws.call("GET", routes.file(file), undefined, reader);
      assert.equal(opened.status, reader === ada ? 200 : 404);
    }
  });

  test(`${engine}: AGP-090 no model sends exactly one private localized notice`, async t => {
    const ws = await fixture(t, engine, async () => ({ reason: "no_model" }));
    const who = await ws.member("ada");
    assert.equal((await ws.capability("localization.preferences.update", { changes: { uiLocale: { value: "zh-CN", expectedVersion: 0 } } }, who)).status, 200);
    await ws.handOver("ada", "unavailable");
    await ws.dispatch();
    const [task] = await ws.done(1);
    assert.equal(task.error?.code, "not_configured");
    assert.deepEqual(ws.messages.map(({ method, channel, thread_ts, user, text }) => ({ method, channel, thread_ts, user, text })), [{
      method: "/api/chat.postEphemeral", channel: mention.event.channel, thread_ts: thread, user: "ada-speaker", text: "你的工作区智能助理暂时不可用。",
    }]);
  });

  test(`${engine}: a delivery needs its delegation and the reply grant must still stand when the worker starts`, async t => {
    const ws = await fixture(t, engine, async () => assert.fail("A revoked delegation started a run."));
    await ws.post("unlinked", "without-delegation");
    await ws.dispatch();
    await ws.tasks.idle();
    assert.equal((await ws.tasks.list({ workspace, limit: 100 })).some(task => task.kind === platformAgentRunTask), false);
    const ada = await ws.member("ada");
    await ws.handOver("ada", "revoked");
    await ws.events.dispatch();
    // Event delivery takes its turn before the run is eligible. Revoke after the principal and its reach were saved.
    await ws.tasks.tick();
    await ws.tasks.idle();
    const items = await ws.capability("identity.app.grant.list", { app: ws.client }, ada);
    assert.equal(items.body.length, 1);
    assert.equal((await ws.capability("identity.app.grant.revoke", { id: items.body[0].id }, ada)).body.revoked, true);
    const [task] = await ws.done(1);
    assert.equal(task.error?.code, "forbidden");
    assert.deepEqual(ws.calls, []);
    assert.deepEqual(ws.messages, []);
  });

  test(`${engine}: a reply item that lapses during a run ends public output and tells the speaker once`, async t => {
    let resume!: () => void;
    const resumeRun = new Promise<void>(resolve => { resume = resolve; });
    const ws = await fixture(t, engine, async (_request, _as, report) => {
      await report({ state: "running" });
      await resumeRun;
      await report({ state: "completed", answer: "Closed answer" });
    });
    const who = await ws.member("ada");
    const [item] = (await ws.capability("identity.app.grant.list", { app: ws.client }, who)).body;
    await ws.handOver("ada", "lapse");
    await ws.dispatch();
    const ending = ws.done(1);
    try {
      await t.waitFor(() => assert.equal(ws.messages.length, 1));
      const result = await ws.capability("identity.app.grant.narrow", { id: item.id, expiresAt: item.createdAt }, who);
      assert.equal(result.status, 200);
    } finally {
      resume();
    }
    const [ended] = await ending;
    assert.equal(ended.state, "failed");
    await ws.tasks.retry(ended.id);
    await ws.done(1);
    assert.deepEqual(ws.messages.map(message => [message.method, message.user, message.text]), [
      ["/api/chat.postMessage", undefined, "Your Workspace Agent is working."],
      ["/api/chat.postEphemeral", "ada-speaker", "Your permission for this reply ended. Mention the bot again to give permission for a new task."],
    ]);
  });

  test(`${engine}: one use of reply covers the states and answer of its admitted delivery`, async t => {
    const ws = await fixture(t, engine, async (_request, _as, report) => {
      await report({ state: "running" });
      await report({ state: "completed", answer: "One reply" });
    });
    await ws.member("ada", true);
    await ws.handOver("ada", "once");
    await ws.dispatch();
    const [task] = await ws.done(1);
    const sends = (await ws.tasks.list({ workspace, actor: "ada", limit: 100 })).filter(entry => entry.kind === "identity.platform.send");
    assert.equal(task.state, "done", sends.find(send => send.error)?.error?.message);
    assert.deepEqual(ws.messages.map(message => message.text), ["Your Workspace Agent is working.", "Your Workspace Agent finished the task.", "One reply"]);
    assert.equal(ws.calls.length, 1);
  });

  test(`${engine}: AGP-AT-03 revoking one speaker's reply leaves the other speaker's run and reply available`, async t => {
    const ws = await fixture(t, engine, async (_request, _as, report) => report({ state: "completed", answer: "Finished." }));
    const ada = await ws.member("ada");
    await ws.member("grace");
    const items = await ws.capability("identity.app.grant.list", { app: ws.client }, ada);
    assert.equal(items.body.length, 1);
    assert.equal((await ws.capability("identity.app.grant.revoke", { id: items.body[0].id }, ada)).body.revoked, true);
    await ws.post("ada", "revoked");
    await ws.handOver("grace", "live");
    await ws.dispatch();
    const [task] = await ws.done(1);
    assert.equal(task.state, "done");
    assert.deepEqual(ws.calls.map(call => call.context.actor.id), ["grace"]);
    assert.equal((await ws.database.chatPlatforms.delivery(ws.client, "revoked"))?.outcome, "not_linked");
    assert.deepEqual(ws.messages.map(message => message.text), ["Your Workspace Agent finished the task.", "Finished."]);
  });

  test(`${engine}: AGP-090 failure and cancellation use fixed state text and retry never starts another run`, async t => {
    const ws = await fixture(t, engine, async (request, _as, report) => {
      if (request.prompt.includes("throws")) throw new Error(modelKey);
      if (request.prompt.includes("cancel")) return report({ state: "cancelled" });
      return report({ state: "failed", reason: modelKey });
    });
    await ws.member("ada");
    const captured: Buffer[] = [];
    const writers = [process.stdout, process.stderr].map(stream => t.mock.method(stream, "write", (chunk: string | Uint8Array) => {
      captured.push(Buffer.from(chunk));
      return true;
    }));
    t.after(() => { for (const writer of writers) writer.mock.restore(); safe(Buffer.concat(captured).toString()); });
    for (const id of ["throws", "failed", "cancel"]) await ws.handOver("ada", id);
    await ws.dispatch();
    const ended = await ws.done(3);
    assert.deepEqual(ended.map(task => task.state).sort(), ["cancelled", "failed", "failed"]);
    assert.deepEqual(ws.messages.map(message => message.text).sort(), ["Your Workspace Agent could not finish the task.",
      "Your Workspace Agent could not finish the task.", "Your Workspace Agent task was cancelled."].sort());
    await ws.tasks.retry(ended.find(task => task.state === "failed")!.id);
    await ws.done(3);
    assert.equal(ws.calls.length, 3);
    assert.equal(ws.messages.length, 3);
  });

  test(`${engine}: AGP-090 waiting links to the private workspace task and never takes a thread reply as input`, async t => {
    const ws = await fixture(t, engine, async (_request, _as, report) => {
      await report({ state: "running" });
      await report({ state: "waiting_for_input", question: privateQuestion });
      await ws.post("ada", "thread-reply", "message");
      await report({ state: "completed", answer: "Finished." });
    });
    await ws.member("ada");
    await ws.handOver("ada", "waiting");
    await ws.dispatch();
    const [task] = await ws.done(1);
    assert.equal(task.state, "done");
    assert.equal(ws.calls.length, 1);
    assert.equal((await ws.database.chatPlatforms.delivery(ws.installation.id, "thread-reply"))?.state, "ignored");
    assert.equal(ws.messages[1].ts, "123.1");
    const link = ws.messages[1].text.match(/https:\/\/[^\s]+/)?.[0];
    assert.ok(link, "The waiting state must include the signed-in task view URL.");
    assert.equal(new URL(link).origin, origin);
    assert.ok(link.includes(task.id));
  });

  test(`${engine}: a waiting platform task keeps its question when the agent answer service is unavailable`, async t => {
    let finish!: () => void;
    const release = new Promise<void>(resolve => { finish = resolve; });
    const ws = await fixture(t, engine, async (_request, _as, report) => {
      await report({ state: "waiting_for_input", question: privateQuestion, ask: "fixture-ask" });
      await release;
      await report({ state: "completed", answer: "Finished." });
    });
    const ada = await ws.member("ada");
    await ws.handOver("ada", "no-answer-service");
    await ws.dispatch();
    try {
      await t.waitFor(async () => {
        await ws.tasks.tick();
        assert.ok(ws.messages.some(message => message.text.includes("#/platform-task/")));
      }, { timeout: 10_000, interval: 20 });
      const id = ws.calls[0].request.task;
      const result = await ws.capability(taskOps.answer.id, { id, ask: "fixture-ask", allow: true }, ada);
      assert.equal(result.body.code, "not_configured");
      safe(result.body);
      const view = await ws.capability(taskOps.get.id, { id }, ada);
      assert.equal(view.body.state, "waiting_for_input");
      assert.equal(view.body.question, privateQuestion);
    } finally {
      finish();
      await ws.done(1);
    }
  });

  for (const protocol of ["http", "mcp"] as const) {
    test(`${engine}: the signed-in platform task owner reads, answers and cancels over ${protocol}`, async t => {
      const question = "May the agent share the quarterly summary?", ask = "fixture-quarter-ask";
      const answers = new Map<string, (allow: boolean) => void>();
      let continued: boolean | undefined, aborted = false, failOnce = true;
      const ws = await fixture(t, engine, async (request, _as, report, signal) => {
        await report({ state: "waiting_for_input", question, ask });
        const value = await new Promise<boolean>(resolve => {
          answers.set(request.task, resolve);
          signal!.addEventListener("abort", () => { aborted = true; resolve(false); }, { once: true });
        });
        if (signal?.aborted) return;
        continued = value;
        await report({ state: "completed", answer: "The summary is ready." });
      }, false, async (task, decision, owner) => {
        assert.equal(owner.actor.id, "ada");
        assert.equal(owner.delegation, undefined);
        assert.deepEqual(decision, { id: task.id, ask, allow: true });
        if (failOnce) { failOnce = false; throw new Error(modelKey); }
        const resume = answers.get(task.id);
        assert.ok(resume);
        answers.delete(task.id);
        resume(decision.allow);
      });
      const ada = await ws.member("ada");
      const member = await ws.person("same-team", "member"), admin = await ws.person("administrator", "admin");
      await ws.organization("another", "Second organization");
      const outside = await ws.person("other-member", "member", "another");
      async function call(action: keyof typeof taskOps, id: string, who: Headers, approval = ask) {
        const op = taskOps[action].id, input = action === "answer" ? { id, ask: approval, allow: true } : { id };
        if (protocol === "http") {
          const result = await ws.capability(op, input, who);
          return result.status === 200 ? { value: result.body } : { error: result.body, status: result.status };
        }
        const { body } = await ws.mcp("tools/call", { name: toolName(op), arguments: input }, who);
        return body.result.isError ? { error: body.result.structuredContent } : { value: JSON.parse(body.result.content[0].text) };
      }
      async function waiting(delivery: string) {
        await ws.handOver("ada", delivery);
        await ws.dispatch();
        let view!: PlatformTaskView;
        await t.waitFor(async () => {
          await ws.tasks.tick();
          const mine = await ws.tasks.list({ workspace, actor: "ada", limit: 100 });
          const task = mine.find(entry => entry.kind === platformAgentRunTask && entry.state === "running");
          assert.ok(task);
          view = (await call("get", task.id, ada)).value;
          assert.equal(view.state, "waiting_for_input");
          assert.equal(view.question, question);
          assert.ok(answers.has(task.id));
        }, { timeout: 10_000, interval: 20 });
        return view;
      }
      const run = await waiting("owner-answer");
      assert.deepEqual(run, { id: run.id, state: "waiting_for_input", mention: "Prompt for owner-answer",
        platform: "slack", installation: ws.botName, conversation: mention.event.channel, question, ask });
      safe(run);
      await ws.post("ada", "unrelated-thread-content", "message");
      for (const op of ["get", "answer", "cancel"] as const) {
        const missing = await call(op, "unknown", ada);
        assert.equal(missing.error.code, "not_found");
        if (protocol === "http") assert.equal(missing.status, 404);
        for (const stranger of [member, admin, outside]) assert.deepEqual(await call(op, run.id, stranger), missing);
      }
      const publicOutput = [await ws.capability("workspace.task.get", { id: run.id }, admin),
        await ws.events.list({ workspace, limit: 100 }), ws.messages].map(entry => JSON.stringify(entry)).join(" ");
      assert.ok(!publicOutput.includes(question) && !publicOutput.includes("unrelated-thread-content"));
      assert.equal((await call("answer", run.id, ada, "an-earlier-ask")).error.code, "conflict");
      const refused = await call("answer", run.id, ada);
      assert.equal(refused.error.code, "unavailable");
      safe(refused);
      assert.equal((await call("get", run.id, ada)).value.state, "waiting_for_input");
      assert.ok((await call("answer", run.id, ada)).value);
      await ws.done(1);
      assert.equal(continued, true);
      const completed = (await call("get", run.id, ada)).value;
      assert.equal(completed.state, "done");
      assert.equal("question" in completed, false);
      assert.equal((await call("answer", run.id, ada)).error.code, "conflict");
      const second = await waiting("owner-cancel");
      const stopped = (await call("cancel", second.id, ada)).value;
      assert.ok(stopped.state === "cancelling" || stopped.state === "cancelled");
      await t.waitFor(async () => {
        await ws.tasks.tick();
        assert.equal((await call("get", second.id, ada)).value.state, "cancelled");
      }, { timeout: 20_000, interval: 50 });
      assert.ok(aborted);
      assert.equal((await call("answer", second.id, ada)).error.code, "conflict");
      assert.ok(ws.messages.every(message => !message.text.includes(question) && !message.text.includes(ask)));
      const visible = JSON.stringify([run, completed, stopped, ws.messages]);
      for (const who of [ada, member, admin, outside]) assert.ok(!visible.includes(who.cookie.split("=")[1]));
      assert.ok(!visible.includes("Prompt for unrelated-thread-content"));
      safe(visible);
    });
  }
}
