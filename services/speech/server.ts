import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type ServerResponse } from "node:http";
import { model, type Recognize } from "./recognizer.ts";

const fileLimit = 25 * 1024 * 1024;
const formLimit = fileLimit + 64 * 1024;
const digest = (value: string) => createHash("sha256").update(value).digest();
const reply = (response: ServerResponse, status: number, value: unknown) => {
  response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  response.end(JSON.stringify(value));
};

/** Authenticated local implementation of the two endpoints used by Admin and the queued speech engine. */
export function serveSpeech(key: string, recognize: Recognize) {
  if (Buffer.byteLength(key) < 32) throw new Error("Set a speech service secret of at least 32 bytes.");
  const expected = digest("Bearer " + key);
  let busy = false;
  return createServer({ requestTimeout: 120_000 }, async (request, response) => {
    const error = (status: number, message: string) => reply(response, status, { error: { message } });
    if (!timingSafeEqual(expected, digest(request.headers.authorization ?? ""))) return error(401, "An API key is required.");
    if (request.method === "GET" && request.url === "/v1/models") {
      return reply(response, 200, { object: "list", data: [{ id: model, object: "model", created: 0, owned_by: "open-workspace" }] });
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
      if (form.get("model") !== model) return error(404, "This speech model is not installed.");
      const language = form.get("language");
      if (language && language !== "en") return error(400, "This model recognizes English only.");
      const file = form.get("file");
      if (!(file instanceof File) || !file.size) return error(400, "Include a nonempty recording.");
      if (file.size > fileLimit) return error(413, "The recording exceeds the upload limit.");
      const result = await recognize(file, abort.signal);
      // This model timestamps speech without identifying a speaker. Meet supplies the recorded microphone's owner.
      const segments = result.segments.map((segment, index) => ({
        ...segment, type: "transcript.text.segment", id: String(index), speaker: "unknown",
      }));
      reply(response, 200, { ...result, segments });
    } catch {
      if (!response.destroyed) error(422, "The service could not transcribe this recording.");
    } finally { busy = false; }
  });
}
