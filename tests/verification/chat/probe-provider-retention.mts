import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { matrixProvider } from "../../../modules/chat/server/providers/matrix.ts";

// The local Tuwunel fixture has one Workspace device per sender. Each provider instance must sign in independently.
const settings = async () => ({
  url: `http://127.0.0.1:${Number(process.env.PORT ?? 3013)}`, jwtKey: process.env.MATRIX_JWT_KEY ?? "only-for-tests-chat-key",
  issuer: "open-workspace", audience: "open-workspace-chat",
});
const writer = matrixProvider(settings);
const worker = matrixProvider(settings);
const delayedWriter = matrixProvider(settings);
const workspace = randomUUID();
const payload = (id: string) => ({ id, text: id, mentions: [], everyone: false, files: [] });
try {
  const room = await writer.createRoom(workspace, { id: "expiry", kind: "space", name: "Retention probe" },
    [{ user: "author", name: "Author", role: "manager" }]);
  const root = (await writer.send(workspace, room, "author", payload("root"), "root")).eventId;
  const edits: string[] = [];
  for (let index = 0; index < 103; index++) {
    const transaction = `edit-${index}`;
    edits.push((await writer.edit(workspace, room, "author", root, payload(transaction), transaction)).eventId);
  }
  assert.deepEqual(new Set(await worker.edits(workspace, room, root)), new Set(edits));
  assert.equal(await worker.settleEdit(workspace, room, "author", root, "edit-0"), edits[0]);
  const pending = await worker.settleEdit(workspace, room, "author", root, "outstanding");
  const events = [...edits, pending, root];
  for (const id of events) await worker.redact(workspace, room, id, "Retention probe");
  const delayed = await delayedWriter.edit(workspace, room, "author", root, payload("delayed"), "outstanding");
  assert.equal(delayed.eventId, pending);
  assert.equal((await delayedWriter.read(workspace, room, events)).size, 0);
  console.log("Recovered all 103 edits across pages. A fresh login reused the settled transaction after redaction; no message body remained.");
} finally {
  await Promise.all([writer.close(), worker.close(), delayedWriter.close()]);
}
