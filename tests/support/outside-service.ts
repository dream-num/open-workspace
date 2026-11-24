import { createHmac } from "node:crypto";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";

/*
 * An outside service a flow calls through a connection (X6), as a company would run one: it listens on this machine,
 * which the servers the tests start may reach over plain HTTP (WORKSPACE_TESTING), keeps every request it is sent and
 * answers what the test says. It signs its callbacks by the Standard Webhooks scheme, written here from the
 * specification, apart from the server's code, so that the two must agree.
 */

export interface OutsideCall { method: string; path: string; headers: IncomingHttpHeaders; body: string; json?: Record<string, unknown> }
type Answer = { status: number; body?: unknown };

export async function startOutsideService() {
  const calls: OutsideCall[] = [];
  let answer: (call: OutsideCall) => Answer = () => ({ status: 202, body: { accepted: true } });
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => { body += chunk; });
    request.on("end", () => {
      let json: Record<string, unknown> | undefined;
      try { json = body ? JSON.parse(body) as Record<string, unknown> : undefined; } catch { json = undefined; }
      const call: OutsideCall = { method: request.method ?? "", path: request.url ?? "/", headers: request.headers, body, ...(json ? { json } : {}) };
      calls.push(call);
      const { status, body: sent } = answer(call);
      response.writeHead(status, { "content-type": "application/json" }).end(sent === undefined ? "" : JSON.stringify(sent));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    calls,
    /** The address an administrator gives the connection. */
    address: `${base}/api`,
    /** What it was sent at a path under its address. */
    at: (path: string) => calls.filter((call) => call.path === `/api${path}`),
    answer: (next: (call: OutsideCall) => Answer) => { answer = next; },
    async stop() {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

/** The headers of a callback signed with a connection's signing secret: the id, the time, and the HMAC-SHA256 of `id.timestamp.body`. */
export function signedCallback(secret: string, body: string, id = `cb-${Date.now()}-${Math.random().toString(16).slice(2)}`, timestamp = Math.floor(Date.now() / 1000)) {
  const key = Buffer.from(secret.replace(/^whsec_/, ""), "base64");
  return {
    "content-type": "application/json", "webhook-id": id, "webhook-timestamp": String(timestamp),
    "webhook-signature": `v1,${createHmac("sha256", key).update(`${id}.${timestamp}.${body}`).digest("base64")}`,
  };
}

/** Whether a request the workspace made is signed with a secret, as the service checks it. */
export function signedWith(secret: string, call: Pick<OutsideCall, "headers" | "body">) {
  const id = String(call.headers["webhook-id"]);
  const timestamp = Number(call.headers["webhook-timestamp"]);
  if (Math.abs(Date.now() / 1000 - timestamp) > 300) return false;
  const key = Buffer.from(secret.replace(/^whsec_/, ""), "base64");
  return call.headers["webhook-signature"] === `v1,${createHmac("sha256", key).update(`${id}.${timestamp}.${call.body}`).digest("base64")}`;
}
