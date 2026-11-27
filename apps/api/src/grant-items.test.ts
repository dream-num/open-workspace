import assert from "node:assert/strict";
import { test } from "node:test";
import { toolName } from "@open-workspace/core/capability";
import { type AuthorizationDetail, type GrantDuration, type GrantItem } from "@open-workspace/core/grant";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { APPS_REPOSITORY } from "@open-workspace/identity-server/apps-repository";
import { AUTHORIZATION } from "@open-workspace/server-core/authorization";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { installed } from "./server.ts";
import { accountsServer, bearer } from "./testing.ts";

const read = "read", edit = "edit";
const list = "identity.app.grant.list", narrow = "identity.app.grant.narrow";
const detail = (actions: string[], id?: string): AuthorizationDetail => ({
  type: "open_workspace_grant", actions, resource: { kind: "drive.file", ...(id ? { id } : {}) },
});
const string = { type: "string" };
const common = { version: 1, module: "grantfixture", channels: ["http", "mcp"], execution: "inline", openWorld: false } as const;
// Step 1 offers containment and use marking as ports. Only this test module exposes them as tools.
const fixture: ServerModule = {
  manifest: { id: "grantfixture", version: "1.0.0", platform: PLATFORM_API, testing: true, requires: [AUTHORIZATION, APPS_REPOSITORY] },
  start(_ctx, services) {
    const authorization = services.get(AUTHORIZATION), apps = services.get(APPS_REPOSITORY);
    return { capabilities: [
      { definition: { ...common, acts: [{ act: "read", resource: "test.fixture" }], id: "grantfixture.item.covers", kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] },
        description: "Check the current placement of a resource against one of the caller's stored resource grant items.",
        input: { type: "object", required: ["id", "target", "act"], properties: { id: string, target: string, act: string } }, output: { type: "boolean" } },
        run: async ({ id, target, act }, context) => {
          const item = (await apps.grantItemsOf(context.actor.id, context.workspace)).find(item => item.id === id);
          assert.ok(item);
          const parent = await apps.grant(item.grant);
          assert.ok(parent);
          return authorization.grantCovers!(context, item, parent.workspace, String(act), { workspace: context.workspace, type: "drive.file", id: String(target) });
        } },
      { definition: { ...common, acts: [{ act: "edit", resource: "test.fixture" }], id: "grantfixture.item.touch", kind: "command", effect: "write", idempotent: false, requires: { scopes: ["write"] },
        description: "Record one use of a stored grant item for the signed-in person and report whether that use was accepted.",
        input: { type: "object", required: ["id"], properties: { id: string } }, output: { type: "boolean" } },
        run: async ({ id }, context) => (await apps.grantItemsOf(context.actor.id, context.workspace)).some(item => item.id === id)
          && apps.touchGrantItem(String(id), Date.now()) },
    ] };
  },
};

for (const engine of ["sqlite", "postgres"] as const) test(`${engine}: resource grant items (AP1)`, async t => {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  const api = await accountsServer(t, { WORKSPACE_TESTING: "1", WORKSPACE_DATABASE: engine,
    ...(pg ? { WORKSPACE_DATABASE_URL: await pg.database() } : {}) }, [...installed, fixture]);
  if (pg) t.after(() => pg.stop());
  await api.organization("neighbor", "Second organization");
  const neighbor = await api.person("neighbor", "owner", "neighbor");
  const admin = await api.person("admin", "owner");
  for (const who of [admin, neighbor]) {
    assert.equal((await api.capability("admin.setting.change", { key: "workspace.mcpAdministration", value: true, expectedVersion: 0 }, who)).status, 200);
  }
  for (const channel of ["HTTP", "MCP"] as const) await t.test(channel, async t => {
    const person = await api.person(channel.toLowerCase(), "owner", "default", 600_000);
    async function invoke(id: string, input: object, headers: Record<string, string> = person) {
      if (channel === "HTTP") {
        const result = await api.capability(id, input, headers);
        return result.status === 200 ? { value: typeof result.body === "string" ? JSON.parse(result.body) : result.body } : { error: result.body };
      }
      const { status, body } = await api.mcp("tools/call", { name: toolName(id), arguments: input }, headers);
      assert.equal(status, 200);
      assert.ok(body.result, JSON.stringify(body.error));
      return body.result.isError ? { error: body.result.structuredContent } : { value: JSON.parse(body.result.content[0].text) };
    }
    async function ok(id: string, input: object, headers?: Record<string, string>) {
      const result = await invoke(id, input, headers);
      assert.equal(result.error, undefined, JSON.stringify(result.error));
      return result.value;
    }
    async function request(details: AuthorizationDetail[]) {
      const grantType = "urn:ietf:params:oauth:grant-type:device_code";
      const registered = await api.call("POST", "/workspace-api/oauth/register", { client_name: "Workbook helper", grant_types: [grantType, "refresh_token"] });
      assert.equal(registered.status, 201);
      const app = registered.body.client_id as string;
      const device = await api.call("POST", "/workspace-api/oauth/device", api.form({ client_id: app, scope: "read write",
        authorization_details: JSON.stringify(details) }), { "content-type": "application/x-www-form-urlencoded" });
      assert.equal(device.status, 200, JSON.stringify(device.body.error_description));
      const code = { userCode: device.body.user_code };
      const view = await api.call("POST", "/workspace-api/oauth/request", code, person);
      assert.deepEqual(view.body.items.map((item: { detail: AuthorizationDetail }) => item.detail), details);
      const approval = (durations: GrantDuration[]) => api.call("POST", "/workspace-api/oauth/consent", {
        ...code, approve: true, account: view.body.person.id, workspace: view.body.workspace.id,
        selected: durations.map((duration, index) => ({ index, duration })),
      }, person);
      const items = async (): Promise<GrantItem[]> => ok(list, { app });
      const token = () => api.token({ grant_type: grantType, client_id: app, device_code: device.body.device_code });
      return { app, approval, items, token };
    }
    async function approve(details: AuthorizationDetail[], durations = details.map((): GrantDuration => "P7D")) {
      const asked = await request(details);
      const result = await asked.approval(durations);
      assert.equal(result.status, 200, JSON.stringify(result.body));
      return asked;
    }
    await t.test("two approved items can be revoked independently", async () => {
      const asked = await approve([detail([read], "folder"), detail([edit], "sheet")]);
      const items = await asked.items();
      assert.equal(items.length, 2);
      const tokens = await asked.token();
      assert.equal(tokens.status, 200);
      assert.deepEqual(await ok("identity.app.grant.revoke", { id: items[0].id }), { revoked: true });
      assert.deepEqual((await asked.items()).filter(item => !item.revokedAt), [items[1]]);
      assert.equal((await invoke(list, {}, bearer(tokens.body.access_token))).error.code, "forbidden");
      // Taking back one item changes no token: it is still taken, and refused only for the want of an item to list with.
      assert.equal((await api.call("GET", "/workspace-api/files", undefined, bearer(tokens.body.access_token))).status, 403);
      for (const [type, ids] of [["created", items.map(item => item.id)], ["revoked", [items[0].id]]] as const) {
        const events = await ok("admin.event.list", { type: `identity.grant.item.${type}` });
        assert.deepEqual(events.filter((e: { data: { grant: string } }) => e.data.grant === items[0].grant)
          .map((e: { data: { item: string } }) => e.data.item).sort(), [...ids].sort());
      }
      await ok("identity.grant.revoke", { grant: items[1].grant, expectedWorkspace: "default" });
      assert.ok((await asked.items()).every(item => item.revokedAt !== undefined));
      assert.equal((await api.call("GET", "/workspace-api/files", undefined, bearer(tokens.body.access_token))).status, 401);
    });
    const folder = await ok("drive.folder.create", { name: "Plans" });
    await t.test("a sheet write does not cover its folder", async () => {
      const sheet = await ok("office.document.create", { kind: "sheet", name: "A", folder: folder.id });
      const [item] = await (await approve([detail([edit], sheet.id)])).items();
      const covers = (target: string) => ok("grantfixture.item.covers", { id: item.id, target, act: edit });
      assert.equal(await covers(sheet.id), true);
      assert.equal(await covers(folder.id), false);
      const privateFolder = await ok("drive.folder.create", { name: "Other organization" }, neighbor);
      const [wide] = await (await approve([detail([read])])).items();
      assert.equal(await ok("grantfixture.item.covers", { id: wide.id, act: read, target: sheet.id }), true);
      assert.equal(await ok("grantfixture.item.covers", { id: wide.id, act: read, target: privateFolder.id }), false);
    });
    await t.test("a folder covers later files until they move out", async () => {
      const drive = await ok("drive.folder.create", { name: "Shared", project: true });
      const subfolder = await ok("drive.folder.create", { name: "Reports", folder: drive.id });
      const items = await (await approve([detail([read], drive.id), detail([read], subfolder.id)])).items();
      const file = await ok("office.document.create", { kind: "sheet", name: "Later", folder: subfolder.id });
      const covers = (id: string) => ok("grantfixture.item.covers", { id, target: file.id, act: read });
      for (const item of items) assert.equal(await covers(item.id), true);
      await ok("drive.file.update", { id: file.id, folder: folder.id });
      for (const item of items) assert.equal(await covers(item.id), false);
    });
    await t.test("a duration above the administrator's limit is refused", async () => {
      const asked = await request([detail([read])]);
      const changed = await ok("admin.setting.change", { key: "identity.grantAppRules", value: [`${asked.app} P1D P7D false`], expectedVersion: channel === "HTTP" ? 0 : 1 });
      assert.ok(changed);
      const refused = await asked.approval(["P30D"]);
      assert.equal(refused.status, 403);
      assert.equal(refused.body.code, "forbidden");
      assert.match(refused.body.message, /P7D/);
      assert.deepEqual(await asked.items(), []);
    });
    await t.test("once can be marked used only once", async () => {
      const asked = await approve([detail([read])], ["once"]);
      const [item] = await asked.items();
      assert.equal(await ok("grantfixture.item.touch", { id: item.id }), true);
      assert.equal(await ok("grantfixture.item.touch", { id: item.id }), false);
      const [spent] = await asked.items();
      assert.ok(spent.usedAt);
      assert.equal(spent.revokedAt, spent.usedAt);
    });
    await t.test("narrowing cannot widen actions, end or confirmation", async () => {
      const asked = await approve([detail([read, edit])]);
      const [item] = await asked.items();
      const changes = { id: item.id, acts: [read], expiresAt: item.expiresAt! - 1, confirm: true };
      assert.deepEqual(await ok(narrow, changes), { ...item, ...changes });
      for (const wider of [{ acts: [read, edit] }, { expiresAt: item.expiresAt }, { confirm: false }]) {
        assert.equal((await invoke(narrow, { id: item.id, ...wider })).error.code, "forbidden");
      }
      assert.deepEqual(await asked.items(), [{ ...item, ...changes }]);
    });
    await t.test("a request for scopes alone is offered one wide item, which the person may leave out or take back (AGP-023)", async () => {
      const grantType = "urn:ietf:params:oauth:grant-type:device_code";
      const form = { "content-type": "application/x-www-form-urlencoded" };
      const begin = async (app?: string) => {
        app ??= (await api.call("POST", "/workspace-api/oauth/register", { client_name: "Scopes only", grant_types: [grantType, "refresh_token"] })).body.client_id as string;
        const device = await api.call("POST", "/workspace-api/oauth/device", api.form({ client_id: app, scope: "read write" }), form);
        assert.equal(device.status, 200, JSON.stringify(device.body.error_description));
        const code = { userCode: device.body.user_code };
        const view = (await api.call("POST", "/workspace-api/oauth/request", code, person)).body;
        const answer = (selected?: { index: number; duration: GrantDuration }[]) => api.call("POST", "/workspace-api/oauth/consent",
          { ...code, approve: true, account: view.person.id, workspace: view.workspace.id, ...(selected && { selected }) }, person);
        const token = async () => bearer((await api.token({ grant_type: grantType, client_id: app!, device_code: device.body.device_code })).body.access_token);
        return { app, view, answer, token };
      };
      const live = async (app: string): Promise<GrantItem[]> => (await ok(list, { app }) as GrantItem[]).filter(item => item.revokedAt === undefined);
      const asks = async (headers: Record<string, string>) => (await invoke("drive.file.list", {}, headers)).error?.detail?.resolution;

      // The page is told of the item and the durations the organization offers for it; no item was named.
      const first = await begin();
      assert.equal(first.view.items, undefined);
      assert.deepEqual(first.view.everything, { choices: ["once", "P1D", "P7D", "P30D", "P90D"], duration: "P30D" });
      // Left out: the app is connected with no item, and each call is told to ask the person.
      assert.equal((await first.answer([])).status, 200);
      const unticked = await first.token();
      assert.deepEqual(await live(first.app), []);
      assert.equal(await asks(unticked), "approve_yourself");

      // Asked again and kept, for a time within the organization's limit and for no other item.
      const second = await begin(first.app);
      assert.equal((await second.answer([{ index: 0, duration: "until_revoked" }])).status, 403);
      assert.equal((await second.answer([{ index: 1, duration: "P7D" }])).status, 400);
      assert.equal((await second.answer([{ index: 0, duration: "P7D" }])).status, 200);
      const [item] = await live(first.app);
      assert.deepEqual([item.acts, item.resource, item.expiresAt! - item.createdAt], [["*"], { kind: "*" }, 7 * 86_400_000]);
      assert.equal(await asks(unticked), undefined, "the item is the grant's, whichever token the app holds");

      // Asked once more and unticked: the item that stood is taken back.
      const third = await begin(first.app);
      assert.equal((await third.answer([])).status, 200);
      assert.deepEqual(await live(first.app), []);
      assert.equal(await asks(unticked), "approve_yourself");

      // An answer that says nothing about the item, as a program's own approval does, takes the default duration.
      const plain = await begin();
      assert.equal((await plain.answer()).status, 200);
      const [given] = await live(plain.app);
      assert.deepEqual([given.acts, given.resource, given.expiresAt! - given.createdAt], [["*"], { kind: "*" }, 30 * 86_400_000]);
      // A request that names its items is told of no wide item.
      const named = await request([detail([read])]);
      assert.deepEqual(await live(named.app), []);
      const described = await api.call("POST", "/workspace-api/oauth/device", api.form({ client_id: named.app, scope: "read", authorization_details: JSON.stringify([detail([read])]) }), form);
      assert.equal((await api.call("POST", "/workspace-api/oauth/request", { userCode: described.body.user_code }, person)).body.everything, undefined);
    });
    await t.test("a second organization sees no items", async () => {
      const asked = await approve([detail([read])]);
      const items = await asked.items();
      assert.deepEqual(await ok("identity.grant.item.list", { grant: items[0].grant }), items);
      assert.deepEqual(await ok(list, { app: asked.app }, neighbor), []);
      assert.equal((await invoke("identity.grant.item.list", { grant: items[0].grant }, neighbor)).error.code, "not_found");
    });
  });
});
