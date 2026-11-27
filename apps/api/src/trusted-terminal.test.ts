import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import type { AgentList, ActivityTask } from "@open-workspace/core/agent-activity";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import type { AuditRecord } from "@open-workspace/server-core/audit";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { installed } from "./server.ts";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * A terminal its person trusts (K1; requirements-agent-permissions.md, section 11, item 23), through HTTP and MCP on
 * SQLite and PostgreSQL. The consent page of a device sign-in offers to trust the terminal for 1 hour, 8 hours, 1 day
 * or 7 days, within the organization's longest; a browser's sign-in is never offered it. While trusted, a rule that
 * says ask first lets the app's call run as the person's own asking, and the audit says so; a rule that forbids still
 * forbids. "Stop trusting" asks first again from the next call, and publishes its event; revoking the grant ends it.
 */

const string = { type: "string" } as const;
const common = { version: 1, module: "trustfixture", channels: ["http", "mcp"], execution: "inline", openWorld: false, kind: "command", idempotent: false, requires: { scopes: ["write"] } } as const;
const notes = new Map<string, string>();
const fixture: ServerModule = {
  manifest: { id: "trustfixture", version: "1.0.0", platform: PLATFORM_API, testing: true },
  start: () => ({ capabilities: [
    { definition: { ...common, id: "trustfixture.note.create", effect: "write", acts: [{ act: "create", resource: "test.fixture" }],
      description: "Makes a note and answers with its id.", input: { type: "object", required: ["text"], properties: { text: string } }, output: { type: "object", required: ["id"], properties: { id: string } } },
      run: ({ text }) => { const id = randomUUID(); notes.set(id, String(text)); return { id }; } },
    { definition: { ...common, id: "trustfixture.note.remove", effect: "destructive", idempotent: true, acts: [{ act: "delete", resource: "test.fixture", target: "id" }],
      description: "Removes a note for good.", input: { type: "object", required: ["id"], properties: { id: string } }, output: { type: "object", properties: { removed: { type: "boolean" } } } },
      run: ({ id }) => ({ removed: notes.delete(String(id)) }) },
    { definition: { ...common, id: "trustfixture.note.send", effect: "external", acts: [{ act: "send_external", resource: "test.fixture", target: "id", reaches: ["outside"] }],
      description: "Sends a note outside the workspace.", input: { type: "object", required: ["id"], properties: { id: string } }, output: { type: "object", properties: { sent: string } } },
      run: ({ id }) => ({ sent: String(id) }) },
  ] }),
};

interface Answer { ok: boolean; value: any }

for (const engine of ["sqlite", "postgres"] as const) test(`${engine}: a terminal its person trusts`, { skip: engine === "postgres" && !process.env.WORKSPACE_TEST_DATABASE_URL }, async (t) => {
  const postgres = engine === "postgres" ? await startTestPostgres() : undefined;
  try {
    const api = await accountsServer(t, {
      WORKSPACE_TESTING: "1", WORKSPACE_MODULES: "files,drive,admin,organization,authorization,notifications,models,copilot,trustfixture",
      ...(postgres ? { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await postgres.database() } : {}),
    }, [...installed, fixture]);
    const owner = await api.person("owner", "owner", "default", 600_000);
    const ada = await api.person("ada", "member", "default", 600_000);
    const ok = async <T>(id: string, input: object, who: Headers): Promise<T> => {
      const response = await api.capability(id, input, who);
      assert.equal(response.status, 200, `${id}: ${JSON.stringify(response.body)}`);
      return response.body as T;
    };
    const versions = new Map<string, number>();
    const setting = async (key: string, value: unknown) => {
      await ok("admin.setting.change", { key, value, expectedVersion: versions.get(key) ?? 0 }, owner);
      versions.set(key, (versions.get(key) ?? 0) + 1);
    };
    const form = (values: Record<string, string>) => api.form(values);
    const device = async (client: string) => (await api.call("POST", "/workspace-api/oauth/device", form({ client_id: client, scope: "read write" }), { "content-type": "application/x-www-form-urlencoded" })).body;
    const register = async (name: string, body: object) => (await api.call("POST", "/workspace-api/oauth/register", { client_name: name, ...body })).body.client_id as string;

    await t.test("the consent page offers trust for a device sign-in alone, within the organization's durations", async () => {
      const client = await register("Terminal", { grant_types: ["urn:ietf:params:oauth:grant-type:device_code", "refresh_token"] });
      const started = await device(client);
      const asked = (await api.call("POST", "/workspace-api/oauth/request", { userCode: started.user_code }, ada)).body;
      assert.deepEqual(asked.trust, { choices: ["PT1H", "PT8H", "P1D", "P7D"], duration: "PT8H" });
      // Longer than the organization allows, or a duration it does not know, is refused, and nothing is approved.
      const approval = await api.approval({ userCode: started.user_code }, ada);
      await setting("identity.terminalTrustMaximum", "P1D");
      assert.deepEqual((await api.call("POST", "/workspace-api/oauth/request", { userCode: started.user_code }, ada)).body.trust, { choices: ["PT1H", "PT8H", "P1D"], duration: "PT8H" });
      await setting("identity.terminalTrustDefault", "P7D");
      assert.deepEqual((await api.call("POST", "/workspace-api/oauth/request", { userCode: started.user_code }, ada)).body.trust.duration, "P1D", "a default beyond the longest is the longest");
      for (const trust of ["P7D", "P30D"]) assert.equal((await api.call("POST", "/workspace-api/oauth/consent", { ...approval, trust }, ada)).status, 403, trust);
      await setting("identity.terminalTrustMaximum", "P7D");
      await setting("identity.terminalTrustDefault", "PT8H");

      // An app that signs in in a browser is not offered it, and cannot ask for it.
      const browser = await register("Browser app", { redirect_uris: ["http://127.0.0.1/callback"] });
      const verifier = randomBytes(32).toString("base64url");
      const request = { response_type: "code", client_id: browser, redirect_uri: "http://127.0.0.1:53682/callback", scope: "read write", state: "s",
        code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256" };
      assert.equal((await api.call("POST", "/workspace-api/oauth/request", request, ada)).body.trust, undefined);
      const answered = await api.call("POST", "/workspace-api/oauth/consent", { ...await api.approval(request, ada), trust: "PT8H" }, ada);
      assert.equal(answered.status, 400, JSON.stringify(answered.body));
    });

    for (const channel of ["http", "mcp"] as const) await t.test(`${channel}: trusted, ask first does not ask; forbidden still forbids; stopped, it asks again`, async () => {
      const terminal = await api.app(`Terminal ${channel}`, ada, "read write", undefined, undefined, { trust: "PT8H" });
      const plain = await api.app(`Plain ${channel}`, ada);
      const call = async (id: string, input: object, who: Headers = terminal.headers): Promise<Answer> => {
        if (channel === "http") {
          const response = await api.capability(id, input, who);
          return { ok: response.status === 200, value: response.body };
        }
        const response = await api.mcp("tools/call", { name: id.replaceAll(".", "_"), arguments: input }, who);
        const result = response.body.result;
        if (!result) return { ok: false, value: response.body.error?.data ?? response.body };
        if (result.isError) return { ok: false, value: result.structuredContent };
        return { ok: true, value: JSON.parse(result.content[0].text) };
      };

      // The connection says until when, and so does My agents.
      const connection = await call("identity.connection.get", {});
      assert.equal(connection.ok, true, JSON.stringify(connection.value));
      const until = connection.value.trustedUntil as number;
      assert.ok(until > Date.now() + 7.9 * 3_600_000 && until <= Date.now() + 8 * 3_600_000, String(until));
      assert.equal((await call("identity.connection.get", {}, plain.headers)).value.trustedUntil, undefined);
      const listed = (await ok<AgentList>("identity.agent.list", {}, ada)).agents;
      const shown = listed.find((agent) => agent.id === terminal.client)!;
      assert.equal(shown.trustedUntil, until);
      assert.equal(listed.find((agent) => agent.id === plain.client)!.trustedUntil, undefined);

      // Deleting cannot be undone and sending leaves the workspace: the plain app is asked first, the trusted one is not.
      const note = (await call("trustfixture.note.create", { text: "Draft" })).value.id as string;
      const asked = await call("trustfixture.note.remove", { id: note }, plain.headers);
      assert.deepEqual([asked.ok, asked.value.detail?.resolution, asked.value.detail?.request?.state], [false, "approve_yourself", "waiting"], JSON.stringify(asked.value));
      assert.deepEqual(await call("trustfixture.note.send", { id: note }), { ok: true, value: { sent: note } });
      assert.deepEqual(await call("trustfixture.note.remove", { id: note }), { ok: true, value: { removed: true } });
      // The audit says it ran under the person's trust, with the rule it did not ask by.
      const records = await ok<AuditRecord[]>("admin.audit.list", { capability: "trustfixture.note.remove", limit: 50 }, owner);
      const trusted = records.find((record) => record.delegation?.client === terminal.client && record.outcome === "done")!;
      // The first channel meets the workspace's default; the organization set the rule back to ask first before the second.
      assert.deepEqual(trusted.operation?.trusted, { rule: "copilot.agentDestructiveActions", level: channel === "http" ? "default" : "organization", until });
      assert.equal(trusted.operation?.rule, undefined);
      const activity = await ok<{ tasks: ActivityTask[] }>("identity.activity.list", { agent: terminal.client }, ada);
      assert.ok(activity.tasks.some((task) => task.steps.some((step) => step.capability === "trustfixture.note.remove" && step.trusted === true)), JSON.stringify(activity.tasks));

      // A rule that forbids still forbids, trusted or not.
      await setting("copilot.agentDestructiveActions", "forbidden");
      try {
        const other = (await call("trustfixture.note.create", { text: "Kept" })).value.id as string;
        const refused = await call("trustfixture.note.remove", { id: other });
        assert.deepEqual([refused.ok, refused.value.code, refused.value.detail?.resolution], [false, "forbidden", "forbidden_by_policy"], JSON.stringify(refused.value));
      } finally { await setting("copilot.agentDestructiveActions", "ask"); }

      // An app cannot stop trusting for its person; the person can, and it asks first again from the next call.
      assert.equal((await call("identity.app.trust.end", { grant: shown.grant })).ok, false);
      const ended = await call("identity.app.trust.end", { grant: shown.grant }, ada);
      assert.deepEqual(ended, { ok: true, value: { ended: true } });
      assert.deepEqual(await call("identity.app.trust.end", { grant: shown.grant }, ada), { ok: true, value: { ended: false } });
      const again = (await call("trustfixture.note.create", { text: "Again" })).value.id as string;
      const askedAgain = await call("trustfixture.note.remove", { id: again });
      assert.deepEqual([askedAgain.ok, askedAgain.value.detail?.resolution, askedAgain.value.detail?.request?.state], [false, "approve_yourself", "waiting"], JSON.stringify(askedAgain.value));
      assert.equal((await ok<AgentList>("identity.agent.list", {}, ada)).agents.find((agent) => agent.id === terminal.client)!.trustedUntil, undefined);
      const told = async (type: string) => (await ok<{ data: { grant: string } }[]>("admin.event.list", { type, limit: 100 }, owner)).filter((event) => event.data.grant === shown.grant).length;
      assert.deepEqual([await told("identity.app.trust.started"), await told("identity.app.trust.ended")], [1, 1]);
      assert.equal((await call("identity.app.trust.end", { grant: "nobody" }, ada)).ok, false);

      // Signed in again with trust, then revoked: its trust goes with the grant.
      const back = await api.app(`Terminal ${channel}`, ada, "read write", undefined, terminal.client, { trust: "PT1H" });
      assert.ok((await call("identity.connection.get", {}, back.headers)).value.trustedUntil <= Date.now() + 3_600_000);
      await ok("identity.app.revoke", { grant: shown.grant }, ada);
      assert.equal((await api.database.apps.grant(shown.grant!))?.trustedUntil, undefined);
    });
  } finally {
    if (postgres) t.after(() => postgres.stop());
  }
});
