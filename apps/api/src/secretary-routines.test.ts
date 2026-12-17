import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import type { FlowDocument } from "@open-workspace/automation-server/flows";
import { copilotScenario } from "./copilot-testing.ts";
import { accountsServer, turnOnWithDefaults } from "./testing.ts";

interface Notice { id: string; report?: { id: string }; followup?: { item: string; excerpt: string; recipients: string[] } }

copilotScenario("an employee schedules one private weekly report and reviews a sourced mail follow-up before one exact reply", async (t, db) => {
  const { startModelStub, STUB_KEY } = await import(new URL("../../../tests/support/model-stub.mjs", import.meta.url).href);
  const model = await startModelStub();
  t.after(() => model.close());
  const secret = "secretary-local-test";
  const mailProc = spawn(process.execPath, [fileURLToPath(new URL("../../../tests/support/native-mail-server.mjs", import.meta.url))], {
    env: { ...process.env, PORT: "0", NATIVE_MAIL_SEED: "1", NATIVE_MAIL_SECRET: secret }, stdio: ["ignore", "pipe", "inherit"],
  });
  t.after(async () => { const closed = once(mailProc, "exit"); mailProc.kill(); await closed; });
  const [line] = await once(createInterface({ input: mailProc.stdout! }), "line") as [string];
  const url = /http:\/\/\S+/.exec(line)![0];
  const app = await accountsServer(t, { ...db, WORKSPACE_TESTING: "1", WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50",
    WORKSPACE_MODULES: "files,drive,office,organization,authorization,admin,automation,localization,calendar,todos,models,modelsfixture,copilot,mail,notifications" });
  const admin = await app.person("admin", "owner"), alice = await app.person("alice", "member"), bob = await app.person("bob", "member");
  await app.database.accounts.addAdministrator("admin@example.com", Date.now());
  await app.database.accounts.claimAdministrator("admin@example.com", "admin");
  const ok = async (id: string, input: object = {}, headers = bob) => {
    const answer = await app.capability(id, input, headers);
    assert.equal(answer.status, 200, id + ": " + JSON.stringify(answer.body));
    return answer.body;
  };
  const connection = await ok("models.connection.create", { preset: "openai-compatible", name: "Secretary test", address: `http://127.0.0.1:${model.port}/v1`, key: STUB_KEY }, admin);
  await ok("models.connection.test", { id: connection.id }, admin);
  for (const [kind, name] of [["chat", "gpt-4.1"], ["fast", "gpt-4.1-mini"]])
    await ok("models.default.set", { kind, model: { connection: connection.id, model: name } }, admin);
  await turnOnWithDefaults((id, input) => app.capability(id, input, admin));
  await ok("copilot.agent.get");
  for (const [setting, value] of [["mode", "test"], ["url", url], ["secret", secret]])
    await ok("admin.setting.change", { key: "mail.native." + setting, value, expectedVersion: 0 }, admin);
  const bobBox = "bob@openworkspace.test", aliceBox = "alice@openworkspace.test";
  for (const [user, address] of [["alice", aliceBox], ["bob", bobBox]])
    await ok("mail.admin.binding.set", { user, address, bound: true }, admin);
  const script = async (excerpt: string, reply: string) => {
    const answer = await fetch(`http://127.0.0.1:${model.port}/stub/script`, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-4.1-mini", responses: [{ prompt: excerpt, text: JSON.stringify({ excerpt, reply }) }] }) });
    assert.ok(answer.ok);
  };
  const templates = (await ok("automation.template.list")).templates as { id: string; definition?: FlowDocument; missing?: string[] }[];
  async function enable(id: string, schedule?: FlowDocument["schedule"]) {
    const template = templates.find(row => row.id === id);
    assert.ok(template?.definition, JSON.stringify(template?.missing));
    const flow = await ok("automation.flow.create", { definition: { ...template.definition, ...(schedule && { schedule }) } });
    await ok("automation.flow.turnon", { id: flow.id, revision: flow.draftRevision });
    return flow.id as string;
  }
  const weekly = await enable("personal-weekly-report"), followups = await enable("personal-mail-followups");
  assert.notEqual((await app.capability("automation.flow.run", { id: weekly, mode: "live" }, alice)).status, 200);
  async function run(flow: string) {
    const started = await ok("automation.flow.run", { id: flow, mode: "live" });
    await t.waitFor(async () => {
      const ended = await ok("automation.run.get", { id: started.run });
      assert.equal(ended.state, "done", JSON.stringify(ended.error ?? ended.steps));
      assert.doesNotMatch(JSON.stringify(ended.steps), /rollout checklist|estimated date/);
    }, { timeout: 15000 });
  }
  const notices = async () => (await ok("copilot.agent.conversation.get")).notices as Notice[];
  const zone = new Date().getUTCHours() < 12 ? "Asia/Tokyo" : "America/New_York";
  const hours = (start: string, end: string) => ({ timeZone: zone, workingDays: [1, 2, 3, 4, 5, 6, 7], hours: [{ start, end }], holidays: [], exceptions: [] });
  await ok("calendar.workinghours.save", { rules: hours("00:00", "00:01"), expectedVersion: 0 });
  await run(weekly);
  assert.equal((await notices()).filter(note => note.report).length, 0);
  await ok("calendar.workinghours.save", { rules: hours("00:00", "23:59"), expectedVersion: 1 });
  await ok("todos.item.create", { title: "Review rollout checklist" });
  const finished = await ok("todos.item.create", { title: "Prepare estimates" });
  await ok("todos.item.complete", { item: finished.id });
  const reopened = await ok("todos.item.create", { title: "Recheck the order" });
  await ok("todos.item.complete", { item: reopened.id });
  await ok("todos.item.reopen", { item: reopened.id });
  await ok("todos.item.create", { title: "Alice private budget" }, alice);
  await ok("office.document.create", { kind: "doc", name: "Release evidence", text: "Reviewed" });
  // A seven-day interval after completion runs immediately when armed, then waits seven days.
  // This first delivery comes from the scheduler's real timer, without a manual flow.run.
  await enable("personal-weekly-report", { after: "P7D" });
  await t.waitFor(async () => assert.equal((await notices()).filter(note => note.report).length, 1), { timeout: 20000 });
  await Promise.all([run(weekly), run(weekly)]);
  assert.equal((await notices()).filter(note => note.report).length, 1);
  const report = (await notices()).find(note => note.report)!.report!;
  const reportText = await ok("office.doc.read", { id: report.id });
  for (const text of ["Review rollout checklist", "Prepare estimates", "Release evidence"]) assert.ok(reportText.includes(text), reportText);
  assert.ok(reportText.includes("Prepare estimates · #/tasks/item/" + finished.id), reportText);
  assert.ok(reportText.indexOf("Prepare estimates") < reportText.indexOf("Open tasks"), reportText);
  assert.ok(reportText.indexOf("Recheck the order") > reportText.indexOf("Open tasks"), reportText);
  assert.equal(reportText.match(/Recheck the order/g)?.length, 1);
  assert.ok(reportText.indexOf("Supporting context") > reportText.indexOf("Open tasks"), reportText);
  assert.ok(reportText.indexOf("Release evidence") > reportText.indexOf("Supporting context"), reportText);
  assert.ok(!reportText.includes("Alice private budget"));
  assert.notEqual((await app.capability("office.doc.read", { id: report.id }, alice)).status, 200);
  const read = await app.mcp("tools/call", { name: "office_doc_read", arguments: { id: report.id } }, bob);
  assert.ok(!read.body.result?.isError && JSON.stringify(read.body.result).includes("Review rollout checklist"));

  const request = "Could you send the estimated date?";
  const raw = [
    "From: intake@openworkspace.test",
    `To: ${bobBox}`,
    "Cc: other@openworkspace.test",
    `Reply-To: ${aliceBox}`,
    "Subject: Release estimate",
    "Date: Fri, 11 Dec 2026 10:00:00 +0000",
    "Message-ID: <secretary-release-estimate@openworkspace.test>",
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=UTF-8",
    "",
    request,
    "",
  ].join("\r\n");
  const injected = await fetch(`${url}/internal/v1/inbound/receive`, {
    method: "POST",
    headers: { authorization: `Bearer ${secret}`, "content-type": "application/json", "x-workspace-id": "default" },
    body: JSON.stringify({ workspaceId: "default", address: bobBox, rawBase64: Buffer.from(raw, "utf8").toString("base64") }),
  });
  assert.equal(injected.status, 200, await injected.text());
  await script(request, "I will check the estimate.");
  await Promise.all([run(followups), run(followups)]);
  await t.waitFor(async () => {
    const found = (await notices()).filter(note => note.followup);
    if (!found.length) {
      const tasks = await ok("workspace.task.list", { limit: 35 }) as { kind: string; state: string; error?: unknown }[];
      const inbox = await ok("mail.message.search", { mailbox: bobBox, folder: "inbox" });
      const calls = await (await fetch(`http://127.0.0.1:${model.port}/stub/requests`)).json() as { path: string; model?: string }[];
      assert.fail(JSON.stringify({ tasks: tasks.filter(task => task.kind.startsWith("copilot.routine")).map(({ state, error }) => ({ state, error })), mail: inbox.messages, models: calls.filter(call => call.path.includes("chat")).map(call => call.model) }));
    }
    assert.equal(found.length, 1);
  }, { timeout: 10000 });
  const note = (await notices()).find(entry => entry.followup)!;
  assert.deepEqual(note.followup!.recipients, [aliceBox]);
  assert.equal(note.followup!.excerpt, request);
  assert.equal((await ok("todos.item.get", { item: note.followup!.item })).state, "pending");
  const body = { notice: note.id, text: "The estimated date is Friday.\n" + "Reviewed in detail. ".repeat(35) + "The final copy is attached separately.", recipients: [aliceBox] };
  const oversize = await app.capability("copilot.agent.followup.reply", { ...body, text: '"'.repeat(4000) }, bob);
  assert.equal(oversize.status, 400);
  assert.match(oversize.body.message, /Shorten/);
  assert.ok(!(await ok("workspace.request.list", { role: "decider" })).some((entry: { capability?: string }) => entry.capability === "mail.message.reply"));
  assert.notEqual((await app.capability("copilot.agent.followup.reply", body, alice)).status, 200);
  assert.notEqual((await app.capability("copilot.agent.followup.reply", { ...body, recipients: ["elsewhere@example.test"] }, bob)).status, 200);
  const privateReply = await app.mcp("tools/call", { name: "copilot_agent_followup_reply", arguments: body }, bob);
  assert.ok(privateReply.body.error || privateReply.body.result?.isError, "the employee requests approval in their own private session");
  const asked = await ok("copilot.agent.followup.reply", body);
  const review = await ok("workspace.request.get", { id: asked.request });
  assert.equal(review.state, "waiting");
  assert.equal(review.input.text, body.text);
  assert.deepEqual(review.shown.recipients, [aliceBox]);
  const sent = async () => (await ok("mail.message.search", { mailbox: bobBox, folder: "sent", subject: "Release estimate" })).total;
  assert.equal(await sent(), 0);
  // Older confirmations kept an oversized reply's fingerprint without its displayable input.
  const originalRequest = await app.database.work.requests.get(asked.request);
  assert.ok(originalRequest);
  const legacy = await app.database.work.requests.add({ ...originalRequest, id: "legacy-" + originalRequest.id,
    key: "legacy:" + originalRequest.key, input: undefined, task: undefined });
  assert.equal((await ok("workspace.request.get", { id: legacy.id })).mayDecide, true);
  assert.equal((await app.capability("workspace.request.decide", { id: legacy.id, decision: "approve" }, alice)).status, 404);
  const attempt = await app.capability("workspace.request.decide", { id: legacy.id, decision: "approve" }, bob);
  assert.equal(attempt.status, 412);
  assert.equal(attempt.body.code, "precondition_failed");
  assert.equal((await ok("workspace.request.get", { id: legacy.id })).state, "waiting");
  assert.equal((await ok("workspace.request.decide", { id: legacy.id, decision: "decline" })).state, "declined");
  assert.equal(await sent(), 0);
  await ok("workspace.request.decide", { id: asked.request, decision: "approve" });
  await ok("workspace.request.decide", { id: asked.request, decision: "approve" });
  await t.waitFor(async () => assert.equal(await sent(), 1), { timeout: 20000 });
  assert.equal((await notices()).filter(entry => entry.followup).length, 0);
  await run(followups);
  assert.equal((await ok("todos.item.list", { view: "pending" })).items.filter((item: { title: string }) => item.title === request).length, 1);
  assert.equal(await sent(), 1);

  const promise = "I will send the signed report tomorrow.";
  await ok("mail.message.send", { mailbox: bobBox, to: [aliceBox], subject: "My promise", text: promise });
  await script(promise, "");
  await run(followups);
  await t.waitFor(async () => assert.ok((await notices()).some(entry => entry.followup?.excerpt === promise)), { timeout: 15000 });
  const promised = (await notices()).find(entry => entry.followup?.excerpt === promise)!.followup!;
  assert.deepEqual(promised.recipients, []);
  await ok("todos.item.dismiss", { item: promised.item });
  await run(followups);
  assert.ok(!(await ok("todos.item.list", { view: "pending" })).items.some((item: { title: string }) => item.title === promise));
  assert.ok(!(await notices()).some(entry => entry.followup?.excerpt === promise));

  const latest = "Please share Tuesday's progress.";
  await ok("mail.message.send", { mailbox: aliceBox, to: [bobBox], subject: "Status request", text: latest }, alice);
  await script(latest, "I can check.");
  await run(followups);
  await t.waitFor(async () => assert.ok((await notices()).some(entry => entry.followup?.excerpt === latest)), { timeout: 15000 });
  const pending = (await notices()).find(entry => entry.followup?.excerpt === latest)!;
  const stale = await ok("copilot.agent.followup.reply", { notice: pending.id, recipients: [aliceBox], text: "Proposed status update." });
  const original = (await ok("mail.message.search", { mailbox: bobBox, folder: "inbox", subject: "Status request" })).messages[0].id;
  await ok("mail.message.reply", { mailbox: bobBox, message: original, text: "I already answered personally." });
  await ok("workspace.request.get", { id: stale.request });
  await ok("workspace.request.decide", { id: stale.request, decision: "approve" });
  await t.waitFor(async () => assert.equal((await ok("workspace.task.get", { id: stale.task })).state, "failed"), { timeout: 15000 });
  assert.equal((await ok("mail.message.search", { mailbox: aliceBox, folder: "inbox", subject: "Status request" }, alice)).total, 1);
  assert.ok(!(await notices()).some(entry => entry.followup?.excerpt === latest));
});
