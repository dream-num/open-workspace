import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { matrixProvider } from "../../../modules/chat/server/providers/matrix.ts";

// Run against the disposable Tuwunel started by tests/support/matrix.mjs, with its test-only JWT key.
const port = Number(process.env.PORT ?? 3013);
const provider = matrixProvider(async () => ({
  url: `http://127.0.0.1:${port}`, jwtKey: process.env.MATRIX_JWT_KEY ?? "only-for-tests-chat-key",
  issuer: "open-workspace", audience: "open-workspace-chat",
}));
const workspace = randomUUID();
const payload = (id: string) => ({ id, text: id, mentions: [], everyone: false, files: [] });
try {
  const room = await provider.createRoom(workspace, { id: "probe", kind: "space", name: "Provider catch-up" },
    [{ user: "sender", name: "Sender", role: "manager" }]);
  const checkpoint = await provider.sync(workspace, undefined, 0);
  const written: string[] = [];
  for (let index = 0; index < 425; index++) {
    const id = `m${index}`;
    written.push((await provider.send(workspace, room, "sender", payload(id), id)).eventId);
    if (index === 25) written.push((await provider.edit(workspace, room, "sender", written[0], payload("edited"), "edit")).eventId);
  }
  const recovered = (await provider.sync(workspace, checkpoint.next, 100)).events.filter((event) => event.room === room);
  assert.deepEqual(recovered.map((event) => event.eventId), written);
  assert.equal(recovered.filter((event) => event.type === "edit").length, 1);
  console.log("Recovered 425 messages and one edit in order after a single incremental sync.");
} finally {
  await provider.close();
}
