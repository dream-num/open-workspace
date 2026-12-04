import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { after, before, beforeEach, test, type TestContext } from "node:test";
import { removeTestDirectory } from "@open-workspace/database/testing/directory";
import { startTestPostgres, type TestPostgres } from "@open-workspace/database/testing/postgres";
import { setTimeout as wait } from "node:timers/promises";
import { accountsServer, type Headers } from "./testing.ts";

interface TaskView { id: string; state: string; output?: unknown; error?: { code?: string; message?: string } }
async function finishedTask(current: () => Promise<TaskView>): Promise<TaskView> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const task = await current();
    if (task.state === "done" || task.state === "failed" || task.state === "cancelled") return task;
    if (Date.now() > deadline) throw new Error(`Task ${task.id} did not finish (state=${task.state})`);
    await wait(50);
  }
}

/*
 * Spoken documents and per-slide narration (BP19 step E; GEN-007, GEN-008, GEN-012, GEN-014, GEN-AT-08, GEN-AT-09)
 * over HTTP and MCP on both SQLite and PostgreSQL, against the deterministic model/speech stand-in of tests/support.
 */

const KEY = "stub-key-for-tests";
let stub: { port: number; url: string; stop(): void };

before(async () => {
  const child = spawn(process.execPath, [fileURLToPath(new URL("../../../tests/support/model-stub.mjs", import.meta.url))], { stdio: ["ignore", "pipe", "inherit"] });
  const [line] = await new Promise<string[]>((resolve) => createInterface({ input: child.stdout! }).once("line", (text) => resolve([text])));
  const { port } = JSON.parse(line) as { port: number };
  stub = { port, url: `http://127.0.0.1:${port}/v1`, stop: () => child.kill() };
});
after(() => stub.stop());
beforeEach(() => fetch(`http://127.0.0.1:${stub.port}/stub/reset`, { method: "POST" }));

const scriptChat = (...values: object[]) => fetch(`http://127.0.0.1:${stub.port}/stub/script`, {
  method: "POST", headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ model: "gpt-4.1", responses: values.map((value) => ({ text: JSON.stringify(value) })) }),
});

interface StubRequest { path: string; model?: string; input?: string; voice?: string; messages?: { role: string; content: unknown }[] }
const allRequests = async () => (await (await fetch(`http://127.0.0.1:${stub.port}/stub/requests`)).json()) as StubRequest[];
const speechRequests = async () => (await allRequests()).filter((req) => req.path === "/v1/audio/speech");
const chatRequests = async () => (await allRequests()).filter((req) => req.path === "/v1/chat/completions");

function scenario(title: string, exercise: (context: TestContext, variables: Record<string, string>) => Promise<void>) {
  for (const kind of ["sqlite", "postgres"] as const) {
    test(`${kind}: ${title}`, async (context) => {
      const directory = await mkdtemp(join(tmpdir(), "office-spoken-"));
      const variables: Record<string, string> = { WORKSPACE_DATABASE: kind, WORKSPACE_DATA: directory, WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50" };
      let postgres: TestPostgres | undefined;
      try {
        if (kind === "postgres") {
          postgres = await startTestPostgres();
          variables.WORKSPACE_DATABASE_URL = await postgres.database();
        }
        await exercise(context, variables);
      } finally {
        context.after(async () => {
          try { await postgres?.stop(); } finally { removeTestDirectory(directory); }
        });
      }
    });
  }
}

async function workspace(context: TestContext, variables: Record<string, string>) {
  const server = await accountsServer(context, variables);
  await server.database.accounts.addAdministrator("ada@example.com", Date.now());
  const ada = await server.person("ada", "admin", "default", 600_000);
  const bob = await server.person("bob", "member", "default", 600_000);
  await server.database.accounts.claimAdministrator("ada@example.com", "ada");

  const ok = async (id: string, input: object, who: Headers = ada) => {
    const answer = await server.capability(id, input, who);
    assert.equal(answer.status, 200, `${id}: ${JSON.stringify(answer.body)}`);
    return answer.body;
  };
  const taskDone = (taskId: string, who: Headers = ada) =>
    finishedTask(async () => await ok("workspace.task.get", { id: taskId }, who));
  const tool = async (id: string, input: object, who: Headers = ada) => {
    const answer = (await server.mcp("tools/call", { name: id.replaceAll(".", "_"), arguments: input }, who)).body;
    const result = answer.result as { isError?: boolean; content: { text: string }[] } | undefined;
    assert.ok(result, JSON.stringify(answer));
    const text = result.content[0].text;
    const parsed = (() => { try { return JSON.parse(text); } catch { return text; } })();
    return { refused: Boolean(result.isError), output: parsed };
  };
  const revision = async (id: string) => (await server.call("POST", `/workspace-api/files/${id}/unit`, {}, ada)).body.revision as number;
  const call = (method: "GET" | "POST", url: string, payload?: object, who: Headers = ada) => server.call(method, url, payload, who);
  const connect = async () => {
    const connection = (await ok("models.connection.create", { preset: "openai-compatible", name: "Stand-in", address: stub.url, key: KEY })).id as string;
    await ok("models.connection.test", { id: connection });
    return connection;
  };
  const enableFeature = async (connection: string, featureId: string, useId: string, model: string) => {
    const features = (await ok("models.feature.list", {})).features as { id: string; version: number; enabled: boolean }[];
    const feature = features.find((entry) => entry.id === featureId)!;
    assert.ok(feature, `feature ${featureId} missing`);
    await ok("models.feature.enable", { feature: feature.id, expectedVersion: feature.version, uses: [{ use: useId, model: { connection, model } }] });
  };
  const disableFeature = async (featureId: string) => {
    const features = (await ok("models.feature.list", {})).features as { id: string; version: number; enabled: boolean }[];
    const feature = features.find((entry) => entry.id === featureId)!;
    if (feature.enabled) await ok("models.feature.disable", { feature: feature.id, expectedVersion: feature.version });
  };
  return { server, ada, bob, ok, taskDone, tool, revision, call, connect, enableFeature, disableFeature };
}

scenario("GEN-AT-08: Ada creates a spoken audio version of a three-section document on the worker queue, plays valid WAV audio beside it, and sees it marked out of date after an edit", async (context, variables) => {
  const { server, ada, bob, ok, taskDone, tool, revision, call, connect, enableFeature } = await workspace(context, variables);
  const folderId = (await call("POST", "/workspace-api/files", { kind: "folder", name: "Project Docs", parentId: null })).body.id as string;
  const docId = (await ok("office.document.create", {
    kind: "doc", name: "East Bridge Plan", folder: folderId,
    text: "# Introduction\nWelcome to the quarterly review.\n## Progress\nAll three piers passed load testing.\n## Next Steps\nReopen traffic on Monday morning.",
  })).id as string;
  const initialRev = await revision(docId);

  // Off until an administrator turns on Spoken documents and slide narration.
  const off = await server.capability("office.doc.speak", { id: docId }, ada);
  assert.equal(off.status, 403);
  assert.match(off.body.message, /Spoken documents and slide narration is turned off for your organization/);
  assert.equal((await speechRequests()).length, 0);

  const connection = await connect();
  await enableFeature(connection, "office.spoken", "office.speech", "tts-1");

  // Before any spoken version exists, office.doc.spoken.get returns null.
  const noneYet = await ok("office.doc.spoken.get", { id: docId });
  assert.equal(noneYet.spoken, null);
  assert.equal(noneYet.source.currentRevision, initialRev);

  // Unreadable document is refused by id without leaking its name, with zero model calls.
  const bobTask = await tool("office.doc.speak", { id: docId }, bob);
  assert.equal(bobTask.refused, false, JSON.stringify(bobTask.output));
  const bobFinished = await taskDone(bobTask.output.id, bob);
  assert.equal(bobFinished.state, "failed");
  assert.match(bobFinished.error?.message ?? "", new RegExp(docId));
  assert.doesNotMatch(bobFinished.error?.message ?? "", /East Bridge Plan/);
  assert.equal((await speechRequests()).length, 0);

  // Empty document is refused cleanly without calling the speech model.
  const emptyDoc = (await ok("office.document.create", { kind: "doc", name: "Blank memo" })).id as string;
  const emptyQueued = await ok("office.doc.speak", { id: emptyDoc });
  const emptyDone = await taskDone(emptyQueued.id);
  assert.equal(emptyDone.state, "failed");
  assert.match(emptyDone.error?.message ?? "", /has no text to read aloud/);
  assert.equal((await speechRequests()).length, 0);

  // Over-limit document (> 50,000 characters) is refused cleanly without calling the speech model.
  const hugeDoc = (await ok("office.document.create", { kind: "doc", name: "Huge book", text: `# Long\n${"a".repeat(50_050)}` })).id as string;
  const hugeQueued = await ok("office.doc.speak", { id: hugeDoc });
  const hugeDone = await taskDone(hugeQueued.id);
  assert.equal(hugeDone.state, "failed");
  assert.match(hugeDone.error?.message ?? "", /at most 50,000 characters/);
  assert.equal((await speechRequests()).length, 0);

  // Protected document is refused naming protection, with zero model calls.
  const vault = (await call("POST", "/workspace-api/files", { kind: "folder", name: "Vault", parentId: null })).body.id as string;
  const protectedDoc = (await ok("office.document.create", { kind: "doc", name: "Board memo", folder: vault, text: "# Secret\nConfidential." })).id as string;
  await ok("authorization.protection.set", { resource: { type: "drive.file", id: vault }, reverifyHours: 1, approvers: "administrators" });
  const protQueued = await ok("office.doc.speak", { id: protectedDoc });
  const protDone = await taskDone(protQueued.id);
  assert.equal(protDone.state, "failed");
  assert.match(protDone.error?.message ?? "", /Board memo is protected/);
  assert.equal((await speechRequests()).length, 0);

  // Ada requests spoken audio for the three-section doc: queued task synthesizes 3 sections and files WAV beside doc.
  const queued = await ok("office.doc.speak", { id: docId });
  assert.equal(queued.kind, "workspace.capability.run");
  const finished = await taskDone(queued.id);
  assert.equal(finished.state, "done", JSON.stringify(finished.error));
  const out = finished.output as {
    id: string; file: { id: string; name: string; parentId: string | null; kind: string; mediaType?: string };
    source: { id: string; revision: number }; mediaType: string; bytes: number;
    sections: { index: number; heading: string; characters: number }[]; outOfDate: boolean;
  };
  assert.equal(out.source.id, docId);
  assert.equal(out.source.revision, initialRev);
  assert.equal(out.outOfDate, false);
  assert.equal(out.mediaType, "audio/wav");
  assert.equal(out.file.kind, "upload");
  assert.equal(out.file.parentId, folderId, "audio file appears beside the document in the same folder");
  assert.equal(out.file.name, "East Bridge Plan (Audio).wav");
  assert.deepEqual(out.sections.map((s) => s.heading), ["Introduction", "Progress", "Next Steps"]);

  // Three sections -> three sequential speech calls to the stand-in.
  const ttsCalls = await speechRequests();
  assert.equal(ttsCalls.length, 3);
  assert.match(ttsCalls[0].input ?? "", /Introduction/);
  assert.match(ttsCalls[1].input ?? "", /Progress/);
  assert.match(ttsCalls[2].input ?? "", /Next Steps/);

  // Downloaded audio file bytes are a single valid RIFF/WAVE file combining all 3 clips (3 x 1s at 8kHz 16-bit mono = 48,044 bytes).
  const download = await server.server.app.inject({ method: "GET", url: `/workspace-api/files/${out.file.id}/content`, headers: ada });
  assert.equal(download.statusCode, 200);
  const raw = download.rawPayload;
  assert.equal(raw.subarray(0, 4).toString("latin1"), "RIFF");
  assert.equal(raw.subarray(8, 12).toString("latin1"), "WAVE");
  assert.equal(raw.byteLength, 44 + 3 * 16_000);
  assert.equal(raw.readUInt32LE(40), 3 * 16_000);

  // office.doc.spoken.get over MCP reports the audio file and outOfDate: false.
  const beforeEdit = await tool("office.doc.spoken.get", { id: docId });
  assert.equal(beforeEdit.refused, false, JSON.stringify(beforeEdit.output));
  assert.equal(beforeEdit.output.spoken.file.id, out.file.id);
  assert.equal(beforeEdit.output.spoken.sourceRevision, initialRev);
  assert.equal(beforeEdit.output.spoken.outOfDate, false);

  // Edit the document -> office.doc.spoken.get immediately reports outOfDate: true.
  await ok("office.doc.write", { id: docId, text: "Added post-review update." });
  const afterRev = await revision(docId);
  assert.ok(afterRev > initialRev);
  const afterEdit = await ok("office.doc.spoken.get", { id: docId });
  assert.equal(afterEdit.source.currentRevision, afterRev);
  assert.equal(afterEdit.spoken.sourceRevision, initialRev);
  assert.equal(afterEdit.spoken.outOfDate, true);

  // Smart doc spoken audio over MCP works too.
  const smartId = (await ok("office.document.create", { kind: "smartdoc", name: "Launch Memo", text: "# Overview\nAll systems go." })).id as string;
  const smartQueued = await tool("office.doc.speak", { id: smartId });
  assert.equal(smartQueued.refused, false, JSON.stringify(smartQueued.output));
  const smartDone = await taskDone(smartQueued.output.id);
  assert.equal(smartDone.state, "done", JSON.stringify(smartDone.error));

  // Declared event and model usage were recorded.
  const events = await ok("admin.event.list", { type: "office.doc.spoken", limit: 20 }) as { subject: string; data: { file: string; revision: number; sections: number } }[];
  assert.ok(events.some((event) => event.subject === docId && event.data.file === out.file.id && event.data.revision === initialRev && event.data.sections === 3));
  const usage = await ok("models.usage.list", { use: "office.speech" }) as { outcome: string }[];
  assert.equal(usage.filter((entry) => entry.outcome === "done").length, 4);
});

scenario("GEN-AT-09: a deck where one of three slides has no speaker notes returns three scripts (the missing one written from its slide) and audio for each, over HTTP and MCP", async (context, variables) => {
  const { ada, bob, ok, tool, call, connect, enableFeature, disableFeature } = await workspace(context, variables);
  const connection = await connect();
  await enableFeature(connection, "office.spoken", "office.speech", "tts-1");
  await enableFeature(connection, "office.generation", "office.draft", "gpt-4.1");

  const deck = await ok("office.document.create", {
    kind: "slide", name: "Q3 Operations",
    slides: [
      { layout: "title", title: "Q3 Operations", body: "Quarterly review", notes: "Welcome everyone to the Q3 operations review." },
      { layout: "title_and_body", title: "Budget Highlights", body: "Revenue grew 12%\nOperating costs stayed flat" },
      { layout: "title_and_body", title: "Closing", body: "Questions welcome", notes: "Thank you for joining, and please share any questions." },
    ],
  }) as { id: string };
  const readDeck = await ok("office.slide.read", { id: deck.id }) as { slides: { id: string; number: number; notes?: string }[] };
  assert.equal(readDeck.slides.length, 3);
  const slide2Id = readDeck.slides[1].id;
  assert.equal(readDeck.slides[1].notes, undefined);

  // Unreadable deck is refused by id without leaking its name, and zero models are called.
  const deniedBob = await tool("office.slide.narrate", { id: deck.id }, bob);
  assert.equal(deniedBob.refused, true);
  assert.match(JSON.stringify(deniedBob.output), new RegExp(deck.id));
  assert.doesNotMatch(JSON.stringify(deniedBob.output), /Q3 Operations/);
  assert.equal((await chatRequests()).length, 0);
  assert.equal((await speechRequests()).length, 0);

  // Protected deck is refused naming protection, and zero models are called.
  const vault = (await call("POST", "/workspace-api/files", { kind: "folder", name: "Board Vault", parentId: null })).body.id as string;
  const secretDeck = (await ok("office.document.create", { kind: "slide", name: "Board Deck", folder: vault, slides: [{ layout: "title", title: "Secret" }] })).id as string;
  await ok("authorization.protection.set", { resource: { type: "drive.file", id: vault }, reverifyHours: 1, approvers: "administrators" });
  const deniedProtected = await tool("office.slide.narrate", { id: secretDeck });
  assert.equal(deniedProtected.refused, true);
  assert.match(JSON.stringify(deniedProtected.output), /Board Deck is protected/);
  assert.equal((await chatRequests()).length, 0);
  assert.equal((await speechRequests()).length, 0);

  // Script the chat model to write narration for slide 2 (the only slide without notes).
  const writtenScript = "Revenue grew twelve percent this quarter while operating costs stayed flat.";
  await scriptChat({ scripts: [{ slideId: slide2Id, script: writtenScript }] });

  const narrated = await ok("office.slide.narrate", { id: deck.id }) as {
    presentation: { id: string; name: string; totalSlides: number };
    slides: { slideId: string; number: number; title: string; source: string; script: string; mediaType?: string; audio?: string; bytes?: number }[];
  };
  assert.equal(narrated.presentation.id, deck.id);
  assert.equal(narrated.presentation.totalSlides, 3);
  assert.equal(narrated.slides.length, 3);

  assert.equal(narrated.slides[0].source, "notes");
  assert.equal(narrated.slides[0].script, "Welcome everyone to the Q3 operations review.");
  assert.equal(narrated.slides[1].source, "generated");
  assert.equal(narrated.slides[1].script, writtenScript);
  assert.equal(narrated.slides[2].source, "notes");
  assert.equal(narrated.slides[2].script, "Thank you for joining, and please share any questions.");

  for (const slide of narrated.slides) {
    assert.equal(slide.mediaType, "audio/wav");
    assert.ok(slide.audio && slide.bytes && slide.bytes > 44);
    const decoded = Buffer.from(slide.audio, "base64");
    assert.equal(decoded.subarray(0, 4).toString("latin1"), "RIFF");
  }

  // Only the missing-notes slide reached the chat model; all three scripts reached the speech model.
  const chats = await chatRequests();
  assert.equal(chats.length, 1);
  assert.match(JSON.stringify(chats[0].messages), /Budget Highlights/);
  assert.doesNotMatch(JSON.stringify(chats[0].messages), /Welcome everyone to the Q3/);
  const tts = await speechRequests();
  assert.equal(tts.length, 3);
  assert.equal(tts[0].input, "Welcome everyone to the Q3 operations review.");
  assert.equal(tts[1].input, writtenScript);
  assert.equal(tts[2].input, "Thank you for joining, and please share any questions.");

  // Single-slide read over MCP (by native slideId) with includeAudio: false.
  await scriptChat({ scripts: [{ slideId: slide2Id, script: "Short budget narration." }] });
  const oneSlide = await tool("office.slide.narrate", { id: deck.id, slideId: slide2Id, includeAudio: false });
  assert.equal(oneSlide.refused, false, JSON.stringify(oneSlide.output));
  assert.equal(oneSlide.output.slides.length, 1);
  assert.equal(oneSlide.output.slides[0].slideId, slide2Id);
  assert.equal(oneSlide.output.slides[0].script, "Short budget narration.");
  assert.equal(oneSlide.output.slides[0].audio, undefined);

  // Without office.generation enabled, office.slide.narrate still works using deterministic fallback from slide text.
  await disableFeature("office.generation");
  const fallbackRun = await tool("office.slide.narrate", { id: deck.id, slideId: slide2Id });
  assert.equal(fallbackRun.refused, false, JSON.stringify(fallbackRun.output));
  assert.equal(fallbackRun.output.slides[0].source, "generated");
  assert.match(fallbackRun.output.slides[0].script, /Budget Highlights/);
  assert.ok(fallbackRun.output.slides[0].audio);
  assert.ok(ada);
});
