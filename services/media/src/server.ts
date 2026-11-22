import { createHmac, timingSafeEqual } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { MediaConfig } from "./config.ts";
import { Refusal, type Command, type Rooms } from "./rooms.ts";

/*
 * The internal RPC (RTC-023, section 8.1): `POST /rpc` with a command, signed by the workspace with the shared secret
 * over its timestamp and body, and `GET /health`. It listens on a private address: no browser ever reaches it. A
 * request that is not signed, is signed with another secret, or is more than five minutes old is refused before it is
 * read, so a recorded request cannot be played again later.
 */

const SKEW_MS = 5 * 60 * 1000;
const MAX_BODY = 256 * 1024;

export function verify(secret: string, timestamp: string | undefined, signature: string | undefined, body: string, now = Date.now()) {
  if (!timestamp || !signature || !/^\d+$/.test(timestamp) || Math.abs(now - Number(timestamp)) > SKEW_MS) return false;
  const expected = Buffer.from(createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex"));
  const given = Buffer.from(signature);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

export function serve(config: MediaConfig, rooms: Rooms, log: (message: string) => void = () => {}): Server {
  return createServer(async (request, response) => {
    const answer = (status: number, body: unknown) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(body));
    };
    if (request.method === "GET" && request.url === "/health") return answer(200, { ok: true, ...rooms.health() });
    if (request.method !== "POST" || request.url !== "/rpc") return answer(404, { ok: false, error: { code: "not_found", message: "Only /rpc and /health are served." } });
    let body = "";
    for await (const chunk of request) {
      body += chunk;
      if (body.length > MAX_BODY) return answer(413, { ok: false, error: { code: "invalid_input", message: "The command is too large." } });
    }
    const timestamp = request.headers["x-media-timestamp"], signature = request.headers["x-media-signature"];
    if (!verify(config.secret, typeof timestamp === "string" ? timestamp : undefined, typeof signature === "string" ? signature : undefined, body)) {
      return answer(401, { ok: false, error: { code: "unauthenticated", message: "This request is not signed by the workspace." } });
    }
    let command: Command;
    try { command = JSON.parse(body) as Command; } catch { return answer(400, { ok: false, error: { code: "invalid_input", message: "The command is not JSON." } }); }
    if (typeof command.method !== "string" || typeof command.call !== "string" || !Number.isSafeInteger(command.epoch)) {
      return answer(400, { ok: false, error: { code: "invalid_input", message: "A command names its method, its call and its epoch." } });
    }
    try {
      answer(200, { ok: true, result: await rooms.execute({ ...command, payload: command.payload ?? {} }) });
    } catch (error) {
      if (error instanceof Refusal) return answer(error.code === "not_found" ? 404 : error.code === "forbidden" ? 403 : 409, { ok: false, error: { code: error.code, message: error.message } });
      log(`${command.method} failed: ${error instanceof Error ? error.message : String(error)}`);
      answer(500, { ok: false, error: { code: "internal", message: error instanceof Error ? error.message : String(error) } });
    }
  });
}
