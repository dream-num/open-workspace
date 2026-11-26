import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { after, before, beforeEach, test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { CONTENT_KIND, routes } from "@open-workspace/core/api";
import { removeTestDirectory } from "@open-workspace/database/testing/directory";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * AT-15 through the server as it is put together, over HTTP and over MCP, on SQLite and on PostgreSQL (W11; NC-01,
 * NC-04, CON-01 to CON-03): a read-only Nextcloud file is opened; read-only and sharing limits are kept, and a forged
 * userId has no effect.
 *
 * Nextcloud is the stand-in of tests/support/nextcloud-server.mjs, a process of its own on this machine, which the
 * server reaches over plain HTTP because it runs for the tests (WORKSPACE_TESTING). It keeps every request it was
 * sent with who signed in, which is how the tests show whose name the server acted in. Three members: Ada, who
 * connects Nextcloud's alice; Grace, who connects bob; Lin, who connects nobody.
 */

const root = fileURLToPath(new URL("../../../", import.meta.url));
let standIn: { address: string; stop(): void };
before(async () => {
  const child = spawn(process.execPath, [join(root, "tests/support/nextcloud-server.mjs")], { stdio: ["ignore", "pipe", "inherit"] });
  const line = await new Promise<string>((resolve) => createInterface({ input: child.stdout! }).once("line", resolve));
  standIn = { address: `http://127.0.0.1:${(JSON.parse(line) as { port: number }).port}`, stop: () => child.kill() };
});
after(() => standIn.stop());
const control = async (path: string, input?: object) =>
  (await fetch(`${standIn.address}/__stand-in${path}`, input ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input) } : undefined)).json();
beforeEach(() => control("/reset", {}));
interface Seen { method: string; path: string; query: string; account: string | null; login: string | null }
const seen = () => control("/requests") as Promise<Seen[]>;

type Result = { isError?: boolean; content: { type: string; text: string }[]; structuredContent?: Record<string, unknown> };
type Entry = { id: string; name: string; kind: string; role: string; source?: { provider: string; id: string; path?: string }; capabilities: Record<string, boolean>; starred?: boolean };
const ALICE = "alice-app-password";
const noDownload = JSON.stringify([{ scope: "permissions", key: "download", value: false }]);

function scenario(name: string, run: (context: TestContext, variables: Record<string, string>) => Promise<void>) {
  for (const kind of ["sqlite", "postgres"]) {
    test(`${name} (${kind})`, async (context) => {
      const pg = kind === "postgres" ? await startTestPostgres() : undefined;
      const directory = mkdtempSync(join(tmpdir(), "workspace-nextcloud-tests-"));
      try {
        await run(context, { WORKSPACE_DATA: directory, WORKSPACE_DATABASE: kind, WORKSPACE_TESTING: "1", ...(pg && { WORKSPACE_DATABASE_URL: await pg.database() }) });
      } finally {
        if (pg) context.after(() => pg.stop());
        context.after(() => removeTestDirectory(directory));
      }
    });
  }
}

/** The server with an organization whose Nextcloud is the stand-in, Ada and Grace connected, and an app signed in for each of them. */
async function workspace(context: TestContext, variables: Record<string, string>) {
  const server = await accountsServer(context, variables);
  const { capability, mcp, person, app } = server;
  const olive = await person("olive", "owner");
  const [ada, grace, lin] = [await person("ada", "member"), await person("grace", "member"), await person("lin", "member")];
  const setAddress = async (value: string) => {
    const own = ((await capability("admin.setting.list", { scope: "organization" }, olive)).body as { key: string; own?: { version: number } }[]).find((setting) => setting.key === "nextcloud.address")!.own;
    return capability("admin.setting.change", { key: "nextcloud.address", value, expectedVersion: own?.version ?? 0 }, olive);
  };
  assert.equal((await setAddress(`${standIn.address}/`)).status, 200);
  const connected = await capability("nextcloud.account.connect", { login: "alice", appPassword: ALICE }, ada);
  assert.deepEqual([connected.status, connected.body], [200, { configured: true, address: standIn.address, connected: true, account: "alice", name: "Alice Adams" }]);
  assert.equal((await capability("nextcloud.account.connect", { login: "bob", appPassword: "bob-app-password" }, grace)).status, 200);
  const adaApp = (await app("Ada's assistant", ada)).headers;
  const graceApp = (await app("Grace's assistant", grace)).headers;
  const tool = async (who: Headers, name: string, input: object) => (await mcp("tools/call", { name, arguments: input }, who)).body.result as Result;
  const told = (result: Result) => { assert.ok(!result.isError, result.content[0]?.text); return JSON.parse(result.content[0].text) as unknown; };
  /** What drive.file.read answers over HTTP: the file's text, or the refusal's code. */
  const read = async (who: Headers, id: string, more: object = {}) => {
    const { body } = await capability("drive.file.read", { id, ...more }, who);
    return typeof body === "string" ? JSON.parse(body) as string : (body as { code: string }).code;
  };
  /** Every tool an app is offered, through all the pages of the list. */
  const toolsOf = async (who: Headers) => {
    const found: { name: string; inputSchema: { properties?: Record<string, unknown> } }[] = [];
    let cursor: string | undefined;
    do {
      const { result } = (await mcp("tools/list", cursor ? { cursor } : {}, who)).body;
      found.push(...result.tools);
      cursor = result.nextCursor;
    } while (cursor);
    return found;
  };
  return { ...server, olive, ada, grace, lin, adaApp, graceApp, tool, told, read, toolsOf, setAddress };
}

scenario("a Nextcloud file is mounted and opened read-only, by the page's route, over HTTP and over MCP (AT-15, NC-01)", async (context, variables) => {
  const { capability, call, mcp, ada, lin, adaApp, tool, told, read, toolsOf } = await workspace(context, variables);

  // What there is to mount from, and whether one's own account is connected: Lin's is not.
  const supports = { read: true, write: false, conditionalWrite: false, locks: false, versions: false, shares: false, events: false, atomicMove: false };
  assert.deepEqual((await capability("drive.source.list", {}, ada)).body, [{ provider: "nextcloud", name: "Nextcloud", supports, connected: true, account: "alice" }]);
  assert.deepEqual(told(await tool(adaApp, "drive_source_list", {})), [{ provider: "nextcloud", name: "Nextcloud", supports, connected: true, account: "alice" }]);
  assert.deepEqual((await capability("drive.source.list", {}, lin)).body, [{ provider: "nextcloud", name: "Nextcloud", supports, connected: false }]);
  assert.deepEqual((await capability("nextcloud.account.get", {}, lin)).body, { configured: true, address: standIn.address, connected: false });
  assert.equal((await capability("drive.source.browse", { provider: "nextcloud" }, lin)).body.code, "not_configured");
  // An app password is a person's own to give: agents are not offered the way to connect, and a call to it is refused.
  const tools = (await toolsOf(adaApp)).map(({ name }) => name);
  for (const name of ["drive_source_list", "drive_source_browse", "drive_source_mount", "drive_source_unmount", "nextcloud_account_get"]) assert.ok(tools.includes(name), name);
  assert.ok(!tools.includes("nextcloud_account_connect") && !tools.includes("nextcloud_account_disconnect"));
  const viaMcp = (await mcp("tools/call", { name: "nextcloud_account_connect", arguments: { login: "alice", appPassword: ALICE } }, adaApp)).body;
  assert.ok(viaMcp.error || viaMcp.result?.isError, "connecting is not a tool");

  // Browsing shows the folder as alice sees it in Nextcloud; nothing is copied.
  const reports = (await capability("drive.source.browse", { provider: "nextcloud", folder: "Reports" }, ada)).body as { id: string; path: string; name: string; allowed: { read: boolean } }[];
  assert.deepEqual(reports.map(({ id, path, name, allowed }) => ({ id, path, name, read: allowed.read })), [{ id: "11", path: "Reports/Q3 notes.md", name: "Q3 notes.md", read: true }]);
  assert.deepEqual((told(await tool(adaApp, "drive_source_browse", { provider: "nextcloud", folder: "Reports" })) as { name: string }[]).map(({ name }) => name), ["Q3 notes.md"]);

  // Mounted over HTTP: an entry of Ada's that names the source, with the viewer's role and nothing but reading allowed.
  const mounted = await capability("drive.source.mount", { provider: "nextcloud", path: "Reports/Q3 notes.md" }, ada);
  assert.equal(mounted.status, 200, JSON.stringify(mounted.body));
  const notes = mounted.body as Entry;
  assert.deepEqual({ name: notes.name, kind: notes.kind, role: notes.role, source: notes.source }, { name: "Q3 notes.md", kind: "upload", role: "viewer", source: { provider: "nextcloud", id: "11", path: "Reports/Q3 notes.md" } });
  assert.deepEqual(Object.entries(notes.capabilities).filter(([, allowed]) => allowed).map(([name]) => name), ["canRead"]);
  // Mounted over MCP, with the editor that opens it; a second mount of the same file is the same entry.
  const budget = told(await tool(adaApp, "drive_source_mount", { provider: "nextcloud", path: "Budget from Bob.txt", openWith: "doc" })) as Entry & { importName?: string };
  assert.deepEqual({ name: budget.name, kind: budget.kind, importName: budget.importName, source: budget.source }, { name: "Budget from Bob", kind: "doc", importName: "Budget from Bob.txt", source: { provider: "nextcloud", id: "21", path: "Budget from Bob.txt" } });
  assert.equal((told(await tool(adaApp, "drive_source_mount", { provider: "nextcloud", path: "Budget from Bob.txt", openWith: "doc" })) as Entry).id, budget.id);
  assert.equal((await capability("drive.source.mount", { provider: "nextcloud", path: "Reports/Q3 notes.md" }, ada)).body.id, notes.id);
  const listed = (await capability("drive.file.list", {}, ada)).body as Entry[];
  assert.deepEqual(listed.map(({ id, source }) => [id, source?.id]).sort(), [[notes.id, "11"], [budget.id, "21"]].sort());
  // A folder is not mounted in this step, and a source this server does not have is said to be unknown.
  assert.equal((await capability("drive.source.mount", { provider: "nextcloud", path: "Reports" }, ada)).body.code, "unsupported");
  assert.equal((await capability("drive.source.mount", { provider: "dropbox", path: "x" }, ada)).body.code, "not_found");

  // Opened three ways, each asking Nextcloud as alice at that moment: the page's route, the capability, the tool.
  const page = await call("GET", routes.fileContent(notes.id), undefined, ada);
  assert.deepEqual([page.status, page.body, page.headers[CONTENT_KIND.toLowerCase()]], [200, "# Third quarter\n\nRevenue rose 12%.\n", "bytes"]);
  assert.match(String(page.headers["content-type"]), /^text\/markdown/);
  assert.equal((await call("GET", routes.fileContent(budget.id), undefined, ada)).body, "Budget: 40 000");
  assert.equal(await read(ada, notes.id), "# Third quarter\n\nRevenue rose 12%.\n");
  assert.equal((await tool(adaApp, "drive_file_read", { id: budget.id })).content[0].text, "Budget: 40 000");
  // The content is the source's, not a copy: what changes there is what opens here next.
  await control("/files", { account: "alice", path: "Reports/Q3 notes.md", text: "# Third quarter\n\nRevised.\n", contentType: "text/markdown" });
  assert.equal(await read(ada, notes.id), "# Third quarter\n\nRevised.\n");

  // Nextcloud was only ever read, and only as alice, under alice's own files.
  const requests = await seen();
  const dav = requests.filter((request) => request.path.startsWith("/remote.php/"));
  assert.ok(dav.length > 0);
  assert.deepEqual([...new Set(dav.map((request) => request.method))].sort(), ["GET", "PROPFIND"]);
  assert.deepEqual([...new Set(dav.map((request) => request.account))], ["alice"]);
  assert.ok(dav.every((request) => request.path.startsWith("/remote.php/dav/files/alice")));

  // Taking the mount off removes the workspace's entry alone; the file is still there in Nextcloud, and mounts again.
  assert.equal((await capability("drive.source.unmount", { id: "nothing" }, ada)).body.code, "not_found");
  const own = (await capability("drive.folder.create", { name: "Plans" }, ada)).body as Entry;
  assert.equal((await capability("drive.source.unmount", { id: own.id }, ada)).body.code, "invalid_input");
  assert.deepEqual(told(await tool(adaApp, "drive_source_unmount", { id: notes.id })), { removed: [notes.id] });
  assert.equal(await read(ada, notes.id), "not_found");
  assert.equal((await capability("drive.source.mount", { provider: "nextcloud", path: "Reports/Q3 notes.md" }, ada)).status, 200);
});

scenario("a mounted file only reads: every way to change, move, copy, share or hand it over is refused (AT-15, CON-01)", async (context, variables) => {
  const { capability, call, olive, ada, lin, adaApp, tool, told, read, toolsOf } = await workspace(context, variables);
  const file = (await capability("drive.source.mount", { provider: "nextcloud", path: "Budget from Bob.txt", openWith: "doc" }, ada)).body as Entry;
  const folder = (await capability("drive.folder.create", { name: "Plans" }, ada)).body as Entry;
  const why = /is kept in Nextcloud and only reads here/;

  // The capabilities, over HTTP and over MCP: rename, move, trash, restore, copy.
  const commands: [string, object][] = [
    ["drive.file.update", { id: file.id, name: "Mine now" }], ["drive.file.update", { id: file.id, folder: folder.id }],
    ["drive.file.trash", { id: file.id }], ["drive.file.restore", { id: file.id }], ["drive.file.copy", { id: file.id }],
  ];
  for (const [id, input] of commands) {
    const over = await capability(id, input, ada);
    assert.deepEqual([over.status, over.body.code], [403, "forbidden"], `${id} over HTTP`);
    assert.match(over.body.message, why, id);
    const result = await tool(adaApp, id.replaceAll(".", "_"), input);
    assert.deepEqual([result.isError, result.structuredContent?.code], [true, "forbidden"], `${id} over MCP`);
    assert.match(String(result.structuredContent?.message), why, id);
  }
  // The page's routes: save an editor's content, store bytes, rename, move, trash, delete for good, copy, convert, replace a snapshot.
  const routesRefused: ["PUT" | "PATCH" | "DELETE" | "POST", string, object | string | undefined, Headers?][] = [
    ["PUT", routes.fileContent(file.id), { content: { body: "changed" }, preview: "changed" }],
    ["PUT", routes.fileBytes(file.id), "changed", { "content-type": "application/octet-stream" }],
    ["PATCH", routes.file(file.id), { name: "Mine now" }], ["PATCH", routes.file(file.id), { parentId: folder.id }], ["PATCH", routes.file(file.id), { trashedAt: Date.now() }],
    ["PATCH", routes.file(file.id), { kind: "sheet" }], ["PATCH", routes.file(file.id), { importName: null }],
    ["DELETE", routes.file(file.id), undefined], ["POST", routes.fileCopy(file.id), { name: "A copy" }], ["POST", routes.fileConversion(file.id), { kind: "sheet" }],
    ["PUT", routes.importedSnapshot(file.id), { body: "changed" }],
  ];
  for (const [method, url, payload, headers] of routesRefused) {
    const refused = await call(method, url, payload, { ...ada, ...headers });
    assert.deepEqual([refused.status, refused.body.code], [403, "forbidden"], `${method} ${url} ${JSON.stringify(payload)}`);
  }
  // Sharing: not by its owner, not by an administrator from Admin, and it is not handed to another owner.
  const grace = { kind: "user", id: "grace" };
  assert.equal((await capability("drive.access.grant", { id: file.id, subject: grace, role: "viewer" }, ada)).body.code, "forbidden");
  assert.equal((await capability("drive.access.grant", { id: file.id, subject: { kind: "members" }, role: "viewer" }, ada)).body.code, "forbidden");
  assert.equal((await capability("drive.admin.access.grant", { id: file.id, subject: grace, role: "viewer" }, olive)).body.code, "forbidden");
  assert.equal((await capability("drive.admin.file.transfer", { id: file.id, to: "grace" }, olive)).body.code, "forbidden");
  // A catalog a browser hands over cannot bring a mount with it: the entry is stored as a file of the workspace's own.
  const taken = await call("POST", routes.catalogImport, { files: [{ id: "forged-mount", name: "Salaries", kind: "upload", parentId: null, createdAt: 1, modifiedAt: 1, source: { provider: "nextcloud", id: "51", path: "Private/Salaries.txt" } }] }, lin);
  assert.equal(taken.status, 200, JSON.stringify(taken.body));
  const [plain] = (await capability("drive.file.list", {}, lin)).body as Entry[];
  assert.deepEqual([plain.name, plain.source, plain.role], ["Salaries", undefined, "manager"], "it is a plain file of Lin's, not a mount");

  // Nothing changed: the entry is as it was, still opens, and a star, which is the person's own mark, is all that took.
  assert.equal((await capability("drive.file.update", { id: file.id, starred: true }, ada)).body.starred, true);
  const now = ((await capability("drive.file.list", {}, ada)).body as Entry[]).find((entry) => entry.id === file.id)!;
  assert.deepEqual({ name: now.name, kind: now.kind, source: now.source }, { name: "Budget from Bob", kind: "doc", source: file.source });
  assert.equal((await call("GET", routes.fileContent(file.id), undefined, ada)).body, "Budget: 40 000");
  assert.equal(told(await tool(adaApp, "drive_access_explain", { id: file.id })) !== undefined, true);
  // And nothing but reading ever reached Nextcloud.
  assert.deepEqual([...new Set((await seen()).map((request) => request.method))].sort(), ["GET", "PROPFIND"]);
});
scenario("the limits of a Nextcloud share are kept, as they are at each opening (AT-15, NC-04)", async (context, variables) => {
  const { capability, call, olive, ada, grace, lin, adaApp, graceApp, tool, read, toolsOf } = await workspace(context, variables);
  // What Nextcloud does not let alice read here is not mounted: download taken away, limits it does not state, no read permission.
  for (const path of ["Confidential plan.txt", "Unknown limits.txt", "Listed only.txt"]) {
    assert.deepEqual([(await capability("drive.source.mount", { provider: "nextcloud", path }, ada)).body.code, (await tool(adaApp, "drive_source_mount", { provider: "nextcloud", path })).structuredContent?.code], ["forbidden", "forbidden"], path);
  }
  assert.deepEqual((await seen()).filter((request) => request.method === "GET" && request.path.startsWith("/remote.php/")), [], "none of their bytes was asked for");

  const shared = (await capability("drive.source.mount", { provider: "nextcloud", path: "Budget from Bob.txt" }, ada)).body as Entry;
  assert.equal(await read(ada, shared.id), "Budget: 40 000");
  // The mount is Ada's alone. Grace, who is Nextcloud's bob and owns the file there, and Lin do not see or open Ada's entry.
  for (const other of [grace, lin]) {
    assert.deepEqual(((await capability("drive.file.list", {}, other)).body as Entry[]).filter((entry) => entry.id === shared.id), []);
    assert.equal(await read(other, shared.id), "not_found");
    assert.equal((await call("GET", routes.fileContent(shared.id), undefined, other)).status, 404);
    assert.equal((await call("GET", routes.file(shared.id), undefined, other)).status, 404);
  }
  assert.equal((await tool(graceApp, "drive_file_read", { id: shared.id })).structuredContent?.code, "not_found");

  // Bob takes downloading away in Nextcloud: the next opening is refused, by every way in. Nothing kept here stands in.
  await control("/files", { account: "alice", path: "Budget from Bob.txt", text: "Budget: 40 000", fileId: 21, owner: "bob", permissions: "SGDNV", sharePermissions: "1", shareAttributes: noDownload, deny: true,
    shares: [{ id: 5, share_type: 0, uid_owner: "bob", displayname_owner: "Bob Brown", permissions: 1, attributes: noDownload, file_source: 21, path: "/Budget from Bob.txt", item_type: "file", share_with: "alice" }] });
  assert.deepEqual([await read(ada, shared.id), (await tool(adaApp, "drive_file_read", { id: shared.id })).structuredContent?.code], ["forbidden", "forbidden"]);
  assert.equal((await call("GET", routes.fileContent(shared.id), undefined, ada)).status, 403);
  // The share's limits cannot be read: the file does not open on what was known before.
  await control("/files", { account: "alice", path: "Budget from Bob.txt", text: "Budget: 40 000", fileId: 21, owner: "bob", permissions: "SGDNV", sharePermissions: "1", shareAttributes: "[]" });
  assert.equal(await read(ada, shared.id), "Budget: 40 000");
  await control("/behavior", { sharesFail: true });
  assert.equal(await read(ada, shared.id), "unavailable");
  await control("/behavior", {});
  // Another file now at its path is not the file that was mounted, and a share taken back is gone.
  await control("/files", { account: "alice", path: "Budget from Bob.txt", text: "Something else", fileId: 77 });
  assert.equal(await read(ada, shared.id), "conflict");
  await control("/remove", { account: "alice", path: "Budget from Bob.txt" });
  assert.deepEqual([await read(ada, shared.id), (await call("GET", routes.fileContent(shared.id), undefined, ada)).status], ["not_found", 404]);

  // A file larger than the organization takes is not read into the workspace.
  await control("/files", { account: "alice", path: "Reports/Large.bin", base64: Buffer.alloc(2 * 1024 * 1024, 7).toString("base64"), contentType: "application/octet-stream" });
  const large = (await capability("drive.source.mount", { provider: "nextcloud", path: "Reports/Large.bin" }, ada)).body as Entry;
  assert.equal((await capability("admin.setting.change", { key: "files.maxUploadMegabytes", value: 1, expectedVersion: 0 }, olive)).status, 200);
  const refused = await call("GET", routes.fileContent(large.id), undefined, ada);
  assert.deepEqual([refused.status, refused.body.code], [400, "invalid_input"]);
  assert.match(refused.body.message, /larger than 1 MB/);
  assert.deepEqual((await seen()).filter((request) => request.method === "GET" && request.path.endsWith("Large.bin")), [], "its bytes were not asked for");
});

scenario("a forged user has no effect: who someone is at Nextcloud is never a parameter (AT-15, CON-03)", async (context, variables) => {
  const { capability, call, mcp, ada, lin, adaApp, tool, told, read, toolsOf } = await workspace(context, variables);
  const notes = (await capability("drive.source.mount", { provider: "nextcloud", path: "Reports/Q3 notes.md" }, ada)).body as Entry;
  await control("/requests");
  const before = (await seen()).length;

  // A capability takes no user: naming one is refused before anything runs, over HTTP and over MCP.
  const forged: [string, object][] = [
    ["drive.source.mount", { provider: "nextcloud", path: "Private/Salaries.txt", userId: "bob" }],
    ["drive.source.mount", { provider: "nextcloud", path: "Private/Salaries.txt", user: "bob", account: "bob" }],
    ["drive.source.browse", { provider: "nextcloud", folder: "Private", userId: "bob" }],
    ["drive.source.list", { userId: "bob" }],
    ["drive.source.unmount", { id: notes.id, userId: "bob" }],
    ["nextcloud.account.get", { userId: "bob" }],
  ];
  for (const [id, input] of forged) {
    const over = await capability(id, input, ada);
    assert.deepEqual([over.status, over.body.code], [400, "invalid_input"], `${id} over HTTP`);
    const result = await tool(adaApp, id.replaceAll(".", "_"), input);
    assert.deepEqual([result.isError, result.structuredContent?.code], [true, "invalid_input"], `${id} over MCP`);
  }
  assert.equal((await capability("nextcloud.account.connect", { login: "alice", appPassword: ALICE, userId: "bob" }, ada)).body.code, "invalid_input");
  assert.equal((await seen()).length, before, "none of them reached Nextcloud");

  // Where a way in does not look at extra fields at all, they change nothing: the answer is alice's, asked as alice.
  const plain = await call("GET", routes.fileContent(notes.id), undefined, ada);
  const dressed = await call("GET", `${routes.fileContent(notes.id)}?userId=bob&user=bob&account=bob&uid=bob`, undefined,
    { ...ada, "x-nextcloud-user": "bob", "x-user-id": "bob", "oc-user": "bob", "x-forwarded-user": "bob", "php-auth-user": "bob" });
  assert.deepEqual([dressed.status, dressed.body], [plain.status, plain.body]);
  assert.equal(await read(ada, notes.id, { userId: "bob" }), plain.body);
  assert.equal((await tool(adaApp, "drive_file_read", { id: notes.id, userId: "bob" })).content[0].text, plain.body);
  // Bob's files are not reached by naming them, by climbing to them, or by asking for them by Nextcloud's id.
  for (const path of ["Private/Salaries.txt", "../bob/Private/Salaries.txt", "Reports/../../bob/Private/Salaries.txt", "%2e%2e/bob/Private/Salaries.txt"]) {
    const over = (await capability("drive.source.mount", { provider: "nextcloud", path }, ada)).body.code;
    const viaTool = (await tool(adaApp, "drive_source_mount", { provider: "nextcloud", path })).structuredContent?.code;
    assert.ok(["not_found", "invalid_input"].includes(over) && over === viaTool, `${path}: ${over}, ${viaTool}`);
  }
  assert.equal((await capability("drive.source.browse", { provider: "nextcloud", folder: "../bob/Private" }, ada)).body.code, "invalid_input");
  // Signing in as bob needs bob's app password: alice's does not make Ada bob, and she stays who she was.
  assert.equal((await capability("nextcloud.account.connect", { login: "bob", appPassword: ALICE }, ada)).body.code, "invalid_input");
  assert.equal((await capability("nextcloud.account.get", {}, ada)).body.account, "alice");
  // Lin, who connected nobody, is nobody there, whatever she says and whatever she is called.
  assert.equal((await capability("drive.source.browse", { provider: "nextcloud", folder: "Reports", userId: "alice" }, lin)).body.code, "invalid_input");
  assert.equal((await capability("drive.source.browse", { provider: "nextcloud", folder: "Reports" }, lin)).body.code, "not_configured");
  assert.equal(await read(lin, notes.id), "not_found");
  const listTools = await toolsOf(adaApp);
  for (const name of ["drive_source_list", "drive_source_browse", "drive_source_mount", "drive_source_unmount"]) {
    const schema = listTools.find((entry) => entry.name === name)!.inputSchema;
    assert.deepEqual(Object.keys(schema.properties ?? {}).filter((property) => /user|account|login|uid/i.test(property)), [], `${name} takes no user`);
  }
  assert.equal(told(await tool(adaApp, "nextcloud_account_get", {})) !== undefined, true);

  // Everything Ada did reached Nextcloud as alice, under alice's own files; bob's tree was never asked for by anyone.
  const requests = await seen();
  const dav = requests.filter((request) => request.path.startsWith("/remote.php/"));
  assert.deepEqual([...new Set(dav.map((request) => request.account))], ["alice"]);
  assert.deepEqual(dav.filter((request) => !request.path.startsWith("/remote.php/dav/files/alice")), []);
  // A name such as %2e%2e was sent as the odd name it is, inside alice's files, where Nextcloud found nothing.
  assert.deepEqual(requests.filter((request) => request.path.startsWith("/remote.php/dav/files/bob") || /bob/.test(request.query)), []);
  // The one request that named bob was the sign-in with the wrong app password, which Nextcloud itself refused.
  assert.deepEqual(requests.filter((request) => request.login === "bob" && request.account === null).map((request) => request.path), ["/ocs/v2.php/cloud/user"]);
});

scenario("an app password is kept sealed and sent only where it was verified; an address that may not be reached is not (AT-15)", async (context, variables) => {
  const { capability, call, olive, ada, setAddress, read, toolsOf } = await workspace(context, variables);
  const notes = (await capability("drive.source.mount", { provider: "nextcloud", path: "Reports/Q3 notes.md" }, ada)).body as Entry;
  // The app password is in no answer and nowhere in the database but sealed.
  for (const id of ["nextcloud.account.get", "drive.source.list"]) assert.ok(!JSON.stringify((await capability(id, {}, ada)).body).includes(ALICE));
  const stored = await everyRow(variables);
  assert.ok(stored.length > 1000);
  assert.ok(!stored.includes(ALICE) && !stored.includes("bob-app-password"), "no table holds an app password as it was given");

  // Nextcloud answers with a redirect: it is not followed, so the sign-in goes nowhere else.
  await control("/behavior", { redirectTo: "http://127.0.0.1:9" });
  assert.equal(await read(ada, notes.id), "not_configured");
  await control("/behavior", {});
  await control("/reset", {});

  // The address is the administrators' to set, and takes no sign-in of its own.
  assert.equal((await capability("admin.setting.change", { key: "nextcloud.address", value: "https://cloud.example.com", expectedVersion: 1 }, ada)).status, 403);
  assert.equal((await setAddress("https://admin:secret@cloud.example.com")).body.code, "invalid_input");
  // An address of the server's own network is refused when someone connects, before any sign-in is sent.
  for (const address of ["https://169.254.169.254", "https://10.0.0.5/nextcloud", "http://cloud.example.com", "https://[::ffff:192.168.1.4]"]) {
    assert.equal((await setAddress(address)).status, 200, address);
    assert.equal((await capability("nextcloud.account.connect", { login: "alice", appPassword: ALICE }, ada)).body.code, "not_configured", address);
    // Ada's sign-in was verified at another address: it is not used for this one, and her mount does not open.
    assert.equal((await capability("nextcloud.account.get", {}, ada)).body.connected, false, address);
    assert.equal(await read(ada, notes.id), "not_configured", address);
  }
  assert.deepEqual(await seen(), [], "nothing was sent anywhere while the address was one of those");
  // Back at the address it was verified at, it works again; disconnected, the server has forgotten it.
  assert.equal((await setAddress(standIn.address)).status, 200);
  assert.equal(await read(ada, notes.id), "# Third quarter\n\nRevenue rose 12%.\n");
  assert.deepEqual((await capability("nextcloud.account.disconnect", {}, ada)).body, { configured: true, address: standIn.address, connected: false });
  assert.equal(await read(ada, notes.id), "not_configured");
  assert.equal((await call("GET", routes.fileContent(notes.id), undefined, ada)).body.code, "not_configured");
  // An organization that turns the connector off reaches Nextcloud through nothing, Drive's capabilities included.
  assert.equal((await capability("nextcloud.account.connect", { login: "alice", appPassword: ALICE }, ada)).status, 200);
  assert.equal((await capability("workspace.module.turn", { module: "nextcloud", on: false }, olive)).status, 200);
  assert.equal(await read(ada, notes.id), "not_enabled");
  assert.equal((await capability("drive.source.browse", { provider: "nextcloud" }, ada)).body.code, "not_enabled");
  assert.equal((await capability("nextcloud.account.get", {}, ada)).body.code, "not_enabled");
});

/** Every row of every table, as text: what a copy of the database would show. */
async function everyRow(variables: Record<string, string>): Promise<string> {
  if (variables.WORKSPACE_DATABASE === "postgres") {
    const { Client } = await import("pg");
    const client = new Client({ connectionString: variables.WORKSPACE_DATABASE_URL });
    await client.connect();
    try {
      const tables = (await client.query("SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'")).rows as { table_name: string }[];
      const rows = [];
      for (const { table_name: name } of tables) rows.push(JSON.stringify((await client.query(`SELECT * FROM "${name}"`)).rows));
      return rows.join("\n");
    } finally { await client.end(); }
  }
  const { default: Database } = await import("libsql");
  const db = new Database(join(variables.WORKSPACE_DATA, "workspace.sqlite"), { readonly: true });
  try {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[];
    return tables.map(({ name }) => JSON.stringify(db.prepare(`SELECT * FROM "${name}"`).all())).join("\n");
  } finally { db.close(); }
}
