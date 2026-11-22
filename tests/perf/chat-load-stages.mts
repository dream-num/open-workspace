import { channel } from "node:diagnostics_channel";
import type { ClientRequest, IncomingMessage } from "node:http";

export interface Timing { received: number; put?: number; wire?: number; response?: number; }
type RequestTrace = { request: { origin: string; path: string; method: string } };
const send = "/workspace-api/capabilities/chat.message.send";
const transaction = /\/send\/m\.room\.message\/([a-f0-9-]{36})(?:\?|$)/;

export function traceProviderSends(provider: URL) {
  const times = new Map<string, Timing>();
  function ingress({ request }: { request: IncomingMessage }) {
    const id = request.headers["x-request-id"];
    if (request.url === send && typeof id === "string") times.set(id, { received: Date.now() });
  }
  function record(path: string, stage: "put" | "wire" | "response") {
    const match = transaction.exec(path);
    const item = match && times.get(match[1]);
    if (item) item[stage] ??= Date.now();
  }
  function fetchRequest({ request }: RequestTrace) {
    if (request.method === "PUT" && String(request.origin) === provider.origin) record(request.path, "put");
  }
  function fetchWire({ request }: RequestTrace) {
    if (request.method === "PUT" && String(request.origin) === provider.origin) record(request.path, "wire");
  }
  function fetchResponse({ request }: RequestTrace) {
    if (request.method === "PUT" && String(request.origin) === provider.origin) record(request.path, "response");
  }
  function nodeRequest({ request }: { request: ClientRequest }) {
    if (request.method === "PUT" && request.getHeader("host") === provider.host) {
      record(request.path, "put");
      request.once("finish", () => record(request.path, "wire"));
    }
  }
  function nodeResponse({ request }: { request: ClientRequest }) {
    if (request.method === "PUT" && request.getHeader("host") === provider.host) record(request.path, "response");
  }
  const subscriptions: [string, (data: any) => void][] = [
    ["http.server.request.start", ingress], ["undici:request:create", fetchRequest], ["undici:client:sendHeaders", fetchWire], ["undici:request:headers", fetchResponse],
    ["http.client.request.start", nodeRequest], ["http.client.response.finish", nodeResponse],
  ];
  for (const [name, observe] of subscriptions) channel(name).subscribe(observe);
  return { times, stop() { for (const [name, observe] of subscriptions) channel(name).unsubscribe(observe); } };
}
