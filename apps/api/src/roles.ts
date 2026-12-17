import type { IncomingMessage, ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import type { FastifyInstance } from "fastify";
import { LIVE_ROUTE } from "@open-workspace/core/live";
import type { ProcessRole } from "@open-workspace/server-core/config";
import { collaborationOf } from "@open-workspace/server-core/cluster/gateway";

/*
 * What a process answers when it runs `api`, `live` or `collab` apart (N5; docs/design/cluster.md, section 3). Every process
 * starts the same modules, in its own container, so that what `api` does in collaboration's documents and what
 * collaboration asks of the workspace stays one implementation; the roles differ in what people's requests they take.
 * A process without `collab` refuses the Univer Server SDK's routes and sessions, so that the requests of one document
 * reach the `collab` process the way in hashed them to, and a dedicated live process takes only the live channel and health checks. A refusal
 * is 421, Misdirected Request: the way in sent it to the wrong process, and another one answers it.
 */

/** What every process answers whatever its roles: whether it runs, and whether it is ready. */
const always = /^\/workspace-api\/health\/|^\/(?:healthz|readyz)(?:\?|$)/;

export function keepToRoles(app: FastifyInstance, roles: readonly ProcessRole[], liveDedicated = false): void {
  const api = roles.includes("api");
  const collab = roles.includes("collab");
  const refusal = (path: string) => {
    if (always.test(path)) return undefined;
    if (roles.includes("live")) {
      if (path.split("?", 1)[0] === LIVE_ROUTE) return undefined;
      return "The live process only accepts the live channel.";
    }
    if (liveDedicated && path.split("?", 1)[0] === LIVE_ROUTE) return "Use a dedicated live process for this connection.";
    const collaboration = Boolean(collaborationOf(path));
    if (collaboration && !collab) return "This process runs api without collab: collaboration's requests go to a process that runs collab.";
    if (!collaboration && !api) return "This process runs collab without api: the workspace's requests go to a process that runs api.";
    return undefined;
  };
  if (api && collab && !liveDedicated) return;
  // What Fastify routes, the requests a test injects among them.
  app.addHook("onRequest", async (request, reply) => {
    const why = refusal(request.url);
    if (why) return reply.code(421).header("Cache-Control", "no-store").send({ code: "unavailable", message: why });
  });
  // Before every listener, the Univer Server SDK's among them, which takes its requests and upgrades before Fastify
  // sees them: the process's event is asked first, so nothing a role is not sent reaches anything here.
  const server = app.server;
  const emit = server.emit;
  server.emit = function (this: typeof server, event: string | symbol, ...input: unknown[]) {
    if (event === "request" || event === "upgrade") {
      const why = refusal((input[0] as IncomingMessage).url ?? "/");
      if (why && event === "request") {
        (input[1] as ServerResponse).writeHead(421, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify({ code: "unavailable", message: why }));
        return true;
      }
      if (why) {
        (input[1] as Duplex).end("HTTP/1.1 421 Misdirected Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
        return true;
      }
    }
    return (emit as (this: typeof server, event: string | symbol, ...rest: unknown[]) => boolean).call(this, event, ...input);
  } as typeof server.emit;
}
