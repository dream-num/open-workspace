import assert from "node:assert/strict";
import { test } from "node:test";
import { embedRoutes, type EmbedRequest } from "@open-workspace/core/embedding";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { installed } from "./server.ts";
import { accountsServer, bearer, type Headers } from "./testing.ts";

const audience = "https://portal.example";
for (const kind of ["sqlite", "postgres"] as const) {
  test(`${kind}: a portal uses current file permissions and a short-lived session for one audience (AT-02)`, async t => {
    const postgres = kind === "postgres" ? await startTestPostgres() : undefined;
    const url = await postgres?.database();
    const { person, capability, call, app, database } = await accountsServer(t, url ? { WORKSPACE_DATABASE: kind, WORKSPACE_DATABASE_URL: url } : {});
    if (postgres) t.after(() => postgres.stop());
    const ada = await person("ada", "owner"), grace = await person("grace", "member");
    const issue = (input: EmbedRequest, headers: Headers = ada) => capability("workspace.embed.issue", input, headers);
    const frame = (token: string) => ({ ...bearer(token), "x-workspace-embed-audience": audience });
    const select = (resourceIds: string[]): EmbedRequest => ({ audience, entry: "picker", access: "read", resourceIds });
    const allow = (value: string[], expectedVersion: number) => capability("admin.setting.change", { key: "workspace.embedOrigins", value, expectedVersion }, ada);

    assert.equal((await issue(select([]))).status, 403);
    assert.equal((await allow(["*"], 0)).status, 400);
    assert.equal((await allow([audience], 0)).status, 200);
    const fleeting = await issue({ ...select([]), lifetimeSeconds: 1 });
    assert.equal(fleeting.status, 200);
    assert.equal((await issue(select([]), { ...ada, "idempotency-key": "new-frame" })).status, 400);
    const file = (await capability("office.document.create", { kind: "sheet", name: "A budget", rows: [["Value"], [5]] }, ada)).body;
    assert.ok(file.id, JSON.stringify(file));
    const editor: EmbedRequest = { entry: "editor", access: "edit", resourceIds: [file.id], audience };
    const shared = { id: file.id, subject: { id: "grace", kind: "user" } };
    assert.equal((await issue(select([file.id]), grace)).status, 404);
    assert.equal((await capability("drive.access.grant", { ...shared, role: "viewer" }, ada)).status, 200);
    const named = await issue(select([file.id]), grace);
    assert.equal(named.status, 200);
    const picked = frame(named.body.token);
    assert.equal((await call("GET", embedRoutes.session, undefined, grace)).status, 401);
    assert.equal((await call("GET", embedRoutes.session, undefined, { ...picked, "x-workspace-embed-audience": "https://other.example" })).status, 403);
    const summary = await call("GET", embedRoutes.session, undefined, picked);
    assert.deepEqual(summary.body.resources, [{ id: file.id, kind: "sheet", name: "A budget" }]);
    assert.equal(summary.headers["cache-control"], "no-store");
    assert.equal((await call("GET", embedRoutes.content, undefined, picked)).status, 403);
    assert.equal((await capability("drive.file.list", {}, picked)).status, 401);
    assert.equal((await issue(editor, grace)).status, 403);

    const editorGrant = await issue(editor);
    assert.equal(editorGrant.status, 200);
    const writable = frame(editorGrant.body.token);
    const content = (await call("GET", embedRoutes.content, undefined, writable)).body;
    assert.equal(content.writeMode, "mutations");
    const sheet = content.snapshot.sheetOrder[0];
    const changed = await call("PUT", embedRoutes.content, { base: content.revision, mutations: [{
      id: "sheet.mutation.set-range-values", params: { unitId: file.id, subUnitId: sheet, cellValue: { 1: { 0: { v: 12, t: 2 } } } },
    }] }, writable);
    assert.equal(changed.status, 200, JSON.stringify(changed.body));
    assert.ok(changed.body.revision > content.revision);
    const reread = (await call("GET", embedRoutes.content, undefined, writable)).body;
    assert.equal(reread.snapshot.sheets[sheet].cellData[1][0].v, 12);
    const reader = frame((await issue({ ...editor, access: "read" }, grace)).body.token);
    assert.equal((await call("PUT", embedRoutes.content, { base: reread.revision, snapshot: {} }, reader)).status, 403);
    assert.equal((await capability("drive.access.revoke", shared, ada)).status, 200);
    assert.deepEqual((await call("GET", embedRoutes.session, undefined, picked)).body.resources, []);
    assert.equal((await call("GET", embedRoutes.content, undefined, reader)).status, 404);

    const readonlyApp = await app("Portal reports", ada, "read");
    assert.equal((await issue(editor, readonlyApp.headers)).status, 403);
    const delegated = frame((await issue(select([file.id]), readonlyApp.headers)).body.token);
    assert.equal((await call("GET", embedRoutes.session, undefined, delegated)).status, 200);
    const grant = await database.apps.grantOf("default", "ada", readonlyApp.client);
    assert.ok(grant);
    await database.apps.revokeGrant(grant.id, Date.now());
    assert.equal((await call("GET", embedRoutes.session, undefined, delegated)).status, 403);
    const remaining = fleeting.body.expiresAt - Date.now();
    if (remaining >= 0) await new Promise(resolve => setTimeout(resolve, remaining + 5));
    assert.equal((await call("GET", embedRoutes.session, undefined, frame(fleeting.body.token))).status, 401);
    assert.equal((await allow([], 1)).status, 200);
    assert.equal((await call("GET", embedRoutes.content, undefined, writable)).status, 403);
  });
}

for (const kind of ["sqlite", "postgres"] as const) {
  test(`${kind}: an embedded editor without collaboration checks the saved base and keeps the first edit`, async t => {
    const postgres = kind === "postgres" ? await startTestPostgres() : undefined;
    const url = await postgres?.database();
    const { capability, call, person } = await accountsServer(t, url ? { WORKSPACE_DATABASE: kind, WORKSPACE_DATABASE_URL: url } : {},
      installed.filter(module => module.manifest.id !== "exchange"));
    if (postgres) t.after(() => postgres.stop());
    const owner = await person("owner", "owner");
    assert.equal((await capability("admin.setting.change", { key: "workspace.embedOrigins", expectedVersion: 0, value: [audience] }, owner)).status, 200);
    const made = await capability("office.document.create", { kind: "sheet", name: "Independent", rows: [["Start"]] }, owner);
    assert.equal(made.status, 200, JSON.stringify(made.body));
    const { id } = made.body;
    const grant = await capability("workspace.embed.issue", { audience, entry: "editor", access: "edit", resourceIds: [id] }, owner);
    assert.equal(grant.status, 200);
    const headers = { ...bearer(grant.body.token), "x-workspace-embed-audience": audience };
    const content = (await call("GET", embedRoutes.content, undefined, headers)).body;
    assert.equal(content.writeMode, "snapshot");
    const snapshot = content.snapshot, sheet = snapshot.sheetOrder[0];
    snapshot.sheets[sheet].cellData[0][0].v = "First edit";
    const saved = await call("PUT", embedRoutes.content, { snapshot, base: content.revision }, headers);
    assert.equal(saved.status, 200);
    snapshot.sheets[sheet].cellData[0][0].v = "Stale edit";
    assert.equal((await call("PUT", embedRoutes.content, { snapshot, base: content.revision }, headers)).status, 409);
    const current = (await call("GET", embedRoutes.content, undefined, headers)).body;
    assert.equal(current.revision, saved.body.revision);
    assert.equal(current.snapshot.sheets[sheet].cellData[0][0].v, "First edit");
  });
}
