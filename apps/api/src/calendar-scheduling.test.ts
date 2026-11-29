import assert from "node:assert/strict";
import { test } from "node:test";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { MODELS, type GenerateInput } from "@open-workspace/server-core/models";
import { installed } from "./modules.ts";
import { accountsServer, kindGrant, type Headers } from "./testing.ts";

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: scheduling checks both program grants and current availability after a held model call`, async t => {
    const pg = engine === "postgres" ? await startTestPostgres() : undefined;
    let reached!: () => void, resume!: () => void;
    const entered = new Promise<void>(resolve => { reached = resolve; });
    const release = new Promise<void>(resolve => { resume = resolve; });
    let calls = 0, submissions = 0;
    let beforeDispatch = async () => {};
    const input = { guest: "grace", date: "2037-04-06", timeZone: "UTC", preferredStart: "14:00", durationMinutes: 30 };
    const choice = "2037-04-06T14:00:00.000Z";
    // This model pause gives the calendar owner a deterministic chance to change sharing or record another commitment.
    const fixture: ServerModule = { manifest: { id: "schedulingfixture", platform: PLATFORM_API, version: "1.0.0", requires: [MODELS] }, start(_context, services) {
      const service = services.get(MODELS);
      t.mock.method(service, "available", async () => ({ state: "ready" }));
      t.mock.method(service, "generate", async (request: GenerateInput) => {
        calls++;
        assert.equal(request.use, "calendar.scheduling");
        assert.equal(request.tools, undefined);
        await beforeDispatch();
        assert.ok(request.authorize);
        await request.authorize();
        submissions++;
        reached();
        await release;
        return { text: "", output: { start: choice }, toolCalls: [], finish: "stop", usage: {} };
      });
      return {};
    } };
    const app = await accountsServer(t, { WORKSPACE_TESTING: "1", WORKSPACE_MODULES: "admin,organization,authorization,calendar,models,files,drive,schedulingfixture",
      ...(pg && { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() }) }, [...installed, fixture]);
    if (pg) t.after(() => pg.stop());
    const organizer = await app.person("ada", "member");
    const guest = await app.person("grace", "member");
    const other = await app.person("hedy", "owner");
    const grant = (kind: string, id: string, act: string) => ({ ...kindGrant(kind, act), resource: { kind, id } });
    const own = grant("calendar.calendar", "primary:ada", "read"), theirs = grant("calendar.calendar", "primary:grace", "read");
    const spend = grant("models.use", "calendar.scheduling", "spend");
    const refused = await app.app("Only my calendar", organizer, { items: [own, spend] });
    const allowed = await app.app("Both calendars", organizer, { items: [own, theirs, spend] });
    const ask = async (headers: Headers) => {
      const { body } = await app.mcp("tools/call", { name: "calendar_scheduling_suggest", arguments: input }, headers);
      return body.result as { isError?: boolean; content: { text: string }[]; structuredContent?: object };
    };
    assert.ok((await ask(refused.headers)).isError);
    assert.equal(calls, 0);
    const answer = app.capability("calendar.scheduling.suggest", input, organizer);
    try {
      await Promise.race([entered, answer.then(result => assert.fail("Model was not called: " + JSON.stringify(result.body)))]);
      // An invitation on another calendar blocks the invited participant, even when they cannot read its host's other events.
      const commitment = await app.capability("calendar.event.create", { title: "Private committee", attendees: ["grace"], visibility: "private",
        time: { kind: "instant", start: choice, end: "2037-04-06T14:30:00.000Z" } }, other);
      assert.equal(commitment.status, 200, JSON.stringify(commitment.body));
    } finally { resume(); }
    assert.deepEqual((await answer).body, { state: "unavailable" });
    const pending = await app.capability("calendar.event.list", { from: choice, to: "2037-04-06T14:30:00.000Z", timeZone: "UTC" }, guest);
    const commitment = pending.body.occurrences.find((row: { title: string }) => row.title === "Private committee");
    assert.ok(commitment);
    assert.equal((await app.capability("calendar.event.respond", { event: commitment.event, response: "declined" }, guest)).status, 200);
    let result = await ask(allowed.headers);
    if (result.isError && await app.confirm(result.structuredContent ?? {}, organizer)) result = await ask(allowed.headers);
    assert.ok(!result.isError, result.content[0].text);
    assert.deepEqual(JSON.parse(result.content[0].text), { state: "suggested", start: choice, end: "2037-04-06T14:30:00.000Z" });
    assert.equal(calls, 2);
    assert.equal(submissions, 2);
    const saved = await app.capability("calendar.calendar.update", { calendar: "primary:grace", expectedVersion: 0, organization: "freeBusy" }, guest);
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    async function changeDuringQueue(change: () => Promise<void>) {
      let waiting!: () => void, dispatch!: () => void;
      const queued = new Promise<void>(resolve => { waiting = resolve; });
      const capacity = new Promise<void>(resolve => { dispatch = resolve; });
      beforeDispatch = async () => { waiting(); await capacity; };
      const changing = ask(allowed.headers);
      try {
        await Promise.race([queued, changing.then(result => assert.fail("Model did not queue: " + JSON.stringify(result)))]);
        await change();
      } finally { dispatch(); }
      const stopped = await changing;
      assert.ok(!stopped.isError, stopped.content[0].text);
      assert.deepEqual(JSON.parse(stopped.content[0].text), { state: "unavailable" });
      assert.equal(submissions, 2, "the queued prompt was never transmitted");
    }
    await changeDuringQueue(async () => {
      const hidden = await app.capability("calendar.calendar.update", { calendar: "primary:grace", expectedVersion: saved.body.version, organization: "none" }, guest);
      assert.equal(hidden.status, 200, JSON.stringify(hidden.body));
    });
    const shared = await app.capability("calendar.calendar.update", { calendar: "primary:grace", expectedVersion: saved.body.version + 1, organization: "freeBusy" }, guest);
    assert.equal(shared.status, 200, JSON.stringify(shared.body));
    await changeDuringQueue(async () => {
      const grant = await app.database.apps.grantOf("default", "ada", allowed.client);
      assert.ok(grant);
      const revoked = await app.capability("identity.grant.revoke", { grant: grant.id, expectedWorkspace: "default" }, other);
      assert.equal(revoked.status, 200, JSON.stringify(revoked.body));
    });
  });
}
