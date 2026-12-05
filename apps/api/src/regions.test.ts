import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * Regions, residency and moves through HTTP and MCP against the composed server on both databases (G9; GLB-054 to
 * GLB-060; GAT-30 to GAT-32, and GAT-01 for the region). Two fixtures of the region module are loaded because the
 * server runs for the tests (modules/region/server/fixture.ts): `regionfixture` stands for the services that handle
 * protected data and asks the residency check as each of them will, and `regiontarget` stands for a second region,
 * since a deployment under test runs one. The module's own rules, with stores in memory, are in
 * modules/region/server/index.test.ts.
 */

const MODULES = "organization,authorization,admin,localization,region,regionfixture,regiontarget";
interface Decision { allowed: boolean; code?: string; reason?: string; permitted?: string[] }
interface Move {
  id: string; state: string; version: number; ready: boolean; source: string; target: string; task?: string; error?: { code: string; message: string };
  findings: { check: string; state: string; message: string }[]; history: { state: string; note?: string }[]; oldCopies?: { state: string }; recoveryPoint?: { id: string }; copied?: Record<string, number>;
}
interface Assignment { region: { id: string; registered: boolean }; version: number; since?: string; migration?: { id: string; state: string; target: string }; policy: Record<string, { limited: boolean; permitted: string[]; source: string }> }

for (const engine of ["sqlite", "postgres"] as const) {
  const start = async (t: Parameters<typeof accountsServer>[0], variables: Record<string, string> = {}) => {
    const pg = engine === "postgres" ? await startTestPostgres() : undefined;
    const app = await accountsServer(t, {
      WORKSPACE_MODULES: MODULES, WORKSPACE_TESTING: "1", WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50", ...variables,
      ...(pg && { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() }),
    });
    if (pg) t.after(() => pg.stop());
    // Hedy owns the organization, Olga administers the deployment and belongs to the organization, Grace is a member.
    const hedy = await app.person("hedy", "owner");
    await app.database.accounts.addAdministrator("olga@example.com", Date.now());
    const olga = await app.person("olga", "admin");
    await app.database.accounts.claimAdministrator("olga@example.com", "olga");
    const grace = await app.person("grace", "member");
    const program = await app.app("Grace's assistant", grace);
    const http = async <T = Record<string, unknown>>(id: string, input: object, who: Headers): Promise<T> => {
      const answer = await app.capability(id, input, who);
      assert.equal(answer.status, 200, `${id}: ${JSON.stringify(answer.body)}`);
      return answer.body as T;
    };
    /** A capability as an MCP tool: its answer, or its refusal. */
    const tool = async (id: string, input: object, who: { headers: Headers } = program) => {
      const { body } = await app.mcp("tools/call", { name: id.replaceAll(".", "_"), arguments: input }, who.headers);
      assert.ok(body.result, JSON.stringify(body));
      return { refused: Boolean(body.result.isError), text: body.result.content[0].text as string, body: body.result.isError ? body.result.structuredContent : JSON.parse(body.result.content[0].text) };
    };
    const tools = async (who: { headers: Headers }) => {
      const found: string[] = [];
      let cursor: string | undefined;
      do {
        const { result } = (await app.mcp("tools/list", cursor ? { cursor } : {}, who.headers)).body;
        found.push(...(result.tools as { name: string }[]).map((entry) => entry.name));
        cursor = result.nextCursor;
      } while (cursor);
      return found;
    };
    const setting = async (key: string, value: unknown, who: Headers = hedy) => {
      const own = ((await http<{ key: string; own?: { version: number } }[]>("admin.setting.list", { scope: "organization" }, who)).find((entry) => entry.key === key))?.own;
      return app.capability("admin.setting.change", { key, value, expectedVersion: own?.version ?? 0 }, who);
    };
    const register = (id: string, more: object = {}) => http("region.region.register", { id, name: `Region ${id}`, expectedVersion: 0, ...more }, olga);
    /** Waits for a move to reach a state, as a person watching the page would. */
    const reached = async (id: string, done: (move: Move) => boolean, who: Headers = hedy) => {
      for (let attempt = 0; attempt < 400; attempt += 1) {
        const move = await http<Move>("region.migration.get", { id }, who);
        if (done(move)) return move;
        await wait(50);
      }
      throw new Error(`The move did not get there: ${JSON.stringify(await http("region.migration.get", { id }, who))}`);
    };
    const audit = (capability: string, who: Headers = hedy) => http<{ capability: string; outcome: string; actor: { id: string }; channel: string; taskId?: string;
      operation?: { service?: string; ending?: string; residency?: { action: string; region?: string; destination?: string; organizationRegion: string } } }[]>("admin.audit.list", { capability }, who);
    const eventTypes = async (who: Headers = hedy) => (await http<{ type: string }[]>("admin.event.list", { limit: 200 }, who)).map((event) => event.type).filter((type) => type.startsWith("region.")).reverse();
    return { app, hedy, olga, grace, program, http, tool, tools, setting, register, reached, audit, eventTypes };
  };

  test(`${engine}: GAT-30: models, search, recording, backup and outside connections in forbidden regions are blocked before they run, separately for storing, processing and sending, and recorded`, async (t) => {
    const { app, hedy, grace, http, tool, setting, register, audit, eventTypes } = await start(t, { WORKSPACE_REGION_ID: "eu-central", WORKSPACE_REGION_SEND_DESTINATIONS: "eu-west,api.example.com,*.partner.example" });
    await register("eu-west", { place: "Dublin, Ireland" });
    await register("us-east");
    const handle = (input: object, who: Headers = grace) => app.capability("regionfixture.data.handle", input, who);
    const count = async () => (await http<{ handled: number }>("regionfixture.data.count", {}, grace)).handled;

    // With no policy of its own, the organization is limited only where the deployment limits: sending.
    assert.equal((await handle({ service: "models", action: "process", region: "us-east" })).status, 200);
    assert.equal((await handle({ service: "backup", action: "store", region: "us-east" })).status, 200);
    assert.equal((await handle({ service: "connection", action: "send", destination: "files.elsewhere.example" })).status, 403);
    assert.equal(await count(), 2);

    // The organization's administrators shorten each line by itself; a member does not.
    assert.equal((await app.capability("admin.setting.change", { key: "region.storeRegions", value: ["eu-west"], expectedVersion: 0 }, grace)).status, 403);
    assert.equal((await setting("region.storeRegions", ["eu-west"])).status, 200);
    assert.equal((await setting("region.processRegions", ["eu-west", "us-east"])).status, 200);
    assert.equal((await setting("region.sendDestinations", ["api.example.com"])).status, 200);
    // Past what the deployment allows, nobody goes.
    const wider = await setting("region.sendDestinations", ["api.example.com", "files.elsewhere.example"]);
    assert.deepEqual([wider.status, wider.body.code], [403, "forbidden"]);

    // Storing: search in the organization's own region and a backup in an allowed one pass; recording and backup elsewhere do not.
    assert.equal((await handle({ service: "search", action: "store" })).status, 200);
    assert.equal((await handle({ service: "backup", action: "store", region: "eu-west" })).status, 200);
    const recording = await handle({ service: "recording", action: "store", region: "us-east" });
    assert.deepEqual([recording.status, recording.body.code, recording.body.retryable], [403, "forbidden", false]);
    assert.equal(recording.body.message, "This organization's data may not be stored in region us-east. Its residency policy allows its own region, eu-central, and eu-west.");
    assert.deepEqual(recording.body.detail, { allowed: false, limited: true, action: "store", organizationRegion: "eu-central", region: "us-east", permitted: ["eu-west"] });
    const backup = await tool("regionfixture.data.handle", { service: "backup", action: "store", region: "us-east" });
    assert.deepEqual([backup.refused, backup.body.code, backup.body.message], [true, "forbidden", recording.body.message]);
    // Processing is another line: the model in us-east that may not keep the data may compute on it, and one in ap-south may not.
    assert.equal((await handle({ service: "models", action: "process", region: "us-east" })).status, 200);
    assert.equal((await tool("regionfixture.data.handle", { service: "models", action: "process", region: "us-east" })).refused, false);
    const model = await handle({ service: "models", action: "process", region: "ap-south" });
    assert.deepEqual([model.status, model.body.code, model.body.detail.permitted], [403, "forbidden", ["eu-west", "us-east"]]);
    // Sending is a third: only the host the organization kept.
    assert.equal((await handle({ service: "connection", action: "send", destination: "https://api.example.com/v1/orders" })).status, 200);
    const partner = await handle({ service: "connection", action: "send", destination: "hooks.partner.example" });
    assert.deepEqual([partner.status, partner.body.message], [403, "This organization's data may not be sent to hooks.partner.example. Its residency policy allows api.example.com."]);
    const nowhere = await tool("regionfixture.data.handle", { service: "connection", action: "send" });
    assert.deepEqual([nowhere.refused, nowhere.body.code], [true, "forbidden"]);
    // Refused before running: the work was done for what passed, and for nothing else.
    assert.equal(await count(), 7);
    // A module may ask while it changes something of its own. The check answers inside that transaction, and its
    // record of a refusal is kept though the transaction that asked is undone.
    assert.equal((await handle({ service: "search", action: "store", transaction: true })).status, 200);
    const inside = await handle({ service: "search", action: "store", region: "ap-south", transaction: true });
    assert.deepEqual([inside.status, inside.body.code, inside.body.detail.region], [403, "forbidden", "ap-south"]);
    assert.equal(await count(), 8);

    // Asking without doing answers the same over HTTP and MCP, and changes nothing.
    for (const question of [{ action: "store", region: "us-east" }, { action: "process", region: "us-east" }, { action: "send", destination: "api.example.com" }, { action: "send", region: "eu-west" }, { action: "store" }]) {
      const viaHttp = await http<Decision>("region.residency.check", question, grace);
      assert.deepEqual((await tool("region.residency.check", question)).body, viaHttp, JSON.stringify(question));
    }
    assert.deepEqual((await http<Decision>("region.residency.check", { action: "send", region: "eu-west" }, grace)).allowed, false, "the organization kept one host, and no region");
    assert.deepEqual((await http<Decision>("region.residency.check", { action: "store", region: "us-east" }, grace)).code, "forbidden");
    assert.equal(await count(), 8);

    // Each refusal is in the audit log twice: the check's own record, with what and where, and the call that was refused.
    const checks = (await audit("region.residency.check")).reverse();
    assert.deepEqual(checks.map((record) => [record.outcome, record.actor.id, record.channel, record.operation?.service, record.operation?.residency?.action, record.operation?.residency?.region ?? record.operation?.residency?.destination]), [
      ["forbidden", "grace", "http", "connection", "send", "files.elsewhere.example"], ["forbidden", "grace", "http", "recording", "store", "us-east"], ["forbidden", "grace", "mcp", "backup", "store", "us-east"],
      ["forbidden", "grace", "http", "models", "process", "ap-south"], ["forbidden", "grace", "http", "connection", "send", "hooks.partner.example"], ["forbidden", "grace", "mcp", "connection", "send", undefined],
      ["forbidden", "grace", "http", "search", "store", "ap-south"],
    ]);
    assert.ok(checks.every((record) => record.operation?.residency?.organizationRegion === "eu-central"));
    const calls = await audit("regionfixture.data.handle");
    assert.deepEqual([calls.filter((record) => record.outcome === "forbidden").length, calls.filter((record) => record.outcome === "done").length], [7, 8]);

    // What the policy is, for anyone in the organization and for a program; what changed it, as events.
    const assignment = await http<Assignment>("region.assignment.get", {}, grace);
    assert.deepEqual([assignment.region.id, assignment.version, assignment.policy], ["eu-central", 0, {
      store: { limited: true, permitted: ["eu-west"], source: "organization" }, process: { limited: true, permitted: ["eu-west", "us-east"], source: "organization" },
      send: { limited: true, permitted: ["api.example.com"], source: "organization" },
    }]);
    assert.deepEqual((await tool("region.assignment.get", {})).body, assignment);
    assert.deepEqual(await eventTypes(), ["region.region.registered", "region.region.registered", "region.policy.changed", "region.policy.changed", "region.policy.changed"]);
    assert.equal((await app.capability("region.region.register", { id: "ap-south", name: "Mumbai", expectedVersion: 0 }, hedy)).status, 403);
  });

  test(`${engine}: GAT-31: changing the locale moves nothing; a move is planned, authorized, switched consistently and its old copies handled`, async (t) => {
    const { app, hedy, olga, grace, http, tool, tools, setting, register, reached, audit, eventTypes } = await start(t, { WORKSPACE_REGION_ID: "eu-central" });
    await register("ap-northeast", { place: "Tokyo, Japan", storage: ["database", "objects", "search", "backups"] });
    const assignment = (who: Headers = grace) => http<Assignment>("region.assignment.get", {}, who);
    const before = await assignment();
    assert.deepEqual([before.region.id, before.version, before.since, before.migration], ["eu-central", 0, undefined, undefined]);

    // GAT-01: a Chinese interface, German formats and the Tokyo time zone in a deployment of another region; each is its own.
    const preferences = await app.capability("localization.preferences.update", { changes: { uiLocale: { value: "zh-CN", expectedVersion: 0 }, formatLocale: { value: "de-DE", expectedVersion: 0 }, timeZone: { value: "Asia/Tokyo", expectedVersion: 0 } } }, grace);
    assert.equal(preferences.status, 200, JSON.stringify(preferences.body));
    assert.deepEqual([preferences.body.context.uiLocale, preferences.body.context.formatLocale, preferences.body.context.timeZone], ["zh-CN", "de-DE", "Asia/Tokyo"]);
    assert.equal((await setting("localization.timeZone", "Asia/Tokyo")).status, 200);
    assert.equal((await setting("localization.formatLocale", "ja-JP")).status, 200);
    // Nothing moved, nothing was planned, no task was made, and no event of the region says otherwise.
    assert.deepEqual(await assignment(), before);
    assert.deepEqual(await http("region.migration.list", {}, hedy), []);
    assert.deepEqual((await http<{ kind: string }[]>("admin.task.list", {}, hedy)).filter((task) => task.kind.startsWith("region.")), []);
    assert.deepEqual(await eventTypes(), ["region.region.registered"]);

    // The old copies are removed at once here, so that the test sees them go.
    assert.equal((await setting("region.oldCopiesDays", 0)).status, 200);
    // Planning is administration: a member does not, and an app does only where the organization opened it.
    assert.equal((await app.capability("region.migration.plan", { target: "ap-northeast" }, grace)).status, 403);
    const hedys = await app.app("Hedy's console", hedy, "read write administer");
    const offered = await tools(hedys);
    assert.ok(offered.includes("region_assignment_get") && offered.includes("region_region_list") && offered.includes("region_residency_check"));
    assert.ok(!offered.includes("region_migration_plan"));
    assert.equal((await setting("workspace.mcpAdministration", true)).status, 200);
    assert.ok((await tools(hedys)).includes("region_migration_plan"));
    const planned = await tool("region.migration.plan", { target: "ap-northeast", note: "The team moved to Tokyo" }, hedys);
    assert.ok(!planned.refused, planned.text);
    const plan = planned.body as Move;
    assert.deepEqual([plan.state, plan.source, plan.target, plan.ready, plan.version], ["planned", "eu-central", "ap-northeast", true, 1]);
    assert.deepEqual(plan.findings.map((finding) => [finding.check, finding.state]),
      [["source", "passed"], ["target", "passed"], ["policy", "passed"], ["tasks", "passed"], ["providers", "passed"], ["storage", "passed"], ["indexes", "passed"], ["backups", "passed"]]);
    assert.deepEqual(await http("region.migration.get", { id: plan.id }, hedy), plan);
    assert.deepEqual((await assignment()).migration, { id: plan.id, state: "planned", target: "ap-northeast" });
    assert.equal((await assignment()).region.id, "eu-central", "a plan moves nothing");

    // Authorizing is the deployment's: not the owner's, and never an app's.
    const byOwner = await app.capability("region.migration.execute", { id: plan.id, expectedVersion: 1 }, hedy);
    assert.deepEqual([byOwner.status, byOwner.body.message], [403, "Only the deployment's administrators start a move between regions."]);
    assert.equal((await tool("region.migration.execute", { id: plan.id, expectedVersion: 1 }, hedys)).refused, true);
    assert.equal((await app.capability("region.migration.execute", { id: plan.id, expectedVersion: 7 }, olga)).status, 409);
    const queued = await http<Move>("region.migration.execute", { id: plan.id, expectedVersion: 1 }, olga);
    assert.deepEqual([queued.state, typeof queued.task], ["queued", "string"]);

    // The worker carries it out, apart from any request, and the switch is one step.
    const done = await reached(plan.id, (move) => move.state === "completed" && move.oldCopies?.state === "removed");
    assert.deepEqual(done.history.map((entry) => entry.state), ["planned", "queued", "checking", "copying", "cutover", "verifying", "completed", "completed"]);
    assert.deepEqual([done.copied, done.recoveryPoint?.id, done.history.at(-1)?.note], [{ database: 31, objects: 12 }, `mark-${plan.id.slice(0, 8)}`, "The old copies in region eu-central were removed."]);
    const after = await assignment();
    assert.deepEqual([after.region.id, after.version, typeof after.since, after.migration], ["ap-northeast", 1, "string", undefined]);
    const target = await http<{ moves: { target: string; copied: Record<string, number>; discarded: boolean; oldCopies: string }[]; calls: string[] }>("regiontarget.transport.get", {}, hedy);
    assert.deepEqual(target.moves, [{ workspace: "default", target: "ap-northeast", copied: { database: 31, objects: 12 }, mark: `mark-${plan.id.slice(0, 8)}`, discarded: false, oldCopies: "removed" }]);
    assert.deepEqual(target.calls, ["inspect", "inspect", "copy:1", "copy:2", "copy:3", "freeze", "copy:final", "verify", "removeOldCopies"]);

    // The new routes: this deployment no longer keeps the organization's data, and what asks is told where it lives.
    const here = await app.capability("regionfixture.data.handle", { service: "search", action: "store" }, grace);
    assert.deepEqual([here.status, here.body.message], [403, "This organization's data lives in region ap-northeast, and this deployment is region eu-central. Nothing of it is stored here."]);
    assert.equal((await tool("regionfixture.data.handle", { service: "search", action: "store", region: "ap-northeast" })).refused, false);
    const again = await app.capability("region.migration.plan", { target: "eu-central" }, hedy);
    assert.deepEqual([again.status, again.body.code], [403, "forbidden"]);

    // Every step is told and recorded: the events, the commands, and the task's own trail.
    assert.deepEqual(await eventTypes(), ["region.region.registered", "region.migration.changed", "region.migration.changed", "region.migration.changed", "region.assignment.changed", "region.migration.changed"]);
    const trail = (await audit("region.migration.run")).reverse();
    assert.deepEqual(trail.map((record) => [record.outcome, record.operation?.ending, record.taskId, record.actor.id]),
      [["done", "cutover", queued.task, "olga"], ["done", "completed", queued.task, "olga"], ["done", "completed", queued.task, "system"]]);
    assert.deepEqual((await audit("region.migration.execute")).map((record) => [record.outcome, record.actor.id]).reverse(), [["forbidden", "hedy"], ["forbidden", "hedy"], ["conflict", "olga"], ["done", "olga"]]);
    // The stand-in second region brings the organization back, as a move asked there would: the tests in the browser
    // use it to leave the organization where they found it.
    assert.deepEqual(await http("regiontarget.organization.return", {}, hedy), { region: "eu-central", version: 2 });
    assert.equal((await app.capability("regionfixture.data.handle", { service: "search", action: "store" }, grace)).status, 200);
    // The locale is what it was: neither moved the other.
    const still = (await http<{ context: { uiLocale: string; formatLocale: string; timeZone: string } }>("localization.preferences.get", {}, grace)).context;
    assert.deepEqual([still.uiLocale, still.formatLocale, still.timeZone], ["zh-CN", "de-DE", "Asia/Tokyo"]);
  });

  test(`${engine}: GAT-31: a move that fails or is cancelled before the switch leaves the organization where it was`, async (t) => {
    const { app, hedy, olga, grace, http, register, reached, audit, setting } = await start(t);
    await register("eu-central");
    await register("us-east");
    const move = async (target = "eu-central") => {
      const plan = await http<Move>("region.migration.plan", { target }, hedy);
      return http<Move>("region.migration.execute", { id: plan.id, expectedVersion: plan.version }, olga);
    };
    const region = async () => (await http<Assignment>("region.assignment.get", {}, grace)).region.id;
    const store = () => app.capability("regionfixture.data.handle", { service: "search", action: "store" }, grace);

    // A target the policy forbids is refused before any plan is kept, and the refusal is recorded.
    assert.equal((await setting("region.storeRegions", ["eu-central"])).status, 200);
    const forbidden = await app.capability("region.migration.plan", { target: "us-east" }, hedy);
    assert.deepEqual([forbidden.status, forbidden.body.code], [403, "forbidden"]);
    assert.deepEqual(await http("region.migration.list", {}, hedy), []);
    assert.deepEqual((await audit("region.residency.check")).map((record) => [record.outcome, record.operation?.service, record.operation?.residency?.region]), [["forbidden", "region.migration", "us-east"]]);

    // The target does not answer once: the task waits and goes on from where the copy stood, without copying a part twice.
    await http("regiontarget.transport.set", { failCopies: 1 }, olga);
    const first = await move();
    // The comparison then finds a difference: the cut-over is taken back.
    await http("regiontarget.transport.set", { failVerify: true }, olga);
    const failed = await reached(first.id, (current) => current.state === "failed");
    assert.equal(failed.error?.code, "precondition_failed");
    assert.match(failed.error!.message, /The target does not hold what the source holds: The target holds 41 of 43 items\./);
    assert.deepEqual(failed.history.map((entry) => entry.state), ["planned", "queued", "checking", "copying", "cutover", "verifying", "failed"]);
    const calls = (await http<{ calls: string[] }>("regiontarget.transport.get", {}, hedy)).calls;
    assert.deepEqual(calls, ["inspect", "inspect", "copy:failed", "copy:1", "copy:2", "copy:3", "freeze", "copy:final", "verify", "discard"]);
    assert.equal(await region(), "local-primary");
    assert.equal((await store()).status, 200, "the organization is not left frozen");
    assert.equal((await http<{ state: string }>("workspace.task.get", { id: first.task }, olga)).state, "failed");

    // Cancelled while it copies: what was copied is removed, and the organization stays.
    await http("regiontarget.transport.set", { delayMs: 300 }, olga);
    const second = await move();
    await reached(second.id, (current) => current.state === "copying");
    assert.equal((await store()).status, 200, "people keep working while the copy runs");
    const cancelled = await http<Move>("region.migration.cancel", { id: second.id }, hedy);
    assert.equal(cancelled.state, "cancelled");
    await http("regiontarget.transport.set", { delayMs: 0 }, olga);
    for (let attempt = 0; attempt < 100 && (await http<{ calls: string[] }>("regiontarget.transport.get", {}, hedy)).calls.filter((entry) => entry === "discard").length < 2; attempt += 1) await wait(50);
    const held = await http<{ moves: { discarded: boolean; copied: Record<string, number> }[] }>("regiontarget.transport.get", {}, hedy);
    assert.deepEqual(held.moves.map((entry) => [entry.discarded, entry.copied]), [[true, { database: 0, objects: 0 }], [true, { database: 0, objects: 0 }]]);
    assert.deepEqual([await region(), (await store()).status], ["local-primary", 200]);
    assert.deepEqual((await http<Move[]>("region.migration.list", {}, hedy)).map((entry) => entry.state), ["cancelled", "failed"]);

    // A second region that cannot take the organization is found by the plan, and the plan does not start.
    await http("regiontarget.transport.set", { unreachable: true }, olga);
    const blocked = await http<Move>("region.migration.plan", { target: "eu-central" }, hedy);
    assert.deepEqual([blocked.ready, blocked.findings.filter((finding) => finding.state === "blocked").map((finding) => finding.message)], [false, ["The target region's database does not answer."]]);
    const refused = await app.capability("region.migration.execute", { id: blocked.id, expectedVersion: blocked.version }, olga);
    assert.deepEqual([refused.status, refused.body.code], [412, "precondition_failed"]);
  });

  test(`${engine}: GAT-32: what the server runs on is observable, a check that cannot be made stops work over both ways in, and only display degrades`, async (t) => {
    const { app, hedy, olga, grace, http, tool, setting } = await start(t, { WORKSPACE_REGION_ID: "eu-central" });
    // The operations view is the deployment's administrators'.
    assert.equal((await app.capability("region.operations.get", {}, hedy)).status, 403);
    assert.equal((await setting("region.processRegions", ["eu-west"])).status, 200);
    interface Report {
      region: { id: string; registered: boolean; moves: boolean }; runtime: { node: string; icu?: string; tzdb: string; fullIcu: boolean }; timeZones: { tzdb: string; zones: number; authoritative: boolean };
      languages: { tag: string; texts: string; formats: boolean }[]; fonts: { managed: boolean }; pending: unknown[];
      providers: { id: string; module: string; region?: string; allowed: boolean; private: boolean }[]; checks: { id: string; state: string; affects: string; message: string }[];
    }
    const report = await http<Report>("region.operations.get", {}, olga);
    assert.deepEqual(report.region, { id: "eu-central", registered: false, moves: true });
    assert.deepEqual([report.runtime.node, report.runtime.icu, report.runtime.tzdb], [process.version, process.versions.icu, process.versions.tz]);
    assert.ok(report.timeZones.authoritative && report.timeZones.zones > 300 && report.timeZones.tzdb === report.runtime.tzdb);
    assert.deepEqual(report.languages.filter((language) => language.texts !== "fallback").map((language) => language.tag), ["en-US", "zh-CN"]);
    assert.equal(report.languages.length, 19);
    assert.deepEqual(report.providers.map((provider) => [provider.id, provider.region, provider.allowed]),
      [
        ["organization.groups", "eu-central", true],
        ["admin.audit", "eu-central", true],
        ["regionfixture.model", "us-east", false],
        ["regionfixture.archive", "eu-central", true],
        ["regionfixture.relay", undefined, false],
      ]);
    // A missing pack and an unmanaged font are declared, and only change what is shown. What decides work is never "degraded".
    const state = (id: string) => { const check = report.checks.find((entry) => entry.id === id)!; return [check.state, check.affects]; };
    assert.deepEqual([state("languages"), state("fonts")], [["degraded", "display"], ["degraded", "display"]]);
    assert.deepEqual([state("residency"), state("timeZones"), state("providers"), state("moves")], [["ok", "business"], ["ok", "business"], ["ok", "business"], ["ok", "business"]]);
    assert.ok(report.checks.every((check) => check.affects === "display" ? check.state !== "failed" : check.state !== "degraded"));
    assert.deepEqual(report.pending, []);

    // An upgrade is taken back, and the data it wrote is not: the organization belongs to a region this code does not know.
    // The check does not guess. Work stops, over HTTP and MCP alike, and each stop is recorded.
    assert.equal((await app.capability("regionfixture.data.handle", { service: "search", action: "store" }, grace)).status, 200);
    await app.database.region.putAssignment({ workspace: "default", region: "ap-south", version: 2, assignedAt: Date.now(), assignedBy: { id: "olga", name: "olga" } });
    const stopped = await app.capability("regionfixture.data.handle", { service: "search", action: "store" }, grace);
    assert.deepEqual([stopped.status, stopped.body.code, stopped.body.retryable], [503, "unavailable", true]);
    assert.equal(stopped.body.message, "This organization belongs to region ap-south, which this deployment does not know. Nothing is done with its data until an operator registers the region.");
    for (const input of [{ service: "models", action: "process", region: "eu-central" }, { service: "connection", action: "send", destination: "api.example.com" }]) {
      const answer = await tool("regionfixture.data.handle", input);
      assert.deepEqual([answer.refused, answer.body.code], [true, "unavailable"], JSON.stringify(input));
    }
    assert.equal((await http<{ handled: number }>("regionfixture.data.count", {}, grace)).handled, 1);
    assert.deepEqual((await http<Decision>("region.residency.check", { action: "store" }, grace)).code, "unavailable");
    const records = await http<{ outcome: string; operation?: { residency?: { action: string } } }[]>("admin.audit.list", { capability: "region.residency.check" }, hedy);
    assert.deepEqual(records.map((record) => [record.outcome, record.operation?.residency?.action]).reverse(), [["unavailable", "store"], ["unavailable", "process"], ["unavailable", "send"]]);
    // It is recoverable: once the operator registers the region, the check answers again, and says the data lives there.
    await http("region.region.register", { id: "ap-south", name: "Mumbai", expectedVersion: 0 }, olga);
    const shown = await http<Assignment>("region.assignment.get", {}, grace);
    assert.deepEqual([shown.region.id, shown.region.registered, shown.version], ["ap-south", true, 2]);
    assert.equal((await app.capability("regionfixture.data.handle", { service: "search", action: "store", region: "ap-south" }, grace)).status, 200);
    assert.equal((await app.capability("regionfixture.data.handle", { service: "search", action: "store" }, grace)).status, 403);
  });
}

test("the whole server starts with the region module and its fixtures, and no organization turns the residency check off", async (t) => {
  // Every module this copy installs, as the browser tests' server has them.
  const app = await accountsServer(t, { WORKSPACE_TESTING: "1" });
  const hedy = await app.person("hedy", "owner");
  const modules = (await app.capability("workspace.module.list", {}, hedy)).body as { id: string; state: string; essential: boolean; name?: string; provides: string[]; events: string[] }[];
  const region = modules.find((module) => module.id === "region")!;
  assert.deepEqual([region.state, region.essential, region.name, region.provides], ["running", true, "Data regions", ["region.policy"]]);
  assert.deepEqual(region.events, ["region.policy.changed", "region.region.registered", "region.region.removed", "region.assignment.changed", "region.migration.changed", "region.department.changed"]);
  assert.deepEqual(modules.filter((module) => module.id.startsWith("region")).map((module) => [module.id, module.state]), [["region", "running"], ["regionfixture", "running"], ["regiontarget", "running"]]);
  const off = await app.capability("workspace.module.turn", { module: "region", on: false }, hedy);
  assert.deepEqual([off.status, off.body.code], [403, "forbidden"]);
  // The policy's settings are there for Admin to draw for the organization's administrators. Which region the
  // deployment runs in is the deployment's own, and is not among what an organization may set.
  const settings = (await app.capability("admin.setting.list", { scope: "organization" }, hedy)).body as { key: string; module: string; variable: string; scopes: string[]; narrows?: boolean }[];
  assert.deepEqual(settings.filter((setting) => setting.module === "region").map((setting) => [setting.key, setting.variable, setting.scopes.join(), Boolean(setting.narrows)]), [
    ["region.storeRegions", "WORKSPACE_REGION_STORE_REGIONS", "organization", true],
    ["region.processRegions", "WORKSPACE_REGION_PROCESS_REGIONS", "organization", true], ["region.sendDestinations", "WORKSPACE_REGION_SEND_DESTINATIONS", "organization", true],
    ["region.oldCopiesDays", "WORKSPACE_REGION_OLD_COPIES_DAYS", "organization", true],
  ]);
});
