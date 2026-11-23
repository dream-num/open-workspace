import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { isWorkspaceError } from "@open-workspace/core/errors";
import { matrixProvider } from "./matrix.ts";

test("a stalled Matrix send reports provider unavailability and a caller can still cancel sync", async (context) => {
  const stop = new AbortController();
  const server = createServer((request, response) => {
    const path = new URL(request.url!, "http://localhost").pathname;
    if (path.endsWith("/login")) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ user_id: "@sender:chat.test", access_token: "deadline-test" }));
    } else if (path.endsWith("/sync")) {
      stop.abort();
    } else if (!path.includes("/send/m.room.message/")) {
      response.writeHead(404).end();
    }
    // Leave the send connection open through the provider's normal deadline.
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  context.after(() => {
    server.closeAllConnections();
    return new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const provider = matrixProvider(async () => ({
    url: `http://127.0.0.1:${address.port}`, jwtKey: "deadline-test", issuer: "workspace", audience: "chat",
  }));
  context.after(() => provider.close());
  const message = { id: "once", text: "Hello", mentions: [], everyone: false, files: [] };
  await assert.rejects(provider.send("default", "!room:chat.test", "sender", message, message.id),
    error => isWorkspaceError(error) && error.code === "unavailable");
  await assert.rejects(provider.sync("default", "previous", 10_000, stop.signal),
    error => error instanceof Error && error.name === "AbortError");
});
