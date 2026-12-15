import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { text } from "node:stream/consumers";
import { after, before, test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { routes } from "@open-workspace/core/api";
import type { FileView } from "@open-workspace/core/files";
import { objectAreas as managedAreas, openBlobStores } from "@open-workspace/connector-storage";
import { backUp, restore } from "@open-workspace/database/operations";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import type { Config } from "@open-workspace/server-core/config";
import { verifySet } from "@open-workspace/server-core/operations/backup";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * The drill of a cluster's backup (N7, NFR-04, AT-24; docs/guides/operations.md, "Backing up a cluster"): a cluster
 * keeps its data in PostgreSQL and its bytes in an object store, and a backup takes both as one set while the server
 * runs. The set is restored apart, into an empty database and an empty place in the object store, as a drill does; once
 * released, the files read the same bytes, and who may read them is who could.
 */

const MODULES = "organization,authorization,admin,files,drive";
const secret = Buffer.alloc(32, 7).toString("base64");
const passphrase = "the customer's own key, kept apart";

const standInPath = fileURLToPath(new URL("../../../tests/support/s3-server.mjs", import.meta.url));
let standIn: { url: string; stop(): void } | undefined;
before(async () => {
  const child = spawn(process.execPath, [standInPath], { stdio: ["ignore", "pipe", "inherit"] });
  const lines = createInterface({ input: child.stdout! });
  const line = await new Promise<string>((resolve, reject) => { lines.once("line", resolve); child.once("error", reject); });
  lines.close();
  standIn = { url: `http://127.0.0.1:${(JSON.parse(line) as { port: number }).port}`, stop: () => child.kill() };
});
after(() => standIn?.stop());

function temporary(context: TestContext, name: string) {
  const directory = mkdtempSync(join(tmpdir(), `workspace-${name}-`));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

/** The areas of the object store a set keeps, as `ows backup` and `restore` open them (apps/cli). */
function objectAreas(config: Config) {
  const opened = openBlobStores(config.storage, config.data);
  return { areas: managedAreas(opened), close: () => opened.stores.close() };
}

/** Whether this machine's pg_dump is of the server's version or newer. */
async function dumpable(url: string) {
  try {
    const tool = Number(/(\d+)/.exec(execFileSync("pg_dump", ["--version"], { encoding: "utf8" }).replace(/^\D+/, ""))?.[1]);
    const { default: pg } = await import("pg");
    const client = new pg.Client({ connectionString: url });
    await client.connect();
    const version = Number((await client.query<{ server_version_num: string }>("SHOW server_version_num")).rows[0]!.server_version_num) / 10_000;
    await client.end();
    return tool >= Math.floor(version);
  } catch {
    return false;
  }
}

async function upload(server: Awaited<ReturnType<typeof accountsServer>>, who: Headers, name: string, text: string) {
  const made = await server.call("POST", routes.files, { kind: "upload", name, parentId: null, mediaType: "text/plain", size: Buffer.byteLength(text) }, who);
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.equal((await server.call("PUT", routes.fileBytes(made.body.id), text, { ...who, "content-type": "application/octet-stream" })).status, 200);
  return made.body as FileView;
}

test("postgres with an object store: a backup of both, taken while the server runs, restored apart for a drill, reads the same files with the same access", async (t) => {
  const pg = await startTestPostgres();
  t.after(() => pg.stop());
  const endpoint = process.env.WORKSPACE_TEST_S3_ENDPOINT;
  const s3 = (prefix: string) => ({
    WORKSPACE_STORAGE: "s3", WORKSPACE_S3_FORCE_PATH_STYLE: "true", WORKSPACE_S3_PREFIX: prefix,
    WORKSPACE_S3_ENDPOINT: endpoint ?? standIn!.url,
    WORKSPACE_S3_BUCKET: process.env.WORKSPACE_TEST_S3_BUCKET ?? "workspace",
    WORKSPACE_S3_ACCESS_KEY_ID: endpoint ? process.env.WORKSPACE_TEST_S3_ACCESS_KEY_ID ?? "workspace" : "stand-in-key",
    WORKSPACE_S3_SECRET_ACCESS_KEY: endpoint ? process.env.WORKSPACE_TEST_S3_SECRET_ACCESS_KEY ?? "workspace-test-only" : "stand-in-secret",
  });
  const run = `n7-drill-${Date.now()}`;
  const source = { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database(), ...s3(`${run}-production`) };
  if (!await dumpable(source.WORKSPACE_DATABASE_URL)) {
    t.skip("pg_dump of the server's version or newer is not installed here");
    return;
  }
  const production = await accountsServer(t, { ...source, WORKSPACE_MODULES: MODULES, WORKSPACE_SECRET_KEY: secret });
  const ada = await production.person("ada", "member");
  await production.person("grace", "member");
  await production.person("hedy", "admin");
  await production.database.accounts.addAdministrator("hedy@example.com", Date.now());
  await production.database.accounts.claimAdministrator("hedy@example.com", "hedy");
  const plan = await upload(production, ada, "Plan 2027.txt", "The plan, as it stands.");
  const notes = await upload(production, ada, "Notes.txt", "Ada's own notes.");
  assert.equal((await production.capability("drive.access.grant", { id: plan.id, subject: { kind: "user", id: "grace" }, role: "viewer" }, ada)).status, 200);

  // The backup: the database and the object store together, while the server runs.
  const set = join(temporary(t, "sets"), "set");
  const taken = objectAreas(production.config);
  const extra = ["agent-faces", "agent-voice", "chat-emoji", "recording-speech", "univer-files", "univer-blocks"];
  try {
    for (const area of extra) {
      const pending = await taken.areas[area]!.begin("retained-1");
      await pending.write([Buffer.from(area)], { final: true });
      await pending.commit();
    }
    const manifest = await backUp({ config: production.config, to: set, passphrase, objects: Object.entries(taken.areas).map(([area, store]) => ({ area, store })) });
    assert.ok(manifest.parts.some((part) => part.path.startsWith("objects/blobs/")), "the originals in the object store are in the set");
    assert.ok(manifest.parts.some((part) => part.path.startsWith("database/")), "and the database");
  } finally { await taken.close(); }
  assert.deepEqual((await verifySet(set, passphrase)).problems, []);

  // The drill: an empty database and an empty place in the object store, restored apart, under another address.
  const drill = { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database(), ...s3(`${run}-drill`) };
  const data = temporary(t, "drill");
  const drillConfig = { ...production.config, data, databaseUrl: drill.WORKSPACE_DATABASE_URL, storage: { ...production.config.storage, s3: { ...(production.config.storage as { s3: object }).s3, prefix: `${run}-drill` } } } as Config;
  const into = objectAreas(drillConfig);
  try {
    const report = await restore({
      from: set, passphrase, target: { database: "postgres", directory: data, url: drill.WORKSPACE_DATABASE_URL },
      secretKey: Buffer.from(secret, "base64"), apart: { address: "https://drill.workspace.example.com" },
      objects: (area) => into.areas[area]!,
    });
    assert.equal(report.state, "held");
    for (const area of extra) assert.equal(await text(await into.areas[area]!.read("retained-1")), area);
  } finally { await into.close(); }

  const restored = await accountsServer(t, { ...drill, WORKSPACE_DATA: data, WORKSPACE_MODULES: MODULES, WORKSPACE_SECRET_KEY: secret });
  const signIn = async (user: string) => {
    const token = randomBytes(16).toString("hex");
    await restored.database.accounts.putSession(createHash("sha256").update(token).digest("hex"), user, Date.now(), Date.now() + 60_000);
    return { cookie: `ow_session=${token}`, origin: "http://127.0.0.1:4999" };
  };
  const hedy = await signIn("hedy");
  const held = await restored.capability("workspace.restore.get", {}, hedy);
  assert.equal(held.status, 200, JSON.stringify(held.body));
  assert.equal((await restored.capability("workspace.restore.release", { id: held.body.id }, hedy)).status, 200);

  // The files read the same bytes from the drill's own object store, and access is as it was.
  const adaAgain = await signIn("ada");
  const graceAgain = await signIn("grace");
  const read = async (id: string, who: Headers) => { const answer = await restored.call("GET", routes.fileContent(id), undefined, who); return [answer.status, answer.body]; };
  assert.deepEqual(await read(plan.id, adaAgain), [200, "The plan, as it stands."]);
  assert.deepEqual(await read(notes.id, adaAgain), [200, "Ada's own notes."]);
  assert.deepEqual(await read(plan.id, graceAgain), [200, "The plan, as it stands."], "Grace was given the plan, and still reads it");
  assert.notEqual((await read(notes.id, graceAgain))[0], 200, "and still not Ada's notes");
  // The production's object store was not touched by the drill: its bytes are still read there.
  assert.deepEqual([(await production.call("GET", routes.fileContent(plan.id), undefined, ada)).body], ["The plan, as it stands."]);
});
