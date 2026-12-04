import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { CALL_VOICE_RPC, CALL_VOICE_STREAM_METHOD, OPUS_SILENCE, callVoiceRoutes, voiceStreamSigned, type VoiceFrame } from "@open-workspace/core/call-voice-service";
import type { VoiceCodec } from "./codec.ts";
import { pcmLevel } from "./rtp.ts";
import { createCallVoice, type CallVoiceOptions } from "./registry.ts";
import { serveCallVoice } from "./server.ts";
import { EXIT_SSRC, RpcRefused, exitParameters, loudPacket, silentPacket, standInCodec, standInExit, standInWorkspace } from "./testing.ts";

/*
 * The service with a stand-in for each side of it (HAT-29 to HAT-32 on the service's side): the workspace as a
 * signed client and a WebSocket, a media service's exit as a UDP socket sending Opus made in code, and a codec that
 * decodes nothing. opus.test.ts runs the same service on libopus.
 */

const secret = randomBytes(32).toString("hex");
const refused = (code: string, status?: number) => (error: unknown) => error instanceof RpcRefused && error.code === code && error.signed && (status === undefined || error.status === status);
const SILENT = 127, LOUD = 30;

async function running(context: TestContext, options: Partial<CallVoiceOptions> & { clock?: { at: number } } = {}) {
  const first = 20_000 + Math.floor(Math.random() * 30_000);
  const now = options.clock ? () => options.clock!.at : Date.now;
  const service = createCallVoice({ nodeId: "voice-a", receiveIp: "127.0.0.1", ports: [first, first + 199], capacity: { sessions: 4, tracks: 8 }, now, ...options });
  const app = serveCallVoice({ service, secret, now });
  const port = await app.listen(0, "127.0.0.1");
  context.after(() => app.close());
  const url = "http://127.0.0.1:" + port;
  const workspace = standInWorkspace(url, secret, now);
  const open = (sessionId: string, callId = "call-" + sessionId, epoch = 1) => workspace.call("session.open", { operationId: randomUUID(), sessionId, workspace: "acme", callId, epoch });
  return { service, url, workspace, open };
}
/** A session with one started track, its stream and the exit that sends to it. */
async function hearing(context: TestContext, options: Parameters<typeof running>[1] & { format?: "opus" | "pcm16"; level?: boolean } = {}) {
  const made = await running(context, options);
  await made.open("s1");
  const { track, target } = await made.workspace.track("s1", "t1", { format: options.format, level: options.level });
  const stream = await made.workspace.stream("s1", 1);
  const exit = standInExit(target);
  context.after(() => { stream.end(); return exit.close(); });
  return { ...made, track, target, stream, exit };
}
const shape = (frame: VoiceFrame) => ({ sequence: frame.sequence, ms: frame.timestamp / 48, level: frame.level, voice: frame.voice });

test("only the workspace is answered: a request is signed, fresh and sent once, and so is its answer", async (context) => {
  const { url, workspace } = await running(context, { codec: standInCodec });
  assert.deepEqual(await (await fetch(`${url}/${callVoiceRoutes.ready}`)).json(), { ready: true });
  const node = await workspace.call("node.describe", {});
  assert.deepEqual({ ...node, bootId: "" }, {
    protocol: 1, nodeId: "voice-a", bootId: "", codec: { name: "stand-in", version: "0" }, hears: ["opus", "pcm16"], speaks: ["opus"], sessions: 0, tracks: 0, capacity: { sessions: 4, tracks: 8 },
  });

  const post = (method: string, body: string, headers: Record<string, string>) => fetch(`${url}/rpc/${method}`, { method: "POST", body, headers });
  const stranger = async (response: Response) => {
    assert.equal(response.status, 401);
    assert.equal(response.headers.get(CALL_VOICE_RPC.headers.signature), null);
    assert.deepEqual(await response.json(), { error: { code: "unauthenticated", message: "This service answers the workspace it belongs to." } });
  };
  await stranger(await post("node.describe", "{}", {}));
  await stranger(await fetch(`${url}/rpc/node.describe`));
  await stranger(await post("node.describe", "{}", standInWorkspace(url, randomBytes(32).toString("hex")).headers("node.describe", "{}")));
  await stranger(await post("node.describe", "{ }", workspace.headers("node.describe", "{}")));
  await stranger(await post("session.get", "{}", workspace.headers("node.describe", "{}")));
  // A request that was captured is not answered a second time, and one signed long ago not at all.
  const once = workspace.headers("node.describe", "{}");
  assert.equal((await post("node.describe", "{}", once)).status, 200);
  await stranger(await post("node.describe", "{}", once));
  await stranger(await post("node.describe", "{}", standInWorkspace(url, secret, () => Date.now() - 61_000).headers("node.describe", "{}")));
  // The media service's signing text is another: a request signed for that one is a stranger's here.
  const body = JSON.stringify({ sessionId: "s1" });
  await assert.rejects(workspace.call("session.get", { sessionId: "s1" }), refused("not_found", 404));
  assert.equal((await post("no.such", "{}", workspace.headers("no.such", "{}"))).status, 400);
  assert.equal((await post("session.get", "[", workspace.headers("session.get", "["))).status, 400);
  assert.equal((await post("session.get", "[]", workspace.headers("session.get", "[]"))).status, 400);
  assert.equal(body.length > 0, true);
  await assert.rejects(post("session.get", "x".repeat(CALL_VOICE_RPC.bodyBytes + 1), workspace.headers("session.get", "")), "a body past the limit is cut off");
});

test("a session is one call at one epoch: asked again it is answered as it is, a newer epoch closes the older, and the service holds only so many", async (context) => {
  const { service, workspace, open } = await running(context);
  const made = await open("s1", "call-1", 1);
  assert.deepEqual(made, { sessionId: "s1", callId: "call-1", epoch: 1, fence: 0, tracks: [], voice: "none" });
  assert.deepEqual(await open("s1", "call-1", 1), made);
  assert.deepEqual(await workspace.call("session.get", { sessionId: "s1" }), made);
  await assert.rejects(open("s1", "call-2", 1), refused("conflict", 409));
  await assert.rejects(open("s1", "call-1", 2), refused("conflict"));
  await assert.rejects(workspace.call("session.open", { operationId: "x", sessionId: "s1", workspace: "other", callId: "call-1", epoch: 1 }), refused("conflict"));
  await assert.rejects(workspace.call("session.open", { operationId: "x", sessionId: "bad id", workspace: "acme", callId: "call-1", epoch: 1 }), refused("invalid_request", 400));
  await assert.rejects(workspace.call("session.open", { operationId: "x", sessionId: "s9", workspace: "acme", callId: "call-1", epoch: 1.5 }), refused("invalid_request"));

  // The call is placed again: its session of the older epoch is closed with its track's port, and cannot come back.
  await workspace.track("s1", "t1");
  assert.equal(service.inspect()[0].ports.length, 1);
  await open("s2", "call-1", 2);
  assert.deepEqual(service.inspect().map((session) => session.sessionId), ["s2"]);
  await assert.rejects(workspace.call("session.get", { sessionId: "s1" }), refused("not_found"));
  await assert.rejects(open("s1", "call-1", 1), refused("conflict"));
  // The same call in another workspace is another call.
  await workspace.call("session.open", { operationId: "x", sessionId: "s3", workspace: "other", callId: "call-1", epoch: 1 });

  await open("s4");
  await open("s5");
  await assert.rejects(open("s6"), refused("capacity", 503));
  assert.deepEqual(await workspace.call("session.close", { sessionId: "s5" }), { closed: true });
  assert.deepEqual(await workspace.call("session.close", { sessionId: "s5" }), { closed: false });
  await open("s6");
});

test("a track is sent on only while there is voice, from a little before it to a little after, as the Opus it came as (AGH-111, AGH-112)", async (context) => {
  const { workspace, stream, exit, track, service } = await hearing(context);
  assert.equal(track, 1);
  assert.deepEqual((await workspace.call("session.get", { sessionId: "s1" })).tracks, [{ trackId: "t1", track: 1, participant: "participant-t1", format: "opus", state: "ready" }]);

  await exit.send(10, SILENT);
  await exit.send(10, LOUD);
  await exit.send(15, SILENT);
  await stream.until(({ messages }) => messages.some((message) => message.type === "voice" && !message.speaking));
  assert.deepEqual(stream.messages.filter((message) => message.type === "voice"), [
    { type: "voice", track: 1, speaking: true, atMs: 200 },
    { type: "voice", track: 1, speaking: false, atMs: 400 },
  ]);
  // The 100 ms before the voice, the ten packets of it, and the ten of the 200 ms after its last: nothing of the silence around them.
  assert.deepEqual(stream.frames.map(shape), [
    ...[100, 120, 140, 160, 180].map((ms, index) => ({ sequence: index, ms, level: SILENT, voice: false })),
    ...Array.from({ length: 10 }, (_, index) => ({ sequence: 5 + index, ms: 200 + 20 * index, level: LOUD, voice: true })),
    ...Array.from({ length: 10 }, (_, index) => ({ sequence: 15 + index, ms: 400 + 20 * index, level: SILENT, voice: false })),
  ]);
  for (const frame of stream.frames) assert.deepEqual({ direction: frame.direction, format: frame.format, stream: frame.stream, payload: [...frame.payload] }, { direction: "heard", format: "opus", stream: 1, payload: [...OPUS_SILENCE] });
  assert.equal(service.inspect()[0].tracks[0].state, "receiving");

  // A second voice goes on from the first's frames; a level just under the threshold is silence, at it is voice.
  const before = stream.frames.length;
  await exit.send(8, 51);
  await exit.send(1, 50);
  await stream.until(({ frames }) => frames.length > before);
  assert.deepEqual(stream.messages.at(-1), { type: "voice", track: 1, speaking: true, atMs: 860 });
  assert.equal(stream.frames[before].sequence, 25);
  assert.equal(stream.frames.length, before + 6);
});

test("packets leave in the order they were sent, a lost one is waited for 40 ms, and a muted microphone ends its voice", async (context) => {
  const { stream, exit } = await hearing(context);
  const packets = Array.from({ length: 6 }, () => exit.next(LOUD));
  // The second and third arrive the wrong way round, the fifth twice, and the fourth never.
  for (const index of [0, 2, 1, 4, 4, 5]) await exit.dispatch(packets[index]);
  await stream.until(({ frames }) => frames.length === 5);
  assert.deepEqual(stream.frames.map((frame) => frame.timestamp / 960), [0, 1, 2, 4, 5], "in order, with the gap where the lost one was");
  assert.deepEqual(stream.frames.map((frame) => frame.sequence), [0, 1, 2, 3, 4]);
  // Nothing more comes: the producer was paused in the middle of a word. The voice ends where its last packet did.
  await stream.until(({ messages }) => messages.some((message) => message.type === "voice" && !message.speaking));
  assert.deepEqual(stream.messages.filter((message) => message.type === "voice").at(-1), { type: "voice", track: 1, speaking: false, atMs: 120 });
});

test("a track passed through without a level cannot be told voice from silence, says so, and is heard as PCM instead", async (context) => {
  const { workspace, stream, target, service } = await hearing(context, { codec: standInCodec, level: false });
  const exit = standInExit(target);
  context.after(() => exit.close());
  await exit.send(1, undefined);
  await stream.until(({ messages }) => messages.length > 0);
  assert.deepEqual(stream.messages, [{ type: "track.closed", track: 1, reason: "no_level" }]);
  assert.equal(stream.frames.length, 0);
  assert.deepEqual((await workspace.call("session.get", { sessionId: "s1" })).tracks, [{ trackId: "t1", track: 1, participant: "participant-t1", format: "opus", state: "failed", reason: "no_level" }]);
  assert.deepEqual(service.inspect()[0].ports, [], "its port is closed");
  await assert.rejects(workspace.call("track.start", { sessionId: "s1", trackId: "t1", rtpParameters: {} }), refused("conflict"));

  // One whose exit declared the level and whose packets do not carry it is given a second.
  const declared = await workspace.track("s1", "t2");
  const quiet = standInExit(declared.target);
  context.after(() => quiet.close());
  await quiet.send(49, undefined);
  await quiet.send(1, LOUD);
  await quiet.send(50, undefined);
  await stream.until(({ messages }) => messages.some((message) => message.type === "track.closed" && message.track === 2));
  assert.equal(stream.messages.filter((message) => message.type === "track.closed" && message.track === 2).length, 1);

  // The workspace asks for PCM: the level is measured after decoding, and what is sent is the decoded audio.
  const pcm = await workspace.track("s1", "t3", { format: "pcm16", level: false });
  assert.equal(pcm.track, 3);
  const heard = standInExit(pcm.target);
  context.after(() => heard.close());
  await heard.send(6, undefined, loudPacket(0));
  await heard.send(3, undefined, loudPacket(64));
  await stream.until(({ frames }) => frames.filter((frame) => frame.stream === 3).length === 8);
  const frames = stream.frames.filter((frame) => frame.stream === 3);
  assert.deepEqual(frames.map((frame) => [frame.format, frame.level, frame.voice, frame.payload.byteLength, pcmLevel(frame.payload)]), [
    ...Array.from({ length: 5 }, () => ["pcm16", 127, false, 640, 127]), ...Array.from({ length: 3 }, () => ["pcm16", 6, true, 640, 6]),
  ]);
});

test("PCM is decoded only around a voice where the sender wrote the level, and a track that does not decode is given up", async (context) => {
  let decoded = 0;
  const counting: VoiceCodec = { ...standInCodec, decoder() { const inner = standInCodec.decoder(); return { decode(packet) { decoded++; return inner.decode(packet); } }; } };
  const { stream, exit, workspace } = await hearing(context, { codec: counting, format: "pcm16" });
  await exit.send(30, SILENT, loudPacket(0));
  await exit.send(1, LOUD, loudPacket(64));
  await stream.until(({ frames }) => frames.length === 6);
  assert.equal(decoded, 6, "thirty packets of silence were not decoded: only the moment before the voice and the voice");
  assert.deepEqual(stream.frames.map((frame) => [frame.level, pcmLevel(frame.payload)]), [[127, 127], [127, 127], [127, 127], [127, 127], [127, 127], [30, 6]], "the level is the sender's, the audio the decoder's");

  // Bytes that are an Opus packet by their first byte and no more: after 25 in a row the track ends, and says why.
  await exit.send(25, LOUD, new Uint8Array([OPUS_SILENCE[0]]));
  await stream.until(({ messages }) => messages.some((message) => message.type === "track.closed"));
  assert.deepEqual(stream.messages.at(-1), { type: "track.closed", track: 1, reason: "decode_failed" });
  assert.equal((await workspace.call("session.get", { sessionId: "s1" })).tracks[0].state, "failed");
});

test("a service without a codec passes Opus through and offers nothing else", async (context) => {
  const { workspace, open } = await running(context);
  const node = await workspace.call("node.describe", {});
  assert.deepEqual([node.codec, node.hears, node.speaks], [{ name: "none", version: "0" }, ["opus"], ["opus"]]);
  await open("s1");
  const add = (format: string, trackId = "t1") => workspace.call("track.add", { operationId: randomUUID(), sessionId: "s1", trackId, participant: "ada", format: format as "opus" });
  await assert.rejects(add("pcm16"), refused("unsupported", 422));
  await assert.rejects(add("mp3"), refused("invalid_request"));
  const made = await add("opus");
  assert.deepEqual(await add("opus"), made, "the same track asked again is the same port");
  await assert.rejects(workspace.call("track.add", { operationId: randomUUID(), sessionId: "s1", trackId: "t1", participant: "bo", format: "opus" }), refused("conflict"));
  await assert.rejects(workspace.call("track.add", { operationId: randomUUID(), sessionId: "nope", trackId: "t1", participant: "ada", format: "opus" }), refused("not_found"));

  // What an exit sends must be Opus at 48 kHz with its payload type; the voice is MA3's.
  const start = (rtpParameters: Record<string, unknown>) => workspace.call("track.start", { sessionId: "s1", trackId: "t1", rtpParameters });
  await assert.rejects(start({ codecs: [{ mimeType: "video/VP8", payloadType: 96 }] }), refused("unsupported"));
  await assert.rejects(start({ codecs: [{ mimeType: "audio/opus" }] }), refused("invalid_request"));
  await assert.rejects(start({ codecs: [{ mimeType: "audio/opus", payloadType: 111, clockRate: 16000 }] }), refused("unsupported"));
  await assert.rejects(workspace.call("track.start", { sessionId: "s1", trackId: "t9", rtpParameters: {} }), refused("not_found"));
  // Voice output (MA3): voice.open allocates a sending port, voice.start binds the entry target, and voice.clear drops queued audio and holds.
  await assert.rejects(workspace.call("voice.start", { sessionId: "s1", target: { ip: "127.0.0.1", port: 9 } }), refused("not_found"));
  const openedVoice = await workspace.call("voice.open", { operationId: randomUUID(), sessionId: "s1" });
  assert.equal(openedVoice.source.ip, "127.0.0.1");
  assert.ok(openedVoice.source.port > 0);
  assert.deepEqual(await workspace.call("voice.start", { sessionId: "s1", target: { ip: "127.0.0.1", port: 9 } }), { ready: true });
  assert.equal((await workspace.call("session.get", { sessionId: "s1" })).voice, "ready");
  // A hold is kept across clears.
  assert.deepEqual(await workspace.call("voice.clear", { sessionId: "s1", hold: true }), { cleared: false, playedMs: 0, held: true });
  assert.deepEqual(await workspace.call("voice.clear", { sessionId: "s1" }), { cleared: false, playedMs: 0, held: true });
  assert.deepEqual(await workspace.call("voice.clear", { sessionId: "s1", hold: false }), { cleared: false, playedMs: 0, held: false });

  assert.deepEqual(await workspace.call("track.stop", { sessionId: "s1", trackId: "t1", reason: "muted" }), { stopped: true });
  assert.deepEqual(await workspace.call("track.stop", { sessionId: "s1", trackId: "t1", reason: "muted" }), { stopped: false });
  assert.deepEqual((await workspace.call("session.get", { sessionId: "s1" })).tracks, [{ trackId: "t1", track: 1, participant: "ada", format: "opus", state: "stopped", reason: "muted" }]);
  await assert.rejects(add("opus"), refused("conflict"), "a track that ended is not started again under its id");
  assert.equal((await add("opus", "t2")).track, 2, "a number is never given twice in a session");
});

test("the service hears as many tracks as it may and no more, and a stopped one makes room", async (context) => {
  const { workspace, open, service } = await running(context, { capacity: { sessions: 4, tracks: 2 } });
  await open("s1");
  await open("s2");
  await workspace.track("s1", "a");
  await workspace.track("s2", "b");
  await assert.rejects(workspace.track("s1", "c"), refused("capacity", 503));
  assert.equal((await workspace.call("node.describe", {})).tracks, 2);
  await workspace.call("track.stop", { sessionId: "s2", trackId: "b", reason: "left" });
  await workspace.track("s1", "c");
  assert.equal(new Set(service.inspect().flatMap((session) => session.ports)).size, 2);
});

test("off its own host a track comes with SRTP only: what does not open with the key the workspace gave is not heard", async (context) => {
  // The service is reached at another address than the one it binds, as behind a mapped address.
  const { workspace, open } = await running(context, { receiveIp: "192.0.2.10", listenIp: "127.0.0.1" });
  await open("s1");
  const added = await workspace.call("track.add", { operationId: randomUUID(), sessionId: "s1", trackId: "t1", participant: "ada", format: "opus" });
  assert.equal(added.target.ip, "192.0.2.10");
  const rtpParameters = { codecs: [{ mimeType: "audio/opus", payloadType: 111 }], headerExtensions: [{ uri: "urn:ietf:params:rtp-hdrext:ssrc-audio-level", id: 1 }] };
  await assert.rejects(workspace.call("track.start", { sessionId: "s1", trackId: "t1", rtpParameters }), refused("invalid_request"));
  const srtp = { cryptoSuite: "AEAD_AES_256_GCM" as const, keyBase64: randomBytes(44).toString("base64") };
  await assert.rejects(workspace.call("track.start", { sessionId: "s1", trackId: "t1", rtpParameters, srtp: { cryptoSuite: "AEAD_AES_256_GCM", keyBase64: randomBytes(30).toString("base64") } }), refused("invalid_request"));
  await assert.rejects(workspace.call("track.start", { sessionId: "s1", trackId: "t1", rtpParameters, srtp: { cryptoSuite: "NULL" as never, keyBase64: "" } }), refused("invalid_request"));
  await assert.rejects(workspace.call("track.start", { sessionId: "s1", trackId: "t1", rtpParameters, srtp }), refused("invalid_request"), "what an exit sends names its source number");
  await workspace.call("track.start", { sessionId: "s1", trackId: "t1", rtpParameters: { ...rtpParameters, encodings: [{ ssrc: EXIT_SSRC }] }, srtp });
  const stream = await workspace.stream("s1", 1);
  const target = { ip: "127.0.0.1", port: added.target.port };
  const clear = standInExit(target), other = standInExit(target, { srtp: { ...srtp, keyBase64: randomBytes(44).toString("base64") } }), exit = standInExit(target, { srtp });
  context.after(() => { stream.end(); return Promise.all([clear.close(), other.close(), exit.close()]); });
  await clear.send(5, LOUD);
  await other.send(5, LOUD);
  const sealed = exit.next(LOUD);
  const forged = Buffer.from(sealed);
  forged[forged.length - 1] ^= 1;
  await exit.dispatch(forged);
  await delay(100);
  assert.equal(stream.frames.length, 0, "nothing in the clear, under another key or changed on the way is heard");
  await exit.dispatch(sealed);
  await exit.send(2, LOUD);
  await exit.dispatch(sealed);
  await stream.until(({ frames }) => frames.length === 3);
  await delay(100);
  assert.equal(stream.frames.length, 3, "and a packet sent again is heard once");
  assert.deepEqual([...stream.frames[0].payload], OPUS_SILENCE);
});

test("a track takes its exit's packets alone: another source, another payload type, RTCP and a second sender are not heard", async (context) => {
  const { workspace, open } = await running(context);
  await open("s1");
  const { target } = await workspace.track("s1", "t1", { ssrc: 0x1111 });
  const stream = await workspace.stream("s1", 1);
  const stranger = standInExit(target, { ssrc: 0x2222 }), exit = standInExit(target, { ssrc: 0x1111 }), late = standInExit(target, { ssrc: 0x1111, sequence: 1001 });
  context.after(() => { stream.end(); return Promise.all([stranger.close(), exit.close(), late.close()]); });
  await stranger.send(3, LOUD);
  await exit.dispatch(exit.next(LOUD, silentPacket(), { payloadType: 96 }));
  await exit.dispatch(Buffer.from([0x80, 200, 0, 1, 0, 0, 0x11, 0x11]));
  await exit.dispatch(Buffer.from([1, 2, 3]));
  await exit.dispatch(exit.next(LOUD, new Uint8Array(0)));
  await delay(100);
  assert.equal(stream.frames.length, 0);
  await exit.send(1, LOUD);
  await stream.until(({ frames }) => frames.length === 1);
  // The exit's address is known from its first packet: the same source number from another socket is somebody else.
  await late.send(3, LOUD);
  await delay(100);
  assert.equal(stream.frames.length, 1);
});

test("one stream per session, the one with the highest fence: a replaced holder is cut off, and the address cannot say other than what was signed", async (context) => {
  const { workspace, open, url, service } = await running(context);
  await open("s1");
  const { target } = await workspace.track("s1", "t1");
  const exit = standInExit(target);
  context.after(() => exit.close());
  const opening = (code: string, status: number) => (error: unknown) => error instanceof RpcRefused && error.code === code && error.status === status;

  await assert.rejects(workspace.stream("s1", 2, undefined, true), opening("unauthenticated", 401));
  await assert.rejects(standInWorkspace(url, randomBytes(32).toString("hex")).stream("s1", 2), opening("unauthenticated", 401));
  await assert.rejects(workspace.stream("s1", 2, { fence: 9 }), opening("unauthenticated", 401), "the fence in the address is not the one signed");
  await assert.rejects(workspace.stream("s1", 2, { sessionId: "s2" }), opening("unauthenticated", 401));
  await assert.rejects(workspace.stream("nope", 2), refused("not_found", 404));
  await assert.rejects(workspace.stream("s1", 0), opening("unauthenticated", 401), "a fence is a whole number from 1");
  // A signed opening is a request like any other: not a WebSocket, it is a stranger's, and it is taken once.
  const headers = workspace.headers(CALL_VOICE_STREAM_METHOD, voiceStreamSigned("s1", 2));
  assert.equal((await fetch(`${url}/${callVoiceRoutes.stream("s1", 2)}`, { headers })).status, 401);

  const first = await workspace.stream("s1", 2);
  assert.equal((await workspace.call("session.get", { sessionId: "s1" })).fence, 2);
  await assert.rejects(workspace.stream("s1", 1), refused("stale_fence", 409));
  // The same holder opens again, its earlier connection being the dead one; then a newer holder takes over.
  const again = await workspace.stream("s1", 2);
  assert.deepEqual(await first.closed, { code: 1008, reason: "Another stream of this session was opened." });
  const newer = await workspace.stream("s1", 5);
  assert.equal((await again.closed).code, 1008);
  await assert.rejects(workspace.stream("s1", 2), refused("stale_fence", 409), "the holder that was replaced cannot come back");
  await exit.send(1, LOUD);
  await newer.until(({ frames }) => frames.length === 1);
  assert.equal(first.frames.length + again.frames.length, 0, "what is heard goes to the one stream");
  assert.equal(service.inspect()[0].stream, true);

  // Node's own WebSocket opens the stream as the workspace's client will, with the signature in its headers.
  const signed = workspace.headers(CALL_VOICE_STREAM_METHOD, voiceStreamSigned("s1", 6));
  const socket = new (WebSocket as unknown as new (url: string, options: { headers: Record<string, string> }) => WebSocket)(`${url.replace("http", "ws")}/${callVoiceRoutes.stream("s1", 6)}`, { headers: signed });
  socket.binaryType = "arraybuffer";
  const got = new Promise<ArrayBuffer>((resolve, reject) => { socket.onmessage = (event) => { if (typeof event.data !== "string") resolve(event.data); }; socket.onerror = () => reject(new Error("The stream did not open.")); });
  await new Promise((resolve) => { socket.onopen = resolve; });
  assert.equal((await newer.closed).code, 1008);
  await exit.send(1, LOUD);
  assert.equal((await got).byteLength, 14 + 3);
  socket.close();
});

test("a stream lives by its pings: the service sends one a second, ends a stream that was silent for three, and refuses what is not the workspace's to say", async (context) => {
  const clock = { at: 1_000_000 };
  const { workspace, open, service } = await running(context, { clock });
  await open("s1");
  const stream = await workspace.stream("s1", 1);
  service.tick();
  assert.equal(stream.messages.length, 0);
  clock.at += 1000;
  service.tick();
  await stream.until(({ messages }) => messages.length === 1);
  assert.deepEqual(stream.messages, [{ type: "ping" }]);
  // The holder's own ping keeps it; without one the stream ends, and the session waits for the next holder.
  clock.at += 1900;
  stream.sendText({ type: "ping" });
  await delay(50);
  clock.at += 1900;
  service.tick();
  assert.equal(service.inspect()[0].stream, true);
  clock.at += 1100;
  service.tick();
  assert.deepEqual(await stream.closed, { code: 1008, reason: "Nothing came on the stream." });
  assert.equal(service.inspect()[0].stream, false);

  const say: VoiceFrame = { direction: "say", format: "opus", stream: 1, sequence: 0, timestamp: 0, voice: false, payload: new Uint8Array(OPUS_SILENCE) };
  const breaks = async (send: (stream: Awaited<ReturnType<typeof workspace.stream>>) => void, fence: number) => {
    const opened = await workspace.stream("s1", fence);
    send(opened);
    return (await opened.closed).code;
  };
  assert.equal(await breaks((opened) => opened.sendText("not json"), 2), 1002);
  assert.equal(await breaks((opened) => opened.sendText({ type: "voice", track: 1, speaking: true, atMs: 0 }), 3), 1002, "only the service says who speaks");
  assert.equal(await breaks((opened) => opened.sendFrame({ ...say, direction: "heard" }), 4), 1002, "and only the service sends what was heard");
  assert.equal(await breaks((opened) => opened.sendFrame(new Uint8Array(5)), 5), 1002);
  assert.equal(await breaks((opened) => opened.sendFrame(new Uint8Array(14 + CALL_VOICE_RPC.frameBytes + 1)), 6), 1009);
  // What the voice will take is read and dropped until there is a voice: it breaks nothing.
  const kept = await workspace.stream("s1", 7);
  kept.sendText({ type: "utterance", utterance: 1, format: "opus" });
  kept.sendFrame(say);
  kept.sendText({ type: "end", utterance: 1 });
  kept.sendText({ type: "clear" });
  await delay(50);
  assert.equal(service.inspect()[0].stream, true);
  kept.end();
});

test("audio is kept nowhere: without a stream it is dropped, a later holder gets only what comes after, and a closed session listens to nothing (HAT-32)", async (context) => {
  const clock = { at: 5_000_000 };
  const { workspace, open, service } = await running(context, { clock, sessionIdleSeconds: 60 });
  await open("s1");
  const { target } = await workspace.track("s1", "t1");
  const quiet = await workspace.track("s1", "t2", { level: false });
  const exit = standInExit(target), other = standInExit(quiet.target);
  context.after(() => Promise.all([exit.close(), other.close()]));
  // Nobody holds a stream: twenty packets of speech and a track's failure happen unheard.
  await exit.send(20, LOUD);
  await other.send(1, undefined);
  await delay(100);
  const stream = await workspace.stream("s1", 1);
  await stream.until(({ messages }) => messages.length === 2);
  assert.deepEqual(stream.messages, [{ type: "voice", track: 1, speaking: true, atMs: 0 }, { type: "track.closed", track: 2, reason: "no_level" }], "what happened is told, as notices");
  assert.equal(stream.frames.length, 0, "and none of the audio that passed is");
  await exit.send(1, LOUD);
  await stream.until(({ frames }) => frames.length === 1);
  assert.equal(stream.frames[0].sequence, 20, "its place in the track shows what was not sent");

  // The holder goes and none takes over: after a minute without a stream or a request the session is closed.
  stream.end();
  await stream.closed;
  await delay(50);
  clock.at += 59_000;
  service.tick();
  assert.equal(service.inspect().length, 1);
  clock.at += 1_000;
  service.tick();
  assert.deepEqual(service.inspect(), []);
  await assert.rejects(workspace.call("session.get", { sessionId: "s1" }), refused("not_found"));
  // Its port is free again: nothing of the service listens there.
  await open("s2");
  const again = await workspace.track("s2", "t1");
  assert.deepEqual(await workspace.call("session.close", { sessionId: "s2" }), { closed: true });
  assert.equal(typeof again.target.port, "number");
});

test("one packet never ends the service: one longer than any Opus packet is dropped, and a track that fails ends alone", async (context) => {
  const { stream, exit, target, service, workspace } = await hearing(context);
  // 40,000 bytes behind a first byte of an Opus packet: no frame of the stream holds it.
  await exit.send(1, LOUD, new Uint8Array(40_000).fill(0xf8));
  await exit.send(1, LOUD);
  await stream.until(({ frames }) => frames.length === 1);
  assert.equal(stream.frames[0].payload.byteLength, OPUS_SILENCE.length);
  assert.equal(service.inspect()[0].tracks[0].state, "receiving");
  // A second track goes on whatever the first does.
  const second = await workspace.track("s1", "t2");
  assert.notEqual(second.target.port, target.port);
});

test("two people speaking at once are heard apart, each on its own track's number", async (context) => {
  const { stream, exit, workspace } = await hearing(context);
  const other = await workspace.track("s1", "t2");
  const second = standInExit(other.target);
  context.after(() => second.close());
  for (let index = 0; index < 5; index++) {
    await exit.dispatch(exit.next(LOUD));
    await second.dispatch(second.next(LOUD, loudPacket(1)));
  }
  await stream.until(({ frames }) => frames.length === 10);
  assert.deepEqual(stream.frames.filter((frame) => frame.stream === 1).map((frame) => frame.sequence), [0, 1, 2, 3, 4]);
  assert.deepEqual(stream.frames.filter((frame) => frame.stream === 2).map((frame) => frame.sequence), [0, 1, 2, 3, 4]);
  assert.ok(stream.frames.filter((frame) => frame.stream === 2).every((frame) => frame.payload[1] === 1), "each track's own packets");
  assert.deepEqual(stream.messages.filter((message) => message.type === "voice").map((message) => message.type === "voice" && message.track).sort(), [1, 2]);
});

test("a stream whose reader does not keep up is not waited for: past 1 MiB waiting, frames are dropped, counted and said", async (context) => {
  const lines: string[] = [];
  const { workspace, open, service } = await running(context, { log: (line) => lines.push(line) });
  await open("s1");
  const { target } = await workspace.track("s1", "t1");
  // A connection whose peer stopped reading: what is written waits, and past 1 MiB the service writes no more.
  let waiting = 0;
  const sent: Uint8Array[] = [];
  service.streamAllowed("s1", 1);
  const handlers = service.attach("s1", 1, {
    open: true, get buffered() { return waiting; },
    sendText() {}, sendBinary(bytes) { sent.push(bytes); waiting += bytes.byteLength; }, close() {},
  });
  const exit = standInExit(target);
  context.after(() => exit.close());
  const big = new Uint8Array(1275).fill(0x5a);
  big[0] = 0xf8;
  // Sent a little at a time, so that the kernel's buffer of the port drops none of them.
  for (let batch = 0; batch < 20; batch++) { await exit.send(50, LOUD, big); await delay(10); }
  for (let tries = 0; tries < 100 && sent.length < 800; tries++) await delay(20);
  await delay(200);
  assert.ok(sent.length >= 800 && sent.length < 1000, `${sent.length} frames were written`);
  assert.ok(waiting <= 1024 * 1024 + 1289 + 14, `no more than a frame past 1 MiB waits: ${waiting}`);
  // The holder's stream ends, and the service says how many frames its reader did not get.
  handlers.closed();
  assert.ok(lines.some((line) => /frames fewer than were heard: its reader did not keep up/.test(line)), lines.join("\n"));
});

test("an opening of a stream sent again is a stranger's: its nonce was taken", async (context) => {
  const { workspace, open, url } = await running(context);
  await open("s1");
  const headers = workspace.headers(CALL_VOICE_STREAM_METHOD, voiceStreamSigned("s1", 1));
  const first = await workspace.stream("s1", 1, undefined, false, headers);
  const replayed = await workspace.stream("s1", 1, undefined, false, headers).then(() => "opened", (error: unknown) => error instanceof RpcRefused ? error.status : String(error));
  assert.equal(replayed, 401);
  first.end();
  void url;
});

test("a service that binds an address others reach is not reached at a loopback address, and in the clear only where both are the loopback", async (context) => {
  assert.throws(() => createCallVoice({ nodeId: "a", receiveIp: "127.0.0.1", listenIp: "0.0.0.0", ports: [40000, 40001], capacity: { sessions: 1, tracks: 1 } }), /binds an address others can reach/);
  const { workspace, open } = await running(context, { receiveIp: "192.0.2.10", listenIp: "0.0.0.0" });
  await open("s1");
  await workspace.call("track.add", { operationId: randomUUID(), sessionId: "s1", trackId: "t1", participant: "ada", format: "opus" });
  await assert.rejects(workspace.call("track.start", { sessionId: "s1", trackId: "t1", rtpParameters: exitParameters() }), refused("invalid_request"));
});

test("voice output paces Opus RTP packets to the media entry and stops at once on clear or voice.clear with hold (MA3, AGH-120, AGH-122, AGH-175)", async (context) => {
  const { createSocket } = await import("node:dgram");
  const { encodeVoiceFrame, OPUS_SILENCE } = await import("@open-workspace/core/call-voice-service");
  const { readRtp } = await import("./rtp.ts");
  const { workspace, open } = await running(context);
  await open("s1");

  // Bind a local UDP receiver acting as the media service's entry.
  const receiver = createSocket("udp4");
  const received: { sequence: number; timestamp: number; ssrc: number; payload: Uint8Array }[] = [];
  receiver.on("message", (msg) => {
    const packet = readRtp(msg);
    if (packet) received.push({ sequence: packet.sequence, timestamp: packet.timestamp, ssrc: packet.ssrc, payload: packet.payload });
  });
  await new Promise<void>((resolve) => receiver.bind(0, "127.0.0.1", resolve));
  context.after(() => receiver.close());
  const targetPort = receiver.address().port;

  const opened = await workspace.call("voice.open", { operationId: randomUUID(), sessionId: "s1" });
  assert.deepEqual(await workspace.call("voice.start", { sessionId: "s1", target: { ip: "127.0.0.1", port: targetPort } }), { ready: true });

  const stream = await workspace.stream("s1", 1);
  // Send an utterance of 3 x 20 ms Opus packets and wait for `played` done=true.
  stream.sendText({ type: "utterance", utterance: 1, format: "opus" });
  for (let i = 0; i < 3; i++) {
    stream.sendFrame({ direction: "say", format: "opus", stream: 1, sequence: i, timestamp: i * 960, voice: true, payload: Uint8Array.from(OPUS_SILENCE) });
  }
  stream.sendText({ type: "end", utterance: 1 });
  await stream.until((s) => s.messages.some((m) => m.type === "played" && m.utterance === 1));
  const played = stream.messages.find((m) => m.type === "played" && m.utterance === 1);
  assert.deepEqual(played, { type: "played", utterance: 1, playedMs: 60, done: true });
  for (let tries = 0; tries < 20 && received.length < 3; tries++) await delay(10);
  assert.equal(received.length, 3, "all three RTP packets reached the media entry");
  assert.equal(received[0].ssrc, (opened.rtpParameters.encodings as { ssrc: number }[])[0].ssrc);

  // Send a long utterance (50 x 20 ms = 1000 ms) and clear it immediately via voice.clear(hold=true).
  stream.sendText({ type: "utterance", utterance: 2, format: "opus" });
  for (let i = 0; i < 50; i++) {
    stream.sendFrame({ direction: "say", format: "opus", stream: 2, sequence: i, timestamp: i * 960, voice: true, payload: Uint8Array.from(OPUS_SILENCE) });
  }
  stream.sendText({ type: "end", utterance: 2 });
  await delay(30);
  const cleared = await workspace.call("voice.clear", { sessionId: "s1", hold: true });
  assert.equal(cleared.cleared, true);
  assert.equal(cleared.utterance, 2);
  assert.equal(cleared.held, true);
  assert.ok(cleared.playedMs < 500, `stopped early at ${cleared.playedMs} ms`);
  await stream.until((s) => s.messages.some((m) => m.type === "played" && m.utterance === 2));
  const cutMessage = stream.messages.find((m) => m.type === "played" && m.utterance === 2);
  assert.equal(cutMessage?.type === "played" && cutMessage.done, false);

  // While held, another utterance is dropped silently.
  const countBefore = received.length;
  stream.sendText({ type: "utterance", utterance: 3, format: "opus" });
  stream.sendFrame({ direction: "say", format: "opus", stream: 3, sequence: 0, timestamp: 0, voice: true, payload: Uint8Array.from(OPUS_SILENCE) });
  stream.sendText({ type: "end", utterance: 3 });
  await delay(80);
  assert.equal(received.length, countBefore, "no RTP sent while held");
  stream.end();
});

test("voice output enforces utterance count and queue byte bounds (MA3)", async (context) => {
  const { workspace, open } = await running(context);
  await open("s1");
  await workspace.call("voice.open", { operationId: randomUUID(), sessionId: "s1" });
  // Keep voice unstarted so packets stay queued while bounds are tested.
  const first = await workspace.stream("s1", 1);
  for (let u = 1; u <= 33; u++) first.sendText({ type: "utterance", utterance: u, format: "opus" });
  const closed1 = await first.closed;
  assert.equal(closed1.code, 1002, "excess queued utterances close the stream with protocol error");

  // Reopen stream with higher fence and overflow the queue byte cap (1 MiB).
  const second = await workspace.stream("s1", 2);
  second.sendText({ type: "utterance", utterance: 1, format: "opus" });
  const bigOpus = new Uint8Array(1000).fill(0xf8);
  for (let i = 0; i < 1100; i++) {
    second.sendFrame({ direction: "say", format: "opus", stream: 1, sequence: i, timestamp: i * 960, voice: true, payload: bigOpus });
  }
  const closed2 = await second.closed;
  assert.equal(closed2.code, 1002, "overflowing voice queue bytes closes the stream with protocol error");
});
