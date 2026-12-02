import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { after, before, beforeEach, test } from "node:test";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * The models module's policies and budgets (A2) through HTTP and MCP against the composed server, on both databases:
 * data a policy keeps on the company's own servers never falls back outside (AI-04), the hard budget refuses batch
 * work and warns interactive work as configured (AI-05), and a person's own model falls back to the organization's,
 * saying so, once it is no longer allowed (AI-06). Where data may go by region is asked of the region module.
 * The stand-in provider of tests/support answers for every model; no real provider and no real key are used.
 */

const KEY = "stub-key-for-tests";
const MODULES = "organization,authorization,admin,localization,region,models,modelsfixture";
const stubPath = fileURLToPath(new URL("../../../tests/support/model-stub.mjs", import.meta.url));
let stub: { port: number; url: string; stop(): void };
before(async () => {
  const child = spawn(process.execPath, [stubPath], { stdio: ["ignore", "pipe", "inherit"] });
  const [line] = await new Promise<string[]>((resolve) => createInterface({ input: child.stdout! }).once("line", (text) => resolve([text])));
  const { port } = JSON.parse(line) as { port: number };
  stub = { port, url: `http://127.0.0.1:${port}/v1`, stop: () => child.kill() };
});
after(() => stub.stop());
beforeEach(() => fetch(`http://127.0.0.1:${stub.port}/stub/reset`, { method: "POST" }));
const script = (model: string, responses: object[]) =>
  fetch(`http://127.0.0.1:${stub.port}/stub/script`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ model, responses }) });
const asked = async () => (await (await fetch(`http://127.0.0.1:${stub.port}/stub/requests`)).json() as { model?: string }[]).map((entry) => entry.model).filter(Boolean);

interface Personal { allowed: boolean; model?: { connection: string; model: string }; version: number; choices: { connection: string; model: string }[]; uses: { id: string; serving?: { model: string }; own: boolean; notice?: string }[] }

for (const engine of ["sqlite", "postgres"] as const) {
  const start = async (t: Parameters<typeof accountsServer>[0]) => {
    const pg = engine === "postgres" ? await startTestPostgres() : undefined;
    const app = await accountsServer(t, {
      WORKSPACE_MODULES: MODULES, WORKSPACE_TESTING: "1", WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50", WORKSPACE_REGION_ID: "eu-central",
      ...(pg && { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() }),
    });
    if (pg) t.after(() => pg.stop());
    // Hedy administers the organization, Olga the deployment, Grace is a member.
    const hedy = await app.person("hedy", "owner");
    await app.database.accounts.addAdministrator("olga@example.com", Date.now());
    const olga = await app.person("olga", "admin");
    await app.database.accounts.claimAdministrator("olga@example.com", "olga");
    const grace = await app.person("grace", "member");
    const http = async <T = Record<string, unknown>>(id: string, input: object, who: Headers): Promise<T> => {
      const answer = await app.capability(id, input, who);
      assert.equal(answer.status, 200, `${id}: ${JSON.stringify(answer.body)}`);
      return answer.body as T;
    };
    const setting = async (key: string, value: unknown, who: Headers = hedy) => {
      const own = ((await http<{ key: string; own?: { version: number } }[]>("admin.setting.list", { scope: "organization" }, who)).find((entry) => entry.key === key))?.own;
      const changed = await app.capability("admin.setting.change", { key, ...(value === undefined ? {} : { value }), expectedVersion: own?.version ?? 0 }, who);
      assert.equal(changed.status, 200, `${key}: ${JSON.stringify(changed.body)}`);
    };
    // Two connections to the stand-in: one outside the company, one of its own; each fetches the five models.
    const connect = async (name: string, more: object) => {
      const { id } = await http<{ id: string }>("models.connection.create", { preset: "openai-compatible", name, address: stub.url, key: KEY, ...more }, olga);
      await http("models.connection.test", { id }, olga);
      return id;
    };
    const outside = await connect("Cloud", { region: "us-east" });
    const own = await connect("Own servers", { private: true });
    const use = async (id: string, model: object, fallbacks: object[] = []) => {
      const current = (await http<{ uses: { id: string; version: number }[] }>("models.use.list", {}, hedy)).uses.find((entry) => entry.id === id)!;
      await http("models.use.update", { use: id, expectedVersion: current.version, model, fallbacks }, hedy);
      // Its feature is turned on with the model it now holds (A6, decision 0054): a model chosen turns nothing on.
      const { features } = await http<{ features: { id: string; version: number; uses: { id: string }[] }[] }>("models.feature.list", {}, hedy);
      const feature = features.find((entry) => entry.uses.some((each) => each.id === id))!;
      await http("models.feature.enable", { feature: feature.id, expectedVersion: feature.version }, hedy);
    };
    const audit = (capability: string) => http<{ capability: string; outcome: string; actor: { id: string }; operation?: { service?: string; use?: string; ending?: string; residency?: { action: string; region?: string } } }[]>("admin.audit.list", { capability }, hedy);
    /** A capability as an MCP tool of an app the person signed in: its answer, or its refusal. */
    const tool = async (who: { headers: Headers }, id: string, input: object, person?: Headers): Promise<{ refused: boolean; text: string; body: any }> => {
      const { body } = await app.mcp("tools/call", { name: id.replaceAll(".", "_"), arguments: input }, who.headers);
      assert.ok(body.result, JSON.stringify(body));
      // What leaves the workspace asks the app's person first (AGP-031): given, the person approves and the call is made again.
      if (person && body.result.isError && await app.confirm(body.result.structuredContent, person)) return tool(who, id, input);
      return { refused: Boolean(body.result.isError), text: body.result.content[0].text as string, body: body.result.isError ? body.result.structuredContent : JSON.parse(body.result.content[0].text) };
    };
    return { app, hedy, olga, grace, http, setting, outside, own, use, audit, tool };
  };

  test(`${engine}: AI-04: documents kept on the company's own servers wait or fail with the reason and never fall back outside; regions are asked of the region module`, async (t) => {
    const { app, hedy, grace, http, setting, outside, own, use, audit, tool } = await start(t);
    await use("modelsfixture.document", { connection: own, model: "gpt-4.1" }, [{ connection: outside, model: "gpt-4.1-mini" }]);
    const summarize = (who: Headers = grace) => app.capability("modelsfixture.document.summarize", { text: "The quarterly report." }, who);

    // Without a policy, the outside fallback answers when the private server fails.
    await script("gpt-4.1", [{ status: 503 }]);
    assert.equal((await summarize()).body.summary, "Answer from gpt-4.1-mini: The quarterly report.");

    // The organization keeps documents on its own servers; the private server is down.
    await setting("models.policy.privateData", ["documents"]);
    await fetch(`http://127.0.0.1:${stub.port}/stub/reset`, { method: "POST" });
    await script("gpt-4.1", [{ status: 503 }, { status: 503 }]);
    const failed = await summarize();
    assert.deepEqual([failed.status, failed.body.code], [503, "unavailable"]);
    assert.match(failed.body.message, /gpt-4\.1-mini was not asked: your organization keeps documents on its own servers, and Cloud is not one of them\./);
    const app2 = await app.app("Grace's assistant", grace);
    const viaMcp = await tool(app2, "modelsfixture.document.summarize", { text: "The quarterly report." }, grace);
    assert.equal(viaMcp.refused, true);
    assert.match(viaMcp.text, /keeps documents on its own servers/);
    // Nothing went outside: the stand-in was asked for the private model only.
    assert.deepEqual(await asked(), ["gpt-4.1", "gpt-4.1"]);
    // Once the private server answers again, it answers.
    assert.equal((await summarize()).body.summary, "Answer from gpt-4.1: The quarterly report.");
    // What sends no documents still goes outside.
    await use("modelsfixture.summary", { connection: outside, model: "gpt-4.1-mini" });
    assert.equal((await app.capability("modelsfixture.text.summarize", { text: "Lunch at noon." }, grace)).status, 200);

    // A use whose every model is outside is not offered, says why, and its refusal is audited.
    await use("modelsfixture.document", { connection: outside, model: "gpt-4.1" });
    const listed = (await http<{ uses: { id: string; availability: { state: string; reason?: string } }[] }>("models.use.list", {}, hedy)).uses.find((entry) => entry.id === "modelsfixture.document")!;
    assert.equal(listed.availability.state, "unavailable");
    assert.match(listed.availability.reason ?? "", /keeps documents on its own servers/);
    const refused = await summarize();
    assert.deepEqual([refused.status, refused.body.code, refused.body.detail?.state], [403, "forbidden", "policy"]);
    assert.match(refused.body.message, /keeps documents on its own servers/);
    const calls = await audit("models.call");
    assert.deepEqual(calls.map((record) => [record.outcome, record.actor.id, record.operation?.use, record.operation?.ending]), [["forbidden", "grace", "modelsfixture.document", "policy"]]);

    // Where data may go by region: the organization processes only in its own region and eu-west; the outside
    // connection computes in us-east, the private one here. The refusal is the region module's, recorded as it expects.
    await setting("models.policy.privateData", undefined);
    await setting("region.processRegions", ["eu-west"]);
    const far = await summarize();
    assert.deepEqual([far.status, far.body.code], [403, "forbidden"]);
    assert.match(far.body.message, /may not be processed in region us-east/);
    const checks = await audit("region.residency.check");
    assert.ok(checks.some((record) => record.operation?.service === "models" && record.operation.residency?.action === "process" && record.operation.residency.region === "us-east"));
    // A capability built on a use says so before it is called, and is not offered (AI-03).
    const offered = await app.capability("modelsfixture.text.summarize", { text: "Lunch at noon." }, grace);
    assert.deepEqual([offered.status, offered.body.code], [503, "unavailable"]);
    assert.match(offered.body.message, /may not be processed in region us-east/);
    await use("modelsfixture.document", { connection: own, model: "gpt-4.1-mini" });
    assert.equal((await summarize()).body.summary, "Answer from gpt-4.1-mini: The quarterly report.");
  });

  test(`${engine}: AI-05: at the hard budget batch work is refused with the reason, interactive work warns, both as configured, and refusals are audited`, async (t) => {
    const { app, olga, grace, http, setting, outside, use, audit, tool } = await start(t);
    // A price high enough that one call passes a budget of a cent.
    await http("models.model.update", { connection: outside, model: "gpt-4.1-mini", price: { input: 1000, output: 1000 } }, olga);
    await use("modelsfixture.summary", { connection: outside, model: "gpt-4.1-mini" });
    const summarize = (priority: "interactive" | "batch", who: Headers = grace) => app.capability("modelsfixture.text.summarize", { text: "Ship on Friday.", priority }, who);

    await setting("models.budget.monthlyLimit", 0.01);
    const first = await summarize("interactive");
    assert.equal(first.status, 200);
    assert.equal(first.body.notices, undefined);
    const policy = await http<{ budget: { spentMicros: number; limitMicros: number; state: string; interactive: string }; settings: { key: string; value?: unknown; version: number }[] }>("models.policy.get", {}, olga);
    assert.ok(policy.budget.spentMicros >= 10_000, JSON.stringify(policy.budget));
    assert.deepEqual([policy.budget.limitMicros, policy.budget.state, policy.budget.interactive], [10_000, "reached", "warn"]);

    // Batch work is refused before it is queued, with the reason; nothing reached the provider.
    const before = (await asked()).length;
    const batch = await summarize("batch");
    assert.deepEqual([batch.status, batch.body.code, batch.body.detail.state], [429, "rate_limited", "budget"]);
    assert.match(batch.body.message, /your organization's AI budget for this month is used up \(\$0\.\d\d of \$0\.01\)/);
    assert.equal((await asked()).length, before);
    const viaMcp = await tool(await app.app("Grace's assistant", grace), "modelsfixture.text.summarize", { text: "Ship on Friday.", priority: "batch" }, grace);
    assert.deepEqual([viaMcp.refused, viaMcp.body.code], [true, "rate_limited"]);
    // Interactive work warns and goes on.
    const interactive = await summarize("interactive");
    assert.equal(interactive.status, 200);
    assert.match(interactive.body.notices[0], /used up .* Work you wait for goes on for now/);
    // As configured: refused too.
    await setting("models.budget.interactive", "refuse");
    const stopped = await summarize("interactive");
    assert.deepEqual([stopped.status, stopped.body.code], [429, "rate_limited"]);
    // Each refusal is recorded with which use and why, beside the capability that asked.
    const refusals = await audit("models.call");
    assert.deepEqual(refusals.map((record) => [record.outcome, record.actor.id, record.operation?.use, record.operation?.ending]),
      Array(3).fill(["rate_limited", "grace", "modelsfixture.summary", "budget"]));

    // Past the warning share, an expensive request must still fit in the remaining allowance.
    const spent = (await http<{ budget: { spentMicros: number } }>("models.policy.get", {}, olga)).budget.spentMicros;
    await setting("models.budget.monthlyLimit", (spent / 1e6) * 1.05);
    const beforeReservation = (await asked()).length;
    const tooLarge = await summarize("batch");
    assert.deepEqual([tooLarge.status, tooLarge.body.detail?.providerContacted, (await asked()).length], [429, false, beforeReservation]);
    // A cheaper call fits in the same remaining amount and retains the warning.
    await http("models.model.update", { connection: outside, model: "gpt-4.1-mini", price: { input: 0.1, output: 0.1 } }, olga);
    const warned = await summarize("batch");
    assert.equal(warned.status, 200, JSON.stringify(warned.body));
    assert.match(warned.body.notices[0], /is 90% used or more/);

    // A person's quota stops that person and nobody else.
    await setting("models.budget.monthlyLimit", undefined);
    await setting("models.budget.personMonthlyLimit", 0);
    const quota = await summarize("batch");
    assert.deepEqual([quota.status, quota.body.code], [429, "rate_limited"]);
    assert.match(quota.body.message, /your own AI quota for this month is used up/);
    // The changes were announced.
    const events = (await http<{ type: string; data: { scope: string; settings: string[] } }[]>("admin.event.list", { limit: 100 }, olga)).filter((event) => event.type === "models.policy.changed");
    assert.ok(events.some((event) => event.data.settings.includes("models.budget.monthlyLimit")));
  });

  test(`${engine}: AI-06: a person's own model falls back to the organization's, and says so, once the organization no longer allows it`, async (t) => {
    const { app, hedy, grace, http, setting, outside, own, use, tool } = await start(t);
    await use("modelsfixture.summary", { connection: outside, model: "gpt-4.1-mini" });
    const summarize = () => app.capability("modelsfixture.text.summarize", { text: "Ship on Friday." }, grace);
    const assistant = await app.app("Grace's assistant", grace);

    // Grace reads what she may choose and picks gpt-4.1 over MCP; an embedding model is not offered.
    const offered = (await tool(assistant, "models.personal.get", {})).body as Personal;
    assert.deepEqual([offered.allowed, offered.model, offered.uses.map((entry) => [entry.id, entry.serving?.model, entry.own])], [true, undefined, [["modelsfixture.summary", "gpt-4.1-mini", false]]]);
    assert.ok(offered.choices.some((choice) => choice.connection === outside && choice.model === "gpt-4.1"));
    assert.ok(!offered.choices.some((choice) => choice.model === "text-embedding-3-small"));
    const picked = (await tool(assistant, "models.personal.set", { model: { connection: outside, model: "gpt-4.1" } })).body as Personal;
    assert.deepEqual([picked.model, picked.uses[0].own, picked.uses[0].notice], [{ connection: outside, model: "gpt-4.1" }, true, undefined]);
    const mine = await summarize();
    assert.deepEqual([mine.body.summary, mine.body.notices], ["Answer from gpt-4.1: Ship on Friday.", undefined]);
    // Only for her: Hedy still gets the organization's model.
    assert.equal((await app.capability("modelsfixture.text.summarize", { text: "Ship on Friday." }, hedy)).body.summary, "Answer from gpt-4.1-mini: Ship on Friday.");

    // The organization removes gpt-4.1 from the models it allows.
    await setting("models.policy.allowedModels", [`${outside}/gpt-4.1-mini`, `${own}/gpt-4.1`]);
    const fallen = await summarize();
    assert.equal(fallen.body.summary, "Answer from gpt-4.1-mini: Ship on Friday.");
    assert.deepEqual(fallen.body.notices, ["Your own model, gpt-4.1, cannot be used: gpt-4.1 is not among the models your organization allows. An administrator allows it in Admin › Apps › AI models › Policies. Your organization's model answers instead."]);
    const state = await http<Personal>("models.personal.get", {}, grace);
    assert.deepEqual([state.model, state.uses[0].own, state.uses[0].serving?.model], [{ connection: outside, model: "gpt-4.1" }, false, "gpt-4.1-mini"]);
    assert.match(state.uses[0].notice ?? "", /not among the models your organization allows/);
    assert.ok(!state.choices.some((choice) => choice.connection === outside && choice.model === "gpt-4.1"));
    const notAllowed = await tool(assistant, "models.personal.set", { model: { connection: outside, model: "gpt-4.1" } });
    assert.deepEqual([notAllowed.refused, notAllowed.body.code], [true, "invalid_input"]);
    // Choosing among the allowed works again; the organization turning choice off sets it aside, and says so.
    await http("models.personal.set", { model: { connection: own, model: "gpt-4.1" } }, grace);
    assert.equal((await summarize()).body.summary, "Answer from gpt-4.1: Ship on Friday.");
    await setting("models.policy.personalChoice", false);
    const aside = await summarize();
    assert.equal(aside.body.summary, "Answer from gpt-4.1-mini: Ship on Friday.");
    assert.match(aside.body.notices[0], /your organization no longer lets people choose their own model/);
    assert.equal((await app.capability("models.personal.set", { model: { connection: own, model: "gpt-4.1" } }, grace)).status, 403);
    // A member reads no policy; the organization's administrators do.
    assert.equal((await app.capability("models.policy.get", {}, grace)).status, 403);
    const policy = await http<{ models: { connection: string; model: string; allowed: boolean }[] }>("models.policy.get", {}, hedy);
    assert.deepEqual(policy.models.filter((entry) => entry.allowed).map((entry) => `${entry.connection === own ? "own" : "outside"}/${entry.model}`).sort(), ["outside/gpt-4.1-mini", "own/gpt-4.1"]);
    const events = (await http<{ type: string; data: { scope: string; settings: string[] } }[]>("admin.event.list", { limit: 100 }, hedy)).filter((event) => event.type === "models.policy.changed");
    assert.ok(events.some((event) => event.data.scope === "person" && event.data.settings.includes("models.personal.model")));
    assert.ok(events.some((event) => event.data.scope === "organization" && event.data.settings.includes("models.policy.allowedModels")));
  });
}
