import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import type { FlowDecision, FlowDiscover, FlowDocument, FlowRunView } from "@open-workspace/automation-server/flows";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer, bearer, turnOnWithDefaults } from "./testing.ts";

for (const engine of ["sqlite", "postgres"] as const) test(engine + ": an authorized organization flow posts only its human-reviewed text to the approved Chat space", async t => {
  const { createHomeserver } = await import(new URL("../../../tests/support/matrix-homeserver.mjs", import.meta.url).href);
  const key = "internal-announcement-test-key";
  const matrix = createHomeserver({ jwtKey: key, jwtIssuer: "open-workspace", jwtAudience: "open-workspace-chat", serverName: "chat.test" });
  const port = await matrix.listen(0);
  t.after(() => matrix.close());
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  const site = await accountsServer(t, { WORKSPACE_TESTING: "1", WORKSPACE_MODULES: "organization,authorization,admin,localization,files,drive,office,chat,notifications,automation,models,copilot",
    WORKSPACE_CHAT_MATRIX_URL: "http://127.0.0.1:" + port, WORKSPACE_CHAT_MATRIX_JWT_KEY: key, WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50",
    ...(pg ? { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() } : {}) }).finally(() => { if (pg) t.after(() => pg.stop()); });
  const admin = await site.person("ada", "owner"), reviewer = await site.person("bob", "member"), colleague = await site.person("carol", "member");
  const ok = async (id: string, input: object, who = admin) => {
    const out = await site.capability(id, input, who);
    assert.equal(out.status, 200, id + ": " + JSON.stringify(out.body));
    return out.body;
  };
  const secondAdmin = await site.person("grace", "admin");
  const { account, credential } = await ok("identity.serviceaccount.create", { name: "Atlas", responsible: "bob", purpose: "Post reviewed announcements" });
  const room = await ok("chat.conversation.create", { kind: "space", name: "All hands", people: ["bob"] });
  const other = await ok("chat.conversation.create", { kind: "space", name: "Other space", people: ["bob"] });
  const grant = { account: account.id, conversation: room.id, enabled: true };
  assert.equal((await site.capability("chat.announcement.publisher", grant, colleague)).status, 403);
  await ok("chat.announcement.publisher", grant);
  const signedIn = await site.token({ grant_type: "client_credentials", client_id: account.id, client_secret: credential.secret });
  assert.equal(signedIn.status, 200);
  const service = bearer(signedIn.body.access_token);
  const personal = await ok("drive.folder.create", { name: "Private colleague folder" }, colleague);
  for (const [id, args] of [
    ["drive.file.read", { id: personal.id }],
    ["chat.message.list", { conversation: room.id }],
    ["chat.message.send", { conversation: room.id, text: "Direct publication is unavailable" }],
  ] as const) assert.ok([403, 404].includes((await site.capability(id, args, service)).status), id);
  const { startModelStub } = await import(new URL("../../../tests/support/model-stub.mjs", import.meta.url).href);
  const model = await startModelStub();
  t.after(() => model.close());
  await site.database.accounts.addAdministrator("ada@example.com", Date.now());
  await site.database.accounts.claimAdministrator("ada@example.com", "ada");
  const connection = await ok("models.connection.create", { preset: "openai-compatible", name: "Organization writer", address: model.url, key: model.key });
  assert.equal((await ok("models.connection.test", { id: connection.id })).ok, true);
  await ok("models.default.set", { kind: "chat", model: { connection: connection.id, model: "gpt-4.1" } });
  assert.deepEqual(await turnOnWithDefaults((id, args) => site.capability(id, args, admin), ["automation.aiSteps"]), ["automation.aiSteps"]);
  const { templates }: FlowDiscover = await ok("automation.template.list", {});
  const def = templates.find(t => t.id === "reviewed-announcement")?.definition;
  assert.ok(def);
  assert.deepEqual(def.schedule, { cron: "0 9 * * 1" });
  const text = "The synthetic internal briefing starts at nine.";
  const goal = "Get the team ready for the internal briefing at nine. Announce the time in one sentence.";
  const script = await fetch(`http://127.0.0.1:${model.port}/stub/script`, { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: "gpt-4.1", responses: Array.from({ length: 12 }, () => ({ text: JSON.stringify({ text }) })) }) });
  assert.ok(script.ok);
  async function make(conversation: string, schedule = def!.schedule) {
    const definition: FlowDocument = structuredClone(def!);
    definition.schedule = schedule;
    const draft = definition.do[0].draft;
    const publish = definition.do[1].announcement;
    assert.ok("call" in draft && "call" in publish);
    draft.with = { ...draft.with, material: goal };
    publish.with = { ...publish.with, conversation };

    const flow = await ok("automation.flow.create", { definition });
    await ok("automation.flow.turnon", { id: flow.id, revision: flow.draftRevision, serviceAccount: account.id, taskOwner: "bob" });
    return flow.id;
  }
  const start = async (id: string): Promise<string> => (await ok("automation.flow.run", { id, mode: "live" })).run;
  async function finish(id: string): Promise<FlowRunView> {
    const end = Date.now() + 20_000;
    do {
      const run = await ok("automation.run.get", { id });
      if (["done", "failed", "cancelled"].includes(run.state)) return run;
      await wait(40);
    } while (Date.now() < end);
    assert.fail("Announcement run did not finish.");
  }
  async function nextDecision(flow: string, runId?: string, who = reviewer, expected = ["bob"]) {
    const end = Date.now() + 20_000;
    do {
      const decisions: FlowDecision[] = await ok("automation.decision.list", {}, who);
      const decision = decisions.find(d => d.state === "pending" && d.flow === flow && (!runId || d.run === runId));
      if (decision) {
        assert.ok(decision.message.endsWith(text) && decision.message.includes(room.id));
        assert.deepEqual(decision.approvers.map(person => person.id).sort(), expected);
        return decision;
      }
      const runs: { id: string; state: string }[] = await ok("automation.run.list", { flow, format: "document" });
      const run = runs.find(entry => !runId || entry.id === runId);
      if (run && ["failed", "done", "cancelled"].includes(run.state)) {
        const view = await ok("automation.run.get", { id: run.id });
        assert.fail(JSON.stringify(view));
      }
      await wait(50);
    } while (Date.now() < end);
    assert.fail("The organization announcement did not request a review.");
  }
  const flow = await make(room.id);
  const request = async () => nextDecision(flow, await start(flow));
  const messages = async (conversation = room.id) => (await ok("chat.message.list", { conversation })).messages.filter((m: { text: string }) => m.text === text);
  // An interval starter runs once at turn-on, without an HTTP or MCP caller starting it.
  await ok("localization.preferences.update", { changes: { uiLocale: { value: "zh-CN", expectedVersion: 0 } } }, reviewer);
  const scheduled = await make(room.id, { after: "P7D" });
  const first = await nextDecision(scheduled);
  assert.equal(first.requirePerson, true);
  assert.match(first.message, /当前的 2 位成员/);
  assert.ok(first.message.endsWith(text));
  const writes = (await (await fetch(`http://127.0.0.1:${model.port}/stub/requests`)).json() as { path: string; tools: string[]; messages: { content: string }[] }[])
    .filter(request => request.path === "/v1/chat/completions" && request.messages.some(message => message.content.includes(goal)));
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0].tools, []);
  const usage = await ok("models.usage.list", { use: "automation.step", outcome: "done" });
  assert.deepEqual(usage.map((record: { actor: { kind: string; id: string } }) => [record.actor.kind, record.actor.id]), [["service", account.id]]);
  const notifications = async (who: typeof reviewer) => (await ok("notifications.notification.list", {}, who)).notifications;
  const alert = (items: { link?: string }[]) => items.find(item => item.link === "/#/flows/activity");
  const reviewAlert = alert(await notifications(reviewer));
  assert.ok(reviewAlert);
  assert.equal(JSON.stringify(reviewAlert).includes(text), false, "the notification does not distribute the announcement text");
  assert.equal(alert(await notifications(colleague)), undefined);
  assert.deepEqual(await messages(), []);
  const answer = { id: first.id, approved: true };
  const app = await site.app("Reviewer's assistant", reviewer, "read write");
  assert.equal((await site.capability("automation.decision.answer", answer, colleague)).status, 404);
  let delegated = await site.capability("automation.decision.answer", answer, app.headers);
  if (await site.confirm(delegated.body, reviewer)) delegated = await site.capability("automation.decision.answer", answer, app.headers);
  assert.equal(delegated.status, 403);
  assert.match(delegated.body.message, /named person/i);
  assert.notEqual((await site.capability("automation.announcement.review", { conversation: room.id, text }, reviewer)).status, 200);
  const direct = (await site.mcp("tools/call", { name: "automation_announcement_review", arguments: { conversation: room.id, text } }, app.headers)).body;
  assert.ok(direct.error || direct.result.isError);
  await ok("automation.decision.answer", answer, reviewer);
  assert.equal((await finish(first.run)).state, "done");
  const sent = await messages();
  assert.equal(sent.length, 1);
  assert.deepEqual([sent[0].sender.kind, sent[0].sender.id, sent[0].sender.name], ["app", account.id, "Atlas"]);
  assert.equal(sent[0].sender.organizationAgent, true);
  assert.equal((await site.capability("automation.decision.answer", answer, reviewer)).status, 409);

  const declined = await request();
  await ok("automation.decision.answer", { id: declined.id, approved: false }, reviewer);
  assert.equal((await finish(declined.run)).state, "done");
  const changed = await request();
  await ok("chat.member.add", { conversation: room.id, people: ["carol"] });
  await ok("automation.decision.answer", { id: changed.id, approved: true }, reviewer);
  assert.equal((await finish(changed.run)).state, "failed", "new recipients need a new review");
  const revoked = await request();
  await ok("chat.announcement.publisher", { ...grant, enabled: false });
  await ok("automation.decision.answer", { id: revoked.id, approved: true }, reviewer);
  assert.equal((await finish(revoked.run)).state, "failed");
  assert.equal((await finish(await start(await make(other.id)))).state, "failed");
  await ok("chat.announcement.publisher", grant);
  const transfer = await request();
  const changedAccount = await ok("identity.serviceaccount.update", { id: account.id, expectedVersion: account.version, responsible: "carol" });
  await ok("automation.decision.answer", { id: transfer.id, approved: true }, reviewer);
  assert.equal((await finish(transfer.run)).state, "done", "changing the credential custodian leaves the task appointment intact");
  const route = await request();
  const assignment = { id: flow, serviceAccount: account.id };
  await ok("automation.flow.taskowner.set", { ...assignment, taskOwner: null, expectedVersion: 1 });
  assert.equal((await site.capability("automation.decision.answer", { id: route.id, approved: true }, reviewer)).status, 404);
  for (const who of [admin, secondAdmin]) {
    const redirected = await nextDecision(flow, route.run, who, ["ada", "grace"]);
    assert.equal(route.id, redirected.id);
    const until = Date.now() + 6000;
    while (!alert(await notifications(who)) && Date.now() < until) await wait(35);
    assert.ok(alert(await notifications(who)), "the newly responsible administrator receives an inbox alert");
  }
  const decisions = await Promise.all([admin, secondAdmin].map(who => site.capability("automation.decision.answer", { id: route.id, approved: true }, who)));
  assert.equal(decisions.filter(res => res.status === 200).length, 1);
  assert.equal((await finish(route.run)).state, "done");
  await ok("automation.flow.taskowner.set", { ...assignment, taskOwner: "bob", expectedVersion: 2 });
  const restored = await ok("identity.serviceaccount.update", { id: account.id, expectedVersion: changedAccount.version, responsible: "bob" });
  const narrowed = await request();
  const readOnly = await ok("identity.serviceaccount.update", { id: account.id, expectedVersion: restored.version, scopes: ["read"] });
  assert.equal((await site.capability("automation.decision.answer", { id: narrowed.id, approved: true }, reviewer)).status, 404,
    "a service without write access cannot obtain a human publication decision");
  const writable = await ok("identity.serviceaccount.update", { id: account.id, expectedVersion: readOnly.version, scopes: ["read", "write"] });
  await ok("automation.decision.answer", { id: narrowed.id, approved: false }, reviewer);
  await finish(narrowed.run);
  const disabled = await request();
  await ok("identity.serviceaccount.update", { id: account.id, expectedVersion: writable.version, state: "disabled" });
  assert.equal((await site.capability("automation.decision.answer", { id: disabled.id, approved: true }, reviewer)).status, 404);
  assert.equal((await messages()).length, 3);
  assert.deepEqual(await messages(other.id), []);
});
