import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createInterface } from "node:readline";
import { after, before } from "node:test";
import { fileURLToPath } from "node:url";
import { routes } from "@open-workspace/core/api";
import type { FileView } from "@open-workspace/core/files";
import { copilotScenario } from "./copilot-testing.ts";
import { accountsServer, kindGrant, turnOnWithDefaults, type Headers } from "./testing.ts";

/*
 * Where files uploaded to Copilot go (decision 0093, point 6; the owner, 2026-12-11): `Copilot/<conversation>` in the
 * person's own Drive, over HTTP and MCP on both databases. They stay until the person deletes them, whatever becomes
 * of the conversation, and so do the files of "Copilot temporary files", where uploads went before.
 */

let stub: { port: number; stop(): void };
before(async () => {
  const child = spawn(process.execPath, [fileURLToPath(new URL("../../../tests/support/model-stub.mjs", import.meta.url))], { stdio: ["ignore", "pipe", "inherit"] });
  const [line] = await new Promise<string[]>((resolve) => createInterface({ input: child.stdout! }).once("line", (text) => resolve([text])));
  stub = { port: (JSON.parse(line) as { port: number }).port, stop: () => child.kill() };
});
after(() => stub.stop());

interface Prepared { conversation: string; folder: string }

copilotScenario("files uploaded to Copilot go to Copilot/<conversation>, named when the conversation is, and stay when it is deleted (OD3)", async (context, db) => {
  const { app, call, capability, database, mcp, person } = await accountsServer(context, { ...db, WORKSPACE_TESTING: "1", WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50",
    WORKSPACE_MODULES: "files,drive,office,admin,organization,authorization,models,modelsfixture,copilot" });
  const owner = await person("ada", "owner");
  const grace = await person("grace", "member");
  const lee = await person("lee", "member");
  await database.accounts.addAdministrator("ada@example.com", Date.now());
  await database.accounts.claimAdministrator("ada@example.com", "ada");
  const ok = async <T>(id: string, input: object, who: Headers) => {
    const answer = await capability(id, input, who);
    assert.equal(answer.status, 200, `${id}: ${JSON.stringify(answer.body)}`);
    return answer.body as T;
  };
  const tool = async <T>(name: string, input: object, who: Headers) => {
    const { result } = (await mcp("tools/call", { name, arguments: input }, who)).body;
    assert.ok(result && !result.isError, JSON.stringify(result));
    return JSON.parse(result.content[0].text) as T;
  };
  const connection = await ok<{ id: string }>("models.connection.create", { preset: "openai-compatible", name: "Stand-in", address: `http://127.0.0.1:${stub.port}/v1`, key: "stub-key-for-tests" }, owner);
  await ok("models.connection.test", { id: connection.id }, owner);
  await ok("models.default.set", { kind: "chat", model: { connection: connection.id, model: "gpt-4.1" } }, owner);
  await turnOnWithDefaults((id, input) => capability(id, input, owner));

  const files = async (who: Headers) => (await call("GET", routes.files, undefined, who)).body as FileView[];
  /** A file's path in its owner's Drive. */
  const path = async (id: string, who: Headers) => {
    const all = await files(who);
    const names: string[] = [];
    for (let entry = all.find((file) => file.id === id); entry; entry = all.find((file) => file.id === entry!.parentId)) names.unshift(entry.name);
    return names.join("/");
  };
  const put = async (name: string, parentId: string, who: Headers) => {
    const made = await call("POST", routes.files, { kind: "doc", name, parentId }, who);
    assert.equal(made.status, 201, JSON.stringify(made.body));
    return made.body.id as string;
  };
  const say = async (input: object, who: Headers) => {
    const run = await ok<{ id: string; session: string }>("copilot.run.start", input, who);
    for (let tries = 0; tries < 400; tries++) {
      const { run: view } = await ok<{ run: { state: string } }>("copilot.run.read", { id: run.id }, who);
      if (["done", "failed", "cancelled"].includes(view.state)) return run;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.fail("The run did not end.");
  };

  // Grace's Drive as it was: the folder uploads went to, with a file in it untouched for longer than it was kept.
  const old = await call("POST", routes.files, { kind: "folder", name: "Copilot temporary files", parentId: null }, grace);
  const before = await put("Kept", old.body.id, grace);
  const work = { workspace: "default", person: "grace", day: "2026-06-01", calls: 0, version: 1, tempUploadFolder: old.body.id as string };
  assert.ok(await database.copilot.putWork(work, 0));

  // Before the first message: the answer names the conversation the files are for. The same id answers the same folder.
  const first = await ok<Prepared>("copilot.upload.prepare", {}, grace);
  assert.equal(await path(first.folder, grace), "Copilot/New conversation");
  assert.deepEqual(await ok("copilot.upload.prepare", { conversation: first.conversation }, grace), first);
  assert.deepEqual(await tool("copilot_upload_prepare", { conversation: first.conversation }, grace), first);
  const brief = await put("Brief", first.folder, grace);
  // The first message gives the conversation its title, and the folder takes it; the file is there once.
  await say({ prompt: "Compare this with Q3", session: first.conversation, attachments: [brief] }, grace);
  assert.equal(await path(brief, grace), "Copilot/Compare this with Q3/Brief");
  assert.deepEqual(await ok("copilot.upload.prepare", { conversation: first.conversation }, grace), first);
  // Her own name for the folder, and the place she moves it to, hold.
  const shelf = await call("POST", routes.files, { kind: "folder", name: "Shelf", parentId: null }, grace);
  assert.equal((await call("PATCH", routes.file(first.folder), { name: "Quarter" }, grace)).status, 200);
  assert.equal((await call("PATCH", routes.file(first.folder), { parentId: shelf.body.id }, grace)).status, 200);
  assert.deepEqual(await tool("copilot_upload_prepare", { conversation: first.conversation }, grace), first);
  await say({ prompt: "And the year before?", session: first.conversation, attachments: [await put("Last year", first.folder, grace)] }, grace);
  assert.equal(await path(brief, grace), "Shelf/Quarter/Brief");

  // A conversation begun without a file has its title already.
  const second = await say({ prompt: "Plan the trip" }, grace);
  const trip = await tool<Prepared>("copilot_upload_prepare", { conversation: second.session }, grace);
  assert.deepEqual([trip.conversation, await path(trip.folder, grace)], [second.session, "Copilot/Plan the trip"]);
  const ticket = await put("Ticket", trip.folder, grace);

  // Deleting the conversation deletes no file of hers, and her conversation with her own agent has one place too.
  assert.deepEqual(await ok("copilot.session.remove", { id: second.session }, grace), { removed: true });
  assert.equal(await path(ticket, grace), "Copilot/Plan the trip/Ticket");
  const own = `agent-chat-${createHash("sha256").update("grace").digest("hex")}`;
  const withAgent = await ok<Prepared>("copilot.upload.prepare", { conversation: own }, grace);
  assert.match(await path(withAgent.folder, grace), /^Copilot\/(?!New conversation).+/);
  assert.deepEqual(await ok("copilot.upload.prepare", { conversation: own }, grace), withAgent);

  // Another person's conversation is not there for Lee, and an id kept for tasks is refused, over HTTP and MCP.
  for (const [conversation, status] of [[first.conversation, 404], [own, 404], ["mention-12345678", 400], ["own-12345678", 400], ["no spaces", 400]] as const) {
    assert.equal((await capability("copilot.upload.prepare", { conversation }, lee)).status, status, conversation);
    assert.equal((await mcp("tools/call", { name: "copilot_upload_prepare", arguments: { conversation } }, lee)).body.result?.isError ?? true, true, conversation);
  }
  // An app may begin a conversation's folder where it may make folders; one of Grace's it was given to read as well.
  const { headers: folders } = await app("Folders", grace, { items: [kindGrant("drive.folder", "create")] });
  assert.equal((await capability("copilot.upload.prepare", {}, folders)).status, 200);
  assert.equal((await capability("copilot.upload.prepare", { conversation: first.conversation }, folders)).status, 403);
  const { headers: both } = await app("Folders and conversations", grace, { items: [kindGrant("drive.folder", "create"), kindGrant("copilot.session", "read")] });
  assert.deepEqual(await ok("copilot.upload.prepare", { conversation: first.conversation }, both), first);

  // What was uploaded before stays where it is, its record with it, and nothing new goes there.
  assert.equal(await path(before, grace), "Copilot temporary files/Kept");
  assert.equal((await files(grace)).filter((file) => file.parentId === old.body.id).length, 1);
  assert.equal((await database.copilot.work("default", "grace"))?.tempUploadFolder, old.body.id);
});
