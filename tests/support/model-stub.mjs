// A stand-in for a model provider with an OpenAI-compatible API, for the tests of the models module (A1). It is never
// a real provider and its key is no real key: the tests point a connection at it and tell it how to answer.
//
//   GET  /v1/models              the models it offers
//   POST /v1/chat/completions    an answer, streamed when asked; a call of the first tool offered; JSON for a schema
//   POST /v1/embeddings          a vector for each value
//   POST /v1/audio/speech        OpenAI's speech API, for reading aloud (V5): a WAV file of silence, one second long
//                                unless a script's `seconds` says otherwise. Nothing is spoken; the request is kept
//                                with its `input` and `voice`, so a test sees exactly which text was sent to be read
//   POST /v1/images/generations  OpenAI's images API, for pictures (BP19): one PNG of a single colour as `b64_json`,
//                                a 64th of the `size` asked for in each direction, so a test sees the shape without
//                                a large file. Nothing is drawn; the request is kept with its `prompt` and `size`
//   POST /v1/images/edits        a picture changed (BP28, P1.4): the same single colour, or with a transparent background
//                                when one is asked for, an opaque middle on nothing. A script's `size` ([width, height])
//                                answers another size. The request is kept with its `image` and `mask` in base64
//   POST /stub/script            { model, responses: [{ status: 500 } | { status: 429, retryAfter: 1 } | { text } | { toolCalls }] }:
//                                what the next calls of a model answer instead, in order. `text` is the answer to give,
//                                `toolCalls` ([{ name, arguments }]) the calls of tools to make, and `delayMs` the pause
//                                between the pieces of a streamed answer, for an agent's tests (Copilot, C1). An
//                                optional `input` scopes an embedding response to its synthetic batch, and
//                                `promptIncludes` scopes a chat response to its intended user prompt during concurrent runs.
//   GET  /stub/requests          what it was asked, in order: the path, the model, when, whether the key was right, the
//                                names of the tools offered and the messages
//   POST /stub/reset             forgets the scripts and the requests
//
// `node tests/support/model-stub.mjs` starts one on a free port and prints {"port":…} on its first line; the end-to-end
// tests import `startModelStub`.
import { createHash } from "node:crypto";
import { crc32, deflateSync } from "node:zlib";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";

export const STUB_KEY = "stub-key-for-tests";
/** Named like real models, so that the module's catalog knows what each can do. */
export const STUB_MODELS = ["gpt-4.1", "gpt-4.1-mini", "text-embedding-3-small", "whisper-1", "tts-1", "gpt-image-1"];

const json = (response, status, body, headers = {}) => {
  response.writeHead(status, { "Content-Type": "application/json", ...headers });
  response.end(JSON.stringify(body));
};
const read = (request) => new Promise((resolve, reject) => {
  const chunks = [];
  request.on("data", (chunk) => chunks.push(chunk));
  request.on("end", () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {}); } catch (error) { reject(error); } });
  request.on("error", reject);
});
const textOf = (content) => typeof content === "string" ? content : (content ?? []).filter((part) => part.type === "text").map((part) => part.text).join(" ");
const tokens = (text) => Math.max(1, Math.ceil(text.length / 4));
/** A WAV file of silence: 16-bit PCM, mono, 8 kHz, which every browser plays. */
function silence(seconds) {
  const bytes = Math.max(1, Math.round(seconds * 8000)) * 2;
  const file = Buffer.alloc(44 + bytes);
  file.write("RIFF", 0, "latin1"); file.writeUInt32LE(36 + bytes, 4); file.write("WAVEfmt ", 8, "latin1");
  file.writeUInt32LE(16, 16); file.writeUInt16LE(1, 20); file.writeUInt16LE(1, 22); file.writeUInt32LE(8000, 24); file.writeUInt32LE(16000, 28);
  file.writeUInt16LE(2, 32); file.writeUInt16LE(16, 34); file.write("data", 36, "latin1"); file.writeUInt32LE(bytes, 40);
  return file;
}
/** A PNG file of one colour: 8-bit RGB, with the width and height given. */
function picture(width, height) {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const framed = Buffer.alloc(body.length + 8);
    framed.writeUInt32BE(data.length, 0); body.copy(framed, 4); framed.writeUInt32BE(crc32(body), body.length + 4);
    return framed;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0); header.writeUInt32BE(height, 4); header[8] = 8; header[9] = 2;
  // Each row: the filter byte 0, then its pixels in the workspace's blue.
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(width * 3, Buffer.from([11, 87, 208]))]);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", header),
    chunk("IDAT", deflateSync(Buffer.concat(Array.from({ length: height }, () => row)))), chunk("IEND", Buffer.alloc(0))]);
}
/** A deterministic RGBA PNG with a transparent background (alpha 0) and an opaque center subject (alpha 255). */
function transparentPicture(width, height) {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const framed = Buffer.alloc(body.length + 8);
    framed.writeUInt32BE(data.length, 0); body.copy(framed, 4); framed.writeUInt32BE(crc32(body), body.length + 4);
    return framed;
  };
  const w = Math.max(4, width);
  const h = Math.max(4, height);
  const header = Buffer.alloc(13);
  header.writeUInt32BE(w, 0); header.writeUInt32BE(h, 4); header[8] = 8; header[9] = 6;
  const rows = [];
  for (let y = 0; y < h; y++) {
    const row = Buffer.alloc(1 + w * 4);
    const inY = y >= Math.floor(h / 4) && y < Math.ceil((3 * h) / 4);
    for (let x = 0; x < w; x++) {
      const inX = x >= Math.floor(w / 4) && x < Math.ceil((3 * w) / 4);
      const offset = 1 + x * 4;
      if (inX && inY) {
        row[offset] = 11; row[offset + 1] = 87; row[offset + 2] = 208; row[offset + 3] = 255;
      }
    }
    rows.push(row);
  }
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", header),
    chunk("IDAT", deflateSync(Buffer.concat(rows))), chunk("IEND", Buffer.alloc(0))]);
}
/** A value of a JSON Schema, as small as it can be. */
function sample(schema) {
  if (!schema || typeof schema !== "object") return null;
  const type = Array.isArray(schema.type) ? schema.type.find((each) => each !== "null") : schema.type;
  if (schema.enum) return schema.enum[0];
  if (type === "object") return Object.fromEntries(Object.entries(schema.properties ?? {}).map(([name, value]) => [name, sample(value)]));
  if (type === "array") return [];
  if (type === "number" || type === "integer") return 1;
  if (type === "boolean") return true;
  return "stub";
}

export async function startModelStub({ port = 0, key = STUB_KEY, onTranscription, onChat } = {}) {
  const scripts = new Map();
  const requests = [];
  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url ?? "/", "http://stub");
      const keyed = request.headers.authorization === `Bearer ${key}`;
      if (url.pathname === "/stub/reset" && request.method === "POST") { scripts.clear(); requests.length = 0; return json(response, 200, {}); }
      if (url.pathname === "/stub/requests") return json(response, 200, requests);
      if (url.pathname === "/stub/script" && request.method === "POST") {
        const { model, responses } = await read(request);
        scripts.set(model, [...(scripts.get(model) ?? []), ...responses]);
        return json(response, 200, {});
      }
      // The translation fixture implements the same two routes a hosted DeepL connection calls; no external key is used.
      if (url.pathname === "/v2/usage" || url.pathname === "/v2/translate") {
        const auth = request.headers.authorization === `DeepL-Auth-Key ${key}`;
        requests.push({ path: url.pathname, model: "deepl-translation", at: Date.now(), keyed: auth });
        if (!auth) return json(response, 403, {});
        if (url.pathname === "/v2/usage" && request.method === "GET") return json(response, 200, { character_count: 0, character_limit: 100000 });
        if (url.pathname !== "/v2/translate" || request.method !== "POST") return json(response, 405, {});
        const { text, target_lang } = await read(request);
        if (!Array.isArray(text) || !target_lang) return json(response, 400, {});
        return json(response, 200, { translations: text.map(segment => ({ text: segment.startsWith("<r>") ? segment.replace("<r>", "<r>" + target_lang + ": ") : target_lang + ": " + segment })) });
      }
      if (url.pathname === "/v1/models" && request.method === "GET") {
        requests.push({ path: url.pathname, at: Date.now(), keyed });
        if (!keyed) return json(response, 401, { error: { message: "Incorrect API key provided.", type: "invalid_request_error" } });
        if (url.searchParams.get("output_modalities") === "text,speech,transcription") {
          return json(response, 200, { data: [
            { id: "gpt-4.1" },
            { id: "deepseek/deepseek-v4.1-flash-1017", architecture: { input_modalities: ["text", "image"], output_modalities: ["text"] }, supported_parameters: ["tools", "structured_outputs", "reasoning"] },
            { id: "google/gemini-3.8-flash-tts", context_length: 0, architecture: { output_modalities: ["speech"] } },
            { id: "google/chirp-3", context_length: 0, architecture: { output_modalities: ["transcription"] } },
          ] });
        }
        return json(response, 200, { object: "list", data: STUB_MODELS.map((id) => ({ id, object: "model", created: 0, owned_by: "stub" })) });
      }
      if (request.method === "POST" && url.pathname === "/v1/audio/transcriptions") {
        if (!keyed) return json(response, 401, {});
        const form = await new Response(request, { headers: { "content-type": request.headers["content-type"] } }).formData();
        const file = form.get("file");
        const model = form.get("model");
        if (!file || typeof file === "string" || !["whisper-1", "google/gemini-3.5-transcribe"].includes(model)) return json(response, 400, {});
        const digest = createHash("sha256").update(new Uint8Array(await file.arrayBuffer())).digest("hex");
        requests.push({ path: url.pathname, at: Date.now(), keyed, model, digest, file: file.name, responseFormat: form.get("response_format"), granularity: form.getAll("timestamp_granularities[]") });
        const scripted = scripts.get(model)?.shift();
        await onTranscription?.(digest);
        if (scripted?.delayMs) await new Promise(resolve => setTimeout(resolve, scripted.delayMs));
        if (scripted?.status) return json(response, scripted.status, { error: { message: "The speech fixture refused this request." } },
          scripted.retryAfter === undefined ? {} : { "Retry-After": String(scripted.retryAfter) });
        return json(response, 200, scripted?.transcript ?? { task: "transcribe", text: "A short meeting.", language: "en", duration: 0.12,
          segments: [{ id: 0, seek: 0, start: 0.01, end: 0.08, text: "A short meeting.", tokens: [1], temperature: 0, avg_logprob: -0.3, compression_ratio: 1, no_speech_prob: 0 }] });
      }
      if (request.method === "POST" && url.pathname === "/v1/images/edits") {
        if (!keyed) return json(response, 401, { error: { message: "Incorrect API key provided.", type: "invalid_request_error" } });
        const form = await new Response(request, { headers: { "content-type": request.headers["content-type"] } }).formData();
        const image = form.get("image");
        const model = String(form.get("model") ?? "");
        const prompt = String(form.get("prompt") ?? "");
        const size = String(form.get("size") ?? "1024x1024");
        const background = String(form.get("background") ?? "");
        const mask = form.get("mask");
        if (!image || typeof image === "string") return json(response, 400, { error: { message: "An image file is required.", type: "invalid_request_error" } });
        const sourceBytes = new Uint8Array(await image.arrayBuffer());
        const digest = createHash("sha256").update(sourceBytes).digest("hex");
        // The picture and the mask are kept in base64, so a test sees exactly what left for the provider.
        requests.push({ path: url.pathname, model, at: Date.now(), keyed, prompt, size, background, digest, bytes: sourceBytes.byteLength,
          image: Buffer.from(sourceBytes).toString("base64"), ...(mask && typeof mask !== "string" ? { mask: Buffer.from(await mask.arrayBuffer()).toString("base64") } : {}) });
        // As OpenAI's GPT image models answer, which always give base64.
        if (form.has("response_format") && /^gpt-image/.test(model)) return json(response, 400, { error: { message: "Unknown parameter: 'response_format'.", type: "invalid_request_error" } });
        const queue = scripts.get(model);
        const scripted = queue?.shift();
        if (scripted?.status === 429) {
          return json(response, 429, { error: { message: "Rate limit reached for the stub.", type: "rate_limit_exceeded" } },
            scripted.retryAfter === undefined ? {} : { "Retry-After": String(scripted.retryAfter) });
        }
        if (scripted?.status) return json(response, scripted.status, { error: { message: "The stub failed on purpose.", type: "server_error" } });
        if (model !== "gpt-image-1") return json(response, 400, { error: { message: `The model ${model} edits no images.`, type: "invalid_request_error" } });
        const [width, height] = size.split("x").map(Number);
        if (scripted?.delayMs) await new Promise((resolve) => setTimeout(resolve, scripted.delayMs));
        const drawn = scripted?.size ? scripted.size : [Math.round((width || 1024) / 64), Math.round((height || 1024) / 64)];
        return json(response, 200, { created: 0, data: [{ b64_json: (background === "transparent" ? transparentPicture : picture)(drawn[0], drawn[1]).toString("base64") }] });
      }
      if (request.method !== "POST" || !["/v1/chat/completions", "/v1/embeddings", "/v1/audio/speech", "/v1/images/generations"].includes(url.pathname)) return json(response, 404, { error: { message: "Not here." } });
      const body = await read(request);
      requests.push({ path: url.pathname, model: body.model, at: Date.now(), keyed, stream: Boolean(body.stream),
        tools: (body.tools ?? []).map((offered) => offered.function?.name), messages: body.messages ?? [],
        ...(url.pathname === "/v1/embeddings" ? { input: body.input } : {}),
        ...(body.response_format?.type === "json_schema" ? { responseFormat: body.response_format.json_schema } : {}),
        ...(url.pathname === "/v1/audio/speech" ? { input: body.input, voice: body.voice, format: body.response_format } : {}),
        ...(url.pathname === "/v1/images/generations" ? { prompt: body.prompt, size: body.size, n: body.n } : {}) });
      if (!keyed) return json(response, 401, { error: { message: "Incorrect API key provided.", type: "invalid_request_error" } });
      const queue = scripts.get(body.model);
      const index = queue?.findIndex(item =>
        (item.input === undefined || JSON.stringify(item.input) === JSON.stringify(body.input)) &&
        (item.prompt === undefined || body.messages?.some(message => message.role === "user" && textOf(message.content) === item.prompt)) &&
        (!item.promptIncludes || body.messages?.some(message => message.role === "user" && textOf(message.content).includes(item.promptIncludes))));
      const scripted = index !== undefined && index >= 0 ? queue.splice(index, 1)[0] : undefined;
      if (scripted?.status === 429) {
        return json(response, 429, { error: { message: "Rate limit reached for the stub.", type: "rate_limit_exceeded" } },
          scripted.retryAfter === undefined ? {} : { "Retry-After": String(scripted.retryAfter) });
      }
      if (scripted?.status) return json(response, scripted.status, { error: { message: "The stub failed on purpose.", type: "server_error" } });
      const geminiSpeech = url.pathname === "/v1/audio/speech" && body.model === "google/gemini-3.8-flash-tts";
      if (!geminiSpeech && !STUB_MODELS.includes(body.model)) return json(response, 404, { error: { message: `The model ${body.model} does not exist.`, type: "invalid_request_error" } });

      if (url.pathname === "/v1/audio/speech") {
        const file = silence(scripted?.seconds ?? 1);
        response.writeHead(200, { "Content-Type": "audio/wav", "Content-Length": file.length });
        return response.end(file);
      }

      if (url.pathname === "/v1/images/generations") {
        if (body.model !== "gpt-image-1") return json(response, 400, { error: { message: `The model ${body.model} draws no images.`, type: "invalid_request_error" } });
        const [width, height] = String(body.size ?? "1024x1024").split("x").map(Number);
        if (scripted?.delayMs) await new Promise((resolve) => setTimeout(resolve, scripted.delayMs));
        return json(response, 200, { created: 0, data: [{ b64_json: picture(Math.round(width / 64), Math.round(height / 64)).toString("base64") }] });
      }

      if (url.pathname === "/v1/embeddings") {
        const values = Array.isArray(body.input) ? body.input : [body.input];
        return json(response, 200, {
          object: "list", model: body.model,
          data: values.map((text, index) => ({ object: "embedding", index, embedding: [text.length, (text.match(/[aeiou]/g) ?? []).length, 1] })),
          usage: { prompt_tokens: values.reduce((sum, text) => sum + tokens(text), 0), total_tokens: values.reduce((sum, text) => sum + tokens(text), 0) },
        });
      }

      const asked = [...(body.messages ?? [])].reverse().find((message) => message.role === "user");
      const prompt = textOf(asked?.content);
      await onChat?.(prompt);
      const schema = body.response_format?.json_schema?.schema;
      const tool = body.tools?.[0]?.function;
      const answered = (body.messages ?? []).some((message) => message.role === "tool");
      let content = scripted?.text ?? (schema ? JSON.stringify(sample(schema)) : `Answer from ${body.model}: ${prompt.slice(0, 60)}`);
      if (scripted?.text === undefined && body.messages?.some(message => message.role === "system" && textOf(message.content).startsWith("Translate the supplied text segments"))) {
        const { target, texts } = JSON.parse(prompt);
        content = JSON.stringify({ translations: texts.map(text => target + ": " + text) });
      }
      const calls = scripted?.toolCalls
        ? scripted.toolCalls.map((call, index) => ({ id: `call_${requests.length}_${index + 1}`, type: "function", function: { name: call.name, arguments: JSON.stringify(call.arguments ?? {}) } }))
        : scripted?.text === undefined && tool && !answered && !schema ? [{ id: "call_1", type: "function", function: { name: tool.name, arguments: JSON.stringify(sample(tool.parameters)) } }] : undefined;
      const usage = { prompt_tokens: tokens((body.messages ?? []).map((message) => textOf(message.content)).join(" ")), completion_tokens: tokens(content) };
      usage.total_tokens = usage.prompt_tokens + usage.completion_tokens;
      const finish = calls ? "tool_calls" : scripted?.finish ?? "stop";
      if (!body.stream) {
        return json(response, 200, {
          id: "chatcmpl-stub", object: "chat.completion", created: Math.floor(Date.now() / 1000), model: body.model,
          choices: [{ index: 0, message: { role: "assistant", content: calls ? null : content, ...(calls ? { tool_calls: calls } : {}) }, finish_reason: finish }], usage,
        });
      }
      response.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
      const chunk = (delta, finishReason = null, extra = {}) =>
        response.write(`data: ${JSON.stringify({ id: "chatcmpl-stub", object: "chat.completion.chunk", created: 0, model: body.model, choices: [{ index: 0, delta, finish_reason: finishReason }], ...extra })}\n\n`);
      chunk({ role: "assistant", content: "" });
      if (calls) chunk({ tool_calls: calls.map((call, index) => ({ index, ...call })) });
      else {
        for (const piece of content.match(/.{1,12}/gs) ?? []) {
          if (response.destroyed) return;
          chunk({ content: piece });
          if (scripted?.delayMs) await new Promise((resolve) => setTimeout(resolve, scripted.delayMs));
        }
      }
      chunk({}, finish, body.stream_options?.include_usage ? { usage } : {});
      response.end("data: [DONE]\n\n");
    } catch (error) {
      json(response, 500, { error: { message: error instanceof Error ? error.message : String(error) } });
    }
  });
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  const actual = server.address().port;
  return {
    port: actual,
    url: `http://127.0.0.1:${actual}/v1`,
    key,
    close: () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); }),
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const stub = await startModelStub({ port: Number(process.env.PORT ?? 0) });
  console.log(JSON.stringify({ port: stub.port }));
}
