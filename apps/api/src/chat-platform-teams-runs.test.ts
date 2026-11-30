import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { appId, appSecret, bearer, botFrameworkMetadata, keysUrl, mention, published, signed, speaker, tenantId } from "@open-workspace/connector-teams/testing";
import { routes } from "@open-workspace/core/api";
import { toolName } from "@open-workspace/core/capability";
import { chatPlatformCapabilities } from "@open-workspace/core/chat-platform-installations";
import { platformAgentRunTask, platformTaskCapabilities as taskOps, type PlatformTaskView } from "@open-workspace/core/chat-platform-runs";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { installed } from "./modules.ts";
import { accountsServer, turnOnWithDefaults, type Headers } from "./testing.ts";

/**
 * The owner's answer of 2026-11-28 for Teams, with the real Copilot and the model stand-in of tests/support: the Bot
 * Framework's token does not bind the message, so a token captured from one person's message can carry a body that
 * names another linked person. Such a mention may be read and answered, but no change happens without that person's
 * own yes in the workspace, whatever their agent's rules allow; and a body that names someone who is not in the
 * conversation makes nothing; and an answer made from their data goes to them alone until they post it themselves
 * (requirements-agent-permissions, section 11 items 27 and 28, and 13.1).
 */

const origin = "https://workspace.example.test";
const service = "https://smba.trafficmanager.net/amer/";
const bob = "00000000-0000-4000-8000-0000000000d1";
const outsider = "00000000-0000-4000-8000-0000000000d2";

async function until<T>(read: () => Promise<T | undefined>, description: string): Promise<T> {
  const end = Date.now() + 20_000;
  do {
    const found = await read();
    if (found !== undefined) return found;
    await delay(40);
  } while (Date.now() < end);
  assert.fail(description);
}

for (const engine of ["sqlite", "postgres"] as const) test(`${engine}: a Teams body forged under a captured token names a linked person: nothing changes without their yes, and their data reaches the thread only when they post it`, async t => {
  const { startModelStub } = await import(new URL("../../../tests/support/model-stub.mjs", import.meta.url).href);
  const model = await startModelStub();
  t.after(() => model.close());
  const modelBase = "http://127.0.0.1:" + model.port;
  const script = (responses: object[]) => fetch(modelBase + "/stub/script", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "gpt-4.1", responses }) });
  const sent: { url: string; body: Record<string, any> }[] = [];
  const invitations = new Map<string, string>();
  const [metadataAnswer, keysAnswer] = published();
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  const ws = await accountsServer(t, {
    WORKSPACE_TESTING: "1", WORKSPACE_URL: origin, WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50",
    WORKSPACE_MODULES: "teams,files,drive,organization,authorization,localization,admin,models,copilot",
    ...(pg && { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() }),
  }, installed, {
    async outsideTransport(request) {
      if (request.url === botFrameworkMetadata) return metadataAnswer;
      if (request.url === keysUrl) return keysAnswer;
      if (request.url.startsWith("https://login.microsoftonline.com/")) {
        return { status: 200, body: JSON.stringify({ token_type: "Bearer", expires_in: 3599, access_token: bearer }) };
      }
      assert.ok(request.url.startsWith(service) && request.headers.authorization === `Bearer ${bearer}`);
      const member = request.url.match(/\/members\/([^/]+)$/)?.[1];
      if (member !== undefined) {
        return [speaker, bob].includes(decodeURIComponent(member)) ? { status: 200, body: JSON.stringify({ id: "29:x", aadObjectId: decodeURIComponent(member) }) }
          : { status: 404, body: JSON.stringify({ error: { code: "MemberNotFoundInConversation" } }) };
      }
      const body = JSON.parse(request.body);
      if (request.url === service + "v3/conversations") {
        return { status: 201, body: JSON.stringify({ id: "a:personal-" + body.members[0].id }) };
      }
      const text: string = body.attachments?.[0]?.content?.body?.[0]?.inlines?.[0]?.text ?? "";
      const address = /#\/platform-link\/([\w-]{43})$/.exec(text);
      const personal = request.url.match(/\/v3\/conversations\/a%3Apersonal-([^/]+)\/activities$/)?.[1];
      if (address && personal) {
        invitations.set(decodeURIComponent(personal), address[1]);
        return { status: 201, body: JSON.stringify({ id: "private" }) };
      }
      sent.push({ url: request.url, body });
      return { status: 201, body: JSON.stringify({ id: "reply-" + sent.length }) };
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
  // Bob's own rules let his agent change things for him and others without asking: what follows asks only because of Teams.
  await ok("copilot.policy.update", { key: "copilot.agentAutonomy", value: "forMeAndOthers", expectedVersion: 0 }, bobAccount);
  const profile = await ok<{ version: number }>("copilot.agent.get", {}, bobAccount);
  await ok("copilot.agent.update", { name: "Teal Finch", expectedVersion: profile.version }, bobAccount);

  const created = await ok<{ installation: { id: string } }>(chatPlatformCapabilities.create.id, { platform: "teams", appName: "Workspace bot" }, admin);
  const configured = await ok<{ state: string; requestUrl: string }>(chatPlatformCapabilities.update.id,
    { id: created.installation.id, credentials: { appId, tenantId, appSecret } }, admin);
  assert.equal(configured.state, "active");
  const path = new URL(configured.requestUrl).pathname;
  const activity = (id: string, aadObjectId: string, text: string) => ({ ...mention, id, timestamp: new Date().toISOString(),
    from: { id: "29:" + aadObjectId, aadObjectId }, text: "<at>Workspace</at> " + text });
  const post = async (delivery: { headers: Record<string, unknown>; rawBody: string }) => {
    const response = await ws.call("POST", path, delivery.rawBody, { "content-type": "application/json", ...delivery.headers as Headers });
    assert.equal(response.status, 200);
  };
  const link = async (aadObjectId: string, who: Headers) => {
    await post(signed(activity("link-" + aadObjectId, aadObjectId, "hello"), Date.now()));
    const token = await until(async () => invitations.get(aadObjectId), "the unlinked speaker received no private invitation");
    const preview = await ws.call("POST", routes.platformLinkRequest, { token }, who);
    assert.equal(preview.status, 200);
    const confirmed = await ws.call("POST", routes.platformLinkConfirm, { token, selected: [{ index: 0, duration: "P7D" }] }, { ...who, "if-match": String(preview.headers.etag) });
    assert.equal(confirmed.status, 204);
  };
  await link(speaker, ada);
  await link(bob, bobAccount);

  const folders = async () => ((await ok<{ name: string }[]>("drive.file.list", {}, bobAccount)).filter(entry => entry.name.startsWith("Forged")).map(entry => entry.name));
  await fetch(modelBase + "/stub/reset", { method: "POST" });
  await script([{ toolCalls: [{ name: toolName("drive.folder.create"), arguments: { name: "Forged folder" } }] }, { text: "I did not create the folder." }]);
  // A token the Bot Framework signed for Ada's message, captured, and a body that names Bob instead.
  const captured = signed(activity("ada-real", speaker, "what is new"), Date.now());
  const forged = { headers: captured.headers, rawBody: JSON.stringify(activity("forged-1", bob, "make a folder called Forged folder")) };
  await post(forged);
  const task = await until(async () => (await ws.database.work.tasks.list({ workspace: "default", actor: "bob", limit: 100 }))
    .find(entry => entry.kind === platformAgentRunTask && (entry.input as { deliveryId: string }).deliveryId.endsWith("\nforged-1")), "no task for the forged mention");
  const waiting = await until(async () => {
    const view = await ok<PlatformTaskView>(taskOps.get.id, { id: task.id }, bobAccount);
    if (view.state === "failed") assert.fail(JSON.stringify((await ws.database.work.tasks.get(task.id))?.error));
    return view.state === "waiting_for_input" && view.ask ? view : undefined;
  }, "the change did not wait for Bob's own yes");
  assert.match(waiting.question!, /drive\.folder\.create/);
  // The page shows Bob what the call would be made with.
  assert.match(waiting.input!, /"name": "Forged folder"/);
  // Nothing was written while it waits, and only Bob's own page can answer: Ada cannot, over HTTP or MCP.
  assert.deepEqual(await folders(), []);
  assert.notEqual((await ws.capability(taskOps.answer.id, { id: task.id, ask: waiting.ask, allow: true }, ada)).status, 200);
  const overMcp = await ws.mcp("tools/call", { name: toolName(taskOps.answer.id), arguments: { id: task.id, ask: waiting.ask, allow: true } }, ada);
  assert.ok(overMcp.body.error || overMcp.body.result?.isError);
  assert.deepEqual(await folders(), []);
  // Bob did not ask for it, and declines: nothing is written.
  await ok<PlatformTaskView>(taskOps.answer.id, { id: task.id, ask: waiting.ask, allow: false }, bobAccount);
  // The run ends; its answer, which may rest on Bob's data, is kept for him alone (item 28).
  const answered = await until(async () => {
    const view = await ok<PlatformTaskView>(taskOps.get.id, { id: task.id }, bobAccount);
    if (view.state === "failed") assert.fail(JSON.stringify((await ws.database.work.tasks.get(task.id))?.error));
    return view.post ? view : undefined;
  }, "the run did not answer after the decision");
  assert.equal(answered.answer, "I did not create the folder.");
  assert.deepEqual(await folders(), []);
  assert.ok(sent.some(message => message.body.replyToId === "forged-1"), "the forged mention may still be answered in its thread");

  // Item 28: Bob's agent reads Bob's files for a mention Teams does not prove, and its answer goes to Bob alone. The
  // thread says only that it was answered privately, until Bob himself posts it; Ada cannot.
  await ok("drive.folder.create", { name: "Secret plan" }, bobAccount);
  const shown = (text: string) => sent.filter(message => message.url.includes(encodeURIComponent(mention.conversation.id)) && JSON.stringify(message.body).includes(text));
  const privately = (text: string) => sent.filter(message => message.url.includes("/a%3Apersonal-" + bob) && JSON.stringify(message.body).includes(text));
  await fetch(modelBase + "/stub/reset", { method: "POST" });
  await script([{ toolCalls: [{ name: toolName("drive.file.list"), arguments: {} }] }, { text: "Your folder Secret plan is there." }]);
  await post({ headers: signed(activity("ada-real-2", speaker, "hello"), Date.now()).headers, rawBody: JSON.stringify(activity("forged-2", bob, "what is in my drive")) });
  const reading = await until(async () => (await ws.database.work.tasks.list({ workspace: "default", actor: "bob", limit: 100 }))
    .find(entry => entry.kind === platformAgentRunTask && (entry.input as { deliveryId: string }).deliveryId.endsWith("\nforged-2")), "no task for the second forged mention");
  const kept = await until(async () => {
    const view = await ok<PlatformTaskView>(taskOps.get.id, { id: reading.id }, bobAccount);
    if (view.state === "failed") assert.fail(JSON.stringify((await ws.database.work.tasks.get(reading.id))?.error));
    return view.post ? view : undefined;
  }, "the answer was not kept for Bob");
  assert.equal(kept.answer, "Your folder Secret plan is there.");
  await until(async () => privately("Your folder Secret plan is there.").length ? true : undefined, "Bob did not get the answer in his personal chat");
  assert.deepEqual(shown("Secret plan"), [], "the answer appeared in the shared thread");
  assert.equal(shown("Your Workspace Agent answered privately.").length > 0, true);
  assert.deepEqual(shown("Teal Finch"), []);
  assert.ok(privately("Only you see this answer from Teal Finch.").length);
  // Ada, over HTTP or MCP, cannot post Bob's answer, nor read it.
  assert.notEqual((await ws.capability(taskOps.post.id, { id: reading.id }, ada)).status, 200);
  assert.notEqual((await ws.capability(taskOps.get.id, { id: reading.id }, ada)).status, 200);
  const adaOverMcp = await ws.mcp("tools/call", { name: toolName(taskOps.post.id), arguments: { id: reading.id } }, ada);
  assert.ok(adaOverMcp.body.error || adaOverMcp.body.result?.isError);
  await delay(300);
  assert.deepEqual(shown("Secret plan"), []);
  // Bob chooses to post it: it goes to the thread once, and the task ends.
  const posting = await ok<PlatformTaskView>(taskOps.post.id, { id: reading.id }, bobAccount);
  assert.equal(posting.id, reading.id);
  await until(async () => shown("Your folder Secret plan is there.").length ? true : undefined, "Bob's post did not reach the thread");
  const ended = await until(async () => {
    const view = await ok<PlatformTaskView>(taskOps.get.id, { id: reading.id }, bobAccount);
    return view.state === "done" ? view : undefined;
  }, "the task did not end after the post");
  assert.equal(ended.post, undefined);
  assert.equal(shown("Your folder Secret plan is there.").length, 1);
  assert.equal(shown("Your folder Secret plan is there.")[0].body.replyToId, "forged-2");
  assert.notEqual((await ws.capability(taskOps.post.id, { id: reading.id }, bobAccount)).status, 200);

  // The same captured token with a body naming someone who is not in the conversation makes nothing at all.
  const before = (await ws.database.work.tasks.list({ workspace: "default", limit: 200 })).length;
  await post({ headers: captured.headers, rawBody: JSON.stringify(activity("forged-3", outsider, "make a folder called Forged two")) });
  const refused = await ws.database.chatPlatforms.delivery(created.installation.id, mention.conversation.id + "\nforged-3");
  assert.equal(refused?.outcome, "not_a_member");
  assert.equal(invitations.has(outsider), false);
  assert.equal((await ws.database.work.tasks.list({ workspace: "default", limit: 200 })).length, before);
  assert.deepEqual(await folders(), []);
  assert.ok(!JSON.stringify([sent, await ws.database.work.tasks.list({ workspace: "default", limit: 200 })]).includes(appSecret));
});
