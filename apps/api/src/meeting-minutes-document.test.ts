import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { toolName } from "@open-workspace/core/capability";
import { minutesDocumentCommand } from "@open-workspace/core/call-artifacts";
import { MINUTES_DOCUMENTS, type MinutesDocuments } from "@open-workspace/server-core/documents";
import type { Token } from "@open-workspace/server-core/module";
import { installed } from "./modules.ts";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer, kindGrant } from "./testing.ts";
import { configureMinutes } from "./minutes.testing.ts";
import { finishedRecording } from "./transcription.testing.ts";

for (const engine of ["sqlite", "postgres"] as const) test(engine + ": a private Smart Doc retains edits and refuses revoked minutes during preparation (RAT-26)", async t => {
  const { startModelStub } = await import(new URL("../../../tests/support/model-stub.mjs", import.meta.url).href);
  const stub = await startModelStub();
  t.after(() => stub.close());
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  let precommit: (() => Promise<void>) | undefined;
  const modules = installed.map(module => module.manifest.id !== "office" ? module : {
    ...module, start(host: Parameters<typeof module.start>[0], services: Parameters<typeof module.start>[1]) {
      const files = services.find(MINUTES_DOCUMENTS)!;
      const checked: MinutesDocuments = { ...files, async publish(caller, request, file, verify) {
        await precommit?.();
        return files.publish(caller, request, file, verify);
      } };
      return module.start(host, { ...services, find<T>(token: Token<T>) { return token.key === MINUTES_DOCUMENTS.key ? checked as T : services.find(token); } });
    },
  });
  const app = await accountsServer(t, { WORKSPACE_TESTING: "1", WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50",
    WORKSPACE_MODULES: "organization,authorization,admin,files,drive,office,rtc,recording,models,transcription,minutes",
    ...(pg ? { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() } : {}) }, modules).finally(() => { if (pg) t.after(() => pg.stop()); });
  const ada = await app.person("ada", "owner"), viewer = await app.person("bob", "member");
  await app.database.accounts.addAdministrator("ada@example.com", Date.now());
  await app.database.accounts.claimAdministrator("ada@example.com", "ada");
  const call = (name: string, input: object) => app.capability(name, input, ada);
  const ok = async (name: string, input: object) => {
    const answer = await call(name, input);
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    return answer.body;
  };
  const finish = async (name: string, input: object) => {
    for (let attempt = 0; attempt < 150; attempt++) {
      const result = await ok(name, input);
      if (result.state === "ready") return result;
      assert.ok(["queued", "running"].includes(result.state), JSON.stringify(result));
      await wait(60);
    }
    throw new Error("The recording did not finish processing.");
  };
  await configureMinutes(call, stub);
  const manuscript = "Private evidence for the native minutes document";
  const artifact = async () => {
    const { id: recording } = await finishedRecording(app.database, app.data, "ada", "default");
    const { transcript } = await ok("transcription.transcript.create", { recording });
    await finish("transcription.transcript.get", { transcript });
    const scripted = await fetch(`http://127.0.0.1:${stub.port}/stub/script`, { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "gpt-4.1", responses: [{ text: JSON.stringify({ items: [{ kind: "decision", text: manuscript, segments: ["mic-1:0"], due: null }] }) }] }) });
    assert.ok(scripted.ok, String(scripted.status));
    const { summary } = await ok("minutes.summary.generate", { transcript });
    const draft = await finish("minutes.summary.get", { summary });
    assert.equal(draft.you.createDocument, true);
    return { recording, transcript, args: { summary, expectedRevision: draft.revision } };
  };
  const ready = await artifact();
  const capability = minutesDocumentCommand.id;
  assert.equal((await call(capability, { ...ready.args, text: manuscript })).status, 400);
  assert.equal((await call(capability, { ...ready.args, expectedRevision: ready.args.expectedRevision + 1 })).status, 409);
  const [first, again] = await Promise.all([ok(capability, ready.args), ok(capability, ready.args)]);
  assert.deepEqual(again, first);
  const file = first.file;
  assert.equal((await ok("minutes.summary.get", { summary: ready.args.summary })).documentRef.id, file);
  const opening = await ok("office.doc.read", { id: file });
  assert.match(String(opening), /Private evidence for the native minutes document/);
  assert.equal((await app.database.files.catalog("default", [file])).find(entry => entry.id === file)?.kind, "smartdoc");
  assert.match(String(opening), /## Summary/);
  assert.match(String(opening), /0:01\.010–0:01\.080 · mic-1:0/);
  assert.notEqual((await app.capability("office.doc.read", { id: file }, viewer)).status, 200);
  await ok("office.doc.write", { id: file, text: "The organizer edited this document." });
  const edited = await ok("office.doc.read", { id: file });
  assert.match(String(edited), /The organizer edited this document/);
  const program = await app.app("Minutes writer", ada, "read write");
  const viaProgram = await app.mcp("tools/call", { name: toolName(capability), arguments: ready.args }, program.headers);
  assert.deepEqual(JSON.parse(viaProgram.body.result.content[0].text), first);
  assert.equal(await ok("office.doc.read", { id: file }), edited);
  const summaryReader = await app.app("Single summary reader", ada, { scope: "read", items: [
    { ...kindGrant("minutes.summary", "read"), resource: { kind: "minutes.summary", id: ready.args.summary } },
  ] });
  const scoped = await app.mcp("tools/call", { name: toolName("minutes.summary.get"), arguments: { summary: ready.args.summary } }, summaryReader.headers);
  const limited = JSON.parse(scoped.body.result.content[0].text);
  assert.equal(limited.id, ready.args.summary);
  assert.equal(limited.documentRef, undefined);
  assert.ok(!JSON.stringify(limited).includes(file));
  const tasks = (await app.database.work.tasks.list({ workspace: "default", limit: 80 })).filter(task => task.kind === capability);
  assert.ok(tasks.length >= 1);
  for (const task of tasks) {
    assert.ok(!JSON.stringify(task).includes(manuscript));
    assert.deepEqual(task.output, { file });
  }
  await ok("drive.file.trash", { id: file });
  assert.equal((await call(capability, ready.args)).status, 404);
  const afterTrash = await ok("minutes.summary.get", { summary: ready.args.summary });
  assert.equal(afterTrash.documentRef, undefined);
  assert.ok(!afterTrash.you.createDocument);
  const next = await artifact();
  const store = app.database.files;
  let reached!: () => void, release!: () => void;
  const entered = new Promise<void>(resolve => { reached = resolve; });
  const resume = new Promise<void>(resolve => { release = resolve; });
  precommit = async () => { reached(); await resume; };
  const pending = call(capability, next.args);
  try {
    await Promise.race([entered, wait(20_000, undefined, { ref: false }).then(() => assert.fail("The prepared file did not reach its publication transaction."))]);
    await ok("recording.recording.delete", { recording: next.recording });
  } finally { release(); precommit = undefined; }
  assert.notEqual((await pending).status, 200);
  assert.equal(await store.minutesDocument("default", "ada", next.args.summary, next.args.expectedRevision), undefined);
  assert.equal((await store.catalog("default")).filter(row => row.name === "Meeting minutes").length, 1);
  const fresh = await artifact();
  const createdByProgram = await app.mcp("tools/call", { name: toolName(capability), arguments: fresh.args }, program.headers);
  assert.equal(createdByProgram.body.result.isError, undefined, JSON.stringify(createdByProgram.body));
  const { file: freshFile } = JSON.parse(createdByProgram.body.result.content[0].text);
  assert.match(String(await ok("office.doc.read", { id: freshFile })), /Private evidence for the native minutes document/);
});
