import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { test } from "node:test";
import { toolName } from "@open-workspace/core/capability";
import { appAudience, embedRoutes, type AppEmbedSession } from "@open-workspace/core/embedding";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer, bearer, type Headers } from "./testing.ts";

/*
 * The embedded editor for apps (K5, MOD-02): a native app signed in for a person (K1) creates a short-lived session
 * for one file and opens the page's mobile editor with it in a WebView. The app's own token does the asking; the
 * session it gets opens that file and nothing else, with what the person may do there, and ends with the app's grant.
 */

const SESSION = "identity.embed.session.create";

for (const kind of ["sqlite", "postgres"] as const) {
  test(`${kind}: an app opens, edits and saves a document without a browser session (K5)`, async t => {
    const postgres = kind === "postgres" ? await startTestPostgres() : undefined;
    const url = await postgres?.database();
    const { person, capability, call, app, mcp, database } = await accountsServer(t, { ...(url ? { WORKSPACE_DATABASE: kind, WORKSPACE_DATABASE_URL: url } : {}), WORKSPACE_WORKER: "embedded" });
    if (postgres) t.after(() => postgres.stop());
    const ada = await person("ada", "owner"), grace = await person("grace", "member");
    const phone = await app("Workspace for iPhone", ada);
    const open = (input: object, headers: Headers = phone.headers) => capability(SESSION, input, headers);
    const webView = (session: AppEmbedSession) => ({ ...bearer(session.token), "x-workspace-embed-audience": session.audience });

    const file = (await capability("office.document.create", { kind: "sheet", name: "Field report", rows: [["Count"], [1]] }, ada)).body;
    assert.ok(file.id, JSON.stringify(file));
    const other = (await capability("office.document.create", { kind: "sheet", name: "Not for the app" }, ada)).body;

    // Only an app's token asks: the person's browser session is not one, and a portal's capability takes no app.
    assert.equal((await open({ fileId: file.id }, ada)).status, 403);
    assert.equal((await capability("workspace.embed.issue", { audience: appAudience(phone.client), entry: "editor", access: "edit", resourceIds: [file.id] }, phone.headers)).status, 400);
    assert.equal((await open({ fileId: file.id }, { ...phone.headers, "idempotency-key": "again" })).status, 400);

    // The session needs no portal origin in the organization's settings: the app's grant stands for it.
    const created = await open({ fileId: file.id });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    const session = created.body as AppEmbedSession;
    assert.deepEqual({ entry: session.entry, access: session.access, audience: session.audience, page: session.page },
      { entry: "editor", access: "edit", audience: appAudience(phone.client), page: embedRoutes.app });
    assert.match(session.token, /^owe_/);
    assert.ok(session.expiresAt > Date.now() && session.expiresAt <= Date.now() + 600_000);
    const headers = webView(session);

    // The WebView sees that file, for editing, and nothing else: no cookie, no other route, no listing of Drive.
    const view = await call("GET", embedRoutes.session, undefined, headers);
    assert.equal(view.status, 200, JSON.stringify(view.body));
    assert.deepEqual(view.body, { entry: "editor", access: "edit", workspace: "default", resources: [{ id: file.id, name: "Field report", kind: "sheet" }] });
    assert.equal(view.headers["cache-control"], "no-store");
    assert.equal((await call("GET", embedRoutes.session, undefined, { ...headers, "x-workspace-embed-audience": "https://portal.example" })).status, 403);
    assert.equal((await call("GET", embedRoutes.session, undefined, { ...headers, "x-workspace-embed-audience": appAudience("another-app") })).status, 403);
    assert.equal((await capability("drive.file.list", {}, headers)).status, 401);
    assert.equal((await call("GET", "/workspace-api/files", undefined, headers)).status, 401);
    assert.equal((await call("GET", `/workspace-api/files/${other.id}`, undefined, headers)).status, 401);
    assert.equal((await capability(SESSION, { fileId: other.id }, headers)).status, 401);

    // It reads, edits and saves through the embedded endpoints, as W10's frame does.
    const content = (await call("GET", embedRoutes.content, undefined, headers)).body;
    assert.equal(content.writeMode, "mutations");
    const sheet = content.snapshot.sheetOrder[0];
    const edit = { changeId: randomUUID(), base: content.revision, mutations: [{
      id: "sheet.mutation.set-range-values", params: { unitId: file.id, subUnitId: sheet, cellValue: { 1: { 0: { v: 42, t: 2 } } } },
    }] };
    const saved = await call("PUT", embedRoutes.content, edit, headers);
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.ok(saved.body.revision > content.revision);
    assert.deepEqual((await call("PUT", embedRoutes.content, edit, headers)).body, saved.body);
    const reread = (await call("GET", embedRoutes.content, undefined, headers)).body;
    assert.equal(reread.revision, saved.body.revision);
    assert.equal(reread.snapshot.sheets[sheet].cellData[1][0].v, 42);
    // A mutation aimed at another file is refused.
    const elsewhere = { changeId: randomUUID(), base: saved.body.revision, mutations: [{ id: "sheet.mutation.set-range-values", params: { unitId: other.id, subUnitId: sheet, cellValue: {} } }] };
    assert.equal((await call("PUT", embedRoutes.content, elsewhere, headers)).status, 400);

    // What the session may do is the person's role, narrowed by the app's grant.
    const viewing = (await open({ fileId: file.id, access: "read" })).body as AppEmbedSession;
    assert.equal(viewing.access, "read");
    assert.equal((await call("PUT", embedRoutes.content, { ...edit, changeId: randomUUID(), base: saved.body.revision }, webView(viewing))).status, 403);
    const reader = await app("Reader for Android", ada, "read");
    const readerSession = await open({ fileId: file.id }, reader.headers);
    assert.equal(readerSession.status, 200, JSON.stringify(readerSession.body));
    assert.equal(readerSession.body.access, "read");
    assert.equal((await open({ fileId: file.id, access: "edit" }, reader.headers)).status, 403);
    const graces = await app("Workspace for iPhone", grace, "read write", undefined, phone.client);
    assert.equal((await open({ fileId: file.id }, graces.headers)).status, 404);
    assert.equal((await capability("drive.access.grant", { id: file.id, subject: { id: "grace", kind: "user" }, role: "viewer" }, ada)).status, 200);
    const shared = await open({ fileId: file.id }, graces.headers);
    assert.equal(shared.status, 200, JSON.stringify(shared.body));
    assert.equal(shared.body.access, "read");
    assert.equal((await open({ fileId: file.id, access: "edit" }, graces.headers)).status, 403);
    assert.equal((await open({ fileId: "missing" })).status, 404);

    // Kept from tool transcripts and flows: MCP does not offer it, and a call there is refused.
    const tools = (await mcp("tools/list", {}, phone.headers)).body.result.tools as { name: string }[];
    assert.equal(tools.some((tool) => tool.name === toolName(SESSION)), false);
    const catalog = (await call("GET", "/workspace-api/capabilities", undefined, phone.headers)).body as { id: string; oneTimeResult?: boolean; channels: string[] }[];
    assert.deepEqual(catalog.filter((entry) => entry.id === SESSION).map((entry) => [entry.oneTimeResult, entry.channels]), [[true, ["http", "cli"]]]);

    // A session the store holds for an app but without that app's grant opens nothing.
    const forged = "owe_" + "A".repeat(43);
    await database.embedding.issue(createHash("sha256").update(forged).digest("hex"), {
      workspace: "default", actor: { kind: "person", id: "ada", name: "ada" }, expiresAt: Date.now() + 60_000,
      request: { audience: appAudience(phone.client), entry: "editor", access: "edit", resourceIds: [file.id] },
    });
    assert.equal((await call("GET", embedRoutes.session, undefined, { ...bearer(forged), "x-workspace-embed-audience": appAudience(phone.client) })).status, 403);

    // Taking the app's access away ends its sessions at the next request; another app's stay.
    const grant = await database.apps.grantOf("default", "ada", phone.client);
    assert.ok(grant);
    await database.apps.revokeGrant(grant.id, Date.now());
    assert.equal((await call("GET", embedRoutes.session, undefined, headers)).status, 403);
    assert.equal((await call("GET", embedRoutes.content, undefined, headers)).status, 403);
    assert.equal((await call("GET", embedRoutes.session, undefined, webView(readerSession.body))).status, 200);

    // And a session runs out by itself.
    const fleeting = (await open({ fileId: file.id, lifetimeSeconds: 1 }, reader.headers)).body as AppEmbedSession;
    const remaining = fleeting.expiresAt - Date.now();
    if (remaining >= 0) await new Promise((resolve) => setTimeout(resolve, remaining + 5));
    assert.equal((await call("GET", embedRoutes.session, undefined, webView(fleeting))).status, 401);
  });
}
