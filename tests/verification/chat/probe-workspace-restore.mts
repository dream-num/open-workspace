import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { compose } from "../../../apps/api/src/server.ts";
import { openWorkspaceDatabase } from "../../../platform/database/src/open.ts";
import { readConfig } from "../../../platform/server-core/src/config.ts";

// Run each phase on a different cold copy of the same disposable deployment.
const [phase, root] = process.argv.slice(2);
assert.ok(root && (phase === "prepare" || phase === "restore"), "Supply prepare|restore and a disposable deployment directory.");
const workspace = resolve(root, "workspace");
const receipt = resolve(root, "fixture.json");
const origin = "http://127.0.0.1:4999";
const pg = process.env.CHAT_PROBE_POSTGRES_URL;
if (pg) assert.equal(new URL(pg).hostname, "127.0.0.1");
const homeserver = new URL(process.env.WORKSPACE_CHAT_MATRIX_URL ?? "http://127.0.0.1:3013");
assert.equal(homeserver.hostname, "127.0.0.1");
const config = readConfig({
  WORKSPACE_DATA: workspace, WORKSPACE_DATABASE: pg ? "postgres" : "sqlite", WORKSPACE_DATABASE_URL: pg,
  WORKSPACE_AUTH: "oidc", WORKSPACE_URL: origin, WORKSPACE_OIDC_ISSUER: "http://127.0.0.1:9", WORKSPACE_OIDC_CLIENT_ID: "workspace",
  WORKSPACE_MODULES: "files,drive,organization,authorization,admin,chat", WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "200",
  WORKSPACE_CHAT_MATRIX_URL: homeserver.origin, WORKSPACE_CHAT_MATRIX_JWT_KEY: process.env.MATRIX_JWT_KEY ?? "only-for-tests-chat-key",
});
const db = await openWorkspaceDatabase(pg ? "postgres" : "sqlite", { directory: workspace, url: pg });
const restored: Fixture | undefined = phase === "restore" ? JSON.parse(await readFile(receipt, "utf8")) : undefined;
if (restored) assert.equal(await db.chat.stream("default"), restored.checkpoint);
const server = await compose(config);
let running = true;
type Person = { id: string; token: string };
async function person(): Promise<Person> {
  const id = randomUUID(), token = randomBytes(24).toString("hex"), now = Date.now();
  await db.accounts.putUser({ id, name: id, email: id + "@example.test" }, now, true);
  await db.organization.putMember("default", id, "member", "active", "probe", now);
  await db.accounts.putSession(createHash("sha256").update(token).digest("hex"), id, now, now + 3_600_000);
  return { id, token };
}
async function request(actor: Person, name: string, input: object) {
  return server.app.inject({ method: "POST", url: "/workspace-api/capabilities/" + name,
    headers: { host: "127.0.0.1:4999", origin, cookie: "ow_session=" + actor.token }, payload: input });
}
async function call<T>(actor: Person, name: string, input: object): Promise<T> {
  const result = await request(actor, name, input);
  assert.equal(result.statusCode, 200, name + ": " + result.body);
  return result.json();
}
interface Fixture { author: Person; reader: Person; outsider: Person; room: string; message: string; text: string; checkpoint: string }
try {
  if (phase === "prepare") {
    const [author, reader, outsider] = await Promise.all([person(), person(), person()]);
    const { id: room } = await call<{ id: string }>(author, "chat.conversation.create", { kind: "space", name: "Cold restore", people: [reader.id] });
    const text = "Cold restore " + randomUUID();
    const { id: message } = await call<{ id: string }>(author, "chat.message.send", { conversation: room, text });
    let checkpoint: string | undefined;
    for (let i = 0; i < 200 && !checkpoint; i++) {
      checkpoint = await db.chat.stream("default");
      if (!checkpoint) await sleep(100);
    }
    assert.ok(checkpoint, "The Chat consumer must save a checkpoint before backup.");
    await server.close();
    running = false;
    checkpoint = await db.chat.stream("default");
    assert.ok(checkpoint);
    await writeFile(receipt, JSON.stringify({ author, reader, outsider, room, message, text, checkpoint } satisfies Fixture), { mode: 0o600, flag: "wx" });
  } else {
    assert.ok(restored);
    const { author, reader, outsider, room, message, text } = restored;
    const read = await call<{ messages: { id: string; text: string }[] }>(reader, "chat.message.list", { conversation: room });
    assert.deepEqual(read.messages.filter(row => row.id === message).map(row => row.text), [text]);
    assert.equal((await request(outsider, "chat.message.list", { conversation: room })).statusCode, 404);
    const { id: after } = await call<{ id: string }>(reader, "chat.message.send", { conversation: room, text: "After restore" });
    const list = await call<{ messages: { id: string; text: string }[] }>(author, "chat.message.list", { conversation: room });
    assert.deepEqual(list.messages.filter(row => row.id === message || row.id === after).map(row => row.text), [text, "After restore"]);
    console.log(config.database + ": restored message body, saved checkpoint, membership, private room and post-restore send.");
  }
} finally {
  if (running) await server.close();
  await db.close();
}
