import assert from "node:assert/strict";
import { test } from "node:test";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer } from "./testing.ts";

for (const engine of ["sqlite", "postgres"] as const) test(engine + ": a guest enters one occurrence by link without earlier messages, session history or access to linked files (RAT-05)", async t => {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  const app = await accountsServer(t, {
    WORKSPACE_MODULES: "files,drive,organization,authorization,rtc,meet",
    ...(pg && { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() }),
  });
  if (pg) t.after(() => pg.stop());
  const host = await app.person("host", "member");
  const guest = await app.person("visitor", "guest");
  const ok = async (id: string, input: object, who = host) => {
    const response = await app.capability(id, input, who);
    assert.equal(response.status, 200, id + ": " + JSON.stringify(response.body));
    return response.body;
  };
  const file = await app.call("POST", "/workspace-api/files", { kind: "sheet", name: "Meeting notes", parentId: null }, host);
  assert.equal(file.status, 201);
  await ok("drive.file.read", { id: file.body.id });
  const recurrence = "FREQ=WEEKLY;BYDAY=MO";
  const { meeting } = await ok("meet.meeting.create", { title: "Weekly planning", recurrence, access: "trusted", guests: true });
  const first = (await ok("meet.session.join", { meeting: meeting.id })).join.call;
  const folder = (await ok("meet.upload.prepare", { call: first.id })).folder;
  await ok("meet.message.post", { call: first.id, text: "Notes from the first week", files: [file.body.id] });
  assert.deepEqual((await ok("meet.file.list", { call: first.id })).files, [file.body.id]);
  const sent = await ok("drive.file.sent.list", { id: file.body.id });
  assert.deepEqual(sent.map((row: { app: string; place: string; resource: string }) => [row.app, row.place, row.resource]), [["meet", first.id, "meet.session"]]);
  await ok("rtc.call.end", { call: first.id });

  const second = (await ok("meet.session.join", { meeting: meeting.id })).join.call;
  assert.notEqual(first.id, second.id);
  assert.deepEqual((await ok("meet.file.list", { call: second.id })).files, []);
  assert.equal((await ok("meet.upload.prepare", { call: second.id })).folder, folder);
  assert.deepEqual(first.origin, second.origin);
  const viaLink = { code: "https://workspace.example/" + meeting.link };
  const visible = (await ok("meet.meeting.get", viaLink, guest)).meeting;
  assert.equal(visible.id, meeting.id);
  assert.equal(visible.recurrence, recurrence);
  const waiting = (await ok("meet.session.join", viaLink, guest)).join;
  assert.deepEqual([waiting.call.id, waiting.admission.outcome, waiting.endpoint], [second.id, "wait", undefined]);
  await ok("rtc.participant.admit", { call: second.id, participant: waiting.participant, admit: true });
  const joined = (await ok("meet.session.join", viaLink, guest)).join;
  assert.equal(joined.participant, waiting.participant);
  assert.deepEqual([joined.admission.outcome, joined.admission.role], ["admit", "guest"]);
  assert.ok(joined.endpoint);

  const linkText = "File shared as a link: #/file/" + file.body.id;
  await ok("meet.message.post", { call: second.id, text: linkText });
  const messages = await ok("meet.message.list", { call: second.id }, guest);
  assert.deepEqual(messages.messages.map((m: { text: string }) => m.text), [linkText]);
  assert.equal((await app.capability("meet.message.list", { call: first.id }, guest)).status, 404);
  assert.equal((await app.capability("meet.session.list", { meeting: meeting.id }, guest)).status, 404);
  assert.equal((await app.capability("drive.file.read", { id: file.body.id }, guest)).status, 404);
  assert.equal((await app.call("GET", "/workspace-api/files/" + file.body.id + "/content", undefined, guest)).status, 404);

  await ok("rtc.call.end", { call: second.id });
  const third = (await ok("meet.session.join", { meeting: meeting.id })).join.call;
  const waitingAgain = (await ok("meet.session.join", viaLink, guest)).join;
  assert.equal(waitingAgain.call.id, third.id);
  assert.equal(waitingAgain.admission.outcome, "wait");
  assert.notEqual(waitingAgain.participant, joined.participant);
  const history = (await ok("meet.session.list", { meeting: meeting.id })).calls;
  assert.deepEqual(history.map((call: { id: string }) => call.id), [third.id, second.id, first.id]);
});
