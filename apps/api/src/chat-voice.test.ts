import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { setTimeout as wait } from "node:timers/promises";
import { after, before, beforeEach, test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { VOICE_SESSIONS_ROUTE, VOICE_TRANSCRIPTIONS_ROUTE, voiceSessionEndRoute } from "@open-workspace/core/voice";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * Chat's voice input and voice messages through the server's ways in (V3; docs/requirements-voice-input.md), on both
 * databases, with the Matrix stand-in of tests/support as the organization's homeserver and its speech stand-in as
 * the speech model: no real provider is called, no real key is used, and the audio is silence the stand-in is told
 * the words of. VAT-09, VAT-11 and VAT-17 as a program sees them, and the server's part of VAT-04; what a person sees
 * of each is in tests/chat-voice.spec.ts.
 */

/** What these cases read of a conversation and a message, as Chat's capabilities answer them. */
interface ConversationView { id: string; encrypted?: boolean; voiceMessageSeconds: number; may: { voiceMessage: { allowed: boolean } } }
interface ChatMessage {
  id: string; text: string; thread?: string; edited?: number; sender: { id: string }; replies?: { replies: number };
  voice?: { seconds: number; mediaType: string; size: number; waveform: number[]; transcript: string };
}

const MATRIX_KEY = "chat-voice-test-key";
const SPEECH_KEY = "stub-speech-key-for-tests";
const support = (file: string) => fileURLToPath(new URL(`../../../tests/support/${file}`, import.meta.url));

let speech: { port: number; url: string; close(): Promise<void> };
before(async () => {
  const child = spawn(process.execPath, [support("speech-stub.mjs")], { stdio: ["ignore", "pipe", "inherit"], env: { ...process.env, PORT: "0" } });
  const closed = once(child, "close");
  const [line] = await once(createInterface({ input: child.stdout }), "line");
  const { port } = JSON.parse(line) as { port: number };
  speech = { port, url: `http://127.0.0.1:${port}/v1`, async close() { child.kill(); await closed; } };
});
after(() => speech?.close());
beforeEach(() => fetch(`http://127.0.0.1:${speech.port}/stub/reset`, { method: "POST" }));
const hears = (text: string) => fetch(`http://127.0.0.1:${speech.port}/stub/say`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text }) });
/** What the speech stand-in was asked, without the listing of its models. */
const asked = async () => (await (await fetch(`http://127.0.0.1:${speech.port}/stub/requests`)).json() as { path: string; model?: string; language?: string; seconds?: number }[])
  .filter((entry) => entry.path !== "/v1/models");

/** The stand-in homeserver as a program of its own, on a free port. */
async function homeserver(context: TestContext) {
  const child = spawn(process.execPath, [support("matrix-homeserver.mjs")], {
    env: { ...process.env, PORT: "0", MATRIX_JWT_KEY: MATRIX_KEY, MATRIX_JWT_ISSUER: "open-workspace", MATRIX_JWT_AUDIENCE: "open-workspace-chat", MATRIX_SERVER_NAME: "chat.test" },
    stdio: ["ignore", "pipe", "inherit"],
  });
  context.after(() => new Promise<void>((resolve) => { child.once("exit", () => resolve()); child.kill(); }));
  return new Promise<string>((resolve, reject) => {
    child.stdout.on("data", (chunk: Buffer) => { const found = /(http:\/\/\S+)/.exec(chunk.toString()); if (found) resolve(found[1]); });
    child.once("exit", (code) => reject(new Error(`The stand-in stopped with ${code}.`)));
  });
}

/** A WAV file of 16-bit PCM at 16 kHz, mono: silence, which the speech stand-in takes for speech. */
function wav(seconds: number): Buffer {
  const samples = Buffer.alloc(Math.round(seconds * 16_000) * 2);
  const head = Buffer.alloc(44);
  head.write("RIFF", 0, "ascii"); head.writeUInt32LE(36 + samples.length, 4); head.write("WAVE", 8, "ascii"); head.write("fmt ", 12, "ascii");
  head.writeUInt32LE(16, 16); head.writeUInt16LE(1, 20); head.writeUInt16LE(1, 22); head.writeUInt32LE(16_000, 24); head.writeUInt32LE(32_000, 28);
  head.writeUInt16LE(2, 32); head.writeUInt16LE(16, 34); head.write("data", 36, "ascii"); head.writeUInt32LE(samples.length, 40);
  return Buffer.concat([head, samples]);
}

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: Chat's microphone is turned off apart from Copilot's, listens only on the device in an encrypted conversation, and a voice message is played, transcribed and found (VAT-04, VAT-09, VAT-11, VAT-17)`, { skip: engine === "postgres" && !process.env.WORKSPACE_TEST_DATABASE_URL }, async (t) => {
    const pg = engine === "postgres" ? await startTestPostgres() : undefined;
    const matrix = await homeserver(t);
    // The database is stopped after the server that uses it: hooks run in the order they were added.
    const { capability, call, mcp, person, database } = await accountsServer(t, {
      WORKSPACE_MODULES: "organization,authorization,admin,files,drive,chat,models,copilot", WORKSPACE_TESTING: "1",
      WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50",
      WORKSPACE_CHAT_MATRIX_URL: matrix, WORKSPACE_CHAT_MATRIX_JWT_KEY: MATRIX_KEY,
      ...(pg ? { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() } : {}),
    }).finally(() => { if (pg) t.after(() => pg.stop()); });
    // Ada administers the deployment, which connects speech models, and owns the organization, which chooses its uses.
    await database.accounts.addAdministrator("ada@example.com", Date.now());
    const ada = await person("ada", "owner");
    await database.accounts.claimAdministrator("ada@example.com", "ada");
    const grace = await person("grace", "member"), bob = await person("bob", "member"), mei = await person("mei", "member");
    const ok = async <T = Record<string, never>>(id: string, input: object, actor: Headers = ada) => {
      const answer = await capability(id, input, actor);
      assert.equal(answer.status, 200, `${id}: ${JSON.stringify(answer.body)}`);
      return answer.body as T;
    };
    const tool = async (name: string, input: object, actor: Headers) => {
      const { result } = (await mcp("tools/call", { name, arguments: input }, actor)).body as { result: { isError?: boolean; content: { text: string }[] } };
      return { isError: Boolean(result.isError), text: result.content[0]?.text ?? "" };
    };
    const setting = async (key: string, value: unknown) => {
      const own = (await ok<{ key: string; own?: { version: number } }[]>("admin.setting.list", { scope: "organization" })).find((entry) => entry.key === key);
      assert.ok(own, `${key} is a setting of this server`);
      await ok("admin.setting.change", { key, value, expectedVersion: own.own?.version ?? 0 });
    };
    const switchUse = async (use: string, enabled: boolean) => {
      const found = (await ok<{ uses: { id: string; version: number; label: string }[] }>("models.use.list", {})).uses.find((entry) => entry.id === use);
      assert.ok(found, `${use} is declared`);
      await ok("models.use.update", { use, expectedVersion: found.version, enabled });
      return found;
    };
    const voice = (use: string, actor: Headers, extra: object = {}) => ok<{ state: string; refusal?: string; reason?: string; engine?: string }>("models.voice.get", { use, ...extra }, actor);
    const start = (use: string, actor: Headers, extra: object = {}) => call("POST", VOICE_SESSIONS_ROUTE, { use, ...extra }, actor);

    // Chat declares its two uses of speech recognition; until voice input is turned on, the microphone says why (VOI-006, VOI-010).
    const declared = (await ok<{ uses: { id: string; label: string }[] }>("models.use.list", {})).uses.filter((entry) => entry.id.startsWith("chat."));
    assert.deepEqual(declared.map((entry) => [entry.id, entry.label]), [["chat.voice", "Chat voice input"], ["chat.voiceMessage", "Chat voice message transcripts"]]);
    assert.deepEqual([(await voice("chat.voice", grace)).state, (await voice("chat.voice", grace)).refusal], ["unavailable", "off"]);
    const connection = await ok<{ id: string }>("models.connection.create", { preset: "openai-compatible", name: "Own speech server", address: speech.url, key: SPEECH_KEY });
    assert.equal((await ok<{ ok: boolean }>("models.connection.test", { id: connection.id })).ok, true);
    await ok("models.default.set", { kind: "transcription", model: { connection: connection.id, model: "whisper-1" } });
    // A default is only proposed (decision 0054): the microphone listens once voice input is turned on with it.
    assert.equal((await voice("chat.voice", grace)).refusal, "off");
    await ok("models.setup.confirm", { features: ["chat.dictation", "chat.voiceTranscripts", "copilot.dictation"] });
    assert.deepEqual([(await voice("chat.voice", grace)).state, (await voice("chat.voice", grace)).engine], ["ready", "server"]);

    const space = await ok<ConversationView>("chat.conversation.create", { kind: "space", name: "Standup", people: ["grace", "bob"] });
    assert.deepEqual([space.may.voiceMessage, space.voiceMessageSeconds, space.encrypted], [{ allowed: true }, 600, undefined]);
    const root = await ok<ChatMessage>("chat.message.send", { conversation: space.id, text: "When is the budget review?" });

    // VAT-04, the server's part: what the voice input heard is sent by the composer as a typed reply is, and it is one.
    const spoken = await ok<ChatMessage>("chat.message.send", { conversation: space.id, thread: root.id, text: "The budget review is on Thursday." }, grace);
    for (const reader of [ada, bob]) {
      const { messages } = await ok<{ messages: ChatMessage[] }>("chat.message.list", { conversation: space.id, thread: root.id }, reader);
      assert.deepEqual(messages.map((message) => [message.id, message.sender.id, message.text, message.voice]), [[spoken.id, "grace", "The budget review is on Thursday.", undefined]]);
    }

    // VAT-09: the organization turns voice input off for Chat. Chat's microphone says so and a session is refused;
    // Copilot's still works, and so do Chat's voice messages, which are a use of their own.
    await switchUse("chat.voice", false);
    const off = await voice("chat.voice", grace);
    assert.deepEqual([off.state, off.refusal], ["unavailable", "off"]);
    assert.match(off.reason ?? "", /Voice input is turned off for Chat voice input in your organization/);
    const refused = await start("chat.voice", grace);
    assert.deepEqual([refused.status, refused.body.code, refused.body.detail], [403, "not_enabled", { voice: "off", resolution: "not_enabled" }]);
    assert.match((await tool("models_voice_get", { use: "chat.voice" }, grace)).text, /"refusal":\s*"off"/);
    assert.equal((await voice("copilot.voice", grace)).state, "ready");
    const copilot = await start("copilot.voice", grace);
    assert.deepEqual([copilot.status, copilot.body.engine], [200, "server"]);
    assert.equal((await ok<ConversationView>("chat.conversation.get", { conversation: space.id }, grace)).may.voiceMessage.allowed, true);
    await switchUse("chat.voice", true);
    assert.equal((await voice("chat.voice", grace)).state, "ready");

    // VAT-11: an encrypted conversation, with only the server's engines allowed: the microphone is disabled with the
    // reason, a session is refused, and a whole recording is refused before it is read.
    await setting("models.voice.onDevice", false);
    const encrypted = { encrypted: true, recognizers: ["device"] };
    const closed = await voice("chat.voice", grace, encrypted);
    assert.deepEqual([closed.state, closed.refusal], ["unavailable", "device_only"]);
    assert.match(closed.reason ?? "", /end-to-end encrypted.*does not allow recognition on the device/);
    const denied = await start("chat.voice", grace, encrypted);
    assert.deepEqual([denied.status, denied.body.code, denied.body.detail], [403, "forbidden", { voice: "device_only" }]);
    const upload = await call("POST", `${VOICE_TRANSCRIPTIONS_ROUTE}?use=chat.voice&encrypted=true`, wav(1).toString("latin1"), { ...grace, "content-type": "audio/wav" });
    assert.deepEqual([upload.status, upload.body.detail], [403, { voice: "device_only" }]);
    // With engines on the device allowed, the session is the device's: no ticket for audio, and the server hears nothing.
    await setting("models.voice.onDevice", true);
    assert.deepEqual([(await voice("chat.voice", grace, encrypted)).state, (await voice("chat.voice", grace, encrypted)).engine], ["ready", "device"]);
    const onDevice = await start("chat.voice", grace, encrypted);
    assert.deepEqual([onDevice.status, onDevice.body.engine, onDevice.body.ticket], [200, "device", undefined]);
    const ended = await call("POST", voiceSessionEndRoute(onDevice.body.session), { outcome: "sent", seconds: 2 }, grace);
    assert.equal(ended.status, 200, JSON.stringify(ended.body));
    assert.deepEqual(await asked(), [], "no audio reached a speech engine of the server");
    const [session] = await ok<{ operation: { use: string; engine: string; ending: string } }[]>("admin.audit.list", { capability: "models.voice.session" });
    assert.deepEqual([session.operation.use, session.operation.engine, session.operation.ending], ["chat.voice", "device", "sent"]);

    // VAT-17: a voice message. Sent over HTTP, it is there at once; its transcript follows in the background.
    await hears("The launch slides are ready for Thursday.");
    const recording = { audio: wav(2).toString("base64"), mediaType: "audio/wav" };
    const sent = await ok<ChatMessage>("chat.voice.send", { conversation: space.id, ...recording, waveform: [0, 400, 1024, 200], language: "en-US", id: "voice-message-1" }, grace);
    assert.deepEqual([sent.sender.id, sent.voice?.seconds, sent.voice?.mediaType, sent.voice?.size, sent.voice?.waveform], ["grace", 2, "audio/wav", wav(2).length, [0, 400, 1024, 200]]);
    let transcribed = sent;
    for (const end = Date.now() + 30_000; transcribed.voice?.transcript !== "ready";) {
      assert.ok(Date.now() < end, `the transcript did not arrive: ${JSON.stringify(transcribed.voice)}`);
      await wait(75);
      transcribed = await ok<ChatMessage>("chat.message.get", { conversation: space.id, message: sent.id }, ada);
    }
    assert.deepEqual([transcribed.text, transcribed.edited], ["The launch slides are ready for Thursday.", undefined]);
    // The model was asked once, for the use an administrator sees, and what it heard is the organization's usage.
    const requests = (await asked()).filter((entry) => entry.path === "/v1/audio/transcriptions");
    assert.deepEqual(requests.map((entry) => [entry.model, entry.language, entry.seconds]), [["whisper-1", "en", 2]]);
    const [used] = await ok<{ operation: string; audioSeconds?: number; outcome: string }[]>("models.usage.list", { use: "chat.voiceMessage" });
    assert.deepEqual([used.operation, used.audioSeconds, used.outcome], ["transcribe", 2, "done"]);

    // Members play it: the same bytes, over HTTP and to an MCP client; someone outside the conversation gets nothing.
    const played = await ok<{ audio: string; mediaType: string; size: number; seconds: number }>("chat.voice.get", { conversation: space.id, message: sent.id }, bob);
    assert.deepEqual([played.mediaType, played.size, played.seconds], ["audio/wav", wav(2).length, 2]);
    assert.ok(Buffer.from(played.audio, "base64").equals(wav(2)));
    const names: string[] = [];
    for (let cursor: string | undefined, first = true; first || cursor; first = false) {
      const { result } = (await mcp("tools/list", cursor ? { cursor } : {}, bob)).body as { result: { tools: { name: string }[]; nextCursor?: string } };
      names.push(...result.tools.map((entry) => entry.name));
      cursor = result.nextCursor;
    }
    assert.ok(names.includes("chat_voice_send") && names.includes("chat_voice_get"), names.filter((name) => name.startsWith("chat_")).join(" "));
    const overMcp = await tool("chat_voice_get", { conversation: space.id, message: sent.id }, bob);
    assert.equal(overMcp.isError, false, overMcp.text);
    assert.ok(Buffer.from((JSON.parse(overMcp.text) as { audio: string }).audio, "base64").equals(wav(2)));
    assert.equal((await capability("chat.voice.get", { conversation: space.id, message: sent.id }, mei)).status, 404);
    assert.equal((await tool("chat_voice_get", { conversation: space.id, message: sent.id }, mei)).isError, true);

    // Search finds it by a word of what was said, for those who read it.
    const found = await ok<{ results: ChatMessage[] }>("chat.message.search", { query: "slides" }, ada);
    assert.deepEqual(found.results.map((message) => [message.id, message.voice?.transcript]), [[sent.id, "ready"]]);
    assert.deepEqual((await ok<{ results: ChatMessage[] }>("chat.message.search", { query: "slides" }, mei)).results, []);

    // It is replied to in a thread, by text and by a voice message an MCP client sends.
    await ok("chat.message.send", { conversation: space.id, thread: sent.id, text: "I will bring the projector" }, ada);
    await hears("Bring the adapter as well.");
    const reply = await tool("chat_voice_send", { conversation: space.id, thread: sent.id, audio: wav(1).toString("base64"), mediaType: "audio/wav" }, bob);
    assert.equal(reply.isError, false, reply.text);
    const thread = await ok<{ messages: ChatMessage[]; root?: ChatMessage }>("chat.message.list", { conversation: space.id, thread: sent.id }, grace);
    assert.deepEqual([thread.root?.id, thread.root?.replies?.replies], [sent.id, 2]);
    assert.deepEqual(thread.messages.map((message) => [message.sender.id, Boolean(message.voice)]), [["ada", false], ["bob", true]]);
    for (const end = Date.now() + 30_000; ;) {
      const { results } = await ok<{ results: ChatMessage[] }>("chat.message.search", { query: "adapter" }, grace);
      if (results.length) { assert.deepEqual(results.map((message) => message.thread), [sent.id]); break; }
      assert.ok(Date.now() < end, "the reply's transcript did not arrive");
      await wait(75);
    }

    // The change is a declared event, which a program reads the schema of.
    const types = await ok<{ type: string }[] | { types: { type: string }[] }>("workspace.eventtype.list", {});
    assert.ok((Array.isArray(types) ? types : types.types).some((entry) => entry.type === "chat.message.transcribed"));

    // The organization turns voice messages off, apart from voice input (VOI-033): refused, with the reason in the conversation.
    await setting("chat.voiceMessages", false);
    const blocked = await capability("chat.voice.send", { conversation: space.id, ...recording }, grace);
    assert.deepEqual([blocked.status, blocked.body.code], [403, "forbidden"]);
    assert.equal((await ok<ConversationView>("chat.conversation.get", { conversation: space.id }, grace)).may.voiceMessage.allowed, false);
    assert.equal((await voice("chat.voice", grace)).state, "ready");
    // What was sent before is still played.
    assert.equal((await ok<{ size: number }>("chat.voice.get", { conversation: space.id, message: sent.id }, ada)).size, wav(2).length);
  });
}
