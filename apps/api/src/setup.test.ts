import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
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

async function freePort() {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address() as { port: number };
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}
/** The company's directory, as tests/accounts.spec.ts has it: a stand-in that signs in whoever is picked. */
async function provider(context: TestContext) {
  const port = await freePort();
  const child = spawn(process.execPath, [fileURLToPath(new URL("../../../tests/support/oidc-provider.mjs", import.meta.url))], {
    env: { ...process.env, PORT: String(port) }, stdio: ["ignore", "pipe", "inherit"],
  });
  context.after(() => { child.kill(); });
  await once(child.stdout!, "data");
  return `http://127.0.0.1:${port}`;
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
  /** Someone signs in through the company's directory, as the browser goes there and back; answers their session. */
  const throughProvider = async (person: string) => {
    const started = await server.call("GET", "/workspace-api/sign-in/oidc?return=%23%2Ffiles");
    assert.equal(started.status, 302);
    const attempt = [started.headers["set-cookie"]].flat().map((value) => String(value).split(";")[0]).find((value) => value.startsWith("ow_sign_in="))!;
    const chooser = await fetch(String(started.headers.location)).then((response) => response.text());
    const link = new RegExp(`<a href="([^"]+)">${person}</a>`).exec(chooser)?.[1]?.replaceAll("&amp;", "&");
    assert.ok(link, person);
    const back = new URL(link);
    const finished = await server.call("GET", `${back.pathname}${back.search}`, undefined, { cookie: attempt });
    assert.equal(finished.status, 302);
    return sessionOf(finished);
  };
  const whoIs = async (who: Headers) => (await server.call("GET", "/workspace-api/session", undefined, who)).body.principal as { user: { id: string } } | null;
  return { ...server, ok, tool, link, begin, sessionOf, steps, step, openAdministration, throughProvider, whoIs };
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
  const { body, error } = await server.tool("models_setup_connect", { preset: "self-hosted", name: "Stand-in", address: stub.url, key: KEY }, who);
  assert.equal(error, false, JSON.stringify(body));
  return body as { connection: { id: string }; greeting: string; proposal: { main: { connection: string; model: string }; fast?: object; speech?: object } };
}

for (const engine of engines) {
  test(`${engine}: SUT-01 Drive, Office, Copilot and Mail installed: the pages show the administrator, models, agent and features, and the link works once`,
    { skip: needsPostgres(engine), timeout: 180_000 }, async (context) => {
      const server = await workspace(context, await place(context, engine), WITH_AI);
      // Before anyone signed in: the steps of what was installed, and no state of any.
      const before = await server.call("GET", setupRoutes.state);
      assert.equal(before.body.administrator, false);
      assert.deepEqual((before.body.steps as { id: string }[]).map((entry) => entry.id), ["identity.administrator", "models.connection", "models.speech", "models.features", "organization.starterPack", "admin.interface", "copilot.agent"]);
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
      const studio = await server.ok("organization.organization.create", { name: "Partner studio" }, ada);
      assert.equal((await server.database.organization.member(studio.id, session.principal.user.id))?.role, "owner");
      const settings = (await server.ok("admin.setting.list", { scope: "organization" }, ada)) as { key: string; own?: { value: unknown } }[];
      assert.equal(settings.find((entry) => entry.key === "localization.uiLocale")?.own?.value, "zh-CN");
      assert.equal(settings.find((entry) => entry.key === "localization.timeZone")?.own?.value, "Europe/London");

      // Admin lists the steps with their states, the administrator's done; over MCP once administration is open to apps.
      const view = await server.steps(who);
      assert.deepEqual(view.steps.map((entry) => [entry.id, entry.state]), [["identity.administrator", "done"], ["models.connection", "todo"], ["models.speech", "todo"], ["models.features", "todo"], ["organization.starterPack", "todo"], ["admin.interface", "todo"], ["copilot.agent", "todo"]]);
      assert.deepEqual(view.steps.find((entry) => entry.id === "models.features")!.waitingFor, ["models.connection"]);
      assert.equal(view.left, 6);
      await server.openAdministration(ada);
      const listed = await server.tool("admin_setup_get", {}, ada);
      assert.equal(listed.error, false);
      assert.equal((listed.body as SetupView).left, 6);
      // A second administrator cannot be made this way.
      const second = await server.capability("identity.setup.administrator", { name: "Eve", email: "eve@example.com", organization: "Other" }, ada);
      assert.equal(second.status, 409);
    });

  test(`${engine}: SUT-02 only Drive and Office: no step for models, the agent or mail, and only the optional starter pack remains after the administrator's page`,
    { skip: needsPostgres(engine), timeout: 120_000 }, async (context) => {
      const server = await workspace(context, await place(context, engine), DRIVE_OFFICE);
      assert.deepEqual(((await server.call("GET", setupRoutes.state)).body.steps as { id: string }[]).map((entry) => entry.id), ["identity.administrator", "organization.starterPack", "admin.interface"]);
      const { who } = await administrator(server);
      const view = await server.steps(who);
      assert.deepEqual(view.steps.map((entry) => [entry.id, entry.state]), [["identity.administrator", "done"], ["organization.starterPack", "todo"], ["admin.interface", "todo"]]);
      assert.equal(view.left, 2);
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
      const kept = (await server.ok("models.connection.list", {}, who)) as { id: string; keySet: boolean; private: boolean; health: { ok: boolean } }[];
      assert.deepEqual(kept.map((entry) => [entry.id, entry.keySet, entry.health.ok, entry.private]), [[answered.connection.id, true, true, true]]);
      assert.ok(!JSON.stringify(kept).includes(KEY), "the key is never shown again");
      // Kept, and not done until the main model is confirmed; confirming it turns nothing on.
      assert.equal((await server.step(who, "models.connection")).state, "todo");
      const model = (id: string) => ({ connection: answered.connection.id, model: id });
      await server.ok("models.setup.main", {
        main: answered.proposal.main, embedding: model("text-embedding-3-small"), image: model("gpt-image-1"), translation: model("gpt-4.1-mini"),
      }, who);
      assert.equal((await server.step(who, "models.connection")).state, "done");
      const features = (await server.ok("models.feature.list", {}, who)) as { features: { enabled: boolean; proposed: boolean; setupIssue?: string }[] };
      assert.ok(features.features.every((feature) => !feature.enabled), "a main model turns no feature on");
      assert.ok(features.features.every(feature => !feature.proposed && feature.setupIssue?.includes("worker")));
      const refused = await server.capability("models.setup.confirm", { features: ["copilot.assistant"] }, who);
      assert.equal(refused.status, 503);
      assert.notEqual((await server.step(who, "models.features")).state, "done");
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
      assert.deepEqual(view.steps.map((entry) => [entry.id, entry.state]), [["identity.administrator", "done"], ["models.connection", "todo"], ["models.speech", "todo"], ["models.features", "todo"], ["organization.starterPack", "todo"], ["admin.interface", "todo"], ["copilot.agent", "todo"]]);
      assert.deepEqual(((await server.ok("models.connection.list", {}, who)) as { id: string }[]).map((entry) => entry.id), [answered.connection.id]);
      await server.ok("models.setup.main", { main: answered.proposal.main }, who);
      // "Later" on speech: it stays listed as left for later, saying what is absent meanwhile.
      const later = (await server.ok("admin.setup.step.defer", { step: "models.speech" }, who)) as SetupStepView;
      assert.equal(later.state, "later");
      assert.equal(later.changedBy?.id, "local-user");
      assert.match(later.meanwhile ?? "", /Voice input/);
      assert.equal((await server.steps(who)).left, 5);
      const voice = (await server.ok("models.voice.get", { use: "copilot.voice" }, who)) as { availability?: { state: string; reason?: string }; state?: string; reason?: string };
      const availability = voice.availability ?? voice;
      assert.notEqual(availability.state, "ready");
      assert.ok(availability.reason, "voice input says why it is absent");
      // Put back over MCP, and dismissed: the list is shorter, and reopening undoes it.
      assert.equal((await server.tool("admin_setup_step_reopen", { step: "models.speech" }, who)).body.state, "todo");
      assert.equal(((await server.ok("admin.setup.step.dismiss", { step: "models.speech" }, who)) as SetupStepView).state, "dismissed");
      assert.equal((await server.steps(who)).left, 4);
      const events = (await server.ok("admin.event.list", { type: "admin.setup.step.changed" }, who)) as { data: { step: string; state: string } }[] | { events: { data: { step: string; state: string } }[] };
      const told = (Array.isArray(events) ? events : events.events).map((event) => `${event.data.step} ${event.data.state}`);
      assert.ok(told.includes("models.speech later") && told.includes("models.speech dismissed"), JSON.stringify(told));
    });

  test(`${engine}: SUT-05 keeping the agent's identity finishes only the introduction, under the administrator's name`,
    { skip: needsPostgres(engine), timeout: 120_000 }, async (context) => {
      const server = await workspace(context, await place(context, engine), WITH_AI);
      const { who } = await administrator(server);
      const before = await server.ok("copilot.agent.get", {}, who);
      const rules = await server.ok("copilot.policy.get", {}, who);
      const start = await server.step(who, "copilot.agent");
      assert.deepEqual(start.waitingFor, ["models.connection"]);
      const member = await server.person("bob", "member");
      assert.equal((await server.capability("copilot.setup.finish", {}, member)).status, 403);
      assert.equal((await server.step(who, "copilot.agent")).state, "todo");
      await server.openAdministration(who);
      await server.ok("admin.setup.step.defer", { step: "copilot.agent" }, who);
      const [finished, same] = await Promise.all([
        server.tool("copilot_setup_finish", {}, who), server.ok("copilot.setup.finish", {}, who),
      ]);
      assert.equal(finished.error, false);
      const step = finished.body as SetupStepView;
      assert.equal(step.state, "done");
      assert.deepEqual(same, step);
      const events = await server.ok("admin.event.list", { type: "admin.setup.step.changed" }, who);
      const changes: { data: { step: string; state: string } }[] = Array.isArray(events) ? events : events.events;
      assert.equal(changes.filter(({ data }) => data.step === "copilot.agent" && data.state === "done").length, 1);
      assert.equal(step.changedBy?.id, before.person);
      assert.deepEqual(await server.ok("copilot.setup.finish", {}, who), step);
      assert.deepEqual(await server.ok("copilot.agent.get", {}, who), before);
      assert.deepEqual(await server.ok("copilot.policy.get", {}, who), rules);
      const features = (await server.ok("models.feature.list", {}, who)) as { features: { enabled: boolean }[] };
      assert.ok(features.features.every((feature) => !feature.enabled));
      await server.ok("admin.setup.step.dismiss", { step: "copilot.agent" }, who);
      assert.equal((await server.ok("copilot.setup.finish", {}, who)).state, "dismissed");
    });

  test(`${engine}: SUT-06 the features as proposed are confirmed: only the ticked ones work with the model shown, those that run by themselves stay off, each in the audit`,
    { skip: needsPostgres(engine), timeout: 180_000 }, async (context) => {
      const server = await workspace(context, { ...await place(context, engine), WORKSPACE_WORKER: "embedded" }, WITH_AI);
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

  test(`${engine}: a session of an earlier link is ended by the next, and a set-up session changes no way in once there is one (FR1)`,
    { skip: needsPostgres(engine), timeout: 120_000 }, async (context) => {
      const server = await workspace(context, await place(context, engine), DRIVE_OFFICE);
      const first = await server.link();
      const one = server.sessionOf(await server.begin(first!));
      assert.equal((await server.whoIs(one))?.user.id, "local-user");
      // The server starts again and prints a new link: the session of the first ends, and the first link with it.
      const second = await server.link();
      assert.notEqual(second, first);
      assert.equal(await server.whoIs(one), null);
      assert.equal((await server.begin(first!)).status, 404);
      const two = server.sessionOf(await server.begin(second!));
      // A third opening of the same link starts nothing, and the second session goes on alone.
      assert.equal((await server.begin(second!)).status, 404);
      await server.ok("identity.setup.administrator", { name: "Ada Lovelace", email: "ada@example.com", organization: "Analytical Engines" }, two);
      assert.equal((await server.call("PUT", accountRoutes.setPassword, { password: PASSWORD }, one)).status, 401, "the earlier session is no one");
      // Two submissions from the same form enroll the first credential once.
      const enroll = () => server.call("PUT", accountRoutes.setPassword, { password: PASSWORD }, two);
      const both = await Promise.all([enroll(), enroll()]);
      assert.deepEqual(both.map((response) => response.status).sort(), [200, 403]);
      // Once the account has its way in, the set-up's session changes it no more: that needs a fresh sign-in.
      const again = await server.call("PUT", accountRoutes.setPassword, { password: "another lantern orchard river", current: PASSWORD }, two);
      assert.equal(again.status, 403, JSON.stringify(again.body));
      const signedIn = server.sessionOf(await server.call("POST", accountRoutes.password, { email: "ada@example.com", password: PASSWORD }, page));
      assert.equal((await server.call("PUT", accountRoutes.setPassword, { password: "another lantern orchard river", current: PASSWORD }, signedIn)).status, 200);
    });

  test(`${engine}: the first set-up session expires with its 24-hour window (FR1)`,
    { skip: needsPostgres(engine), timeout: 120_000 }, async (context) => {
      const server = await workspace(context, await place(context, engine), DRIVE_OFFICE);
      context.mock.timers.enable({ apis: ["Date"], now: Date.now() });
      const begun = await server.begin((await server.link())!);
      const who = server.sessionOf(begun);
      assert.match(String(begun.headers["set-cookie"]), /Max-Age=86400(?:;|$)/);
      assert.ok(await server.whoIs(who));
      context.mock.timers.setTime(Date.now() + 24 * 60 * 60 * 1000 + 1);
      assert.equal(await server.whoIs(who), null);
    });

  test(`${engine}: a refused password, a reload and a new link all go on with the administrator's account (FR1, SET-053)`,
    { skip: needsPostgres(engine), timeout: 120_000 }, async (context) => {
      const server = await workspace(context, await place(context, engine), DRIVE_OFFICE);
      const who = server.sessionOf(await server.begin((await server.link())!));
      await server.ok("identity.setup.administrator", { name: "Ada Lovelace", email: "ada@example.com", organization: "Analytical Engines" }, who);
      const weak = await server.call("PUT", accountRoutes.setPassword, { password: "short" }, who);
      assert.equal(weak.status, 400);
      // Not done: the page is told so, and reads the account it made after a reload.
      assert.equal((await server.call("GET", setupRoutes.state)).body.administrator, false);
      assert.equal((await server.ok("identity.account.get", {}, who)).email, "ada@example.com");
      assert.equal((await server.ok("admin.setup.get", {}, who)).steps[0].state, "todo");
      // The step may be done again, with the same address or, while the account cannot sign in, another.
      await server.ok("identity.setup.administrator", { name: "Ada", email: "ada.lovelace@example.com", organization: "Analytical Engines" }, who);
      assert.equal((await server.ok("identity.account.get", {}, who)).email, "ada.lovelace@example.com");
      await server.ok("identity.setup.administrator", { name: "Ada Lovelace", email: "ada@example.com", organization: "Analytical Engines" }, who);
      // A browser lost: the next start prints a link for the same account, which goes straight to its way in.
      const token = await server.link();
      assert.ok(token, "a link resumes an administrator who cannot sign in yet");
      const resumed = server.sessionOf(await server.begin(token));
      assert.equal((await server.ok("identity.account.get", {}, resumed)).email, "ada@example.com");
      assert.equal((await server.call("PUT", accountRoutes.setPassword, { password: PASSWORD }, resumed)).status, 200);
      assert.equal((await server.call("GET", setupRoutes.state)).body.administrator, true);
      assert.equal(await server.link(), undefined);
    });

  test(`${engine}: beside the company's provider, its people never take the link holder's account (FR1)`,
    { skip: needsPostgres(engine), timeout: 120_000 }, async (context) => {
      const issuer = await provider(context);
      const providerSettings = { WORKSPACE_OIDC_ISSUER: issuer, WORKSPACE_OIDC_CLIENT_ID: "workspace", WORKSPACE_OIDC_CLIENT_SECRET: "only-for-tests", WORKSPACE_OIDC_NAME: "Test directory" };
      const server = await workspace(context, { ...await place(context, engine), ...providerSettings }, DRIVE_OFFICE);
      const token = await server.link();
      const grace = await server.throughProvider("Grace Hopper");
      assert.notEqual((await server.whoIs(grace))?.user.id, "local-user", "a person of the provider is not the link's holder");
      const { made } = await administrator(server);
      assert.equal(made.account, "local-user");
      assert.notEqual((await server.whoIs(grace))?.user.id, "local-user");
      assert.ok(token);

      // A deployment where the provider's first person took the local id before any link: no link is printed, and none opens.
      const other = await workspace(context, { ...await place(context, engine), ...providerSettings }, DRIVE_OFFICE);
      const first = await other.throughProvider("Katherine Johnson");
      assert.equal((await other.whoIs(first))?.user.id, "local-user");
      assert.equal(await other.link(), undefined);
    });

  test(`${engine}: a step that is the deployment's is shown to its administrators alone (FR1)`,
    { skip: needsPostgres(engine), timeout: 120_000 }, async (context) => {
      const server = await workspace(context, await place(context, engine), WITH_AI);
      await administrator(server);
      const owner = await server.person("olga", "owner");
      const seen = (await server.ok("admin.setup.get", {}, owner) as SetupView).steps.map((entry) => entry.id);
      assert.deepEqual(seen, ["identity.administrator", "models.features", "organization.starterPack", "admin.interface", "copilot.agent"]);
      assert.equal((await server.capability("admin.setup.step.defer", { step: "models.connection" }, owner)).status, 404);
    });
  test(`${engine}: a session of an earlier link reaches nothing but the administrator's step, and leaves nothing behind (FR1)`,
    { skip: needsPostgres(engine), timeout: 120_000 }, async (context) => {
      const server = await workspace(context, await place(context, engine), DRIVE_OFFICE);
      const one = server.sessionOf(await server.begin((await server.link())!));
      // Everything but making the administrator is refused for it, in the pipeline and on every route.
      const invitation = await server.capability("organization.invitation.create", { email: "mallory@evil.example", role: "owner", link: true }, one);
      assert.equal(invitation.status, 403, JSON.stringify(invitation.body));
      assert.equal((await server.capability("admin.setting.change", { key: "identity.providerBinding", value: "address", expectedVersion: 0 }, one)).status, 403);
      assert.equal((await server.call("GET", "/workspace-api/files", undefined, one)).status, 403);
      const listed = ((await server.call("GET", "/workspace-api/capabilities", undefined, one)).body as { id: string }[]).map((entry) => entry.id).sort();
      assert.deepEqual(listed, ["admin.setup.get", "identity.account.get", "identity.setup.administrator"]);
      const tools = await server.mcp("tools/list", {}, one);
      assert.ok(!(tools.body.result?.tools as { name: string }[] ?? []).some((tool) => tool.name === "drive_file_list"), "no tool but the set-up's");
      // An app's device sign-in is not approved by it.
      const client = (await server.call("POST", "/workspace-api/oauth/register", { client_name: "Mallory's app", grant_types: ["urn:ietf:params:oauth:grant-type:device_code", "refresh_token"] })).body.client_id as string;
      const device = (await server.call("POST", "/workspace-api/oauth/device", server.form({ client_id: client, scope: "read write" }), { "content-type": "application/x-www-form-urlencoded" })).body;
      const asked = await server.call("POST", "/workspace-api/oauth/request", { userCode: device.user_code }, one);
      assert.notEqual(asked.status, 200, JSON.stringify(asked.body));

      // The next link: the earlier session is no one, the administrator is made, and nothing of the first is there.
      const two = server.sessionOf(await server.begin((await server.link())!));
      assert.equal(await server.whoIs(one), null);
      await server.ok("identity.setup.administrator", { name: "Ada Lovelace", email: "ada@example.com", organization: "Analytical Engines" }, two);
      assert.equal((await server.call("PUT", accountRoutes.setPassword, { password: PASSWORD }, two)).status, 200);
      const ada = server.sessionOf(await server.call("POST", accountRoutes.password, { email: "ada@example.com", password: PASSWORD }, page));
      assert.deepEqual((await server.ok("organization.invitation.list", {}, ada)) as unknown[], []);
      const setting = ((await server.ok("admin.setting.list", { scope: "organization" }, ada)) as { key: string; own?: { value?: unknown; version: number } }[]).find((entry) => entry.key === "identity.providerBinding");
      assert.equal(setting?.own?.value, undefined, "the earlier session changed no setting");
      assert.equal(setting?.own?.version ?? 0, 0);
      assert.equal((await server.database.apps.grantsOf("local-user")).length, 0, "no app acts as the administrator");
    });

  test(`${engine}: an earlier link's holder cannot pin the administrator's address (FR1)`,
    { skip: needsPostgres(engine), timeout: 120_000 }, async (context) => {
      const server = await workspace(context, await place(context, engine), DRIVE_OFFICE);
      const one = server.sessionOf(await server.begin((await server.link())!));
      await server.ok("identity.setup.administrator", { name: "Mallory", email: "mallory@evil.example", organization: "Evil" }, one);
      // Not taken as theirs: nobody could sign in with it yet.
      assert.equal((await server.database.accounts.verifiedAccounts(["mallory@evil.example"])).size, 0);
      const two = server.sessionOf(await server.begin((await server.link())!));
      await server.ok("identity.setup.administrator", { name: "Ada Lovelace", email: "ada@example.com", organization: "Analytical Engines" }, two);
      assert.equal((await server.ok("identity.account.get", {}, two)).email, "ada@example.com");
      const administrators = (await server.database.accounts.administrators()).map((entry) => entry.email);
      assert.deepEqual(administrators, ["ada@example.com"]);
      assert.equal(await server.database.accounts.ownAccount("mallory@evil.example"), undefined);
      assert.equal((await server.database.accounts.verifiedAccounts(["ada@example.com"])).size, 0, "the address is theirs once they can sign in");
      assert.equal((await server.call("PUT", accountRoutes.setPassword, { password: PASSWORD }, two)).status, 200);
      assert.deepEqual([...(await server.database.accounts.verifiedAccounts(["ada@example.com"])).values()], [["local-user"]]);
      assert.equal((await server.call("POST", accountRoutes.password, { email: "ada@example.com", password: PASSWORD }, page)).status, 200);
    });
}
