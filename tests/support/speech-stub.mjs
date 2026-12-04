// A stand-in for a speech recognition service, for the tests of voice input (V1). It is never a real provider, its key
// is no real key, and it recognizes nothing: the tests tell it what was "said", and it answers with that text the way
// the two engines of the models module are answered (modules/models/server/engines).
//
//   GET  /v1/models                      the models it offers: gpt-realtime-whisper (words while audio arrives) and
//                                        whisper-1 (the text at the end)
//   POST /v1/audio/transcriptions        OpenAI's transcription API: a recording as multipart form data, the text back
//   GET  /v1/realtime?intent=transcription   upgraded to a WebSocket: OpenAI's realtime transcription session. Audio
//                                        appended reveals the words said, one for every 0.4 s of audio, as deltas;
//                                        `input_audio_buffer.commit` answers with the whole text
//   POST /stub/say                       { text, language? }: what is said from now on, for a language (`zh`) or all
//   POST /stub/script                    { responses: [{ status: 500 } | { status: 429, retryAfter: 1 } | { realtime:
//                                        "error" | "drop", afterSeconds }] }: what the next calls answer instead
//   GET  /stub/requests                  what it was asked, in order: the path, the model, the language, the hints,
//                                        the seconds of audio it received and, for a recording, whether it came as
//                                        `wav` or as the `ogg` of a call's live utterance, whether the key was right
//   POST /stub/reset                     forgets what is said, the scripts and the requests
//
// `node tests/support/speech-stub.mjs` starts one on a free port and prints {"port":…} on its first line; the tests
// import `startSpeechStub`.
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";

export const SPEECH_KEY = "stub-speech-key-for-tests";
export const SPEECH_MODELS = ["gpt-realtime-whisper", "whisper-1", "tts-1"];
const SYNTHESIS_MODELS = ["tts-1", "gpt-4o-mini-tts"];
/** What the stand-in hears when a test said nothing else. */
export const DEFAULT_SPEECH = "Remind the team about the review on Friday.";
/** How much audio reveals one more word of a realtime session. */
const WORD_SECONDS = 0.4;
/** One 20 ms Opus silence packet (RFC 6716), matching platform/core OPUS_SILENCE. */
const OPUS_SILENCE = Uint8Array.from([0xf8, 0xff, 0xfe]);

const oggCrcTable = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index++) {
    let value = index << 24;
    for (let bit = 0; bit < 8; bit++) value = value & 0x80000000 ? (value << 1) ^ 0x04c11db7 : value << 1;
    table[index] = value >>> 0;
  }
  return table;
})();
function oggCrc(bytes) {
  let value = 0;
  for (let index = 0; index < bytes.byteLength; index++) {
    const byte = index >= 22 && index < 26 ? 0 : bytes[index];
    value = ((value << 8) ^ oggCrcTable[((value >>> 24) ^ byte) & 0xff]) >>> 0;
  }
  return value;
}
function oggPage(serial, sequence, flags, granule, packets) {
  const lacing = [];
  let body = 0;
  for (const packet of packets) {
    for (let left = packet.byteLength; left >= 255; left -= 255) lacing.push(255);
    lacing.push(packet.byteLength % 255);
    body += packet.byteLength;
  }
  const bytes = new Uint8Array(27 + lacing.length + body);
  const view = new DataView(bytes.buffer);
  bytes.set([0x4f, 0x67, 0x67, 0x53]);
  bytes[5] = flags;
  view.setBigUint64(6, BigInt(granule), true);
  view.setUint32(14, serial, true);
  view.setUint32(18, sequence, true);
  bytes[26] = lacing.length;
  bytes.set(lacing, 27);
  let at = 27 + lacing.length;
  for (const packet of packets) { bytes.set(packet, at); at += packet.byteLength; }
  view.setUint32(22, oggCrc(bytes), true);
  return bytes;
}
/** Deterministic Ogg Opus stream of `packetCount` 20 ms packets, readable by `readOggOpus` without decoding. */
function stubOggOpus(packetCount) {
  const head = new Uint8Array(19);
  head.set(Buffer.from("OpusHead", "ascii"));
  head[8] = 1; head[9] = 1;
  new DataView(head.buffer).setUint32(12, 48_000, true);
  const vendor = Buffer.from("speech-stub", "ascii");
  const tags = new Uint8Array(8 + 4 + vendor.byteLength + 4);
  tags.set(Buffer.from("OpusTags", "ascii"));
  new DataView(tags.buffer).setUint32(8, vendor.byteLength, true);
  tags.set(vendor, 12);
  const pages = [oggPage(1, 0, 0x02, 0, [head]), oggPage(1, 1, 0, 0, [tags])];
  let samples = 0, remaining = Math.max(1, packetCount);
  while (remaining > 0) {
    const batch = Math.min(remaining, 25);
    remaining -= batch;
    samples += batch * 960;
    pages.push(oggPage(1, pages.length, remaining === 0 ? 0x04 : 0, samples, Array.from({ length: batch }, () => OPUS_SILENCE)));
  }
  return pages;
}

const json = (response, status, body, headers = {}) => {
  response.writeHead(status, { "Content-Type": "application/json", ...headers });
  response.end(JSON.stringify(body));
};
const bytesOf = (request) => new Promise((resolve, reject) => {
  const chunks = [];
  request.on("data", (chunk) => chunks.push(chunk));
  request.on("end", () => resolve(Buffer.concat(chunks)));
  request.on("error", reject);
});

/** The fields of a multipart form: texts as strings, the file as its bytes. */
function formOf(body, contentType) {
  const boundary = /boundary=(?:"([^"]+)"|([^;]+))/.exec(contentType ?? "")?.slice(1).find(Boolean);
  const fields = {};
  if (!boundary) return fields;
  const mark = Buffer.from(`--${boundary}`);
  let at = body.indexOf(mark);
  while (at >= 0) {
    const next = body.indexOf(mark, at + mark.length);
    if (next < 0) break;
    const part = body.subarray(at + mark.length + 2, next - 2);
    const split = part.indexOf("\r\n\r\n");
    const head = part.subarray(0, split).toString("utf8");
    const name = /name="([^"]+)"/.exec(head)?.[1];
    const value = part.subarray(split + 4);
    if (name) fields[name] = /filename=/.test(head) ? value : value.toString("utf8");
    at = next;
  }
  return fields;
}

/** The seconds of a WAV file of 16-bit PCM, from its header. */
function wavSeconds(file) {
  if (!file || file.length < 44 || file.toString("latin1", 0, 4) !== "RIFF") return 0;
  return (file.length - 44) / file.readUInt32LE(28);
}

/**
 * The seconds of an Ogg Opus stream, as a live utterance of a call comes (MA2): its last page's position, in samples
 * at 48 kHz, less what its header says is skipped. Nothing is decoded: the stand-in recognizes nothing.
 */
function oggSeconds(file) {
  if (!file || file.length < 47 || file.toString("latin1", 0, 4) !== "OggS" || file.toString("latin1", 28, 36) !== "OpusHead") return 0;
  // The pages are walked from the first by their own lengths: "OggS" may also be among a packet's bytes.
  let at = 0, last = -1;
  while (at + 27 <= file.length && file.toString("latin1", at, at + 4) === "OggS") {
    const segments = file[at + 26];
    if (at + 27 + segments > file.length) return 0;
    let body = 0;
    for (let index = 0; index < segments; index++) body += file[at + 27 + index];
    last = at;
    at += 27 + segments + body;
  }
  if (last < 0 || at !== file.length) return 0;
  return Math.max(0, Number(file.readBigUInt64LE(last + 6)) - file.readUInt16LE(38)) / 48_000;
}

/** The pieces a text is revealed in: its words, each with the space before it; characters where nothing separates them. */
const piecesOf = (text) => /\s/.test(text) ? text.match(/\s*\S+/g) ?? [] : [...text];

const frame = (text) => {
  const payload = Buffer.from(text, "utf8");
  const head = Buffer.alloc(payload.length < 126 ? 2 : payload.length < 65_536 ? 4 : 10);
  head[0] = 0x81;
  if (payload.length < 126) head[1] = payload.length;
  else if (payload.length < 65_536) { head[1] = 126; head.writeUInt16BE(payload.length, 2); } else { head[1] = 127; head.writeBigUInt64BE(BigInt(payload.length), 2); }
  return Buffer.concat([head, payload]);
};

export async function startSpeechStub({ port = 0, key = SPEECH_KEY } = {}) {
  let says = new Map();
  let scripts = [];
  let release;
  let held;
  let speechDelayMs = 0;
  let speechMsPerPacket = 20;
  let fixedSpeechMs = 0;
  const requests = [];
  const sockets = new Set();
  const saidIn = (language) => says.get(language?.split("-")[0]) ?? says.get("") ?? DEFAULT_SPEECH;

  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url ?? "/", "http://stub");
      const keyed = request.headers.authorization === `Bearer ${key}`;
      if (url.pathname === "/stub/reset" && request.method === "POST") { says = new Map(); scripts = []; requests.length = 0; speechDelayMs = 0; fixedSpeechMs = 0; return json(response, 200, {}); }
      if (url.pathname === "/stub/delay" && request.method === "POST") {
        const body = JSON.parse((await bytesOf(request)).toString("utf8"));
        if (typeof body.speechDelayMs === "number") speechDelayMs = Math.max(0, body.speechDelayMs);
        if (typeof body.fixedSpeechMs === "number") fixedSpeechMs = Math.max(0, body.fixedSpeechMs);
        return json(response, 200, {});
      }
      if (url.pathname === "/stub/hold") { held = new Promise(resolve => { release = resolve; }); return json(response, 200, {}); }
      if (url.pathname === "/stub/release") { release?.(); held = undefined; return json(response, 200, {}); }
      if (url.pathname === "/stub/requests") return json(response, 200, requests);
      if (url.pathname === "/stub/say" && request.method === "POST") {
        const { text, language = "" } = JSON.parse((await bytesOf(request)).toString("utf8"));
        says.set(language, text);
        return json(response, 200, {});
      }
      if (url.pathname === "/stub/script" && request.method === "POST") {
        scripts.push(...JSON.parse((await bytesOf(request)).toString("utf8")).responses);
        return json(response, 200, {});
      }
      if (url.pathname === "/v1/models" && request.method === "GET") {
        if (!keyed) return json(response, 401, { error: { message: "Incorrect API key provided.", type: "invalid_request_error" } });
        return json(response, 200, { object: "list", data: SPEECH_MODELS.map((id) => ({ id, object: "model", created: 0, owned_by: "stub" })) });
      }
      if (url.pathname === "/v1/audio/transcriptions" && request.method === "POST") {
        const form = formOf(await bytesOf(request), request.headers["content-type"]);
        const ogg = oggSeconds(form.file);
        const seconds = ogg || wavSeconds(form.file);
        const entry = { path: url.pathname, model: form.model, language: form.language, prompt: form.prompt, seconds, format: ogg ? "ogg" : "wav", at: Date.now(), keyed };
        requests.push(entry);
        if (!keyed) return json(response, 401, { error: { message: "Incorrect API key provided.", type: "invalid_request_error" } });
        const scripted = scripts[0]?.status ? scripts.shift() : undefined;
        if (scripted?.status === 429) return json(response, 429, { error: { message: "Rate limit reached for the stub." } }, scripted.retryAfter === undefined ? {} : { "Retry-After": String(scripted.retryAfter) });
        if (scripted?.status) return json(response, scripted.status, { error: { message: "The stub failed on purpose.", type: "server_error" } });
        if (held) await held;
        if (!SPEECH_MODELS.includes(form.model)) return json(response, 404, { error: { message: `The model ${form.model} does not exist.` } });
        return json(response, 200, { text: saidIn(form.language), duration: seconds });
      }
      if (url.pathname === "/v1/audio/speech" && request.method === "POST") {
        const body = JSON.parse((await bytesOf(request)).toString("utf8"));
        const format = body.response_format ?? "mp3";
        const entry = { path: url.pathname, model: body.model, input: body.input, voice: body.voice, language: body.language, response_format: format, at: Date.now(), keyed };
        requests.push(entry);
        if (!keyed) return json(response, 401, { error: { message: "Incorrect API key provided.", type: "invalid_request_error" } });
        const scripted = scripts[0]?.status ? scripts.shift() : undefined;
        if (scripted?.status === 429) return json(response, 429, { error: { message: "Rate limit reached for the stub." } }, scripted.retryAfter === undefined ? {} : { "Retry-After": String(scripted.retryAfter) });
        if (scripted?.status) return json(response, scripted.status, { error: { message: "The stub failed on purpose.", type: "server_error" } });
        if (held) await held;
        if (!SYNTHESIS_MODELS.includes(body.model)) return json(response, 404, { error: { message: `The model ${body.model} does not exist.` } });
        if (speechDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, speechDelayMs));
        const text = String(body.input ?? "");
        // Duration scales deterministically with text length (~40 ms per word, min 100 ms, max 4000 ms) unless fixed.
        const durationMs = fixedSpeechMs > 0 ? fixedSpeechMs : Math.min(4000, Math.max(100, Math.ceil(text.length / 4) * speechMsPerPacket));
        const packets = Math.max(1, Math.round(durationMs / 20));
        if (format === "opus") {
          const pages = stubOggOpus(packets);
          response.writeHead(200, { "Content-Type": "audio/ogg" });
          for (const page of pages) response.write(page);
          return response.end();
        }
        if (format === "pcm") {
          // 16-bit LE mono PCM at 24 kHz: 960 bytes per 20 ms frame.
          response.writeHead(200, { "Content-Type": "audio/pcm" });
          const frameBytes = new Uint8Array(960);
          for (let i = 0; i < packets; i++) response.write(frameBytes);
          return response.end();
        }
        response.writeHead(200, { "Content-Type": format === "wav" ? "audio/wav" : "audio/mpeg" });
        return response.end(Buffer.from(`stub-${format}:${text}`));
      }
      return json(response, 404, { error: { message: "Not here." } });
    } catch (error) {
      json(response, 500, { error: { message: String(error) } });
    }
  });

  // OpenAI's realtime transcription session, as much of it as the engine speaks: `session.update`, audio appended in
  // base64, a commit; deltas while audio arrives and the whole transcript at the commit.
  server.on("upgrade", (request, socket) => {
    const url = new URL(request.url ?? "/", "http://stub");
    const offered = String(request.headers["sec-websocket-protocol"] ?? "").split(",").map((entry) => entry.trim());
    const keyed = request.headers.authorization === `Bearer ${key}` || offered.includes(`openai-insecure-api-key.${key}`);
    if (url.pathname !== "/v1/realtime" || !keyed) {
      requests.push({ path: url.pathname, at: Date.now(), keyed });
      socket.end(`HTTP/1.1 ${keyed ? 404 : 401} Refused\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      return;
    }
    const accept = createHash("sha1").update(`${request.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n${offered.includes("realtime") ? "Sec-WebSocket-Protocol: realtime\r\n" : ""}\r\n`);
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => socket.destroy());
    const entry = { path: url.pathname, intent: url.searchParams.get("intent"), at: Date.now(), keyed, seconds: 0, committed: false };
    requests.push(entry);
    const scripted = scripts[0]?.realtime ? scripts.shift() : undefined;
    const send = (message) => { if (socket.writable) socket.write(frame(JSON.stringify(message))); };
    const item = `item_${requests.length}`;
    let rate = 24_000;
    let revealed = 0;
    let pieces = piecesOf(saidIn(undefined));
    let pending = Buffer.alloc(0);
    let parts = [];

    function hear(message) {
      if (message.type === "session.update") {
        const input = message.session?.audio?.input ?? {};
        entry.model = input.transcription?.model;
        entry.language = input.transcription?.language ?? input.transcription?.languages?.[0];
        entry.turnDetection = input.turn_detection;
        rate = input.format?.rate ?? rate;
        entry.rate = rate;
        pieces = piecesOf(saidIn(entry.language));
        send({ type: "session.updated", session: message.session });
      } else if (message.type === "input_audio_buffer.append") {
        entry.seconds += Buffer.from(message.audio ?? "", "base64").length / 2 / rate;
        if (scripted && entry.seconds >= (scripted.afterSeconds ?? 0)) {
          if (scripted.realtime === "error") send({ type: "error", error: { message: "The stub failed on purpose." } });
          return socket.destroy();
        }
        while (revealed < pieces.length - 1 && revealed < Math.floor(entry.seconds / WORD_SECONDS)) {
          send({ type: "conversation.item.input_audio_transcription.delta", item_id: item, delta: pieces[revealed] });
          revealed += 1;
        }
      } else if (message.type === "input_audio_buffer.commit") {
        entry.committed = true;
        send({ type: "input_audio_buffer.committed", item_id: item });
        send({ type: "conversation.item.input_audio_transcription.completed", item_id: item, transcript: pieces.join("") });
      }
    }

    socket.on("data", (chunk) => {
      pending = Buffer.concat([pending, chunk]);
      while (pending.length >= 2) {
        const fin = (pending[0] & 0x80) !== 0;
        const opcode = pending[0] & 0x0f;
        let length = pending[1] & 0x7f;
        let at = 2;
        if (length === 126) { if (pending.length < 4) return; length = pending.readUInt16BE(2); at = 4; } else if (length === 127) { if (pending.length < 10) return; length = Number(pending.readBigUInt64BE(2)); at = 10; }
        const masked = (pending[1] & 0x80) !== 0;
        const total = at + (masked ? 4 : 0) + length;
        if (pending.length < total) return;
        const payload = Buffer.from(pending.subarray(total - length, total));
        if (masked) { const mask = pending.subarray(at, at + 4); for (let index = 0; index < payload.length; index++) payload[index] ^= mask[index & 3]; }
        pending = pending.subarray(total);
        if (opcode === 0x8) { socket.end(Buffer.from([0x88, 0x00])); return; }
        if (opcode === 0x9) { socket.write(Buffer.concat([Buffer.from([0x8a, payload.length]), payload])); continue; }
        if (opcode !== 0x1 && opcode !== 0x0) continue;
        parts.push(payload);
        if (!fin) continue;
        const text = Buffer.concat(parts).toString("utf8");
        parts = [];
        try { hear(JSON.parse(text)); } catch { send({ type: "error", error: { message: "The stub could not read the message." } }); }
      }
    });
  });

  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  const bound = server.address().port;
  return {
    port: bound, url: `http://127.0.0.1:${bound}/v1`, key,
    close: () => new Promise((resolve) => { for (const socket of sockets) socket.destroy(); server.close(() => resolve()); server.closeAllConnections?.(); }),
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const stub = await startSpeechStub({ port: Number(process.env.PORT ?? 0) });
  console.log(JSON.stringify({ port: stub.port }));
}
