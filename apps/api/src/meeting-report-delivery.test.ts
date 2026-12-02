import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { flowDslVersion, type FlowRunView } from "@open-workspace/automation-server/flows";
import type { NotificationView } from "@open-workspace/core/notification";
import { authorizationDetailType } from "@open-workspace/core/grant";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { EVENTS, type Events } from "@open-workspace/server-core/events";
import { TASKS, type Tasks } from "@open-workspace/server-core/tasks";
import { configureMinutes } from "./minutes.testing.ts";
import { installed } from "./modules.ts";
import { accountsServer, turnOnWithDefaults } from "./testing.ts";

for (const engine of ["sqlite", "postgres"] as const) test(engine + ": Bob accepts his meeting report and the designated reviewer sends that exact version to the internal inbox", { timeout: 180_000 }, async t => {
  const { startModelStub } = await import(new URL("../../../tests/support/model-stub.mjs", import.meta.url).href);
  const { weeklyReportActions } = await import(new URL("../../../tests/support/weekly-report-actions.ts", import.meta.url).href);
  const { firstDayInbox } = await import(new URL("../../../tests/support/first-day-inbox.ts", import.meta.url).href);
  const stub = await startModelStub();
  t.after(() => stub.close());
  const inbox = await firstDayInbox();
  t.after(() => inbox.stop());
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  let events!: Events, tasks!: Tasks;
  const modules = installed.map(module => module.manifest.id !== "automation" ? module : { ...module, start(...args: Parameters<typeof module.start>) {
    events = args[1].get(EVENTS); tasks = args[1].get(TASKS);
    return module.start(...args);
  } });
  const app = await accountsServer(t, { WORKSPACE_TESTING: "1", WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "600000",
    WORKSPACE_MODULES: "organization,authorization,admin,localization,files,drive,exchange,office,rtc,meet,recording,transcription,models,minutes,todos,calendar,automation,copilot,notifications,mail,sites",
    WORKSPACE_SITES_ORIGIN: "http://sites.localhost:4998",
    ...(pg && { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() }),
  }, modules).finally(() => { if (pg) t.after(() => pg.stop()); });
  const ada = await app.person("ada", "owner", "default", 600_000), bob = await app.person("bob", "member", "default", 600_000), grace = await app.person("grace", "member", "default", 600_000);
  await app.database.accounts.addAdministrator("ada@example.com", Date.now());
  await app.database.accounts.claimAdministrator("ada@example.com", "ada");
  async function ok(id: string, input: object, who = ada) {
    const response = await app.capability(id, input, who);
    assert.equal(response.status, 200, id + ": " + JSON.stringify(response.body));
    return response.body;
  }
  // Control the real queues so an owner can change after a decision and before its side effect.
  async function tick() { await events.dispatch(); await tasks.tick(); }
  async function until(check: () => Promise<void>) {
    await t.waitFor(async () => { await tick(); await check(); }, { timeout: 45_000, interval: 60 });
  }
  const asAdmin = (id: string, input: object) => app.capability(id, input, ada);
  await configureMinutes(asAdmin, stub);
  const [connection] = await ok("models.connection.list", {});
  await ok("models.default.set", { kind: "fast", model: { connection: connection.id, model: "gpt-4.1-mini" } });
  const enabled = await turnOnWithDefaults(asAdmin, ["copilot.assistant", "copilot.agentWork"]);
  assert.ok(enabled.includes("copilot.agentWork"));
  const own = await ok("copilot.agent.get", {}, bob);
  const face = { shape: "mug", color: "#14b3a5", eyes: "#202124" };
  const secretary = await ok("copilot.agent.update", { name: "Juniper", face, expectedVersion: own.version }, bob);
  assert.deepEqual(secretary.face, face);
  const template = (await ok("automation.template.list", {})).templates.find((entry: { id: string }) => entry.id === "meeting-action-tasks");
  const intake = await ok("automation.flow.create", { definition: template.definition });
  await ok("automation.flow.turnon", { id: intake.id, revision: intake.draftRevision });
  const { recording, script } = await weeklyReportActions(app.database, app.data, "ada", "default", stub.port);
  const { transcript } = await ok("transcription.transcript.create", { recording });
  await until(async () => assert.equal((await ok("transcription.transcript.get", { transcript })).state, "ready"));
  const { summary } = await ok("minutes.summary.generate", { transcript });
  const pending = async (who: typeof ada) => (await ok("todos.item.list", { view: "pending" }, who)).items;
  await until(async () => assert.equal((await pending(bob)).length, 1));
  const [report] = await pending(bob), [forecast] = await pending(ada);
  assert.deepEqual([report.owner.id, report.due.date, forecast.owner.id, forecast.title], ["bob", "2026-12-04", "ada", "Prepare the staffing forecast"]);
  const minutes = await ok("minutes.summary.get", { summary });
  await ok("minutes.summary.share", { summary, expectedRevision: minutes.revision, user: "bob", shared: true });
  const item = { item: report.id };
  const read = () => ok("todos.item.get", item, bob);
  const source = (await read()).source;
  assert.deepEqual([source.id, source.anchor.at, source.available], [summary, 1000, true]);
  const passage = (await ok("transcription.transcript.get", { transcript }, bob)).segments.find((entry: { startMs: number }) => entry.startMs === source.anchor.at);
  assert.equal(passage?.text, "Bob will deliver the weekly report by Friday.");
  await ok("todos.item.confirm", { ...item, title: "Prepare the weekly report" }, bob);
  await ok("todos.item.schedule", { ...item, start: "2026-12-03T14:00", end: "2026-12-03T15:00", timeZone: "UTC" }, bob);
  const planned = await read();
  assert.deepEqual([planned.planned.start.slice(0, 16), planned.due.date], ["2026-12-03T14:00", "2026-12-04"]);

  const { account } = await ok("identity.serviceaccount.create", { name: "Operations", responsible: "grace", purpose: "Deliver reviewed meeting reports" });
  await ok("identity.serviceaccount.update", { id: account.id, expectedVersion: account.version, name: "Cedar",
    agentProfile: { face: { ...face, color: "#f2384b" }, persona: "precise" } });
  for (const [name, value] of [["mode", "test"], ["url", inbox.url], ["secret", inbox.secret]]) {
    await ok("admin.setting.change", { key: "mail.stalwart." + name, value, expectedVersion: 0 });
  }
  const sender = "alice@openworkspace.test", recipient = "bob@openworkspace.test", subject = "Accepted weekly report";
  await ok("mail.admin.binding.set", { serviceAccount: account.id, address: sender, bound: true });
  await ok("mail.admin.binding.set", { user: "grace", address: recipient, bound: true });
  const received = async () => (await ok("mail.message.search", { mailbox: recipient, folder: "inbox", subject }, grace)).messages;
  const mailTemplate = (await ok("automation.template.list", {})).templates.find((entry: { id: string }) => entry.id === "meeting-report-delivery");
  assert.ok(mailTemplate.definition, JSON.stringify(mailTemplate.missing));
  const delivery = await ok("automation.flow.create", { definition: mailTemplate.definition });
  const activation = { id: delivery.id, revision: delivery.draftRevision };
  assert.equal((await app.capability("automation.flow.turnon", activation, ada)).status, 403);
  const live = await ok("automation.flow.turnon", { ...activation, serviceAccount: account.id, taskOwner: "bob" });
  const custom = structuredClone(mailTemplate.definition);
  custom.do[1].send.with.subject = "A custom workflow subject";
  const edited = await ok("automation.flow.update", { id: delivery.id, expectedRevision: delivery.draftRevision, definition: custom });
  for (const user of ["bob", "grace"]) await ok("drive.access.grant", { id: delivery.id, subject: { kind: "user", id: user }, role: "viewer" });
  assert.deepEqual((await ok("automation.flow.get", { id: delivery.id }, bob)).reportDelivery, { senders: [sender], reviewer: { id: "bob", name: "bob" } });

  await script("gpt-4.1", { promptIncludes: "Prepare a private editable draft for", toolCalls: [{ name: "give_answer", arguments: { text: "# Weekly report\nThe forecast review moved to noon." } }] });
  await script("gpt-4.1", { promptIncludes: "Prepare a private editable draft for", text: "The report is ready for review." });
  await ok("todos.item.delegate", { ...item, expectedVersion: planned.version, instruction: "Draft the weekly report for my review." }, bob);
  await until(async () => assert.equal((await read()).agentWork?.state, "in_review"));
  const notices: NotificationView[] = (await ok("notifications.notification.list", { app: "todos" }, bob)).notifications;
  const delivered = notices.filter(notice => notice.personalAgent?.id === secretary.id);
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].personalAgent?.name, "Juniper");
  assert.equal(delivered[0].personalAgent?.state, "waiting");
  assert.match(delivered[0].title, /Juniper/);
  assert.equal(delivered[0].link, `/#/calendar/tasks/item/${item.item}`);
  const draft = await read();
  assert.equal(draft.state, "open");
  const file = { id: draft.agentWork.file };
  assert.match(await ok("office.doc.read", file, bob), /forecast review/);
  await ok("office.doc.write", { ...file, mode: "append", text: "Bob checked the totals against the approved forecast." }, bob);
  const acceptedText: string = JSON.parse(await ok("office.doc.read", file, bob));
  await ok("todos.item.review", { ...item, expectedVersion: draft.version, decision: "accept" }, bob);
  const accepted = await read();
  assert.deepEqual([accepted.agentWork.state, accepted.state], ["accepted", "open"]);
  const reviewedLink = accepted.agentWork.acceptedLink;
  assert.match(reviewedLink, /\?review=[a-f0-9]{64}$/);
  await ok("todos.item.complete", item, bob);
  assert.equal((await read()).state, "done");

  // Bob's secretary updates the budget in a worktree. The Site reads his accepted report only after he merges.
  const budget = (await ok("office.document.create", { kind: "sheet", name: "Weekly budget", rows: [["Approved total"], [100]] }, bob)).id;
  const target = await ok("office.range.name", { id: budget, range: "A2", name: "ApprovedTotal" }, bob);
  const site = (await ok("sites.project.create", { name: "Weekly report" }, bob)).id;
  const reportFlow = await ok("automation.flow.create", { definition: {
    document: { dsl: flowDslVersion, namespace: "default", name: "weekly-report-site", version: "1.0.0",
      title: "Prepare the weekly report site", metadata: { sheetRange: { name: target.name.id } } },
    schedule: { on: { one: { with: { type: "office.sheet.range.changed", subject: budget, data: { sheetId: target.sheet.id } } } } },
    do: [
      { report: { call: "office.doc.read:1@default", with: { id: file.id, expectedDigest: reviewedLink.split("?review=")[1] },
        export: { as: "${ $context + { report: . } }" } } },
      { draft: { call: "sites.draft.update:1@default", with: { site, baseVersion: 1, put: [
        { path: "index.html", content: '<h1>Weekly report</h1><a href="report.txt">Read the accepted report</a>' },
        { path: "report.txt", content: "${ $context.report }" },
      ] } } },
    ],
  } }, bob);
  await ok("automation.flow.turnon", { id: reportFlow.id, revision: reportFlow.draftRevision }, bob);
  await ok("admin.setting.change", { key: "features.worktree.enabled", value: true, expectedVersion: 0 });
  await ok("office.review.update", { id: budget, expectedVersion: 0, enabled: true }, bob);
  const editor = await app.app("Weekly budget editor", bob);
  async function editBudget(name: string, input: object) {
    const result = (await app.mcp("tools/call", { name, arguments: { id: budget, ...input } }, editor.headers)).body.result;
    assert.ok(!result.isError, JSON.stringify(result.content));
  }
  await editBudget("office_sheet_write", { cell: "A2", rows: [[120]] });
  const [worktree] = await ok("office.worktree.list", { id: budget }, bob);
  await editBudget("office_worktree_submit", { worktree: worktree.id });
  const runs = () => ok("automation.run.list", { flow: reportFlow.id, format: "document" }, bob);
  await until(async () => {
    const updates = await ok("admin.event.list", { type: "office.worktree.updated" });
    assert.ok(updates.some((event: { data: { id: string; file: string } }) => event.data.id === worktree.id && event.data.file === budget));
  });
  await tick(); await tasks.idle();
  assert.deepEqual(await runs(), []);
  assert.equal((await ok("sites.project.get", { site }, bob)).version, 1);
  await ok("office.worktree.merge", { id: budget, worktree: worktree.id }, bob);
  await until(async () => assert.deepEqual((await runs()).map((run: FlowRunView) => run.state), ["done"]));
  const staged = await ok("sites.project.get", { site }, bob);
  assert.deepEqual([staged.version, staged.published], [2, null]);
  assert.equal((await ok("sites.file.read", { site, version: 2, path: "report.txt" }, bob)).content.trim(), acceptedText.trim());
  const { publication } = await ok("sites.preview.create", { site, version: 2, publication: true }, bob);
  assert.deepEqual(publication.audience, [{ kind: "user", id: "bob" }]);
  const released = await ok("sites.release.publish", { site, version: 2, review: publication.token }, bob);
  assert.deepEqual([released.release.number, released.release.version], [1, 2]);

  await tasks.stop();
  await tick(); await tasks.idle();
  assert.equal((await ok("automation.flow.get", { id: delivery.id })).lastRun, undefined);
  const pendingMail = async () => (await ok("workspace.request.list", { role: "decider" }, bob)).filter((request: { capability?: string }) => request.capability === "mail.message.send");
  assert.deepEqual(await pendingMail(), []);
  assert.deepEqual(await received(), []);
  const legacy = { id: delivery.id, mode: "live", input: { report: reviewedLink, sender, recipient, subject } };
  const proposal = { id: delivery.id, mode: "live", reportProposal: { service: account.id, revision: live.activeRevision }, input: { report: reviewedLink, sender, recipient, subject } };
  async function deliveryState(id: string, state: string, previous?: string) {
    const deadline = Date.now() + 30_000;
    for (;;) {
      await tick();
      const view: FlowRunView = await ok("automation.run.get", { id });
      if (view.state === state && (!previous || view.steps.at(-1)?.awaiting?.request !== previous)) return view;
      assert.ok(!["failed", "done", "cancelled"].includes(view.state) && Date.now() < deadline, JSON.stringify(view));
      await delay(60);
    }
  }
  async function requestFor(run: string, who: typeof ada, previous?: string) {
    const request = (await deliveryState(run, "waiting", previous)).steps.at(-1)?.awaiting?.request;
    assert.ok(request);
    const decision = await ok("workspace.request.get", { id: request }, who);
    assert.equal(decision.mayDecide, true);
    assert.deepEqual([decision.asker.name, decision.asker.face], ["Cedar", { ...face, color: "#f2384b" }]);
    assert.deepEqual(decision.shown.recipients, [recipient]);
    assert.deepEqual([decision.input.mailbox, decision.input.subject, decision.input.text.trim()], [sender, subject, acceptedText.trim()]);
    return request;
  }
  const decide = (id: string, decision: "approve" | "decline", who: typeof ada) => ok("workspace.request.decide", { id, decision }, who);
  assert.equal((await app.capability("automation.flow.run", legacy, ada)).status, 403);
  assert.equal((await app.capability("automation.flow.run", proposal, bob)).status, 403);
  assert.deepEqual(await received(), []);
  await ok("drive.access.grant", { ...file, subject: { kind: "user", id: account.id }, role: "viewer" }, bob);
  await ok("drive.access.grant", { ...file, subject: { kind: "user", id: "grace" }, role: "viewer" }, bob);
  const reader = await app.app("Bob's report reader", bob, { items: [
    { type: authorizationDetailType, actions: ["run_once"], resource: { kind: "automation.flow", id: delivery.id } },
    { type: authorizationDetailType, actions: ["read"], resource: { kind: "drive.file", id: file.id } },
  ] });
  const http = await app.capability("automation.flow.run", proposal, reader.headers);
  assert.equal(http.status, 403);
  const mcp = (await app.mcp("tools/call", { name: "automation_flow_run", arguments: proposal }, reader.headers)).body.result;
  assert.equal(mcp.isError, true);
  assert.match(mcp.structuredContent.message, /employee must release/);
  assert.equal((await app.capability("automation.flow.run", proposal, grace)).status, 403);
  assert.equal((await app.capability("automation.flow.run", { ...proposal, input: { ...proposal.input, sender: recipient } }, bob)).status, 403);
  assert.equal((await app.capability("automation.flow.run", { ...proposal, reportProposal: { ...proposal.reportProposal, revision: live.activeRevision + 1 } }, bob)).status, 412);
  await tick(); await tasks.idle();
  assert.equal((await ok("automation.flow.get", { id: delivery.id })).lastRun, undefined);
  assert.deepEqual(await pendingMail(), []);
  assert.deepEqual(await received(), []);
  assert.equal((await app.capability("automation.flow.run", { ...legacy, input: { ...legacy.input, report: "/d/" + file.id } }, bob)).status, 400);
  const reassign = async (taskOwner: string | null, expectedVersion: number) => ok("automation.flow.taskowner.set", { id: delivery.id, serviceAccount: account.id, taskOwner, expectedVersion });
  const changed = (await ok("automation.flow.run", proposal, bob)).run;
  const old = await requestFor(changed, bob);
  await decide(old, "approve", bob);
  const reassigned = await reassign("grace", live.service.taskOwnerVersion);
  const fresh = await requestFor(changed, grace, old);
  assert.notEqual(fresh, old);
  assert.equal((await app.capability("workspace.request.decide", { id: fresh, decision: "approve" }, bob)).status, 404);
  await decide(fresh, "decline", grace);
  await deliveryState(changed, "failed");
  const vacant = await reassign(null, reassigned.service.taskOwnerVersion);
  const unassigned = (await ok("automation.flow.run", legacy, bob)).run;
  const adminDecision = await requestFor(unassigned, ada);
  assert.equal((await app.capability("workspace.request.decide", { id: adminDecision, decision: "approve" }, grace)).status, 404);
  await decide(adminDecision, "decline", ada);
  await deliveryState(unassigned, "failed");
  await reassign("bob", vacant.service.taskOwnerVersion);
  const keyed = { ...bob, "idempotency-key": "bob-requests-accepted-report" };
  const first = (await ok("automation.flow.run", proposal, keyed)).run;
  assert.equal((await ok("automation.flow.run", proposal, keyed)).run, first);
  const approved = await requestFor(first, bob);
  // The reviewer changes have been exercised. Resume the worker for the employee's queued Office edit.
  tasks.start();
  await ok("admin.setting.change", { key: "automation.pauseAfterFailedRuns", value: 1, expectedVersion: 0 });
  await ok("office.doc.write", { ...file, mode: "append", text: "New figures that Bob has not accepted." }, bob);
  const stale = await deliveryState((await ok("automation.flow.run", proposal, bob)).run, "failed");
  assert.match(stale.error?.message ?? "", /changed since it was reviewed/);
  assert.equal((await ok("automation.flow.get", { id: delivery.id }, bob)).enabled, true);
  assert.deepEqual((await pendingMail()).map((request: { id: string }) => request.id), [approved]);
  assert.equal((await ok("workspace.request.get", { id: approved }, bob)).input.text.trim(), acceptedText.trim());
  assert.deepEqual(await received(), []);
  await decide(approved, "approve", bob);
  await decide(approved, "approve", bob);
  await deliveryState(first, "done");
  await t.waitFor(async () => assert.equal((await received()).length, 1), { timeout: 15_000 });
  const [message] = await received();
  const thread = await ok("mail.thread.get", { mailbox: recipient, message: message.id }, grace);
  assert.deepEqual([message.from, thread.messages[0].to, thread.messages[0].text.trim()], [sender, [recipient], acceptedText.trim()]);

  const nextText: string = JSON.parse(await ok("office.doc.read", file, bob));
  const reportLink = "/d/" + file.id + "?review=" + createHash("sha256").update(nextText).digest("hex");
  const next = await ok("automation.flow.run", { ...proposal, input: { ...proposal.input, report: reportLink } }, bob);
  const nextRequest = (await deliveryState(next.run, "waiting")).steps.at(-1)?.awaiting?.request;
  assert.ok(nextRequest);
  assert.equal((await ok("workspace.request.get", { id: nextRequest }, bob)).input.text.trim(), nextText.trim());
  await decide(nextRequest, "decline", bob);
  await deliveryState(next.run, "failed");
  assert.equal((await ok("automation.flow.get", { id: delivery.id }, bob)).enabled, true);
  assert.equal((await received()).length, 1);
  const audit = await ok("admin.audit.list", { capability: "mail.message.send" }) as { outcome: string; actor: { id: string }; operation?: { confirmedBy?: string } }[];
  assert.deepEqual(audit.filter(entry => entry.outcome === "done").map(entry => [entry.actor.id, entry.operation?.confirmedBy]), [[account.id, approved]]);
  await ok("automation.flow.turnon", { id: delivery.id, revision: edited.draftRevision, serviceAccount: account.id, taskOwner: "bob" });
  assert.equal((await ok("automation.flow.get", { id: delivery.id }, bob)).reportDelivery, undefined);
  assert.equal((await app.capability("automation.flow.run", { ...proposal, reportProposal: { service: account.id, revision: edited.draftRevision } }, bob)).status, 412);
});
