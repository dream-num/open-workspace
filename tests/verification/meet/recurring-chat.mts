import assert from "node:assert/strict";
import { test } from "node:test";
import { accountsServer } from "../../../apps/api/src/testing.ts";
import { KEY, startHomeserver } from "../../../modules/chat/server/testing-setup.ts";
import { startTestPostgres } from "../../../platform/database/src/testing/postgres.ts";

// R2/M1 joint qualification with installed Chat, Meet, RTC and Drive, using Matrix's test server on loopback.
for (const engine of ["sqlite", "postgres"] as const) test(engine + ": joining a recurring meeting by link does not grant its team's Chat history or linked Drive file (RAT-05)", async t => {
  const matrix = await startHomeserver();
  t.after(() => matrix.stop());
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  const app = await accountsServer(t, {
    WORKSPACE_MODULES: "files,drive,organization,authorization,admin,chat,rtc,meet",
    WORKSPACE_CHAT_MATRIX_URL: matrix.url,
    WORKSPACE_CHAT_MATRIX_JWT_KEY: KEY,
    ...(pg && { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() }),
  });
  if (pg) t.after(() => pg.stop());
  const host = await app.person("host", "owner");
  const teammate = await app.person("teammate", "member");
  const guest = await app.person("visitor", "guest");
  const ok = async (id: string, input: object, who = host) => {
    const result = await app.capability(id, input, who);
    assert.equal(result.status, 200, id + ": " + JSON.stringify(result.body));
    return result.body;
  };

  const { meeting } = await ok("meet.meeting.create", { title: "Weekly planning", recurrence: "FREQ=WEEKLY", access: "trusted", guests: true });
  const team = await ok("chat.conversation.create", { kind: "space", name: "Planning", people: ["teammate"] });
  const file = await app.call("POST", "/workspace-api/files", { kind: "sheet", name: "Planning notes", parentId: null }, host);
  assert.equal(file.status, 201);
  await ok("drive.access.grant", { id: file.body.id, subject: { kind: "chat.conversation", id: team.id }, role: "viewer" });
  const message = await ok("chat.message.send", { conversation: team.id, text: "Team-only notes for " + meeting.link, files: [file.body.id] });
  const messageInput = { conversation: team.id, message: message.id };
  const readable = await ok("chat.message.get", messageInput, teammate);
  assert.equal(readable.text, "Team-only notes for " + meeting.link);
  assert.ok((await ok("chat.message.list", { conversation: team.id }, teammate)).messages.some((entry: { id: string }) => entry.id === message.id));
  await ok("drive.file.read", { id: file.body.id }, teammate);

  const unavailable = async () => {
    for (const [id, input] of [
      ["chat.message.list", { conversation: team.id }],
      ["chat.message.get", messageInput],
      ["drive.file.read", { id: file.body.id }],
    ] as const) {
      const answer = await app.capability(id, input, guest);
      assert.ok([403, 404].includes(answer.status), id + ": " + JSON.stringify(answer.body));
    }
  };
  await unavailable();
  const first = (await ok("meet.session.join", { meeting: meeting.id })).join.call.id;
  await ok("rtc.call.end", { call: first });
  const second = (await ok("meet.session.join", { meeting: meeting.id })).join.call.id;
  assert.notEqual(second, first);
  const link = { code: meeting.link };
  const waiting = (await ok("meet.session.join", link, guest)).join;
  assert.equal(waiting.admission.outcome, "wait");
  await ok("rtc.participant.admit", { call: second, participant: waiting.participant, admit: true });
  const joined = (await ok("meet.session.join", link, guest)).join;
  assert.deepEqual([joined.call.id, joined.admission.outcome, joined.admission.role], [second, "admit", "guest"]);
  assert.ok(joined.endpoint);
  await unavailable();
  await ok("rtc.call.end", { call: second });
  await unavailable();
  assert.equal((await ok("chat.message.get", messageInput, teammate)).text, readable.text);
});
