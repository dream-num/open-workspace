import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { ChatMessage, ConversationView } from "@open-workspace/chat-contracts";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { ModelService, TranscribeInput } from "@open-workspace/server-core/models";
import { as, chatFor, startHomeserver } from "./testing-setup.ts";
import { readRecording, recordingBytes, waveformOf, wavSeconds } from "./voice.ts";

/*
 * Voice messages through Chat's capabilities (V3; VOI-033, VAT-17), against the Matrix stand-in, with a speech model
 * that is told what it hears. The composer's voice input sends an ordinary text message through chat.message.send,
 * which the service's own tests cover; what is new on the server is the recording, its transcript and their rules.
 */

let homeserver: Awaited<ReturnType<typeof startHomeserver>>;
before(async () => { homeserver = await startHomeserver(); });
after(async () => { await homeserver.stop(); });

/** A WAV file of 16-bit PCM at 16 kHz, mono: silence, which the speech stand-in takes for speech. */
function wav(seconds: number): Buffer {
  const samples = Buffer.alloc(Math.round(seconds * 16_000) * 2);
  const head = Buffer.alloc(44);
  head.write("RIFF", 0, "ascii"); head.writeUInt32LE(36 + samples.length, 4); head.write("WAVE", 8, "ascii"); head.write("fmt ", 12, "ascii");
  head.writeUInt32LE(16, 16); head.writeUInt16LE(1, 20); head.writeUInt16LE(1, 22); head.writeUInt32LE(16_000, 24); head.writeUInt32LE(32_000, 28);
  head.writeUInt16LE(2, 32); head.writeUInt16LE(16, 34); head.write("data", 36, "ascii"); head.writeUInt32LE(samples.length, 40);
  return Buffer.concat([head, samples]);
}
const recording = (seconds = 2) => ({ audio: wav(seconds).toString("base64"), mediaType: "audio/wav" });

/** A speech model that answers what it is told to, or fails, and keeps what it was asked. */
function speech(answer: () => string | Error, state: "ready" | "not_configured" | "not_enabled" = "ready") {
  const asked: TranscribeInput[] = [];
  const models = {
    available: async () => ({ state }),
    async transcribe(input: TranscribeInput) {
      asked.push(input);
      const said = answer();
      if (said instanceof Error) throw said;
      return { text: said, seconds: 2 };
    },
  } as unknown as ModelService;
  return { models, asked };
}

const refusal = async (work: Promise<unknown>) => {
  try { await work; } catch (error) { if (error instanceof WorkspaceError) return error.code; throw error; }
  assert.fail("it was allowed");
};
type Page = { messages: ChatMessage[]; root?: ChatMessage };
type Found = { results: ChatMessage[] };
const space = (setup: ReturnType<typeof chatFor>, people: string[]) =>
  setup.call<ConversationView>("chat.conversation.create", { kind: "space", name: "Standup", people }, as("ada"));

test("a WAV file says how long it is, and a recording is held to the longest allowed and to the containers named", () => {
  assert.equal(wavSeconds(wav(2)), 2);
  assert.equal(wavSeconds(Buffer.from("not audio at all, only some text that is long enough to hold a header")), undefined);
  // What a recorder claims is not what is believed of a WAV file.
  assert.equal(readRecording({ ...recording(3), seconds: 1 }, 600).seconds, 3);
  assert.equal(readRecording({ audio: Buffer.alloc(4000).toString("base64"), mediaType: "audio/webm;codecs=opus", seconds: 4.26 }, 600).mediaType, "audio/webm");
  const code = (work: () => unknown) => { try { work(); } catch (error) { return (error as WorkspaceError).code; } return "allowed"; };
  assert.equal(code(() => readRecording({ ...recording(3) }, 2)), "invalid_input");
  assert.equal(code(() => readRecording({ audio: Buffer.alloc(recordingBytes(2) + 1).toString("base64"), mediaType: "audio/ogg", seconds: 1 }, 2)), "invalid_input");
  assert.equal(code(() => readRecording({ audio: Buffer.alloc(4000).toString("base64"), mediaType: "audio/ogg" }, 600)), "invalid_input");
  assert.equal(code(() => readRecording({ audio: Buffer.alloc(4000).toString("base64"), mediaType: "video/mp4", seconds: 1 }, 600)), "invalid_input");
  assert.equal(code(() => readRecording({ audio: "", mediaType: "audio/wav" }, 600)), "invalid_input");
  assert.equal(code(() => readRecording({ audio: "not base64!", mediaType: "audio/wav" }, 600)), "invalid_input");
  assert.equal(code(() => readRecording({ ...recording(1), language: "not a language" }, 600)), "invalid_input");
  // A long waveform keeps the loudest of each stretch, in 64 bars of 0 to 1024.
  const bars = waveformOf(Array.from({ length: 640 }, (_, index) => index % 10 === 9 ? 2000 : index / 10));
  assert.deepEqual([bars.length, bars[0], bars.at(-1)], [64, 1024, 1024]);
  assert.deepEqual(waveformOf([3.6, -1, Number.NaN]), [4, 0, 0]);
});

test("VAT-17: a voice message is kept with its recording, played by its readers, transcribed in the background, found by a word of it, and replied to in a thread", async () => {
  const heard = speech(() => "Remind the team about the launch review on Friday.");
  const setup = chatFor(homeserver.url, {}, { models: heard.models });
  const { call } = setup;
  const room = await space(setup, ["grace"]);
  assert.deepEqual([room.may.voiceMessage, room.voiceMessageSeconds], [{ allowed: true }, 600]);
  // Where the provider's stream is read from, so that everything below reaches it a second time.
  await setup.consumer.round("acme");

  const sent = await call<ChatMessage>("chat.voice.send", { conversation: room.id, ...recording(2), waveform: [0, 300, 1024, 512], language: "en-GB", id: "voice-0001" }, as("ada"));
  // The message is there at once, as a typed one is; its words follow.
  assert.deepEqual([sent.id, sent.text, sent.sender.id, sent.voice?.seconds, sent.voice?.mediaType, sent.voice?.size, sent.voice?.waveform, sent.voice?.language],
    ["voice-0001", "", "ada", 2, "audio/wav", wav(2).length, [0, 300, 1024, 512], "en-GB"]);
  assert.ok(sent.voice?.transcript === "pending" || sent.voice?.transcript === "ready");
  assert.equal("media" in sent.voice!, false, "where the provider keeps the recording is the server's");
  // Sent again with the same id, it is the same message.
  assert.equal((await call<ChatMessage>("chat.voice.send", { conversation: room.id, ...recording(2), id: "voice-0001" }, as("ada"))).position, sent.position);

  await setup.chat.settled();
  const transcribed = await call<ChatMessage>("chat.message.get", { conversation: room.id, message: sent.id }, as("grace"));
  assert.deepEqual([transcribed.text, transcribed.voice?.transcript, transcribed.edited], ["Remind the team about the launch review on Friday.", "ready", undefined]);
  // The model was asked once, as the sender, for the use Chat declares, in the language spoken, with the members' names as hints.
  assert.equal(heard.asked.length, 1);
  const [asked] = heard.asked;
  assert.deepEqual([asked.use, asked.language, asked.priority, asked.hints?.includes("Grace Hopper")], ["chat.voiceMessage", "en-GB", "batch", true]);
  assert.deepEqual(setup.of("chat.message.transcribed").map((event) => event.data), [{ conversation: room.id, message: sent.id, thread: null, state: "ready" }]);
  assert.equal(setup.of("chat.message.edited").length, 0);
  assert.equal(setup.of("chat.message.created").length, 1);

  // Every reader plays what was recorded: the same bytes.
  const played = await call<{ audio: string; mediaType: string; size: number; seconds: number }>("chat.voice.get", { conversation: room.id, message: sent.id }, as("grace"));
  assert.deepEqual([played.mediaType, played.size, played.seconds], ["audio/wav", wav(2).length, 2]);
  assert.ok(Buffer.from(played.audio, "base64").equals(wav(2)));
  // Someone outside the conversation learns nothing of it.
  assert.equal(await refusal(call("chat.voice.get", { conversation: room.id, message: sent.id }, as("bob"))), "not_found");
  assert.equal(await refusal(call("chat.voice.get", { conversation: room.id, message: "no-such-message" }, as("grace"))), "not_found");

  // Search finds it by a word of what was said, and only for those who read it.
  const found = await call<Found>("chat.message.search", { query: "launch review" }, as("grace"));
  assert.deepEqual(found.results.map((message) => [message.id, message.voice?.transcript]), [[sent.id, "ready"]]);
  assert.deepEqual((await call<Found>("chat.message.search", { query: "launch" }, as("bob"))).results, []);
  // The conversation's list names it by what was said.
  const listed = await call<ConversationView>("chat.conversation.get", { conversation: room.id }, as("grace"));
  assert.deepEqual([listed.last?.voice, listed.last?.snippet], [true, "Remind the team about the launch review on Friday."]);

  // It is a message like any other: reacted to, replied to in a thread, by voice as well.
  await call("chat.reaction.add", { conversation: room.id, message: sent.id, emoji: "\u{1F44D}" }, as("grace"));
  const quoted = await call<ChatMessage>("chat.message.send", { conversation: room.id, thread: sent.id, quote: sent.id, text: "I will bring the slides" }, as("grace"));
  assert.deepEqual(quoted.quote, { state: "available", message: sent.id, sender: transcribed.sender, kind: "voice", text: transcribed.text });
  const spoken = await call<ChatMessage>("chat.voice.send", { conversation: room.id, thread: sent.id, ...recording(1) }, as("grace"));
  await setup.chat.settled();
  const thread = await call<Page>("chat.message.list", { conversation: room.id, thread: sent.id }, as("ada"));
  assert.deepEqual([thread.root?.voice?.transcript, thread.root?.replies?.replies, thread.root?.reactions[0]?.count], ["ready", 2, 1]);
  assert.deepEqual(thread.messages.map((message) => [message.thread, Boolean(message.voice)]), [[sent.id, false], [sent.id, true]]);
  assert.equal(thread.messages[1].id, spoken.id);

  // The provider's own stream brings the recording and its transcript once more: nothing is doubled.
  assert.equal(await setup.consumer.round("acme"), 0);
  assert.equal(setup.of("chat.message.created").length, 3);
  assert.equal(setup.of("chat.message.transcribed").length, 2);

  // A voice message's text is what was said: it is not edited, and removing it takes the recording and the words along.
  assert.equal(await refusal(call("chat.message.edit", { conversation: room.id, message: sent.id, text: "Something else" }, as("ada"))), "invalid_input");
  const kept = (await setup.repository.message("acme", spoken.id))!;
  await call("chat.message.remove", { conversation: room.id, message: spoken.id }, as("grace"));
  const removed = await call<ChatMessage>("chat.message.get", { conversation: room.id, message: spoken.id }, as("ada"));
  assert.deepEqual([removed.text, removed.voice, Boolean(removed.removed)], ["", undefined, true]);
  assert.equal(await refusal(call("chat.voice.get", { conversation: room.id, message: spoken.id }, as("ada"))), "not_found");
  assert.deepEqual((await call<Found>("chat.message.search", { query: "launch" }, as("ada"))).results.map((message) => message.id), [sent.id]);
  // The transcript's event was redacted with the message: the provider no longer holds the words.
  const left = (await setup.provider.read("acme", (await setup.repository.conversation("acme", room.id))!.room!, [kept.editEvent!])).get(kept.editEvent!);
  assert.equal(left, undefined);
});

test("a voice message without a speech model is its recording alone; one the model fails on or cannot read says so", async () => {
  // No models module at all: sent, played, no transcript, and not found by words.
  const plain = chatFor(homeserver.url);
  const room = await space(plain, ["grace"]);
  const sent = await plain.call<ChatMessage>("chat.voice.send", { conversation: room.id, ...recording(1) }, as("ada"));
  assert.deepEqual([sent.text, sent.voice?.transcript], ["", "none"]);
  await plain.chat.settled();
  assert.equal(plain.of("chat.message.transcribed").length, 0);
  assert.equal((await plain.call<ConversationView>("chat.conversation.get", { conversation: room.id }, as("grace"))).last?.voice, true);
  assert.ok((await plain.call<{ audio: string }>("chat.voice.get", { conversation: room.id, message: sent.id }, as("grace"))).audio.length > 0);

  // The use turned off, or no model chosen for it: the same, and the model is never called.
  const off = speech(() => "never heard", "not_enabled");
  const quiet = chatFor(homeserver.url, {}, { models: off.models });
  const second = await space(quiet, ["grace"]);
  assert.equal((await quiet.call<ChatMessage>("chat.voice.send", { conversation: second.id, ...recording(1) }, as("ada"))).voice?.transcript, "none");
  await quiet.chat.settled();
  assert.equal(off.asked.length, 0);

  // The model fails, hears nothing, or cannot read the container: failed, none, none, each told once.
  const answers: (string | Error)[] = [new WorkspaceError("unavailable", "The speech model does not answer."), "   ", new WorkspaceError("invalid_input", "A recording needs complete 16-bit PCM samples or a PCM WAV file.")];
  const failing = speech(() => answers.shift()!);
  const setup = chatFor(homeserver.url, {}, { models: failing.models });
  const third = await space(setup, ["grace"]);
  const states: (string | undefined)[] = [];
  for (const input of [recording(1), recording(1), { audio: Buffer.alloc(8000).toString("base64"), mediaType: "audio/ogg; codecs=opus", seconds: 2 }]) {
    const message = await setup.call<ChatMessage>("chat.voice.send", { conversation: third.id, ...input }, as("ada"));
    await setup.chat.settled();
    states.push((await setup.call<ChatMessage>("chat.message.get", { conversation: third.id, message: message.id }, as("grace"))).voice?.transcript);
  }
  assert.deepEqual(states, ["failed", "none", "none"]);
  assert.deepEqual(setup.of("chat.message.transcribed").map((event) => (event.data as { state: string }).state), ["failed", "none", "none"]);
});

test("VOI-033 and VOI-008: voice messages are turned off apart from the rest, and held to the longest recording", async () => {
  const setup = chatFor(homeserver.url, { "chat.voiceMessages": false });
  const room = await space(setup, ["grace"]);
  assert.deepEqual(room.may.voiceMessage, { allowed: false, why: "voiceMessagesOff", reason: "Your organization has turned voice messages off. An administrator turns them on in Admin › Apps › Chat." });
  assert.equal(await refusal(setup.call("chat.voice.send", { conversation: room.id, ...recording(1) }, as("ada"))), "forbidden");
  // Typing is as it was.
  assert.equal((await setup.call<ChatMessage>("chat.message.send", { conversation: room.id, text: "Typed instead" }, as("ada"))).text, "Typed instead");

  // The organization's longest recording, which the conversation names, bounds what is taken.
  const short = chatFor(homeserver.url, { "models.voice.messageMaxSeconds": 2 });
  const second = await space(short, ["grace"]);
  assert.equal(second.voiceMessageSeconds, 2);
  assert.equal(await refusal(short.call("chat.voice.send", { conversation: second.id, ...recording(4) }, as("ada"))), "invalid_input");
  assert.equal((await short.call<ChatMessage>("chat.voice.send", { conversation: second.id, ...recording(2) }, as("ada"))).voice?.seconds, 2);
  // Not a member, not a recording, not a thread's root: refused before anything is kept.
  assert.equal(await refusal(short.call("chat.voice.send", { conversation: second.id, ...recording(1) }, as("bob"))), "not_found");
  assert.equal(await refusal(short.call("chat.voice.send", { conversation: second.id, audio: Buffer.from("plain text, long enough to be a header of something else").toString("base64"), mediaType: "audio/wav" }, as("ada"))), "invalid_input");
  assert.equal(await refusal(short.call("chat.voice.send", { conversation: second.id, ...recording(1), thread: "no-such-root" }, as("ada"))), "not_found");
});

test("CAT-05: a voice message the provider's stream tells of first is the one the send made, with its transcript still coming", async () => {
  // The model answers only when let go, so that the stream is read while the transcript is being made.
  let release = () => {};
  const waiting = new Promise<void>((resolve) => { release = resolve; });
  const models = {
    available: async () => ({ state: "ready" }),
    transcribe: async () => { await waiting; return { text: "Minutes are in the shared folder.", seconds: 1 }; },
  } as unknown as ModelService;
  const sender = chatFor(homeserver.url, {}, { models });
  const room = await space(sender, ["grace"]);
  // Another server of the same organization: the same rooms, an index of its own that learns from the stream alone.
  const stored = (await sender.repository.conversation("acme", room.id))!;
  const reader = chatFor(homeserver.url);
  await reader.repository.putConversation(stored);
  for (const member of await sender.repository.members("acme", room.id)) await reader.repository.putMember(member);
  await reader.consumer.round("acme");
  const sent = await sender.call<ChatMessage>("chat.voice.send", { conversation: room.id, ...recording(1), waveform: [10, 900], language: "en-US" }, as("ada"));
  assert.equal(sent.voice?.transcript, "pending");
  assert.equal(await reader.consumer.round("acme"), 1);
  const told = await reader.call<ChatMessage>("chat.message.get", { conversation: room.id, message: sent.id }, as("grace"));
  assert.deepEqual([told.id, told.text, told.voice], [sent.id, "", { ...sent.voice, transcript: "pending" }]);
  assert.ok((await reader.call<{ audio: string }>("chat.voice.get", { conversation: room.id, message: sent.id }, as("grace"))).audio.length > 0);
  // The transcript, written by the first server, reaches the second by the stream as well.
  release();
  await sender.chat.settled();
  assert.equal(await reader.consumer.round("acme"), 1);
  const heard = await reader.call<ChatMessage>("chat.message.get", { conversation: room.id, message: sent.id }, as("grace"));
  assert.deepEqual([heard.text, heard.voice?.transcript, heard.edited], ["Minutes are in the shared folder.", "ready", undefined]);
  assert.deepEqual(reader.of("chat.message.transcribed").map((event) => (event.data as { state: string }).state), ["ready"]);
});

test("CAT-41: retention removes a voice message with its transcript", async () => {
  const heard = speech(() => "Quarterly numbers are in the sheet.");
  const setup = chatFor(homeserver.url, { "chat.retention.spaceDays": 30 }, { models: heard.models });
  const room = await space(setup, ["grace"]);
  const sent = await setup.call<ChatMessage>("chat.voice.send", { conversation: room.id, ...recording(1) }, as("ada"));
  await setup.chat.settled();
  const stored = (await setup.repository.message("acme", sent.id))!;
  assert.equal(stored.voice?.transcript, "ready");
  await setup.repository.atomically("default", (store) => store.putMessage({ ...stored, sentAt: Date.now() - 31 * 24 * 60 * 60 * 1000 }));
  assert.equal((await setup.chat.retain("acme")).removed, 1);
  assert.deepEqual((await setup.call<Found>("chat.message.search", { query: "Quarterly" }, as("grace"))).results, []);
  const roomId = (await setup.repository.conversation("acme", room.id))!.room!;
  assert.equal((await setup.provider.read("acme", roomId, [stored.editEvent!])).get(stored.editEvent!), undefined);
});
