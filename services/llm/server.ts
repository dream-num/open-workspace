import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import { catalog, catalogEntry } from "./catalog.ts";
import { InvalidInput, record } from "./chat.ts";
import type { LocalModels } from "./runtime.ts";

const digest = (value: string) => createHash("sha256").update(value).digest();
class BodyTooLarge extends Error {}
async function readBody(request: IncomingMessage) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 1024 * 1024) throw new BodyTooLarge();
    chunks.push(chunk);
  }
  try { return record(JSON.parse(Buffer.concat(chunks).toString("utf8"))); }
  catch { throw new InvalidInput("Expected a JSON object."); }
}

export function serveModels(key: string, models: LocalModels, timeoutMs = 120_000) {
  if (Buffer.byteLength(key) < 32) throw new Error("Set a model service secret of at least 32 bytes.");
  const expected = digest("Bearer " + key);
  let busy = false;
  return createServer(async (request, response) => {
    const json = (status: number, data: unknown) => { response.writeHead(status, { "content-type": "application/json" }); response.end(JSON.stringify(data)); };
    const error = (status: number, message: string) => json(status, { error: { message } });
    const path = request.url;
    if (!timingSafeEqual(expected, digest(request.headers.authorization ?? ""))) return error(401, "An API key is required.");
    if (request.method === "GET" && path === "/v1/models") {
      return json(200, {
        object: "list",
        data: models.ids.map(id => {
          const entry = catalogEntry(id);
          return {
            id, object: "model", owned_by: "workspace",
            ...(entry ? {
              context_length: entry.contextLength,
              catalog: { kind: entry.kind, publisher: entry.publisher, version: entry.version, license: entry.license, source: entry.source, sha256: entry.sha256 },
            } : {}),
          };
        }),
      });
    }
    if (request.method === "GET" && path === "/v1/catalog") {
      const active = new Set(models.ids);
      return json(200, {
        object: "list",
        data: catalog.map(entry => ({
          id: entry.id, kind: entry.kind, publisher: entry.publisher, version: entry.version,
          license: entry.license, source: entry.source, file: entry.file, bytes: entry.bytes,
          sha256: entry.sha256, context_length: entry.contextLength, installed: active.has(entry.id),
        })),
      });
    }
    if (request.method !== "POST" || !["/v1/chat/completions", "/v1/embeddings"].includes(path ?? "")) return error(404, "Unknown model operation.");
    if (busy) { response.setHeader("retry-after", "1"); return error(429, "The private model is busy."); }
    busy = true;
    const stop = new AbortController();
    response.once("close", () => stop.abort());
    const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(timeoutMs)]);
    const stopReading = () => { if (!request.complete) request.destroy(); };
    signal.addEventListener("abort", stopReading, { once: true });
    try {
      const body = await readBody(request);
      if (path === "/v1/embeddings") return json(200, await models.embed(body, signal));
      if (body.stream !== undefined && typeof body.stream !== "boolean") throw new InvalidInput("Invalid stream flag.");
      const includeUsage = body.stream_options === undefined ? false : record(body.stream_options).include_usage === true;
      const id = "chatcmpl-" + randomUUID(), created = Math.floor(Date.now() / 1000);
      const chunk = (delta: unknown, finish: string | null = null) => {
        if (!response.headersSent) response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
        response.write("data: " + JSON.stringify({ id, object: "chat.completion.chunk", created, model: body.model, choices: [{ index: 0, delta, finish_reason: finish }] }) + "\n\n");
      };
      const result = await models.chat(body, signal, body.stream === true ? text => chunk({ content: text }) : undefined);
      if (body.stream === true) {
        if (result.calls.length) chunk({ tool_calls: result.calls.map((call, index) => ({ index, ...call })) });
        chunk({}, result.finish);
        if (includeUsage) response.write("data: " + JSON.stringify({ id, object: "chat.completion.chunk", created, model: body.model, choices: [], usage: result.usage }) + "\n\n");
        response.end("data: [DONE]\n\n");
      } else json(200, { id, object: "chat.completion", created, model: body.model, usage: result.usage, choices: [{ index: 0,
        message: { role: "assistant", content: result.text, ...(result.calls.length && { tool_calls: result.calls }) }, finish_reason: result.finish }] });
    } catch (cause) {
      if (response.destroyed) return;
      const status = cause instanceof InvalidInput ? 400 : cause instanceof BodyTooLarge ? 413 : signal.aborted ? 408 : 500;
      const message = cause instanceof InvalidInput ? cause.message : status === 413 ? "Request body exceeds 1 MiB." : "Model inference could not finish.";
      if (response.headersSent) response.end("data: " + JSON.stringify({ error: { message } }) + "\n\n");
      else error(status, message);
    } finally {
      signal.removeEventListener("abort", stopReading);
      busy = false;
    }
  });
}
