import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { authorizationDetailType, type AuthorizationDetail } from "@open-workspace/core/grant";
import { serviceAccountCapabilities, type ServiceAccountIssue } from "@open-workspace/core/service-account";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { AUDIT_LOG, type AuditRecord } from "@open-workspace/server-core/audit";
import { IDENTITY } from "@open-workspace/server-core/identity";
import type { ServerModule } from "@open-workspace/server-core/module";
import { MENTION_TASK_RECORD, TASK_BEARER } from "@open-workspace/server-core/task-credentials";
import { installed } from "./modules.ts";
import { withoutTaskProviders } from "./task-stand-in.testing.ts";
import { accountsServer, almostNothing, bearer, type Headers } from "./testing.ts";

/*
 * One decision for every way in (AGP-070): the page's routes are a person's own session's. A program, an app acting
 * for a person or a service account, is refused on them, except on a route that says which capability it stands for,
 * where the pipeline's own admission decides the call and records it before the route answers.
 */

const item = (id: string | undefined, ...actions: string[]): AuthorizationDetail =>
  ({ type: authorizationDetailType, actions, resource: { kind: "drive.file", ...(id ? { id } : {}) } });

for (const engine of ["sqlite", "postgres"] as const) test(engine + ": a program on the page's routes is decided by the pipeline or refused (AGP-070)", async t => {
  const postgres = engine === "postgres" ? await startTestPostgres() : undefined;
  if (postgres) t.after(() => postgres.stop());
  let failing = false;
  const tasks = new Map<string, { task: string; grant: string }>();
  const fixture: ServerModule = {
    manifest: { id: "routefixture", platform: 1, version: "1", requires: [AUDIT_LOG, IDENTITY], provides: [TASK_BEARER, MENTION_TASK_RECORD] },
    start(_context, services) {
      const audit = services.get(AUDIT_LOG);
      const add = audit.add.bind(audit);
      audit.add = async (record, options) => { if (failing) throw new Error("The audit store is out of reach."); return add(record, options); };
      const identity = services.get(IDENTITY);
      services.provide(TASK_BEARER, async request => {
        const held = tasks.get(request.headers.authorization?.split(" ")[1] ?? "");
        const principal = held && await identity.delegation!(held.grant, { id: "member", name: "member" });
        if (held && principal?.via) return { ...principal, via: { ...principal.via, task: held.task } };
      });
      services.provide(MENTION_TASK_RECORD, async () => undefined);
      return {};
    },
  };
  const api = await accountsServer(t, {
    WORKSPACE_DATABASE: engine, ...(postgres ? { WORKSPACE_DATABASE_URL: await postgres.database() } : {}),
    WORKSPACE_TESTING: "1", WORKSPACE_MODULES: "files,drive,office,admin,organization,authorization,models,copilot,routefixture",
  }, [...installed, fixture], { accounts: withoutTaskProviders });
  const owner = await api.person("owner", "owner", "default", 600_000);
  const member = await api.person("member", "member", "default", 600_000);
  const marker = "page-route-" + randomUUID();
  const sheet = async (name: string) => {
    const made = await api.capability("office.document.create", { kind: "sheet", name }, member);
    assert.equal(made.status, 200, JSON.stringify(made.body));
    assert.equal((await api.call("PUT", `/workspace-api/files/${made.body.id}/content`, { content: { marker, name }, preview: name }, member)).status, 200);
    return made.body.id as string;
  };
  const id = await sheet("Quote");
  const beside = await sheet("Beside");
  const content = (file: string) => `/workspace-api/files/${file}/content`;
  const saved = async (file: string) => JSON.stringify((await api.call("GET", content(file), undefined, member)).body);
  const rows = async (capability: string, client: string) => {
    const listed = await api.capability("admin.audit.list", { capability, limit: 200 }, owner);
    assert.equal(listed.status, 200, JSON.stringify(listed.body));
    return (listed.body as (AuditRecord & { delegation?: { client: string } })[]).filter(row => row.delegation?.client === client || row.actor.id === client).map(row => row.outcome);
  };
  const refused = (answer: { status: number; body: { code?: string; detail?: { resolution?: string; act?: string } } }, act: string) =>
    assert.deepEqual([answer.status, answer.body.code, answer.body.detail?.resolution, answer.body.detail?.act], [403, "forbidden", "approve_yourself", act]);

  await t.test("an app with one unrelated item reads no content, lists no files and saves nothing through the routes", async () => {
    const app = await api.app("Unrelated", member, almostNothing);
    refused(await api.call("GET", content(id), undefined, app.headers), "read");
    refused(await api.call("GET", "/workspace-api/files", undefined, app.headers), "reach");
    refused(await api.call("GET", `/workspace-api/files/${id}`, undefined, app.headers), "read");
    refused(await api.call("PUT", content(id), { content: { changed: true }, preview: "Changed" }, app.headers), "edit");
    assert.ok((await saved(id)).includes(marker), "nothing was saved");
    // The same refusal as the capability's own, from the same decision, and each one recorded.
    refused(await api.capability("drive.file.read", { id }, app.headers), "read");
    assert.deepEqual(await rows("drive.file.read", app.client), ["forbidden", "forbidden", "forbidden"]);
    assert.deepEqual(await rows("drive.file.list", app.client), ["forbidden"]);
    assert.deepEqual(await rows("drive.file.update", app.client), ["forbidden"]);
    // A route that stands for no capability is the page's: the refusal names what a program calls instead.
    for (const [method, path, payload, instead] of [
      ["PATCH", `/workspace-api/files/${id}`, { name: "Renamed by the app" }, "drive.file.update"], ["DELETE", `/workspace-api/files/${id}`, undefined, "drive.file.trash"],
      ["POST", `/workspace-api/files/${id}/copy`, { name: "Copy" }, "drive.file.copy"], ["POST", "/workspace-api/files", { kind: "folder", name: "By the app", parentId: null }, "drive.folder.create"],
    ] as const) {
      const answer = await api.call(method, path, payload, app.headers);
      assert.deepEqual([answer.status, answer.body.code, answer.body.hintCapabilities], [403, "forbidden", [instead]], `${method} ${path}`);
    }
    const mine = (await api.call("GET", "/workspace-api/files", undefined, member)).body as { name: string }[];
    assert.deepEqual(mine.map(file => file.name).sort(), ["Beside", "Quote"]);
  });

  await t.test("with the items for it an app reads, lists and saves through the routes, each call recorded before it is answered", async () => {
    const app = await api.app("Editor", member, { items: [item(id, "read", "edit"), item(undefined, "reach")] });
    const listed = await api.call("GET", "/workspace-api/files", undefined, app.headers);
    assert.equal(listed.status, 200, JSON.stringify(listed.body));
    assert.equal((await api.call("GET", `/workspace-api/files/${id}`, undefined, app.headers)).body.name, "Quote");
    const read = await api.call("GET", content(id), undefined, app.headers);
    assert.equal(read.status, 200);
    assert.ok(JSON.stringify(read.body).includes(marker));
    assert.equal((await api.call("PUT", content(id), { content: { marker, by: "app" }, preview: "By the app" }, app.headers)).status, 200);
    assert.ok((await saved(id)).includes("\"by\":\"app\""));
    assert.deepEqual(await rows("drive.file.list", app.client), ["done"]);
    assert.deepEqual(await rows("drive.file.read", app.client), ["done", "done"]);
    assert.deepEqual(await rows("drive.file.update", app.client), ["done"]);
    assert.deepEqual(await rows("drive.file.download", app.client), ["done"], "the copy that left is recorded as a download as well");
    // The item is on one file: the one beside it stays refused, read or saved.
    refused(await api.call("GET", content(beside), undefined, app.headers), "read");
    refused(await api.call("PUT", content(beside), { content: {}, preview: "" }, app.headers), "edit");
    // Where the record cannot be written, the route answers nothing and does nothing.
    failing = true;
    try {
      for (const answer of [await api.call("GET", content(id), undefined, app.headers), await api.call("GET", "/workspace-api/files", undefined, app.headers),
        await api.call("PUT", content(id), { content: { unrecorded: true }, preview: "Unrecorded" }, app.headers)]) {
        assert.deepEqual([answer.status, answer.body.code], [503, "unavailable"]);
        assert.ok(!JSON.stringify(answer.body).includes(marker));
      }
      // A person's own session is not held to it, here or anywhere on the page's routes.
      assert.equal((await api.call("GET", content(id), undefined, member)).status, 200);
      assert.equal((await api.call("PATCH", `/workspace-api/files/${beside}`, { name: "Beside, renamed" }, member)).status, 200);
    } finally { failing = false; }
    assert.ok(!(await saved(id)).includes("unrecorded"), "a save that could not be recorded was not made");
    assert.deepEqual((await rows("drive.file.update", app.client)).sort(), ["done", "forbidden"], "the one save and the one refused beside it, nothing unrecorded");
  });

  await t.test("a service account and a task's credential are held to the same", async () => {
    const issued = await api.capability(serviceAccountCapabilities.create.id, { name: "Reporter", purpose: "Read one sheet", responsible: "owner" }, owner);
    assert.equal(issued.status, 200, JSON.stringify(issued.body));
    const { account, credential } = issued.body as ServiceAccountIssue;
    const service: Headers = bearer((await api.token({ grant_type: "client_credentials", client_id: account.id, client_secret: credential.secret! })).body.access_token);
    // Without access of its own the file is not there for it; an undeclared route is not for it at all.
    assert.equal((await api.call("GET", content(id), undefined, service)).status, 404);
    const page = await api.call("PATCH", `/workspace-api/files/${id}`, { name: "By the account" }, service);
    assert.deepEqual([page.status, page.body.code, page.body.hintCapabilities], [403, "forbidden", ["drive.file.update"]]);
    assert.equal((await api.capability("drive.access.grant", { id, subject: { kind: "user", id: account.id }, role: "viewer" }, member)).status, 200);
    const read = await api.call("GET", content(id), undefined, service);
    assert.equal(read.status, 200, JSON.stringify(read.body));
    assert.ok(JSON.stringify(read.body).includes(marker));
    // A viewer saves nothing: the same access decides as for its capability calls.
    assert.equal((await api.call("PUT", content(id), { content: {}, preview: "" }, service)).status, 403);
    assert.ok((await saved(id)).includes(marker));
    assert.deepEqual((await rows("drive.file.read", account.id)).sort(), ["done", "not_found"]);
    failing = true;
    try { assert.equal((await api.call("GET", content(id), undefined, service)).status, 503); } finally { failing = false; }

    // A task's credential is taken only where its reach is checked: the capabilities, never the page's routes.
    const app = await api.app("Connector", member, { items: [item(id, "read")] });
    const grant = (await api.database.apps.grantsOf("member")).find(entry => entry.grant.clientId === app.client)!.grant.id;
    const token = randomUUID();
    tasks.set(token, { task: randomUUID(), grant });
    assert.equal((await api.call("GET", content(id), undefined, bearer(token))).status, 401);
    assert.equal((await api.call("GET", "/workspace-api/files", undefined, bearer(token))).status, 401);
    // Through the capability it is refused too, having no live task record here: outside its reach.
    const viaCapability = await api.capability("drive.file.read", { id }, bearer(token));
    assert.deepEqual([viaCapability.status, viaCapability.body.detail?.resolution], [403, "approve_yourself"]);
  });
});
