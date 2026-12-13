import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import type { ClusterView } from "@open-workspace/core/cluster";
import type { SetupView } from "@open-workspace/core/setup";
import { removeTestDirectory } from "@open-workspace/database/testing/directory";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { readConfig } from "@open-workspace/server-core/config";
import { compose } from "./server.ts";

/*
 * SUT-11 (docs/requirements-first-run.md): a script runs the installer with a file, then each step of the set-up as a
 * capability, from the command line, with no page opened; the workspace is the one the pages make by hand
 * (setup.test.ts). The installer and the command line run in processes of their own, as a script runs them; the server
 * is this process's. The model is the stand-in of tests/support; its key is no real key.
 */

const root = fileURLToPath(new URL("../../../", import.meta.url));
/** Runs a process to its end, with standard input given, and answers its exit code and output. */
function run(args: string[], env: Record<string, string>, stdin = "") {
  return new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
    const process_ = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", ...args], { cwd: root, env: { ...process.env, ...env }, stdio: ["pipe", "pipe", "pipe"] });
    let out = "", err = "";
    process_.stdout.on("data", (chunk) => { out += chunk; });
    process_.stderr.on("data", (chunk) => { err += chunk; });
    process_.on("close", (code) => resolve({ code, out, err }));
    process_.stdin.end(stdin);
  });
}
/** The installed command's start, as apps/server/bin/open-workspace.mjs makes it, from the checkout's sources. */
const installer = (selection: { answers: string } | { data: string; yes: true }, port: string) => `
  const { prepareStart } = await import(${JSON.stringify(new URL("../../cli/src/installer.ts", import.meta.url).href)});
  const { featureCatalog, featureOf, installed } = await import(${JSON.stringify(new URL("./modules.ts", import.meta.url).href)});
  const prepared = await prepareStart({ ...${JSON.stringify(selection)}, port: ${JSON.stringify(port)}, env: {}, catalog: featureCatalog,
    io: { interactive: false, ask: async () => "", say: () => {}, now: Date.now },
    modules: installed.map((module) => ({ id: module.manifest.id, feature: featureOf[module.manifest.id], testing: module.manifest.testing, planned: module.manifest.state === "planned" })) });
  process.stdout.write(JSON.stringify(prepared));`;

const KEY = "stub-key-for-tests";

async function freePort() {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address() as { port: number };
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

for (const engine of ["sqlite", "postgres"] as const) test(`${engine}: SUT-11 a script installs with a file and does every step as a capability from the command line, with no page`, { timeout: 180_000 }, async (context) => {
  let server: Awaited<ReturnType<typeof compose>> | undefined;
  context.after(() => server?.close());
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  if (pg) context.after(() => pg.stop());
  const place = mkdtempSync(join(tmpdir(), "workspace-script-"));
  context.after(() => removeTestDirectory(place));
  const child = spawn(process.execPath, [fileURLToPath(new URL("../../../tests/support/model-stub.mjs", import.meta.url))], { env: { ...process.env, PORT: "0" }, stdio: ["ignore", "pipe", "inherit"] });
  context.after(() => { child.kill(); });
  const [line] = await new Promise<string[]>((resolve) => createInterface({ input: child.stdout! }).once("line", (text) => resolve([text])));
  const stub = `http://127.0.0.1:${(JSON.parse(line) as { port: number }).port}/v1`;
  await fetch(`${new URL(stub).origin}/stub/script`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "gpt-4.1", responses: [{ text: "Hello from the stand-in." }] }) });

  // The installer, from a file: the features, and a setting for the deployment.
  const answers = join(place, "answers.json");
  writeFileSync(answers, JSON.stringify({ data: join(place, "data"), features: ["office", "copilot", "mail"], settings: { "workspace.mcpAdministration": true } }));
  const port = String(await freePort());
  const installed = await run(["--input-type=module", "-e", installer({ answers }, port)], {});
  assert.equal(installed.code, 0, installed.err);
  const prepared = JSON.parse(installed.out) as { data: string; features: string[]; variables: Record<string, string> };
  assert.deepEqual(prepared.features, ["admin", "authorization", "copilot", "drive", "identity", "localization", "mail", "models", "office", "organization", "region"]);
  assert.equal(prepared.variables.WORKSPACE_AUTH, "accounts");
  // Start the saved installation as a service would, without the original answer file.
  const restarted = await run(["--input-type=module", "-e", installer({ data: prepared.data, yes: true }, port)], {});
  assert.equal(restarted.code, 0, restarted.err);
  const retained = JSON.parse(restarted.out) as typeof prepared;
  server = await compose(readConfig({
    ...retained.variables, WORKSPACE_DATA: retained.data, PORT: port, HOST: "127.0.0.1", WORKSPACE_EXCHANGE_UNIT_RUNTIME: "in-process", WORKSPACE_WORKER: "off",
    ...(pg && { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() }),
  }));
  await server.app.listen({ port: Number(port), host: "127.0.0.1" });
  const link = (await server.notes()).find((entry) => entry.startsWith("Set up the workspace: "))!.slice("Set up the workspace: ".length);
  assert.match(link, new RegExp(`^http://localhost:${port}/#/setup/`));

  // The command line, as a script runs it: its input on standard input, its output read back as JSON.
  const configDirectory = join(place, "config");
  async function cli(args: string[], stdin = "") {
    const answer = await run(["apps/cli/src/main.ts", ...args], { WORKSPACE_SERVER: `http://localhost:${port}`, XDG_CONFIG_HOME: configDirectory }, stdin);
    assert.equal(answer.code, 0, `${args.join(" ")}: ${answer.err}`);
    return answer.out;
  }
  await cli(["setup", link, "--name", "Ada Lovelace", "--email", "ada@example.com", "--organization", "Analytical Engines", "--time-zone", "Europe/London", "--password-stdin"], "copper lantern orchard river\n");
  const connected = JSON.parse(await cli(["models", "setup", "connect", "--input", "-"], JSON.stringify({ preset: "openai-compatible", name: "Stand-in", address: stub, key: KEY })));
  assert.equal(connected.greeting, "Hello from the stand-in.");
  await cli(["models", "setup", "main", "--input", "-"], JSON.stringify({ main: connected.proposal.main }));
  await cli(["admin", "setup", "step", "defer", "--step", "models.speech"]);
  await cli(["copilot", "setup", "finish"]);
  const proposed = (JSON.parse(await cli(["models", "feature", "list"])) as { features: { id: string; proposed: boolean }[] }).features.filter((entry) => entry.proposed).map((entry) => entry.id);
  await cli(["models", "setup", "confirm", "--input", "-"], JSON.stringify({ features: proposed }));

  // The same workspace as by hand: every step's state, the organization, its administrator.
  const view = JSON.parse(await cli(["admin", "setup", "get"])) as SetupView;
  assert.deepEqual(view.steps.map((entry) => [entry.id, entry.state]), [["identity.administrator", "done"], ["models.connection", "done"], ["models.speech", "later"], ["models.features", "done"], ["organization.starterPack", "todo"], ["admin.interface", "todo"], ["copilot.agent", "done"]]);
  assert.match(await cli(["setup"]), /later\s+models\.speech/);
  const organization = JSON.parse(await cli(["organization", "organization", "get"])) as { name: string };
  assert.equal(organization.name, "Analytical Engines");
  const cluster = JSON.parse(await cli(["workspace", "cluster", "get"])) as ClusterView;
  assert.equal(cluster.stores.database, engine);
  // The deployment file's setting holds: administration is open to programs over MCP.
  const settings = JSON.parse(await cli(["admin", "setting", "list", "--scope", "organization"])) as { key: string; effective: { value: unknown } }[];
  assert.equal(settings.find((entry) => entry.key === "workspace.mcpAdministration")?.effective.value, true);
});
