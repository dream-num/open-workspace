import { createHash, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import { model, type Recognize } from "./recognizer.ts";
import { voiceModel, type Synthesize } from "./synthesis.ts";

// The qualified tiny encoder's all_language_codes metadata lists these 99 hint tokens.
const languages = new Set((
  "af am ar as az ba be bg bn bo br bs ca cs cy da de el en es et eu fa fi fo fr gl gu ha haw he hi hr ht hu hy id is it " +
  "ja jw ka kk km kn ko la lb ln lo lt lv mg mi mk ml mn mr ms mt my ne nl nn no oc pa pl ps pt ro ru sa sd si sk sl " +
  "sn so sq sr su sv sw ta te tg th tk tl tr tt uk ur uz vi yi yo zh"
).split(" "));
const fileLimit = 25 * 1024 * 1024;
const formLimit = fileLimit + 64 * 1024;
const digest = (value: string) => createHash("sha256").update(value).digest();
const reply = (response: ServerResponse, status: number, value: unknown) => {
  response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  response.end(JSON.stringify(value));
};

/** Authenticated local implementation of the endpoints used by Admin and the speech engines. */
export function serveSpeech(key: string, recognize: Recognize, installedModel = model, synthesize?: Synthesize) {
  if (Buffer.byteLength(key) < 32) throw new Error("Set a speech service secret of at least 32 bytes.");
  const expected = digest("Bearer " + key);
  let busy = false;
  // A long spoken response must never reserve the transcription slot.
  let speaking = false;
  return createServer({ requestTimeout: 120_000 }, async (request, response) => {
    const error = (status: number, message: string) => reply(response, status, { error: { message } });
    if (!timingSafeEqual(expected, digest(request.headers.authorization ?? ""))) return error(401, "An API key is required.");
    if (request.method === "GET" && request.url === "/v1/models") {
      const ids = synthesize ? [installedModel, voiceModel] : [installedModel];
      return reply(response, 200, { object: "list", data: ids.map(id => ({ id, object: "model", created: 0, owned_by: "open-workspace" })) });
    }
    if (synthesize && request.method === "POST" && request.url === "/v1/audio/speech") {
      if (speaking) { response.setHeader("Retry-After", "1"); return error(429, "The voice is busy."); }
      if (!/^application\/json(?:;|$)/i.test(request.headers["content-type"] ?? "")) return error(415, "Send JSON.");
      speaking = true;
      const abort = new AbortController();
      response.once("close", () => abort.abort());
      try {
        let size = 0;
        const chunks: Buffer[] = [];
        for await (const chunk of request.iterator({ destroyOnReturn: false })) {
          size += chunk.length;
          if (size > 64 * 1024) { request.resume(); return error(413, "The request is too large."); }
          chunks.push(chunk);
        }
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (body?.model !== voiceModel) return error(404, "This voice is not installed.");
        if (body.response_format !== "pcm" || typeof body.input !== "string" || !body.input.trim() || body.input.length > 4096) {
          return error(400, "Supply up to 4096 characters and request PCM.");
        }
        if (body.voice && body.voice !== "alloy") return error(400, "This model has one default voice.");
        if (body.language && (typeof body.language !== "string" || !/^(en|zh)(-|$)/i.test(body.language))) {
          return error(400, "The voice supports English and Chinese.");
        }
        response.setHeader("Cache-Control", "no-store");
        response.setHeader("Content-Type", "audio/pcm;rate=44100;channels=1");
        for await (const pcm of synthesize(body.input, abort.signal, body.language)) {
          abort.signal.throwIfAborted();
          if (!response.write(pcm)) await once(response, "drain", { signal: abort.signal });
        }
        response.end();
      } catch {
        if (response.headersSent) response.destroy();
        else if (!response.destroyed) error(422, "The voice could not read this text.");
      } finally { speaking = false; }
      return;
    }
    if (request.method !== "POST" || request.url !== "/v1/audio/transcriptions") return error(404, "Unknown endpoint.");
    const contentType = request.headers["content-type"] ?? "";
    if (!/^multipart\/form-data;/i.test(contentType)) return error(415, "Send a multipart recording.");
    if (Number(request.headers["content-length"]) > formLimit) return error(413, "The recording exceeds the upload limit.");
    if (busy) { response.setHeader("Retry-After", "1"); return error(429, "A recording is already being processed."); }
    busy = true;
    const abort = new AbortController();
    response.once("close", () => abort.abort());
    try {
      let size = 0;
      const chunks: Buffer[] = [];
      for await (const chunk of request.iterator({ destroyOnReturn: false })) {
        size += chunk.length;
        if (size > formLimit) { request.resume(); return error(413, "The recording exceeds the upload limit."); }
        chunks.push(chunk);
      }
      const form = await new Response(Buffer.concat(chunks), { headers: { "Content-Type": contentType } }).formData();
      if (form.get("model") !== installedModel) return error(404, "This speech model is not installed.");
      const language = form.get("language");
      if (language && (typeof language !== "string" || !languages.has(language))) return error(400, "This model does not support the requested language.");
      if (language && installedModel === model && language !== "en") return error(400, "This model recognizes English only.");
      const file = form.get("file");
      if (!(file instanceof File) || !file.size) return error(400, "Include a nonempty recording.");
      if (file.size > fileLimit) return error(413, "The recording exceeds the upload limit.");
      const result = await recognize(file, abort.signal, language || undefined);
      const segments = result.segments.map((segment, index) => ({
        ...segment, type: "transcript.text.segment", id: String(index), speaker: segment.speaker ?? "unknown",
      }));
      reply(response, 200, { ...result, segments });
    } catch {
      if (!response.destroyed) error(422, "The service could not transcribe this recording.");
    } finally { busy = false; }
  });
}
