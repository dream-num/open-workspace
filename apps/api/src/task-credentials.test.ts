import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test, type TestContext } from "node:test";
import { routes, TASK_REFERENCE_TOKEN_TYPE, TASK_TOKEN_EXCHANGE } from "@open-workspace/core/api";
import { authorizationDetailType, type AuthorizationDetail } from "@open-workspace/core/grant";
import { AUTHORIZATION } from "@open-workspace/server-core/authorization";
import type { MentionTask } from "@open-workspace/core/mention-task";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { CAPABILITIES, contextFor, type CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import { IDENTITY, type Identity } from "@open-workspace/server-core/identity";
import { mentionGrantDetails, type MentionCredentialRecord, MENTION_TASK_RECORD, TASK_BEARER, TASK_CREDENTIALS, type AuthenticateTaskBearer, type TaskCredentials } from "@open-workspace/server-core/task-credentials";
import type { ServerModule } from "@open-workspace/server-core/module";
import { createLogger } from "./logs.ts";
import { installed } from "./modules.ts";
import { withoutTaskProviders } from "./task-stand-in.testing.ts";
import { accountsServer, bearer, PAGE } from "./testing.ts";

const hash = (value: string) => createHash("sha256").update(value).digest("hex");

/** The same provider used by the sign-in end-to-end tests, on a private port. */
async function startProvider(t: TestContext) {
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address() as { port: number };
  await new Promise<void>(done => probe.close(() => done()));
  const secret = randomBytes(24).toString("base64url");
  const child = spawn(process.execPath, [fileURLToPath(new URL("../../../tests/support/oidc-provider.mjs", import.meta.url))], {
    env: { ...process.env, PORT: String(port), CLIENT_SECRET: secret }, stdio: ["ignore", "pipe", "inherit"], windowsHide: true,
  });
  const exited = once(child, "exit");
  t.after(async () => { child.kill(); await exited; });
  await Promise.race([once(child.stdout, "data"), exited.then(() => { throw Error("The sign-in provider stopped before listening."); })]);
  return { WORKSPACE_OIDC_ISSUER: "http://127.0.0.1:" + port, WORKSPACE_OIDC_CLIENT_SECRET: secret };
}

for (const engine of ["sqlite", "postgres"] as const) test(engine + ": mention task credentials (AGP-084)", async t => {
  const postgres = engine === "postgres" ? await startTestPostgres() : undefined;
  const records = new Map<string, MentionCredentialRecord>();
  let currentAddress: (workspace: string, id: string) => Promise<string | undefined>;
  let issuer: () => TaskCredentials;
  let identifyTask: AuthenticateTaskBearer;
  const authenticate = (token: string) => identifyTask({ headers: bearer(token) });
  let identity: Identity;
  let registry: CapabilityRegistry;
  const taskStore = (receive: (lookup: () => TaskCredentials) => void): ServerModule => ({
    manifest: { id: "taskstore", platform: 1, version: "1", optional: [TASK_CREDENTIALS], provides: [MENTION_TASK_RECORD] },
    start(context, services) {
      assert.ok(context.modules);
      const order = context.modules.map(module => module.id);
      assert.equal(order.indexOf("taskstore") < order.indexOf("identity"), engine === "sqlite");
      receive(() => services.find(TASK_CREDENTIALS)!);
      services.provide(MENTION_TASK_RECORD, async (workspace, id, purpose) => {
        const task = records.get(id);
        if (task?.workspace !== workspace || (task.waitReason === "grant" && purpose !== "consent")) return;
        if (!purpose && task.state !== "running" && task.waitReason !== "input") return;
        // The record provider resolves the live recipient. Identity independently pins it at issue time.
        return { ...task, endpoint: await currentAddress(workspace, task.connector) };
      });
      return {};
    },
  });
  const store = taskStore(lookup => { issuer = lookup; });
  const fixture: ServerModule = {
    manifest: { id: "taskfixture", platform: 1, version: "1", requires: [IDENTITY, CAPABILITIES, AUTHORIZATION], optional: [TASK_BEARER] },
    start(_context, services) {
      identifyTask = request => services.find(TASK_BEARER)!(request);
      registry = services.get(CAPABILITIES);
      identity = services.get(IDENTITY);
      // Stream B owns Chat's thread declarations. Supply their two acts and a thread visible to Ada here.
      services.get(AUTHORIZATION).register({ type: "chat.thread", resolve: async (_workspace, ids) =>
        new Map(ids.filter(id => id === "thread").map(id => [id, { owner: "ada", parents: [] }])) });
      return { capabilities: [{ definition: {
        id: "taskfixture.thread.use", module: "taskfixture", version: 1, execution: "inline", kind: "command", effect: "write", idempotent: false,
        description: "Exercise consent for the mention thread.", channels: ["http"], requires: { scopes: ["write"] },
        acts: [{ act: "read", resource: "chat.thread" }, { act: "reply", resource: "chat.thread" }],
        input: { type: "object" }, output: { type: "object" },
      }, run: () => ({}) }] };
    },
  };
  const lines: string[] = [];
  const log = createLogger({ format: "json", level: "debug", write: line => lines.push(line) });
  try {
    const provider = await startProvider(t);
    const variables = {
      ...provider, WORKSPACE_DATABASE: engine, ...(postgres && { WORKSPACE_DATABASE_URL: await postgres.database() }),
      WORKSPACE_MODULES: "files,drive,office,organization,authorization,admin,models,copilot,automation,taskfixture,taskstore",
    };
    // Automation provides the record in the composed server; here the test's store stands in for it.
    const modules = withoutTaskProviders(installed);
    const available = engine === "sqlite" ? [store, fixture, ...modules] : [fixture, store, ...modules];
    const api = await accountsServer(t, variables, available, { log });
    currentAddress = async (workspace, id) => (await api.database.automation.connector(workspace, id))?.address;
    const owner = await api.person("owner", "owner", "default", 600_000);
    const ada = await api.person("ada", "member", "default", 600_000);
    const ben = await api.person("ben", "member", "default", 600_000);
    const app = await api.app("Mentioned connector", ada);
    const client = "mentioned-agent";
    async function agent(id: string) {
      const connector = { id, name: "Agent card", kind: "agent" as const, workspace: "default", enabled: true, review: "allowed" as const,
        address: "https://agent.example", signIn: { kind: "none" as const }, operations: [], data: { kinds: [], private: false },
        audience: { everyone: true, people: [], groups: [], places: ["chat" as const] }, version: 1, createdAt: 1, changedAt: 1, changedBy: "owner" };
      await api.database.automation.putConnector(connector);
      return connector;
    }
    async function parent(id: string, person: string, scopes: string[]) {
      await api.database.apps.ensureTaskClient(id, Date.now());
      const entry = { id: randomUUID(), workspace: "default", userId: person, clientId: id, scopes, createdAt: Date.now() };
      await api.database.apps.putGrant(entry);
      return entry;
    }
    await agent(client);
    const grant = await parent(client, "ada", ["read", "write"]);
    await parent(client, "ben", ["read", "write"]);
    const file = async (name: string) => {
      const response = await api.capability("office.document.create", { kind: "sheet", name }, ada);
      assert.equal(response.status, 200);
      return response.body.id as string;
    };
    const inside = await file("Named sheet");
    const outside = await file("Other sheet");
    const items: string[] = [];
    for (const id of [inside, outside]) {
      const item = randomUUID();
      await api.database.apps.putGrantItem({ id: item, grant: grant.id, acts: ["read"],
        resource: { kind: "drive.file", id }, confirm: false, source: "consent", grantedBy: "ada", createdAt: Date.now() });
      items.push(item);
    }
    function task(author = "ada", id = inside, admittedItems = items.slice(0, 1)) {
      const target = { workspace: "default", type: "drive.file", id };
      const record = { id: randomUUID(), workspace: "default", connector: client, author,
        conversation: "room", thread: "thread", message: "mention", state: "running", files: [id],
        reach: { capability: "drive.file.read", channel: "automation", targets: [target], uses: [{ resource: target, action: "read" }], items: admittedItems } } satisfies MentionTask;
      records.set(record.id, record);
      return record;
    }
    const references: string[] = [];
    const bearers: string[] = [];
    // The client each reference was issued for, which its exchange names as the task's message does.
    const issuedTo = new Map<string, string>();
    const reference = async (record: MentionTask, person = record.author) => {
      const value = await issuer().reference({ workspace: record.workspace, client: record.connector, person, task: record.id });
      references.push(value);
      issuedTo.set(value, record.connector);
      return value;
    };
    const exchange = async (subject_token: string, extra = {}) => {
      const result = await api.token({ grant_type: TASK_TOKEN_EXCHANGE, subject_token, subject_token_type: TASK_REFERENCE_TOKEN_TYPE,
        client_id: issuedTo.get(subject_token) ?? client, ...extra });
      if (result.body.access_token) bearers.push(result.body.access_token);
      return result;
    };
    const redeem = async (record: MentionTask) => {
      const result = await exchange(await reference(record));
      assert.equal(result.status, 200);
      return result.body.access_token as string;
    };
    await t.test("a bad deployment key issues nothing and two issuers share one dispatch", async context => {
      const path = join(api.data, "secret.key");
      const previous = await readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return randomBytes(32).toString("base64");
      });
      const record = task();
      try {
        await writeFile(path, "", { mode: 0o600 });
        await assert.rejects(reference(record), /32 bytes/);
      } finally { await writeFile(path, previous); }
      const original = await reference(record);
      let otherIssuer!: () => TaskCredentials;
      const otherStore = taskStore(lookup => { otherIssuer = lookup; });
      const other = await accountsServer(context, { ...variables, WORKSPACE_DATA: api.data, WORKSPACE_SECRET_KEY: previous.trim(),
        WORKSPACE_MODULES: variables.WORKSPACE_MODULES.replace("taskfixture,", "") },
        engine === "sqlite" ? [otherStore, ...modules] : [...modules, otherStore], { log });
      const retry = await otherIssuer().reference({ workspace: record.workspace, person: record.author, client, task: record.id });
      assert.ok(original === retry);
      const redeemed = await other.token({ grant_type: TASK_TOKEN_EXCHANGE, subject_token_type: TASK_REFERENCE_TOKEN_TYPE, subject_token: retry, client_id: record.connector });
      assert.equal(redeemed.status, 200);
      bearers.push(redeemed.body.access_token);
      assert.ok(await authenticate(redeemed.body.access_token));
      assert.equal((await exchange(original)).body.error, "invalid_grant");
    });
    await t.test("the author's first consent supplies just the live thread and named file items", async () => {
      const connector = await agent("consent-agent");
      const record = { ...task("ada", inside, []), connector: connector.id, state: "waiting_for_input" as const, waitReason: "grant" as const };
      records.set(record.id, record);
      const binding = { workspace: record.workspace, task: record.id, person: record.author, client: connector.id };
      const details: AuthorizationDetail[] = [
        // Reading the thread and replying in it to the organization's people are two items (AGP-020, AGP-083).
        { type: authorizationDetailType, resource: { kind: "chat.thread", id: record.thread }, actions: ["read"] },
        { type: authorizationDetailType, resource: { kind: "chat.thread", id: record.thread }, actions: ["reply"], audience: "organization" },
        { type: authorizationDetailType, resource: { kind: "drive.file", id: inside }, actions: ["read"] },
      ];
      assert.equal(await api.database.apps.client(connector.id), undefined);
      const queued = { ...record, state: "queued" as const, waitReason: undefined };
      records.set(record.id, queued);
      assert.deepEqual(await issuer().grantItems(binding), []);
      assert.ok(await issuer().consentUrl(binding, details));
      records.set(record.id, record);
      assert.deepEqual(await issuer().grantItems(binding), []);
      assert.equal((await api.database.apps.client(connector.id))?.name, connector.id);
      const url = await issuer().consentUrl(binding, details);
      assert.ok(url?.startsWith("/#/authorize?"));
      const request = Object.fromEntries(new URLSearchParams(url!.split("?")[1]));
      assert.deepEqual(mentionGrantDetails(record), details);
      const view = await api.call("POST", routes.oauthRequest, request, ada);
      assert.deepEqual(view.body.items.map((item: { detail: AuthorizationDetail }) => item.detail), details);
      assert.equal((await api.call("POST", routes.oauthRequest, request, ben)).status, 403);
      assert.equal((await api.call("POST", routes.oauthRequest, { ...request, workspace: "other" }, ada)).status, 400);
      assert.equal((await api.call("POST", routes.oauthRequest, { ...request, redirect_uri: "https://elsewhere.example/" }, ada)).status, 400);
      assert.equal((await api.call("POST", routes.oauthRequest, { ...request, authorization_details: JSON.stringify(details.slice(0, 1)) }, ada)).status, 400);
      const device = await api.call("POST", routes.oauthDevice, { client_id: connector.id });
      assert.equal(device.body.error, "invalid_client");
      const approval = await api.approval(request, ada);
      const answer = { ...approval, selected: [{ index: 0, duration: "once" }, { index: 1, duration: "P30D" }, { index: 2, duration: "P30D" }] };
      const approve = () => api.call("POST", routes.oauthConsent, answer, ada);
      const [given, concurrent] = await Promise.all([approve(), approve()]);
      assert.deepEqual([given.status, concurrent.status, (await approve()).status], [200, 200, 200]);
      assert.deepEqual(given.body, { redirect: "/#/chat/room/task/" + record.id });
      const current = await issuer().grantItems(binding);
      assert.deepEqual(current.map(item => item.resource.id).sort(), [record.thread, record.thread, inside].sort());
      const personal = (await api.database.apps.grantOf(record.workspace, record.author, connector.id))!;
      assert.equal((await api.database.apps.grantItems(personal.id)).length, 3);
      const events = await api.capability("admin.event.list", { type: "identity.grant.item.created" }, owner);
      assert.deepEqual(events.body.filter((event: { data: { grant: string } }) => event.data.grant === personal.id)
        .map((event: { data: { item: string } }) => event.data.item).sort(), current.map(item => item.id).sort());
      const preGranted = { ...queued, id: randomUUID() };
      records.set(preGranted.id, preGranted);
      assert.deepEqual((await issuer().grantItems({ ...binding, task: preGranted.id })).map(item => item.id), current.map(item => item.id));
      const running = { ...record, state: "running" as const, waitReason: undefined, reach: { ...record.reach, items: current.map(item => item.id) } };
      records.set(record.id, running);
      const caller = await authenticate(await redeem(running));
      assert.ok(caller?.via?.task === record.id);
      assert.ok(await registry.execute("drive.file.read", { id: inside }, contextFor(caller, "http")));
      assert.equal((await api.call("POST", routes.oauthConsent, approval, ada)).status, 403);
      const other = { ...current.find(item => item.resource.kind === "drive.file")!, id: randomUUID(), resource: { kind: "drive.file", id: outside } };
      await api.database.apps.putGrantItem(other);
      assert.equal((await issuer().grantItems(binding)).length, 3);
      const once = current.find(item => item.resource.kind === "chat.thread" && item.acts.includes("read"))!;
      assert.equal(await api.database.apps.touchGrantItem(once.id, Date.now()), true);
      assert.equal(await api.database.apps.touchGrantItem(once.id, Date.now()), false);
      // The read item was for once; the reply item and the file's stand.
      const left = await issuer().grantItems(binding);
      assert.deepEqual(left.map(item => item.resource.id).sort(), [record.thread, inside].sort());
      assert.deepEqual(left.find(item => item.resource.kind === "chat.thread")?.acts, ["reply"]);
    });
    await t.test("an administrator can trust an allowed connector before first use", async () => {
      const connector = await agent("trusted-agent");
      await api.database.automation.putConnector({ ...connector, version: 2,
        audience: { ...connector.audience, everyone: false, people: ["ada"] } }, 1);
      const record = { ...task(), connector: connector.id, state: "queued" as const };
      records.set(record.id, record);
      const binding = { workspace: record.workspace, person: record.author, client: connector.id, task: record.id };
      const details = mentionGrantDetails(record);
      const policy = (value: string | null) => api.capability("identity.client.policy", { id: connector.id, policy: value }, owner);
      const access = (value: string, expectedVersion: number) => api.capability("admin.setting.change", { key: "identity.appAccess", value, expectedVersion }, owner);
      assert.equal((await access("trusted", 0)).status, 200);
      try {
        assert.equal(await issuer().consentUrl(binding, details), undefined);
        assert.equal(await api.database.apps.client(connector.id), undefined);
        const listed = await api.capability("identity.client.list", {}, owner);
        assert.ok(listed.body.some((entry: { id: string }) => entry.id === connector.id));
        assert.equal((await policy("trusted")).status, 200);
        const link = await issuer().consentUrl(binding, details);
        assert.ok(link);
        const request = Object.fromEntries(new URLSearchParams(link.split("?")[1]));
        const approval = await api.approval(request, ada);
        const answer = { ...approval, selected: details.map((_, index) => ({ index, duration: "P30D" })) };
        assert.equal((await policy(null)).status, 200);
        assert.equal((await api.call("POST", routes.oauthConsent, answer, ada)).status, 403);
        assert.equal((await policy("trusted")).status, 200);
        assert.equal((await api.call("POST", routes.oauthConsent, answer, ada)).status, 200);
        const running = { ...record, state: "running" as const };
        records.set(record.id, running);
        const token = await redeem(running);
        assert.equal((await policy(null)).status, 200);
        assert.equal(await authenticate(token), undefined);
        await assert.rejects(reference(running), { code: "forbidden" });
      } finally { assert.equal((await access("any", 1)).status, 200); }
    });
    await t.test("a waiting author demoted to guest cannot approve or create grant items", async () => {
      const who = await api.person("guest-author", "member");
      const connector = await agent("guest-consent");
      const record = { ...task("guest-author"), connector: connector.id, state: "queued" as const };
      records.set(record.id, record);
      const binding = { workspace: record.workspace, person: record.author, client: connector.id, task: record.id };
      const details = mentionGrantDetails(record), url = await issuer().consentUrl(binding, details);
      assert.ok(url);
      const request = Object.fromEntries(new URLSearchParams(url.split("?")[1]));
      const answer = await api.approval(request, who);
      await api.database.organization.putMember(record.workspace, record.author, "guest", "active", "owner", Date.now());
      assert.equal((await api.call("POST", routes.oauthConsent, { ...answer, selected: [{ index: 0, duration: "once" }] }, who)).status, 403);
      assert.equal(await api.database.apps.grantOf(record.workspace, record.author, connector.id), undefined);
      assert.deepEqual(await issuer().grantItems(binding), []);
    });
    await t.test("provider sign-in returns to exact consent for twenty named files", async () => {
      const files: string[] = [];
      for (let i = 0; i < 20; i++) files.push(await file("Named file " + i));
      const connector = await agent("twenty-files");
      const record = { ...task(), files, connector: connector.id, state: "waiting_for_input" as const, waitReason: "grant" as const };
      records.set(record.id, record);
      const details = mentionGrantDetails(record);
      const binding = { workspace: record.workspace, person: record.author, client: connector.id, task: record.id };
      const link = await issuer().consentUrl(binding, details);
      assert.ok(link);
      const target = new URL(link, PAGE);
      assert.equal(target.origin, PAGE);
      assert.ok(target.hash.length < 2048);
      const params = Object.fromEntries(new URLSearchParams(target.hash.split("?")[1]));
      assert.equal((await api.call("POST", routes.oauthRequest, params)).status, 401);
      await api.database.accounts.link(provider.WORKSPACE_OIDC_ISSUER, "ada", "ada");
      const start = await api.call("GET", routes.signIn("oidc") + "?return=" + encodeURIComponent(target.hash));
      assert.equal(start.status, 302);
      const choose = await fetch(String(start.headers.location)).then(response => response.text());
      const href = /<a href="([^"]+)">Ada Lovelace<\/a>/.exec(choose)?.[1];
      assert.ok(href);
      const back = new URL(href.replaceAll("&amp;", "&"));
      const attempt = String(start.headers["set-cookie"]).split(";")[0];
      const finished = await api.call("GET", back.pathname + back.search, undefined, { cookie: attempt });
      assert.equal(finished.headers.location, target.href);
      const cookie = [finished.headers["set-cookie"]].flat().map(value => String(value).split(";")[0]).find(value => value.startsWith("ow_session="));
      assert.ok(cookie);
      const signed = { cookie, origin: PAGE };
      const ask = await api.call("POST", routes.oauthRequest, params, signed);
      assert.deepEqual(ask.body.items.map((offer: { detail: AuthorizationDetail }) => offer.detail), details);
      const answer = { ...params, approve: true, account: record.author, workspace: record.workspace,
        selected: details.map((_, index) => ({ index, duration: "P30D" })) };
      records.set(record.id, { ...record, files: files.slice(1) });
      assert.equal((await api.call("POST", routes.oauthConsent, answer, signed)).status, 400);
      records.set(record.id, record);
      const approved = await api.call("POST", routes.oauthConsent, answer, signed);
      assert.deepEqual(approved.body, { redirect: "/#/chat/room/task/" + record.id });
      // Twenty files, and the thread's two items: reading it and replying in it.
      assert.equal((await issuer().grantItems(binding)).length, 22);
    });
    await t.test("cancellation rechecks only the pinned grant and items after local revocation", async () => {
      const record = task();
      const binding = { workspace: record.workspace, person: record.author, client, task: record.id };
      const token = await redeem(record);
      await issuer().end(record.workspace, record.id);
      assert.equal(await authenticate(token), undefined);
      await assert.rejects(reference(record), { code: "forbidden" });
      records.set(record.id, { ...record, state: "cancelled" as const });
      assert.deepEqual(await issuer().grantItems(binding), []);
      assert.equal(await issuer().consentUrl(binding, mentionGrantDetails(record)), undefined);
    });
    await t.test("a reapproved address cannot inherit the first recipient's bearer or reference", async () => {
      const connector = await agent("moving-agent");
      await parent(connector.id, "ada", ["read", "write"]);
      const record = { ...task(), connector: connector.id };
      const pending = { ...record, id: randomUUID() };
      records.set(record.id, record); records.set(pending.id, pending);
      const token = await redeem(record);
      const unused = await reference(pending);
      const moved = { ...connector, address: "https://replacement.example", version: 2, review: "changed" as const };
      await api.database.automation.putConnector(moved, 1);
      assert.equal(await authenticate(token), undefined);
      assert.equal((await exchange(unused)).body.error, "invalid_grant");
      await api.database.automation.putConnector({ ...moved, review: "allowed", version: 3 }, 2);
      assert.equal(await authenticate(token), undefined);
      assert.equal((await exchange(unused)).body.error, "invalid_grant");
      await assert.rejects(reference(pending), { code: "forbidden" });
      const next = { ...record, id: randomUUID() };
      records.set(next.id, next);
      assert.ok(await authenticate(await redeem(next)));
    });
    for (const change of ["disabled", "removed", "card held"] as const) {
      await t.test("an agent connector that is " + change + " cannot use a reference or bearer", async () => {
        const connector = await agent("agent-" + change.replace(" ", "-"));
        await parent(connector.id, "ada", ["read", "write"]);
        const record = { ...task(), connector: connector.id };
        const pending = { ...record, id: randomUUID() };
        records.set(record.id, record); records.set(pending.id, pending);
        const token = await redeem(record);
        const ref = await reference(pending);
        if (change === "removed") await api.database.automation.removeConnector("default", connector.id);
        else await api.database.automation.putConnector({ ...connector, version: 2, enabled: change !== "disabled",
          review: change === "card held" ? "changed" : "allowed" }, 1);
        assert.equal(await authenticate(token), undefined);
        assert.equal((await exchange(ref)).body.error, "invalid_grant");
        await assert.rejects(reference(record), { code: "forbidden" });
      });
    }
    await t.test("concurrent exchanges issue one bearer and no refresh token", async () => {
      const record = task();
      const before = Date.now();
      const [ref, retry] = await Promise.all([reference(record), reference(record)]);
      assert.ok(ref === retry);
      const stored = await api.database.apps.token(hash(ref));
      assert.ok(stored && stored.expiresAt >= before + 600_000 && stored.expiresAt <= Date.now() + 600_000);
      assert.equal(await api.database.apps.token(ref), undefined);
      const pair = await Promise.all([exchange(ref), exchange(ref)]);
      assert.deepEqual(pair.map(result => result.status).sort(), [200, 400]);
      const success = pair.find(result => result.status === 200)!;
      assert.equal(pair.find(result => result.status === 400)!.body.error, "invalid_grant");
      assert.equal(success.headers["cache-control"], "no-store");
      assert.deepEqual(Object.keys(success.body).sort(), ["access_token", "expires_in", "issued_token_type", "scope", "token_type"]);
      assert.equal(success.body.issued_token_type, "urn:ietf:params:oauth:token-type:access_token");
      assert.equal(success.body.token_type, "Bearer");
      assert.equal(success.body.expires_in, 3600);
      assert.equal(success.body.scope, "read write");
      const token = await api.database.apps.token(hash(success.body.access_token));
      assert.deepEqual([token?.kind, token?.user.id, token?.client.id, token?.grant.workspace, token?.task],
        ["task-access", "ada", client, "default", record.id]);
      assert.ok(token && token.expiresAt >= before + 3600_000 && token.expiresAt <= Date.now() + 3600_000);
      const principal = await authenticate(success.body.access_token);
      assert.deepEqual(principal?.via, { client, name: client, grant: grant.id, task: record.id });
      assert.deepEqual([principal?.user.id, principal?.kind, principal?.workspace?.id, principal?.scopes], ["ada", "person", "default", ["read", "write"]]);
      assert.equal((await exchange(ref)).body.error, "invalid_grant");
    });
    await t.test("an expired reference and one with the wrong type or connector grant nothing", async () => {
      const record = task();
      const ref = randomUUID();
      await api.database.apps.putTaskReference(hash(ref), grant.id, record.id, Date.now() - 600_000, Date.now(), randomUUID(), "https://agent.example");
      assert.equal((await exchange(ref)).body.error, "invalid_grant");
      const fresh = await reference(record);
      assert.equal((await exchange(fresh, { client_id: "other" })).body.error, "invalid_grant");
      // The connector's client is required: a reference alone redeems nothing.
      const anonymous = await api.token({ grant_type: TASK_TOKEN_EXCHANGE, subject_token: fresh, subject_token_type: TASK_REFERENCE_TOKEN_TYPE });
      assert.deepEqual([anonymous.status, anonymous.body.error], [400, "invalid_request"]);
      assert.equal((await exchange(fresh, { subject_token_type: "other" })).body.error, "invalid_request");
      const freshBearer = await exchange(fresh);
      assert.equal(freshBearer.status, 200);
    });
    await t.test("the issuer and the exchange both check the task's person (AGP-002)", async () => {
      const record = task("ben");
      await assert.rejects(reference(record, "ada"), { code: "forbidden" });
      const ref = await reference(record);
      records.set(record.id, { ...record, author: "ada" });
      assert.equal((await exchange(ref)).body.error, "invalid_grant");
    });
    await t.test("the exchange reports only the author's granted task scopes", async () => {
      const reader = await agent("read-only-agent");
      await parent(reader.id, "ada", ["read"]);
      const record = { ...task(), connector: reader.id };
      records.set(record.id, record);
      const second = { ...record, id: randomUUID() };
      records.set(second.id, second);
      const byDefault = await exchange(await reference(second));
      assert.equal(byDefault.body.scope, "read");
      assert.deepEqual((await authenticate(byDefault.body.access_token))?.scopes, ["read"]);
      const ref = await reference(record);
      assert.equal((await exchange(ref, { scope: "read write" })).body.error, "invalid_scope");
      const response = await exchange(ref, { scope: "read" });
      assert.equal(response.status, 200);
      assert.equal(response.body.scope, "read");
      assert.deepEqual((await authenticate(response.body.access_token))?.scopes, ["read"]);
      const narrowed = await exchange(await reference(task()), { scope: "read" });
      assert.equal(narrowed.body.scope, "read");
      assert.deepEqual((await authenticate(narrowed.body.access_token))?.scopes, ["read"]);
      const grant = await api.database.apps.grantOf(record.workspace, record.author, record.connector);
      assert.ok(grant);
      await api.database.apps.revokeGrant(grant.id, Date.now());
      assert.equal(await authenticate(response.body.access_token), undefined);
      records.delete(record.id);
      assert.equal(await authenticate(response.body.access_token), undefined);
    });
    await t.test("the organization can shorten new bearers within the access token lifetime", async () => {
      const key = "identity.taskCredentialMaxSeconds";
      const set = (value: number, expectedVersion: number) => api.capability("admin.setting.change", { key, value, expectedVersion }, owner);
      for (const value of [0, 3601]) assert.equal((await set(value, 0)).status, 400);
      assert.equal((await set(120, 0)).status, 200);
      const record = task();
      const before = Date.now();
      const response = await exchange(await reference(record));
      assert.equal(response.body.expires_in, 120);
      const token = response.body.access_token;
      const held = await api.database.apps.token(hash(token));
      assert.ok(held && held.expiresAt >= before + 120_000 && held.expiresAt <= Date.now() + 120_000);
      await issuer().end(record.workspace, record.id);
      assert.equal(await authenticate(token), undefined);
      assert.equal((await set(3600, 1)).status, 200);
    });
    const outbound: { messageId: string; reference: string }[] = [];
    await t.test("a lost send acknowledgement preserves one remote task and its first bearer", async () => {
      const record = task();
      const remote = new Map<string, string>();
      async function deliver() {
        const envelope = { messageId: record.id, reference: await reference(record) };
        outbound.push(envelope);
        if (remote.has(envelope.messageId)) return;
        const response = await exchange(envelope.reference);
        assert.equal(response.status, 200);
        remote.set(envelope.messageId, response.body.access_token);
        throw new Error("Lost acknowledgement");
      }
      await assert.rejects(deliver(), /Lost acknowledgement/);
      await deliver();
      assert.equal(remote.size, 1);
      assert.ok(outbound[0].reference === outbound[1].reference);
      assert.equal((await exchange(outbound[1].reference)).body.error, "invalid_grant");
      const token = remote.get(record.id)!;
      const principal = await authenticate(token);
      assert.ok(principal);
      const result = await registry.execute("drive.file.read", { id: inside }, contextFor(principal, "http"));
      assert.ok(result);
      await issuer().end(record.workspace, record.id);
      assert.equal(await authenticate(token), undefined);
    });
    await t.test("a bearer expires even while its task runs and its grant stands", async () => {
      const record = task();
      const ref = await reference(record);
      const access = randomUUID();
      const now = Date.now();
      assert.equal(await api.database.apps.exchangeTaskReference(hash(ref), hash(access), now, now, ["read"]), true);
      assert.equal(await authenticate(access), undefined);
    });
    await t.test("task credentials stay out of the scope-only file catalog", async () => {
      const token = await redeem(task());
      assert.ok(await authenticate(token));
      assert.equal((await api.call("GET", routes.files, undefined, app.headers)).status, 200);
      assert.equal((await api.call("GET", routes.files, undefined, bearer(token))).status, 401);
      assert.equal(await authenticate(app.tokens.access_token), undefined);
    });
    for (const state of ["completed", "failed", "cancelled"] as const) {
      await t.test(state + " prevents exchange and ends outstanding credentials", async () => {
        const pending = task();
        const ref = await reference(pending);
        records.set(pending.id, { ...pending, state });
        assert.equal((await exchange(ref)).body.error, "invalid_grant");
        const running = task();
        const token = await redeem(running);
        records.set(running.id, { ...running, state });
        assert.equal(await authenticate(token), undefined);
        await issuer().end(running.workspace, running.id);
        assert.ok((await api.database.apps.token(hash(token)))?.revokedAt);
        assert.equal((await api.capability("drive.file.read", { id: inside }, bearer(token))).status, 401);
        assert.equal((await api.mcp("tools/call", { name: "drive_file_read", arguments: { id: inside } }, bearer(token))).status, 401);
      });
    }
    for (const channel of ["http", "mcp"] as const) {
      const read = async (token: string, id: string) => {
        if (channel === "http") {
          const { status, body } = await api.capability("drive.file.read", { id }, bearer(token));
          return status === 200 ? "allowed" : body;
        }
        const { status, body } = await api.mcp("tools/call", { name: "drive_file_read", arguments: { id } }, bearer(token));
        if (status !== 200) return body.error?.data;
        return body.result.isError ? body.result.structuredContent : "allowed";
      };
      async function auditRefusal(record: MentionTask) {
        const rows = await api.database.work.audit.list({ workspace: record.workspace, actor: record.author,
          capability: "drive.file.read", outcome: "forbidden", limit: 100 });
        assert.ok(rows.some(row => row.channel === channel && row.delegation?.task === record.id && row.delegation.client === client));
      }
      // Exercise the real adapter and execution pipeline only for calls the current pipeline already refuses.
      // Successful task ingress must wait until admission can enforce the task ceiling on every call.
      async function refused(record: MentionTask, token: string, resolution: string) {
        const principal = await authenticate(token);
        assert.ok(principal);
        const context = contextFor(principal, channel);
        assert.deepEqual([context.actor.id, context.workspace, context.delegation?.client, context.delegation?.task],
          [record.author, record.workspace, record.connector, record.id]);
        const checked = await registry.check("drive.file.read", { id: inside }, context);
        const detail = checked.refusal?.detail;
        assert.deepEqual([checked.refusal?.code, typeof detail === "object" && detail.resolution], ["forbidden", resolution]);
        const original = identity.identify.bind(identity);
        const entry = t.mock.method(identity, "identify", async (request?: Parameters<Identity["identify"]>[0]) =>
          request?.headers.authorization === bearer(token).authorization ? identifyTask(request) : original(request));
        try {
          const result = await read(token, inside);
          assert.deepEqual([result?.code, result?.detail?.resolution], ["forbidden", resolution]);
        } finally { entry.mock.restore(); }
        await auditRefusal(record);
      }
      await t.test(channel + ": a task bearer is admitted through the reach check at the general entry", async () => {
        const record = task();
        const token = await redeem(record);
        const principal = await authenticate(token);
        assert.ok(principal);
        const context = contextFor(principal, channel);
        assert.equal(context.delegation?.task, record.id);
        assert.equal((await registry.check("drive.file.read", { id: inside }, context)).refusal, undefined);
        assert.equal(await read(token, inside), "allowed");
      });
      await t.test(channel + ": current grant and file access allow only the named file", async () => {
        const record = task();
        const token = await redeem(record);
        assert.equal(await read(token, inside), "allowed");
        const other = await read(token, outside);
        assert.deepEqual([other?.code, other?.detail?.resolution], ["forbidden", "approve_yourself"]);
        await auditRefusal(record);
      });
      await t.test(channel + ": the second member needs personal access even with a grant item", async () => {
        const record = task("ben");
        const second = (await api.database.apps.grantOf("default", "ben", client))!;
        const item = randomUUID();
        await api.database.apps.putGrantItem({ id: item, grant: second.id, acts: ["read"],
          resource: { kind: "drive.file", id: inside }, confirm: false, source: "consent", grantedBy: "ben", createdAt: Date.now() });
        record.reach.items = [item];
        // A file Ben cannot see is not there for his task either: nothing of it, not even that it exists (AGP-AT-07).
        const token = await redeem(record);
        const result = await read(token, inside);
        assert.equal(result?.code, "not_found");
        const rows = await api.database.work.audit.list({ workspace: record.workspace, actor: "ben", capability: "drive.file.read", outcome: "not_found", limit: 100 });
        assert.ok(rows.some(row => row.channel === channel && row.delegation?.task === record.id));
      });
      await t.test(channel + ": current file access alone cannot replace the author's item", async () => {
        const record = task();
        const original = record.reach.items[0];
        await api.database.apps.revokeGrantItem(original, Date.now());
        try { await refused(record, await redeem(record), "approve_yourself"); }
        finally {
          const item = randomUUID();
          await api.database.apps.putGrantItem({ id: item, grant: grant.id, acts: ["read"],
            resource: { kind: "drive.file", id: inside }, confirm: false, source: "consent", grantedBy: "ada", createdAt: Date.now() });
          items[0] = item;
        }
      });
      await t.test(channel + ": organization policy still decides each call", async () => {
        const record = task();
        const token = await redeem(record);
        const version = channel === "http" ? 0 : 2;
        const set = (value: string, expectedVersion: number) => api.capability("admin.setting.change",
          { key: "copilot.agentAppDrive", value, expectedVersion }, owner);
        assert.equal((await set("off", version)).status, 200);
        try { await refused(record, token, "forbidden_by_policy"); }
        finally { assert.equal((await set("change", version + 1)).status, 200); }
      });
      async function replaceItem() {
        const fileId = await file("File with one admitted grant item");
        const old = randomUUID();
        const item = { id: old, grant: grant.id, acts: ["read"], resource: { kind: "drive.file", id: fileId },
          source: "consent" as const, confirm: false, grantedBy: "ada", createdAt: Date.now() };
        await api.database.apps.putGrantItem(item);
        const record = task("ada", fileId, [old]);
        const token = await redeem(record);
        assert.equal(await api.database.apps.revokeGrantItem(old, Date.now()), true);
        await api.database.apps.putGrantItem({ ...item, id: randomUUID() });
        return { token, record, fileId };
      }
      await t.test(channel + ": a replacement grant cannot enlarge a running task", async () => {
        const { token, record, fileId } = await replaceItem();
        const other = await read(token, fileId);
        assert.deepEqual([other?.code, other?.detail?.resolution], ["forbidden", "approve_yourself"]);
        await auditRefusal(record);
      });
    }
    await t.test("audit rows, published events and request logs contain no reference or bearer", async () => {
      const filter = { workspace: "default", limit: 1000 };
      const audit = await api.database.work.audit.list(filter);
      const events = await api.database.work.outbox.list(filter);
      assert.ok(audit.length && events.length && lines.length);
      assert.ok(outbound.length && bearers.length);
      const messages = JSON.stringify(outbound);
      assert.equal(bearers.some(value => messages.includes(value)), false);
      for (const surface of [audit, events, lines]) {
        const serialized = JSON.stringify(surface);
        assert.equal([...references, ...bearers].some(value => serialized.includes(value)), false);
      }
    });
  } finally {
    if (postgres) t.after(() => postgres.stop());
  }
});
