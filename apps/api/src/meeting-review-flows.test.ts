import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import type { FlowDocument } from "@open-workspace/automation-server/flows";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { configureMinutes } from "./minutes.testing.ts";
import { accountsServer, turnOnWithDefaults } from "./testing.ts";
import { finishedRecording } from "./transcription.testing.ts";

for (const engine of ["sqlite", "postgres"] as const) test(engine + ": meeting goals, calendar blocks and mail drafts are private opt-in flow proposals", async t => {
  const { startModelStub } = await import(new URL("../../../tests/support/model-stub.mjs", import.meta.url).href);
  const stub = await startModelStub();
  t.after(() => stub.close());
  const secret = "meeting-review-test";
  const mailProc = spawn(process.execPath, [fileURLToPath(new URL("../../../tests/support/native-mail-server.mjs", import.meta.url))], {
    env: { ...process.env, PORT: "0", NATIVE_MAIL_SEED: "1", NATIVE_MAIL_SECRET: secret }, stdio: ["ignore", "pipe", "inherit"],
  });
  t.after(async () => { const closed = once(mailProc, "exit"); mailProc.kill(); await closed; });
  const [line] = await once(createInterface({ input: mailProc.stdout! }), "line") as [string];
  const url = /http:\/\/\S+/.exec(line)![0];
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  const app = await accountsServer(t, { WORKSPACE_TESTING: "1", WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50",
    WORKSPACE_MODULES: "organization,authorization,files,drive,office,rtc,recording,transcription,minutes,models,automation,admin,notifications,calendar,mail,localization,todos",
    ...(pg && { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() }),
  }).finally(() => { if (pg) t.after(() => pg.stop()); });
  const ada = await app.person("ada", "owner"), bob = await app.person("bob", "member");
  await app.database.accounts.addAdministrator("ada@example.com", Date.now());
  await app.database.accounts.claimAdministrator("ada@example.com", "ada");
  const call = (id: string, input: object) => app.capability(id, input, ada);
  const ok = async (id: string, input: object = {}, headers = ada) => {
    const response = await app.capability(id, input, headers);
    assert.equal(response.status, 200, id + ": " + JSON.stringify(response.body));
    return response.body;
  };
  await configureMinutes(call, stub);
  await turnOnWithDefaults(call, ["automation.aiSteps"]);
  for (const [setting, value] of [["mode", "test"], ["url", url], ["secret", secret]]) {
    await ok("admin.setting.change", { key: "mail.native." + setting, value, expectedVersion: 0 });
  }
  const mailbox = "alice@openworkspace.test";
  await ok("mail.admin.binding.set", { user: "ada", address: mailbox, bound: true });
  const { templates } = await ok("automation.template.list") as { templates: { id: string; definition?: FlowDocument; missing?: string[] }[] };
  async function enable(id: string) {
    const template = templates.find(row => row.id === id);
    assert.ok(template?.definition, JSON.stringify(template?.missing));
    const flow = await ok("automation.flow.create", { definition: template.definition });
    assert.equal(flow.enabled, false);
    const choice = { id: flow.id, revision: flow.draftRevision };
    const checked = await ok("automation.flow.verify", choice);
    assert.deepEqual(checked.findings.filter((row: { severity: string }) => row.severity === "error"), [], id);
    await ok("automation.flow.turnon", choice);
    return flow.id as string;
  }
  const prep = await enable("meeting-preparation"), time = await enable("meeting-followup-calendar"), mail = await enable("meeting-followup-mail");
  const decisions = (headers = ada) => ok("automation.decision.list", {}, headers) as Promise<{ id: string; run: string; flow: string; message: string }[]>;
  const runs = (flow: string) => ok("automation.run.list", { format: "document", flow });
  const decision = async (flow: string) => {
    await t.waitFor(async () => {
      const current = (await runs(flow))[0];
      if (current?.state === "failed") throw Error(JSON.stringify(await ok("automation.run.get", { id: current.id })));
      assert.ok((await decisions()).some(row => row.flow === flow), JSON.stringify(current));
    }, { timeout: 15000 });
    return (await decisions()).find(row => row.flow === flow)!;
  };
  const script = async (model: string, response: object) => {
    assert.ok((await fetch(`http://127.0.0.1:${stub.port}/stub/script`, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model, responses: [response] }) })).ok);
  };
  const review = async (asked: { id: string; run: string }, approved: boolean) => {
    await ok("automation.decision.answer", { id: asked.id, approved });
    await t.waitFor(async () => {
      const current = await ok("automation.run.get", { id: asked.run });
      assert.equal(current.state, "done", JSON.stringify(current.error ?? current.steps));
    }, { timeout: 15000 });
  };

  const goal = "Choose the rollout date", agenda = "Goal: choose the rollout date. Agenda: compare the two release windows.";
  await script("gpt-4.1", { text: JSON.stringify({ text: agenda }) });
  const event = await ok("calendar.event.create", { title: "Release meeting", description: goal, attendees: ["bob"],
    time: { kind: "zoned", start: "2036-03-19T10:00", end: "2036-03-19T10:30", timeZone: "UTC" } });
  const proposed = await decision(prep);
  assert.ok(proposed.message.includes(agenda), proposed.message);
  assert.deepEqual(await decisions(bob), []);
  const reader = await app.app("Meeting assistant", ada, "read write");
  const program = () => app.mcp("tools/call", { name: "automation_decision_answer", arguments: { id: proposed.id, approved: true } }, reader.headers);
  let response = (await program()).body.result;
  if (await app.confirm(response.structuredContent, ada)) response = (await program()).body.result;
  assert.equal(response.isError, true);
  assert.match(response.content[0].text, /must answer this decision themselves/);
  assert.equal((await decision(prep)).id, proposed.id);
  assert.equal((await app.capability("automation.decision.answer", { id: proposed.id, approved: true }, bob)).status, 404);
  const files = async () => (await app.database.files.catalog("default")).filter(file => file.name === "Meeting brief: Release meeting");
  assert.equal((await files()).length, 0);
  await review(proposed, true);
  const [brief] = await files();
  const text = await ok("office.doc.read", { id: brief.id });
  assert.ok(String(text).includes(agenda) && String(text).includes(event.id));
  assert.ok(String(text).includes("/#/calendar/day/2036-03-19"));
  assert.notEqual((await app.capability("office.doc.read", { id: brief.id }, bob)).status, 200);

  const day = "2036-03-20", action = "Review the release checklist on " + day;
  async function finishMeeting(date = day) {
    const action = "Review the release checklist on " + date;
    const speech = { transcript: { task: "transcribe", text: action, language: "en", duration: 0.12,
      segments: [{ id: 0, seek: 0, start: 0.01, end: 0.08, text: action, tokens: [1], temperature: 0, avg_logprob: -0.3, compression_ratio: 1, no_speech_prob: 0 }] } };
    await script("whisper-1", speech);
    await script("gpt-4.1", { text: JSON.stringify({ items: [{ kind: "action", text: action, owner: null, segments: ["mic-1:0"], due: { phrase: date, segmentId: "mic-1:0" } }] }) });
    const { id: recording } = await finishedRecording(app.database, app.data, "ada", "default");
    const { transcript } = await ok("transcription.transcript.create", { recording });
    await t.waitFor(async () => assert.equal((await ok("transcription.transcript.get", { transcript })).state, "ready"), { timeout: 10000 });
    const { summary } = await ok("minutes.summary.generate", { transcript });
    return { summary, recording };
  }
  const drafts = async () => (await ok("mail.message.search", { mailbox, folder: "drafts", subject: "Meeting follow-up" })).messages;
  const blocks = async () => (await ok("calendar.event.list", { from: day + "T00:00:00.000Z", to: "2036-03-21T00:00:00.000Z" })).occurrences.filter((row: { title: string }) => row.title === "Meeting follow-up");
  await ok("calendar.event.create", { title: "Customer call", time: { kind: "zoned", start: day + "T09:00", end: day + "T10:00" } });
  const first = await finishMeeting();
  const schedule = await decision(time), email = await decision(mail);
  assert.ok(schedule.message.includes(day + "T10:00") && schedule.message.includes(action), schedule.message);
  assert.ok(email.message.includes(mailbox) && email.message.includes(action));
  assert.deepEqual([await drafts(), await blocks(), await decisions(bob)], [[], [], []]);
  const notices = (await ok("notifications.notification.list", { app: "automation" })).notifications;
  assert.ok(notices.some((notice: { link?: string }) => notice.link === "/#/flows/activity"));
  assert.ok(!JSON.stringify(notices).includes(action));
  await review(schedule, true);
  await review(email, true);
  const [block] = await blocks();
  const booked = await ok("calendar.event.get", { event: block.event });
  assert.equal(booked.visibility, "private");
  assert.deepEqual(booked.attendees, []);
  assert.equal(booked.description, action);
  const [draft] = await drafts();
  const saved = (await ok("mail.draft.get", { mailbox, draft: draft.id })).draft;
  assert.deepEqual(saved.to, []);
  assert.equal(saved.text, action);
  assert.equal((await ok("mail.message.search", { mailbox, folder: "sent", subject: "Meeting follow-up" })).total, 0);
  const sourceEvent = (await app.database.work.outbox.list({ workspace: "default", type: "minutes.summary.ready", limit: 10 })).find(row => row.subject === first.summary)!;
  await app.database.work.outbox.add({ ...sourceEvent, id: crypto.randomUUID(), correlationid: crypto.randomUUID() }, Date.now());
  const second = await finishMeeting();
  const newMail = await decision(mail), newTime = await decision(time);
  assert.ok(newTime.message.includes(day + "T10:30"), newTime.message);
  await review(newTime, false);
  const minutes = await ok("minutes.summary.get", { summary: second.summary });
  await ok("minutes.summary.edit", { summary: second.summary, expectedRevision: minutes.revision, item: 0, text: "Updated after review was requested" });
  await review(newMail, true);
  assert.equal((await runs(mail)).length, 2);
  assert.equal((await runs(time)).length, 2);
  assert.equal((await drafts()).length, 1);
  assert.equal((await blocks()).length, 1);
  const otherDay = "2036-03-21";
  await finishMeeting(otherDay);
  const laterTime = await decision(time), laterMail = await decision(mail);
  await review(laterMail, false);
  await ok("calendar.event.create", { title: "Another appointment", time: { kind: "zoned", start: otherDay + "T09:00", end: otherDay + "T10:00" } });
  await ok("automation.decision.answer", { id: laterTime.id, approved: true });
  const conflict = await decision(time);
  assert.match(conflict.message, /reviewed slot is no longer available/);
  await review(conflict, true);
  assert.equal((await ok("calendar.event.list", { from: otherDay + "T00:00:00.000Z", to: "2036-03-22T00:00:00.000Z" })).occurrences.length, 1);
  assert.equal((await drafts()).length, 1);
  const fullDay = "2036-03-24";
  await ok("calendar.event.create", { title: "Offsite", time: { kind: "zoned", start: fullDay + "T08:00", end: fullDay + "T18:00" } });
  await finishMeeting(fullDay);
  const noOpening = await decision(time);
  assert.match(noOpening.message, /No free working-hour slot/);
  await review(noOpening, true);
  await ok("localization.preferences.update", { changes: { timeZone: { value: "Asia/Tokyo", expectedVersion: 0 }, uiLocale: { value: "zh-CN", expectedVersion: 0 } } }, bob);
  const localTemplates = await ok("automation.template.list", {}, bob);
  assert.ok(JSON.stringify(localTemplates.templates.find((row: { id: string }) => row.id === "meeting-followup-calendar").definition).includes("刚审核的时段已不可用"));
  const query = await app.mcp("tools/call", { name: "calendar_scheduling_personal", arguments: { date: "2036-03-25", durationMinutes: 30 } }, bob);
  const slot = JSON.parse(query.body.result.content[0].text);
  assert.equal(slot.timeZone, "Asia/Tokyo");
  assert.match(slot.localStart, /T09:00/);
  const requested = { start: slot.start, end: slot.end, title: "Private follow-up" };
  const reserved = await Promise.all([ok("calendar.scheduling.reserve", requested, bob), ok("calendar.scheduling.reserve", requested, bob)]);
  assert.deepEqual(reserved.map(result => result.state).sort(), ["reserved", "unavailable"]);

});
