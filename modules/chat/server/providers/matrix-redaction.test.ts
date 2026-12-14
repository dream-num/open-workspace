import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { matrixProvider, servicePart } from "./matrix.ts";

test("only a Matrix redaction from this workspace's service can carry a recall decision", async t => {
  const service = "@" + servicePart("acme") + ":chat.test";
  const events = [service, "@reader:chat.test", "@" + servicePart("other") + ":chat.test"].map((sender, i) => ({
    type: "m.room.redaction", sender, event_id: "event-" + i, origin_server_ts: 42,
    redacts: "message-" + i, content: { reason: "Open Workspace (author, recall, recall)" },
  }));
  const server = createServer((request, response) => {
    response.setHeader("content-type", "application/json");
    if (request.url?.includes("/login")) response.end(JSON.stringify({ user_id: service, access_token: "test" }));
    else response.end(JSON.stringify({ next_batch: "next", rooms: { join: { "!room:chat.test": { timeline: { events } } } } }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.close(); });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const provider = matrixProvider(async () => ({
    url: `http://127.0.0.1:${address.port}`, jwtKey: "redaction-test", issuer: "workspace", audience: "chat",
  }));
  t.after(() => provider.close());
  const result = await provider.sync("acme", "previous", 0);
  assert.deepEqual(result.events.map(event => event.type === "redaction" && event.decision), [
    { by: "author", kind: "recall", mode: "recall" }, undefined, undefined,
  ]);
});
