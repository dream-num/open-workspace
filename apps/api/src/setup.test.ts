import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { after, before, beforeEach, test, type TestContext } from "node:test";
import { accountRoutes } from "@open-workspace/core/accounts";
import { setupRoutes, type SetupStepView, type SetupView } from "@open-workspace/core/setup";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer, PAGE, suiteDirectories, type Headers } from "./testing.ts";

/*
 * The first set-up (FR1; docs/requirements-first-run.md, section 4): SUT-01 to SUT-04, SUT-06 and SUT-10 as the
 * server sees them, through its routes and capabilities over HTTP and MCP, on SQLite and on PostgreSQL. The page that
 * draws them is tests/setup.spec.ts; the terminal's choices and the set-up from a terminal are apps/cli's tests.
 *
 * The model is the stand-in of tests/support; no real provider is called and no real key is used. Every password and
 * link is made by the test or the server under test, in a database thrown away with it.
 */

const KEY = "stub-key-for-tests";
const CORE = "admin,organization,authorization,region,localization";
/** Drive and Office as the installer loads them, and the core. */
const DRIVE_OFFICE = `${CORE},files,drive,office,exchange,covers,features`;
/** Drive, Office, Copilot and Mail: Copilot brings the models (SUT-01). */
const WITH_AI = `${DRIVE_OFFICE},models,copilot,mail`;
const engines = ["sqlite", "postgres"] as const;
type Engine = (typeof engines)[number];
const needsPostgres = (engine: Engine) => engine === "postgres" && !process.env.WORKSPACE_TEST_DATABASE_URL ? "requires the PostgreSQL test service" : false;
const page: Headers = { origin: PAGE };
const directory = suiteDirectories("workspace-setup-");

let stub: { port: number; url: string; stop(): void };
before(async () => {
  const child = spawn(process.execPath, [fileURLToPath(new URL("../../../tests/support/model-stub.mjs", import.meta.url))], { stdio: ["ignore", "pipe", "inherit"] });
  const [line] = await new Promise<string[]>((resolve) => createInterface({ input: child.stdout! }).once("line", (text) => resolve([text])));
  const { port } = JSON.parse(line) as { port: number };
  stub = { port, url: `http://127.0.0.1:${port}/v1`, stop: () => child.kill() };
});
after(() => stub.stop());
beforeEach(() => fetch(`http://127.0.0.1:${stub.port}/stub/reset`, { method: "POST" }));
const greets = (text: string) => fetch(`http://127.0.0.1:${stub.port}/stub/script`, {
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "gpt-4.1", responses: [{ text }] }),
});

/** Where a scenario keeps its data, so that a second server can start on it: a directory and, on PostgreSQL, a database. */
async function place(context: TestContext, engine: Engine) {
  const postgres = engine === "postgres" ? await startTestPostgres() : undefined;
  if (postgres) context.after(() => postgres.stop());
  return {
    WORKSPACE_DATA: directory(engine), WORKSPACE_AUTH: "accounts", WORKSPACE_OIDC_ISSUER: "", WORKSPACE_OIDC_CLIENT_ID: "",
    ...(postgres ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await postgres.database() } : {}),
  };
}

async function workspace(context: TestContext, at: Record<string, string>, modules: string) {
  const server = await accountsServer(context, { ...at, WORKSPACE_MODULES: modules });
  const ok = async (id: string, input: object, who: Headers) => {
    const answer = await server.capability(id, input, who);
    assert.equal(answer.status, 200, `${id}: ${JSON.stringify(answer.body)}`);
    return answer.body;
  };
  const tool = async (name: string, input: object, who: Headers) => {
    const answer = await server.mcp("tools/call", { name, arguments: input }, who);
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    const result = answer.body.result as { content: { text: string }[]; isError?: boolean };
    const text = result.content[0].text;
    // A refusal is the tool's words; an answer is its JSON.
    return { error: Boolean(result.isError), body: result.isError ? text : JSON.parse(text) };
  };
  /** The link the server prints when it listens, while the deployment has no administrator. */
  const link = async () => {
    const line = (await server.server.notes()).find((entry) => entry.startsWith("Set up the workspace: "));
    return line && /#\/setup\/([\w-]+)$/.exec(line)?.[1];
  };
  const begin = (token: string) => server.call("POST", setupRoutes.begin, { token }, page);
  const sessionOf = (response: { headers: Record<string, unknown> }): Headers => {
    const cookie = [response.headers["set-cookie"]].flat().map((value) => String(value).split(";")[0]).find((value) => value.startsWith("ow_session=") && value.length > 11);
    assert.ok(cookie, "a session was started");
    return { cookie, origin: PAGE };
  };
  const steps = async (who: Headers) => (await ok("admin.setup.get", {}, who)) as SetupView;
  const step = async (who: Headers, id: string) => (await steps(who)).steps.find((entry) => entry.id === id) as SetupStepView;
  const openAdministration = async (who: Headers) => {
    const own = ((await ok("admin.setting.list", { scope: "organization" }, who)) as { key: string; own?: { version: number } }[]).find((entry) => entry.key === "workspace.mcpAdministration");
    await ok("admin.setting.change", { key: "workspace.mcpAdministration", value: true, expectedVersion: own?.own?.version ?? 0 }, who);
  };
  return { ...server, ok, tool, link, begin, sessionOf, steps, step, openAdministration };
}
type Workspace = Awaited<ReturnType<typeof workspace>>;

const PASSWORD = "copper lantern orchard river";
/** The administrator's page, as a person fills it in: the link opened, then the step (SET-010). */
async function administrator(server: Workspace, input: object = {}) {
  const token = await server.link();
  assert.ok(token, "the server printed the set-up link");
  const opened = await server.begin(token);
  assert.equal(opened.status, 200, JSON.stringify(opened.body));
  const who = server.sessionOf(opened);
  const made = await server.ok("identity.setup.administrator", {
    name: "Ada Lovelace", email: "ada@example.com", organization: "Analytical Engines", uiLocale: "zh-CN", formatLocale: "en-GB", timeZone: "Europe/London", ...input,
  }, who);
  // The way in, as the page adds it: a route of the signed-in person, never a capability's input.
  const chosen = await server.call("PUT", accountRoutes.setPassword, { password: PASSWORD }, who);
  assert.equal(chosen.status, 200, JSON.stringify(chosen.body));
  return { who, token, made };
}

/** The models step through a program over MCP: the connection kept once it answered, then the main model. */
async function connected(server: Workspace, who: Headers) {
  await greets("Hello Ada, the model works. I will help as soon as the set-up is done.");
  const { body, error } = await server.tool("models_setup_connect", { preset: "openai-compatible", name: "Stand-in", address: stub.url, key: KEY }, who);
  assert.equal(error, false, JSON.stringify(body));
  return body as { connection: { id: string }; greeting: string; proposal: { main: { connection: string; model: string }; fast?: object; speech?: object } };
}

for (const engine of engines) {
  test(`${engine}: SUT-01 Drive, Office, Copilot and Mail installed: the pages show the administrator, models and features, and the link works once`,
    { skip: needsPostgres(engine), timeout: 180_000 }, async (context) => {
      const server = await workspace(context, await place(context, engine), WITH_AI);
      // Before anyone signed in: the steps of what was installed, and no state of any.
      const before = await server.call("GET", setupRoutes.state);
      assert.equal(before.body.administrator, false);
      assert.deepEqual((before.body.steps as { id: string }[]).map((entry) => entry.id), ["identity.administrator", "models.connection", "models.speech", "models.features"]);
      assert.equal((before.body.steps as { required?: boolean }[])[0].required, true);

      const { who, token, made } = await administrator(server);
      assert.deepEqual(made, { account: "local-user", email: "ada@example.com", organization: { id: "default", name: "Analytical Engines" } });
      // The link worked once: opened again, it is refused as a used one, and nothing more is told without signing in.
      const again = await server.begin(token);
      assert.equal(again.status, 404);
      assert.equal(again.body.reason, "used");
      assert.deepEqual((await server.call("GET", setupRoutes.state)).body, { administrator: true });
      assert.equal(await server.link(), undefined, "no new link once the administrator exists");

      // The administrator signs in with what they chose, and owns the organization they named.
      const signedIn = await server.call("POST", accountRoutes.password, { email: "ada@example.com", password: PASSWORD }, page);
      assert.equal(signedIn.status, 200, JSON.stringify(signedIn.body));
      const ada = server.sessionOf(signedIn);
      const session = (await server.call("GET", "/workspace-api/session", undefined, ada)).body;
      assert.equal(session.principal.workspace.role, "owner");
      assert.ok(session.principal.scopes.includes("admin"));
      const settings = (await server.ok("admin.setting.list", { scope: "organization" }, ada)) as { key: string; own?: { value: unknown } }[];
      assert.equal(settings.find((entry) => entry.key === "localization.uiLocale")?.own?.value, "zh-CN");
      assert.equal(settings.find((entry) => entry.key === "localization.timeZone")?.own?.value, "Europe/London");

      // Admin lists the steps with their states, the administrator's done; over MCP once administration is open to apps.
      const view = await server.steps(who);
      assert.deepEqual(view.steps.map((entry) => [entry.id, entry.state]), [["identity.administrator", "done"], ["models.connection", "todo"], ["models.speech", "todo"], ["models.features", "todo"]]);
      assert.deepEqual(view.steps.find((entry) => entry.id === "models.features")!.waitingFor, ["models.connection"]);
      assert.equal(view.left, 3);
      await server.openAdministration(ada);
      const listed = await server.tool("admin_setup_get", {}, ada);
      assert.equal(listed.error, false);
      assert.equal((listed.body as SetupView).left, 3);
      // A second administrator cannot be made this way.
      const second = await server.capability("identity.setup.administrator", { name: "Eve", email: "eve@example.com", organization: "Other" }, ada);
      assert.equal(second.status, 409);
    });

  test(`${engine}: SUT-02 only Drive and Office: no step for models, the agent or mail, and nothing is left after the administrator's page`,
    { skip: needsPostgres(engine), timeout: 120_000 }, async (context) => {
      const server = await workspace(context, await place(context, engine), DRIVE_OFFICE);
      assert.deepEqual(((await server.call("GET", setupRoutes.state)).body.steps as { id: string }[]).map((entry) => entry.id), ["identity.administrator"]);
      const { who } = await administrator(server);
      const view = await server.steps(who);
      assert.deepEqual(view.steps.map((entry) => [entry.id, entry.state]), [["identity.administrator", "done"]]);
      assert.equal(view.left, 0);
      // The administrator's step cannot be left for later or dismissed.
      assert.equal((await server.capability("admin.setup.step.defer", { step: "identity.administrator" }, who)).status, 412);
    });

  test(`${engine}: SUT-03 a wrong key is not kept and says why; with the right one the agent's first words come back, and only then the main model is offered`,
    { skip: needsPostgres(engine), timeout: 120_000 }, async (context) => {
      const server = await workspace(context, await place(context, engine), WITH_AI);
      const { who } = await administrator(server);
      const wrong = await server.capability("models.setup.connect", { preset: "openai-compatible", name: "Stand-in", address: stub.url, key: "not-the-key" }, who);
      assert.equal(wrong.status, 412, JSON.stringify(wrong.body));
      assert.match(wrong.body.message, /refused the key/);
      assert.match(wrong.body.message, /Nothing was kept/);
      assert.deepEqual(await server.ok("models.connection.list", {}, who), [], "no connection was kept");
      // Over MCP the same refusal, as a tool's error.
      await server.openAdministration(who);
      const viaTool = await server.tool("models_setup_connect", { preset: "openai-compatible", address: stub.url, key: "not-the-key" }, who);
      assert.equal(viaTool.error, true);
      assert.match(String(viaTool.body), /refused the key/);
      assert.deepEqual(await server.ok("models.connection.list", {}, who), []);
      assert.equal((await server.step(who, "models.connection")).state, "todo");

      const answered = await connected(server, who);
      assert.equal(answered.greeting, "Hello Ada, the model works. I will help as soon as the set-up is done.");
      assert.deepEqual(answered.proposal.main, { connection: answered.connection.id, model: "gpt-4.1" });
      const kept = (await server.ok("models.connection.list", {}, who)) as { id: string; keySet: boolean; health: { ok: boolean } }[];
      assert.deepEqual(kept.map((entry) => [entry.id, entry.keySet, entry.health.ok]), [[answered.connection.id, true, true]]);
      assert.ok(!JSON.stringify(kept).includes(KEY), "the key is never shown again");
      // Kept, and not done until the main model is confirmed; confirming it turns nothing on.
      assert.equal((await server.step(who, "models.connection")).state, "todo");
      await server.ok("models.setup.main", { main: answered.proposal.main }, who);
      assert.equal((await server.step(who, "models.connection")).state, "done");
      const features = (await server.ok("models.feature.list", {}, who)) as { features: { enabled: boolean }[] };
      assert.ok(features.features.every((feature) => !feature.enabled), "a main model turns no feature on");
    });

  test(`${engine}: SUT-04 the administrator leaves at the models page and comes back: what was entered is kept, Admin lists what is left, and voice input waits for speech`,
    { skip: needsPostgres(engine), timeout: 180_000 }, async (context) => {
      const at = await place(context, engine);
      const first = await workspace(context, at, WITH_AI);
      const { who } = await administrator(first);
      await first.openAdministration(who);
      const answered = await connected(first, who);
      await first.server.close();

      // The next day: another start of the server on the same data, and the same browser's session.
      const server = await workspace(context, at, WITH_AI);
      const view = await server.steps(who);
      assert.deepEqual(view.steps.map((entry) => [entry.id, entry.state]), [["identity.administrator", "done"], ["models.connection", "todo"], ["models.speech", "todo"], ["models.features", "todo"]]);
      assert.deepEqual(((await server.ok("models.connection.list", {}, who)) as { id: string }[]).map((entry) => entry.id), [answered.connection.id]);
      await server.ok("models.setup.main", { main: answered.proposal.main }, who);
      // "Later" on speech: it stays listed as left for later, saying what is absent meanwhile.
      const later = (await server.ok("admin.setup.step.defer", { step: "models.speech" }, who)) as SetupStepView;
      assert.equal(later.state, "later");
      assert.equal(later.changedBy?.id, "local-user");
      assert.match(later.meanwhile ?? "", /Voice input/);
      assert.equal((await server.steps(who)).left, 2);
      const voice = (await server.ok("models.voice.get", { use: "copilot.voice" }, who)) as { availability?: { state: string; reason?: string }; state?: string; reason?: string };
      const availability = voice.availability ?? voice;
      assert.notEqual(availability.state, "ready");
      assert.ok(availability.reason, "voice input says why it is absent");
      // Put back over MCP, and dismissed: the list is shorter, and reopening undoes it.
      assert.equal((await server.tool("admin_setup_step_reopen", { step: "models.speech" }, who)).body.state, "todo");
      assert.equal(((await server.ok("admin.setup.step.dismiss", { step: "models.speech" }, who)) as SetupStepView).state, "dismissed");
      assert.equal((await server.steps(who)).left, 1);
      const events = (await server.ok("admin.event.list", { type: "admin.setup.step.changed" }, who)) as { data: { step: string; state: string } }[] | { events: { data: { step: string; state: string } }[] };
      const told = (Array.isArray(events) ? events : events.events).map((event) => `${event.data.step} ${event.data.state}`);
      assert.ok(told.includes("models.speech later") && told.includes("models.speech dismissed"), JSON.stringify(told));
    });

  test(`${engine}: SUT-06 the features as proposed are confirmed: only the ticked ones work with the model shown, those that run by themselves stay off, each in the audit`,
    { skip: needsPostgres(engine), timeout: 180_000 }, async (context) => {
      const server = await workspace(context, await place(context, engine), WITH_AI);
      const { who } = await administrator(server);
      await server.openAdministration(who);
      const answered = await connected(server, who);
      await server.ok("models.setup.main", { main: answered.proposal.main, ...(answered.proposal.fast ? { fast: answered.proposal.fast } : {}) }, who);
      interface Listed { id: string; runs: string; proposed: boolean; enabled: boolean; uses: { model?: { model: string }; proposal?: { model: string } }[] }
      const listed = ((await server.ok("models.feature.list", {}, who)) as { features: Listed[] }).features;
      const proposed = listed.filter((feature) => feature.proposed).map((feature) => feature.id);
      assert.ok(proposed.includes("copilot.assistant"), JSON.stringify(proposed));
      assert.ok(listed.filter((feature) => feature.runs === "itself").every((feature) => !feature.proposed), "what runs by itself is never proposed");
      const confirmed = await server.tool("models_setup_confirm", { features: proposed }, who);
      assert.equal(confirmed.error, false, JSON.stringify(confirmed.body));
      assert.deepEqual([...confirmed.body.enabled].sort(), [...proposed].sort());
      const after = ((await server.ok("models.feature.list", {}, who)) as { features: Listed[] }).features;
      assert.deepEqual(after.filter((feature) => feature.enabled).map((feature) => feature.id).sort(), [...proposed].sort());
      assert.ok(after.filter((feature) => feature.runs === "itself").every((feature) => !feature.enabled));
      assert.equal(after.find((feature) => feature.id === "copilot.assistant")!.uses[0].model?.model, "gpt-4.1");
      const audit = (await server.ok("admin.audit.list", {}, who)) as { records?: { capability: string; operation?: { resource?: { id?: string } } }[] } | { capability: string; operation?: { resource?: { id?: string } } }[];
      const records = Array.isArray(audit) ? audit : audit.records ?? [];
      for (const feature of proposed) assert.ok(records.some((record) => record.capability === "models.feature.enable" && record.operation?.resource?.id === feature), `${feature} is in the audit`);
      assert.equal((await server.step(who, "models.features")).state, "done");
    });

  test(`${engine}: SUT-10 with no model nothing speaks as an agent, and the list and the invitation work`,
    { skip: needsPostgres(engine), timeout: 120_000 }, async (context) => {
      const server = await workspace(context, await place(context, engine), WITH_AI);
      const { who } = await administrator(server);
      await server.ok("admin.setup.step.defer", { step: "models.connection" }, who);
      const view = await server.steps(who);
      assert.equal(view.steps.find((entry) => entry.id === "models.connection")!.state, "later");
      assert.deepEqual(view.steps.find((entry) => entry.id === "models.features")!.waitingFor, ["models.connection"]);
      const catalog = (await server.call("GET", "/workspace-api/capabilities", undefined, who)).body as { id: string; availability: { state: string; reason?: string } }[];
      const run = catalog.find((entry) => entry.id === "copilot.run.start");
      assert.ok(run, "Copilot is installed");
      assert.notEqual(run.availability.state, "ready", "no agent speaks without a model");
      const invited = await server.ok("organization.invitation.create", { email: "bob@example.com", role: "member", link: true }, who);
      assert.match(invited.link as string, /#\/join\//);
    });
}
