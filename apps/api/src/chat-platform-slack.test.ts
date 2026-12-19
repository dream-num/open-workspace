import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { mention, signed, testSecret } from "@open-workspace/connector-slack/testing";
import { routes } from "@open-workspace/core/api";
import { toolName } from "@open-workspace/core/capability";
import { chatPlatformCapabilities } from "@open-workspace/core/chat-platform-installations";
import { platformAgentRunTask, platformTaskCapabilities as taskOps, type PlatformTaskView } from "@open-workspace/core/chat-platform-runs";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { installed } from "./modules.ts";
import { accountsServer, turnOnWithDefaults, type Headers } from "./testing.ts";

/**
 * AP8 end to end against Slack's signed fixtures and a stand-in of Slack's Web API, with the real Copilot and the
 * model stand-in of tests/support: a linked speaker's mention runs their own Workspace Agent, which asks before it
 * writes; the person decides on the workspace's private task page, over HTTP or MCP, through AP6's answer
 * operation; and the answer goes back to the Slack thread the mention came from (AGP-060, AGP-090, AGP-AT-09).
 */

const botToken = "fixture-only-slack-e2e-bot-token";
const origin = "https://workspace.example.test";
const thread = "1800000000.330000";

async function until<T>(read: () => Promise<T | undefined>, description: string): Promise<T> {
  const end = Date.now() + 20_000;
  do {
    const found = await read();
    if (found !== undefined) return found;
    await delay(40);
  } while (Date.now() < end);
  assert.fail(description);
}

for (const engine of ["sqlite", "postgres"] as const) test(`${engine}: a Slack mention runs the speaker's own agent, which asks on the private task page and answers in the thread`, async t => {
  const { startModelStub } = await import(new URL("../../../tests/support/model-stub.mjs", import.meta.url).href);
  const model = await startModelStub();
  t.after(() => model.close());
  const modelBase = "http://127.0.0.1:" + model.port;
  const script = (responses: object[]) => fetch(modelBase + "/stub/script", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "gpt-4.1", responses }) });
  const sent: { method: string; channel: string; text: string; thread_ts?: string; ts?: string; user?: string }[] = [];
  const invitations = new Map<string, string>();
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  const ws = await accountsServer(t, {
    WORKSPACE_TESTING: "1", WORKSPACE_URL: origin, WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50",
    WORKSPACE_MODULES: "slack,files,drive,organization,authorization,localization,admin,models,copilot",
    ...(pg && { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() }),
  }, installed, {
    async outsideTransport(request) {
      assert.ok(request.headers.authorization === `Bearer ${botToken}`);
      assert.ok(!request.body.includes(botToken));
      const method = new URL(request.url).pathname;
      if (method === "/api/auth.test") return { status: 200, body: JSON.stringify({ ok: true, user_id: "U0E2EBOT", bot_id: "B0E2E" }) };
      const body = JSON.parse(request.body);
      const address = method === "/api/chat.postEphemeral" && /#\/platform-link\/([\w-]{43})$/.exec(body.text);
      if (address) {
        invitations.set(body.user, address[1]);
        return { status: 200, body: JSON.stringify({ ok: true, message_ts: "100.1" }) };
      }
      sent.push({ method, ...body });
      return { status: 200, body: JSON.stringify({ ok: true, ts: `1800000001.${String(sent.length).padStart(4, "0")}` }) };
    },
  }).catch(async error => { await pg?.stop(); throw error; });
  if (pg) t.after(() => pg.stop());

  await ws.database.accounts.addAdministrator("hedy@example.com", Date.now());
  const admin = await ws.person("hedy", "owner", "default", 3_600_000);
  await ws.database.accounts.claimAdministrator("hedy@example.com", "hedy");
  const ada = await ws.person("ada", "member", "default", 3_600_000);
  const ok = async <T = Record<string, unknown>>(id: string, input: object, who: Headers): Promise<T> => {
    const answer = await ws.capability(id, input, who);
    assert.equal(answer.status, 200, `${id}: ${JSON.stringify(answer.body)}`);
    return answer.body as T;
  };
  const connection = await ok<{ id: string }>("models.connection.create", { preset: "openai-compatible", name: "Stand-in", address: model.url, key: model.key }, admin);
  await ok("models.connection.test", { id: connection.id }, admin);
  await ok("models.default.set", { kind: "chat", model: { connection: connection.id, model: "gpt-4.1" } }, admin);
  await turnOnWithDefaults((id, input) => ws.capability(id, input, admin), ["copilot.assistant"]);
  // Ada's own rule: her agent proposes every change, so the write below waits for her.
  await ok("copilot.policy.update", { key: "copilot.agentAutonomy", value: "suggest", expectedVersion: 0 }, ada);
  const initial = await ok<{ version: number }>("copilot.agent.get", {}, ada);
  const agent = await ok<{ version: number }>("copilot.agent.update", { name: "Juniper", expectedVersion: initial.version }, ada);

  const created = await ok<{ installation: { id: string; requestUrl: string } }>(chatPlatformCapabilities.create.id, { platform: "slack", installation: mention.team_id, appName: "Workspace bot" }, admin);
  const installation = created.installation;
  const configured = await ok<{ state: string; botUserId: string }>(chatPlatformCapabilities.update.id, { id: installation.id, credentials: { botToken, signingSecret: testSecret } }, admin);
  assert.deepEqual([configured.state, configured.botUserId], ["active", "U0E2EBOT"]);

  async function post(id: string, text: string) {
    const body = JSON.stringify({ ...mention, event_id: id, event: { ...mention.event, user: "ada-speaker", text, thread_ts: thread } });
    const response = await ws.call("POST", new URL(installation.requestUrl).pathname, body, { "content-type": "application/json", ...signed(body, String(Math.floor(Date.now() / 1000))).headers as Headers });
    assert.equal(response.status, 200);
  }
  // AGP-060: an unlinked speaker gets the way to sign in, privately, and nothing else.
  await post("Ev0LINK", "<@U0E2EBOT> hello");
  const token = await until(async () => invitations.get("ada-speaker"), "the unlinked speaker received no private invitation");
  assert.equal(sent.length, 0);
  const preview = await ws.call("POST", routes.platformLinkRequest, { token }, ada);
  assert.equal(preview.status, 200);
  const confirmed = await ws.call("POST", routes.platformLinkConfirm, { token, selected: [{ index: 0, duration: "P7D" }] }, { ...ada, "if-match": String(preview.headers.etag) });
  assert.equal(confirmed.status, 204);

  const folders = async () => ((await ok<{ name: string; kind: string }[]>("drive.file.list", {}, ada)).filter(entry => entry.name.startsWith("Quarterly review")).map(entry => entry.name));
  for (const [channel, allow] of [["http", true], ["mcp", false]] as const) await t.test(`${channel}: ${allow ? "allowed" : "declined"}`, async () => {
    const name = "Quarterly review " + channel;
    const answer = allow ? "I created the folder." : "I did not create the folder.";
    await fetch(modelBase + "/stub/reset", { method: "POST" });
    await script([{ toolCalls: [{ name: toolName("drive.folder.create"), arguments: { name } }] }, { text: answer }]);
    const before = sent.length;
    await post("Ev0" + channel.toUpperCase(), "<@U0E2EBOT> make a folder for the quarterly review");
    const task = await until(async () => (await ws.database.work.tasks.list({ workspace: "default", actor: "ada", limit: 100 }))
      .find(entry => entry.kind === platformAgentRunTask && entry.input && (entry.input as { deliveryId: string }).deliveryId === "Ev0" + channel.toUpperCase()), "no task for the mention");
    const call = async (id: string, input: object) => {
      if (channel === "http") return ok<PlatformTaskView>(id, input, ada);
      const reply = await ws.mcp("tools/call", { name: toolName(id), arguments: input }, ada);
      assert.ok(!reply.body.result.isError, JSON.stringify(reply.body.result));
      return JSON.parse(reply.body.result.content[0].text) as PlatformTaskView;
    };
    const waiting = await until(async () => {
      const view = await call(taskOps.get.id, { id: task.id });
      if (view.state === "failed") assert.fail(JSON.stringify([(await ws.database.work.tasks.get(task.id))?.error, sent.slice(before).map(message => message.text),
        (await ws.database.copilot.run("default", task.id))?.error,
        (await ws.database.work.tasks.list({ workspace: "default", limit: 200 })).filter(entry => entry.error).map(entry => [entry.kind, entry.actor, entry.error, entry.grantId])]));
      return view.state === "waiting_for_input" && view.ask ? view : undefined;
    }, "the agent did not ask before writing");
    assert.match(waiting.question!, /drive\.folder\.create/);
    // The attempt gave its worker back while it waits on Ada.
    await until(async () => (await ws.database.work.tasks.get(task.id))?.state === "waiting" || undefined, "the waiting task kept its worker");
    const shown = await until(async () => sent.slice(before).find(message => message.text.includes("#/platform-task/")), "the thread did not get the waiting state");
    assert.equal(shown.channel, mention.event.channel);
    assert.equal(shown.text, `[AI] Your Workspace Agent is waiting for your input in Open Workspace. ${origin}/#/platform-task/${encodeURIComponent(task.id)}`);
    if (channel === "http") await ok("copilot.agent.update", { name: "Clover", expectedVersion: agent.version }, ada);
    assert.deepEqual(await folders(), allow ? [] : ["Quarterly review http"]);

    const decided = await call(taskOps.answer.id, { id: task.id, ask: waiting.ask, allow });
    assert.equal(decided.id, task.id);
    // Approving a write does not approve sharing its result with everyone in the channel.
    const held = await until(async () => {
      const view = await call(taskOps.get.id, { id: task.id });
      if (view.state === "failed" || view.state === "done") assert.fail("Expected a private result, got " + view.state);
      return view.post ? view : undefined;
    }, "the group answer was not held for review");
    assert.equal(held.answer, answer);
    await until(async () => sent.slice(before).some(message => message.method === "/api/chat.postEphemeral" &&
      message.user === "ada-speaker" && message.text.includes(answer)) || undefined, "no private preview");
    assert.ok(!sent.slice(before).some(message => message.method !== "/api/chat.postEphemeral" && message.text.includes(answer)));
    assert.notEqual((await ws.capability(taskOps.get.id, { id: task.id }, admin)).status, 200);
    assert.notEqual((await ws.capability(taskOps.post.id, { id: task.id }, admin)).status, 200);
    await call(taskOps.post.id, { id: task.id });
    const done = await until(async () => {
      const view = await call(taskOps.get.id, { id: task.id });
      return view.state === "done" || view.state === "failed" ? view : undefined;
    }, "the task did not finish after the decision");
    assert.equal(done.state, "done");
    assert.equal(done.ask, undefined);
    const posts = sent.slice(before);
    // The answer is posted in the thread the mention came from, under the bot's reply grant, once.
    const answers = posts.filter(message => message.method === "/api/chat.postMessage" && message.text === `[AI] ${answer}`);
    assert.equal(answers.length, 1);
    assert.equal(answers[0].thread_ts, thread);
    assert.ok(posts.every(message => message.channel === mention.event.channel && !message.text.includes(waiting.question!) && !message.text.includes(waiting.ask!)));
    const states = posts.filter(message => message.method === "/api/chat.update").map(message => message.text);
    assert.ok(states.includes("[AI] Your Workspace Agent finished the task."), JSON.stringify(states));
    assert.deepEqual(await folders(), allow ? [name] : ["Quarterly review http"]);
    // A decided approval is not decided again.
    const again = channel === "http" ? await ws.capability(taskOps.answer.id, { id: task.id, ask: waiting.ask, allow }, ada) : undefined;
    if (again) assert.equal(again.status, 409);
  });
  for (const [channel, how] of [["http", "the task page"], ["mcp", "the task list"]] as const) await t.test(`${channel}: cancelled from ${how} while it waits`, async () => {
    await fetch(modelBase + "/stub/reset", { method: "POST" });
    await script([{ toolCalls: [{ name: toolName("drive.folder.create"), arguments: { name: "Never made " + channel } }] }, { text: "Never posted." }]);
    const before = sent.length, delivery = "Ev0STOP" + channel.toUpperCase();
    await post(delivery, "<@U0E2EBOT> make another folder");
    const task = await until(async () => (await ws.database.work.tasks.list({ workspace: "default", actor: "ada", limit: 100 }))
      .find(entry => entry.kind === platformAgentRunTask && (entry.input as { deliveryId: string }).deliveryId === delivery), "no task for the mention");
    await until(async () => (await ws.database.work.tasks.get(task.id))?.state === "waiting" || undefined, "the task did not give its worker back");
    assert.ok((await ws.database.copilot.run("default", task.id))?.endedAt === undefined, "the run waits on Ada");
    if (channel === "http") {
      const stopping = await ok<PlatformTaskView>(taskOps.cancel.id, { id: task.id }, ada);
      assert.ok(["cancelling", "cancelled"].includes(stopping.state));
    } else {
      const reply = await ws.mcp("tools/call", { name: toolName("workspace.task.cancel"), arguments: { id: task.id } }, ada);
      assert.ok(!reply.body.result.isError, JSON.stringify(reply.body.result));
    }
    await until(async () => (await ws.database.work.tasks.get(task.id))?.state === "cancelled" || undefined, "the task was not cancelled");
    const stopped = await until(async () => {
      const run = await ws.database.copilot.run("default", task.id);
      return run?.endedAt !== undefined ? run : undefined;
    }, "Copilot's run was not stopped");
    assert.equal(stopped.state, "cancelled");
    assert.deepEqual(await folders(), ["Quarterly review http"]);
    const states = sent.slice(before).filter(message => message.method === "/api/chat.update").map(message => message.text);
    // From the task page the bot's task shows the cancellation in the thread; from the task list the task ends at once.
    assert.equal(states.at(-1) === "[AI] Your Workspace Agent task was cancelled.", channel === "http", JSON.stringify(states));
  });
  assert.doesNotMatch(JSON.stringify(sent.filter(message => message.method !== "/api/chat.postEphemeral")), /Juniper|Clover|\/workspace-api\/agent-faces\//, "The shared Slack thread disclosed Ada's private agent profile.");
  const serialized = JSON.stringify([sent, await ws.database.work.tasks.list({ workspace: "default", limit: 200 }), await ws.database.work.audit.list({ workspace: "default", limit: 200 })]);
  assert.ok(!serialized.includes(botToken) && !serialized.includes(testSecret), "a Slack credential escaped");
});
