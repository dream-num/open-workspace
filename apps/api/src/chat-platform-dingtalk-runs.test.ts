import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { accessToken, clientId, clientSecret, conversationId, message, robotCode, signed, staffId } from "@open-workspace/connector-dingtalk/testing";
import { routes } from "@open-workspace/core/api";
import { toolName } from "@open-workspace/core/capability";
import { chatPlatformCapabilities } from "@open-workspace/core/chat-platform-installations";
import { platformAgentRunTask, platformTaskCapabilities as taskOps, type PlatformTaskView } from "@open-workspace/core/chat-platform-runs";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { CAPABILITIES, type CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { installed } from "./modules.ts";
import { accountsServer, turnOnWithDefaults, type Headers } from "./testing.ts";

/**
 * The owner's answer of 2026-11-28 for DingTalk's HTTP mode, with the real Copilot and the model stand-in of
 * tests/support: DingTalk signs the time of a post and not its body, so the headers of a post that never reached the
 * workspace, seen in a proxy's log, can carry a body that names another linked person until the signature is taken.
 * Such a mention may be read and answered, but no change happens without that person's own yes in the workspace,
 * whatever their agent's rules allow; a body that names someone who is not in the group makes nothing; and an answer
 * made from their data goes to them alone, in the robot's message to them and on their task page, until they post it
 * to the group themselves (requirements-agent-permissions, section 11 items 27 and 28, and 13.1; BRG-051).
 */

const origin = "https://workspace.example.test";
const api = "https://api.dingtalk.com";
const bob = "test-staff-bob";
const outsider = "test-staff-outsider";

async function until<T>(read: () => Promise<T | undefined>, description: string): Promise<T> {
  const end = Date.now() + 20_000;
  do {
    const found = await read();
    if (found !== undefined) return found;
    await delay(40);
  } while (Date.now() < end);
  assert.fail(description);
}

for (const engine of ["sqlite", "postgres"] as const) test(`${engine}: a DingTalk body forged under a signature never taken names a linked person: nothing changes without their yes, and their data reaches the group only when they post it`, async t => {
  const { startModelStub } = await import(new URL("../../../tests/support/model-stub.mjs", import.meta.url).href);
  const model = await startModelStub();
  t.after(() => model.close());
  const modelBase = "http://127.0.0.1:" + model.port;
  const script = (responses: object[]) => fetch(modelBase + "/stub/script", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "gpt-4.1", responses }) });
  // Each message the robot sent: to the group, or to one person alone.
  const sent: { path: string; body: Record<string, any>; to?: string; text: string }[] = [];
  const invitations = new Map<string, string>();
  let registry!: CapabilityRegistry;
  const observer: ServerModule = {
    manifest: { id: "dingtalkruns", version: "0.1.0", platform: PLATFORM_API, requires: [CAPABILITIES] },
    start(_context, services) { registry = services.get(CAPABILITIES); return {}; },
  };
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  const ws = await accountsServer(t, {
    WORKSPACE_TESTING: "1", WORKSPACE_URL: origin, WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50",
    WORKSPACE_MODULES: "dingtalk,files,drive,organization,authorization,localization,admin,models,copilot,dingtalkruns",
    ...(pg && { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() }),
  }, [...installed, observer], {
    async outsideTransport(request) {
      assert.ok(request.url.startsWith(api + "/v1.0/"));
      const path = new URL(request.url).pathname, body = JSON.parse(request.body);
      if (path === "/v1.0/oauth2/accessToken") {
        assert.deepEqual([body.appKey, body.appSecret], [clientId, clientSecret]);
        return { status: 200, body: JSON.stringify({ accessToken, expireIn: 7200 }) };
      }
      assert.equal(request.headers["x-acs-dingtalk-access-token"], accessToken);
      if (path === "/v1.0/robot/plugins/query") return { status: 200, body: JSON.stringify({ pluginInfoList: [] }) };
      // Ada and Bob are in the group; the outsider is not.
      if (path === "/v1.0/im/innerGroups/members/query") {
        assert.equal(body.openConversationId, conversationId);
        return { status: 200, body: JSON.stringify({ userIds: [staffId, bob, "test-staff-other"], hasMore: false }) };
      }
      const text = JSON.parse(String(body.msgParam)).content as string;
      if (path === "/v1.0/robot/oToMessages/batchSend") {
        const address = /#\/platform-link\/([\w-]{43})$/.exec(text);
        if (address) {
          invitations.set(body.userIds[0], address[1]);
          return { status: 200, body: JSON.stringify({ processQueryKey: "invitation-" + invitations.size, invalidStaffIdList: [], flowControlledStaffIdList: [] }) };
        }
        sent.push({ path, body, to: body.userIds[0], text });
        return { status: 200, body: JSON.stringify({ processQueryKey: "private-" + sent.length, invalidStaffIdList: [], flowControlledStaffIdList: [] }) };
      }
      assert.equal(path, "/v1.0/robot/groupMessages/send");
      sent.push({ path, body, text });
      return { status: 200, body: JSON.stringify({ processQueryKey: "group-" + sent.length }) };
    },
  }).catch(async error => { await pg?.stop(); throw error; });
  if (pg) t.after(() => pg.stop());

  await ws.database.accounts.addAdministrator("hedy@example.com", Date.now());
  const admin = await ws.person("hedy", "owner", "default", 3_600_000);
  await ws.database.accounts.claimAdministrator("hedy@example.com", "hedy");
  const ada = await ws.person("ada", "member", "default", 3_600_000);
  const bobAccount = await ws.person("bob", "member", "default", 3_600_000);
  const ok = async <T = Record<string, unknown>>(id: string, input: object, who: Headers): Promise<T> => {
    const answer = await ws.capability(id, input, who);
    assert.equal(answer.status, 200, `${id}: ${JSON.stringify(answer.body)}`);
    return answer.body as T;
  };
  const connection = await ok<{ id: string }>("models.connection.create", { preset: "openai-compatible", name: "Stand-in", address: model.url, key: model.key }, admin);
  await ok("models.connection.test", { id: connection.id }, admin);
  await ok("models.default.set", { kind: "chat", model: { connection: connection.id, model: "gpt-4.1" } }, admin);
  await turnOnWithDefaults((id, input) => ws.capability(id, input, admin), ["copilot.assistant"]);
  // Bob's own rules let his agent change things for him and others without asking: what follows asks only because of DingTalk.
  await ok("copilot.policy.update", { key: "copilot.agentAutonomy", value: "forMeAndOthers", expectedVersion: 0 }, bobAccount);

  const created = await ok<{ installation: { id: string } }>(chatPlatformCapabilities.create.id, { platform: "dingtalk", appName: "Workspace robot" }, admin);
  const configured = await ok<{ state: string; requestUrl: string }>(chatPlatformCapabilities.update.id,
    { id: created.installation.id, credentials: { clientId, clientSecret, robotCode } }, admin);
  assert.equal(configured.state, "active");
  const path = new URL(configured.requestUrl).pathname;
  // Every post DingTalk signs has a time of its own, and its signature is a function of that time alone.
  let clock = Date.now();
  const at = () => String(++clock);
  const body = (id: string, user: string, text: string) => message({ msgId: id, senderStaffId: user, senderId: "$:LWCP_v1:$" + user, text: { content: " " + text } });
  const post = async (delivery: { headers: Record<string, unknown>; rawBody: string }) => {
    const response = await ws.call("POST", path, delivery.rawBody, delivery.headers as Headers);
    assert.equal(response.status, 200);
  };
  // The headers of a post of Ada's that never reached the workspace, seen on its way: unused, so not taken yet.
  const captured = () => signed(body("ada-real-" + clock, staffId, "what is new"), at()).headers;
  const link = async (user: string, who: Headers) => {
    await post(signed(body("link-" + user, user, "hello"), at()));
    const token = await until(async () => invitations.get(user), "the unlinked speaker received no private invitation");
    const preview = await ws.call("POST", routes.platformLinkRequest, { token }, who);
    assert.equal(preview.status, 200);
    const confirmed = await ws.call("POST", routes.platformLinkConfirm, { token, selected: [{ index: 0, duration: "P7D" }] }, { ...who, "if-match": String(preview.headers.etag) });
    assert.equal(confirmed.status, 204);
  };
  await link(staffId, ada);
  await link(bob, bobAccount);

  const folders = async () => ((await ok<{ name: string }[]>("drive.file.list", {}, bobAccount)).filter(entry => entry.name.startsWith("Forged")).map(entry => entry.name));
  const taskFor = (deliveryId: string) => until(async () => (await ws.database.work.tasks.list({ workspace: "default", actor: "bob", limit: 100 }))
    .find(entry => entry.kind === platformAgentRunTask && (entry.input as { deliveryId: string }).deliveryId === deliveryId), `no task for ${deliveryId}`);
  const waitingFor = (id: string) => until(async () => {
    const view = await ok<PlatformTaskView>(taskOps.get.id, { id }, bobAccount);
    if (view.state === "failed") assert.fail(JSON.stringify((await ws.database.work.tasks.get(id))?.error));
    return view.state === "waiting_for_input" && view.ask ? view : undefined;
  }, "the change did not wait for Bob's own yes");
  const keptFor = (id: string) => until(async () => {
    const view = await ok<PlatformTaskView>(taskOps.get.id, { id }, bobAccount);
    if (view.state === "failed") assert.fail(JSON.stringify((await ws.database.work.tasks.get(id))?.error));
    return view.post ? view : undefined;
  }, "the answer was not kept for Bob");
  // Another member, an app Bob connected, and an agent acting for Bob can neither read, answer nor post his task.
  const app = await ws.app("Outside assistant", bobAccount);
  const asAgent: ExecutionContext = { workspace: "default", actor: { id: "bob", name: "bob", kind: "person", agent: { id: "test-agent", name: "Mochi" } },
    scopes: ["read", "write"], channel: "mcp", requestId: "dingtalk-runs" };
  const nobodyElse = async (inputs: Record<"get" | "answer" | "post", object>) => {
    for (const op of ["get", "answer", "post"] as const) {
      for (const who of [ada, app.headers]) {
        assert.notEqual((await ws.capability(taskOps[op].id, inputs[op], who)).status, 200, `${op} over HTTP`);
        const overMcp = await ws.mcp("tools/call", { name: toolName(taskOps[op].id), arguments: inputs[op] }, who);
        assert.ok(overMcp.body.error || overMcp.body.result?.isError, `${op} over MCP`);
      }
      await assert.rejects(registry.execute(taskOps[op].id, inputs[op], asAgent), (error: WorkspaceError) => error instanceof WorkspaceError);
    }
  };

  await fetch(modelBase + "/stub/reset", { method: "POST" });
  await script([{ toolCalls: [{ name: toolName("drive.folder.create"), arguments: { name: "Forged folder" } }] }, { text: "I did not create the folder." }]);
  // Under the captured headers, a body that names Bob instead of Ada.
  await post({ headers: captured(), rawBody: body("forged-1", bob, "make a folder called Forged folder") });
  const task = await taskFor("forged-1");
  const waiting = await waitingFor(task.id);
  assert.match(waiting.question!, /drive\.folder\.create/);
  // The page shows Bob what the call would be made with.
  assert.match(waiting.input!, /"name": "Forged folder"/);
  // Nothing was written while it waits, and only Bob's own page can answer.
  assert.deepEqual(await folders(), []);
  await nobodyElse({ get: { id: task.id }, answer: { id: task.id, ask: waiting.ask, allow: true }, post: { id: task.id } });
  assert.deepEqual(await folders(), []);
  // Bob did not ask for it, and declines: nothing is written.
  await ok<PlatformTaskView>(taskOps.answer.id, { id: task.id, ask: waiting.ask, allow: false }, bobAccount);
  const answered = await keptFor(task.id);
  assert.equal(answered.answer, "I did not create the folder.");
  assert.deepEqual(await folders(), []);
  assert.ok(sent.some(message => message.to === undefined && message.body.openConversationId === conversationId), "the forged mention may still be answered in its group");

  // Item 28: Bob's agent reads Bob's files for a mention DingTalk does not prove, and its answer goes to Bob alone, in
  // the robot's message to him. The group says only that it was answered privately, until Bob himself posts it.
  await ok("drive.folder.create", { name: "Secret plan" }, bobAccount);
  const shown = (text: string) => sent.filter(message => message.to === undefined && message.text.includes(text));
  const privately = (text: string) => sent.filter(message => message.to === bob && message.text.includes(text));
  await fetch(modelBase + "/stub/reset", { method: "POST" });
  await script([{ toolCalls: [{ name: toolName("drive.file.list"), arguments: {} }] }, { text: "Your folder Secret plan is there." }]);
  await post({ headers: captured(), rawBody: body("forged-2", bob, "what is in my drive") });
  const reading = await taskFor("forged-2");
  const kept = await keptFor(reading.id);
  assert.equal(kept.answer, "Your folder Secret plan is there.");
  await until(async () => privately("Your folder Secret plan is there.").length ? true : undefined, "Bob did not get the answer privately");
  assert.deepEqual(shown("Secret plan"), [], "the answer appeared in the group");
  assert.ok(shown("Your Workspace Agent answered privately.").length > 0);
  await nobodyElse({ get: { id: reading.id }, answer: { id: reading.id, ask: "any", allow: true }, post: { id: reading.id } });
  const adaReading = await ws.mcp("tools/call", { name: toolName(taskOps.get.id), arguments: { id: reading.id } }, ada);
  assert.ok(!JSON.stringify(adaReading.body).includes("Secret plan"));
  await delay(300);
  assert.deepEqual(shown("Secret plan"), []);
  // Bob chooses to post it: it reaches the group once, and the task ends.
  const posting = await ok<PlatformTaskView>(taskOps.post.id, { id: reading.id }, bobAccount);
  assert.equal(posting.id, reading.id);
  await until(async () => shown("Your folder Secret plan is there.").length ? true : undefined, "Bob's post did not reach the group");
  const ended = await until(async () => {
    const view = await ok<PlatformTaskView>(taskOps.get.id, { id: reading.id }, bobAccount);
    return view.state === "done" ? view : undefined;
  }, "the task did not end after the post");
  assert.equal(ended.post, undefined);
  await delay(300);
  assert.equal(shown("Your folder Secret plan is there.").length, 1);
  assert.equal(shown("Your folder Secret plan is there.")[0].body.openConversationId, conversationId);
  assert.notEqual((await ws.capability(taskOps.post.id, { id: reading.id }, bobAccount)).status, 200);

  // Captured headers with a body naming someone who is not in the group make nothing at all.
  const before = (await ws.database.work.tasks.list({ workspace: "default", limit: 200 })).length;
  await post({ headers: captured(), rawBody: body("forged-3", outsider, "make a folder called Forged two") });
  const refused = await ws.database.chatPlatforms.delivery(created.installation.id, "forged-3");
  assert.equal(refused?.outcome, "not_a_member");
  assert.equal(invitations.has(outsider), false);
  assert.equal((await ws.database.work.tasks.list({ workspace: "default", limit: 200 })).length, before);
  assert.deepEqual(await folders(), []);

  // When Bob himself says yes, the change is made, and made once: a second yes, or the same post again, does nothing more.
  await fetch(modelBase + "/stub/reset", { method: "POST" });
  await script([{ toolCalls: [{ name: toolName("drive.folder.create"), arguments: { name: "Forged approved" } }] }, { text: "I created the folder." }]);
  const approvedPost = { headers: captured(), rawBody: body("forged-4", bob, "make a folder called Forged approved") };
  await post(approvedPost);
  const approving = await taskFor("forged-4");
  const asked = await waitingFor(approving.id);
  assert.deepEqual(await folders(), []);
  await ok<PlatformTaskView>(taskOps.answer.id, { id: approving.id, ask: asked.ask, allow: true }, bobAccount);
  const done = await keptFor(approving.id);
  assert.equal(done.answer, "I created the folder.");
  assert.deepEqual(await folders(), ["Forged approved"]);
  assert.notEqual((await ws.capability(taskOps.answer.id, { id: approving.id, ask: asked.ask, allow: true }, bobAccount)).status, 200);
  await post(approvedPost);
  await delay(300);
  assert.deepEqual(await folders(), ["Forged approved"]);
  assert.equal((await ws.database.work.tasks.list({ workspace: "default", actor: "bob", limit: 100 }))
    .filter(entry => entry.kind === platformAgentRunTask && (entry.input as { deliveryId: string }).deliveryId === "forged-4").length, 1);

  const profile = await ok<{ version: number }>("copilot.agent.get", {}, bobAccount);
  await ok("copilot.agent.update", { name: "Bamboo", expectedVersion: profile.version }, bobAccount);
  await fetch(modelBase + "/stub/reset", { method: "POST" });
  await script([{ text: "Hello Bob." }]);
  await post(signed(message({ msgId: "bob-direct", conversationType: "1", senderStaffId: bob, senderId: "$:LWCP_v1:$" + bob, text: { content: " Hello" } }), at()));
  await until(async () => privately("Hello Bob.").length || undefined, "Bob did not receive his direct answer");
  assert.ok(privately("Bamboo is working.").length);
  assert.deepEqual(shown("Bamboo"), []);
  assert.ok(!JSON.stringify([sent, await ws.database.work.tasks.list({ workspace: "default", limit: 200 })]).includes(clientSecret));
});
