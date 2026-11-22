import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { accountsServer } from "./testing.ts";

/*
 * A person's Nextcloud in the workspace, read-only (W11, AT-15; NC-01, NC-04, CON-01 to CON-03), against the stand-in
 * of tests/support: Ada connects her own account with an app password, browses and reads what it lets her, and the
 * source's limits hold: a read-only share stays read-only, a share that forbids downloading is not taken out, and a
 * user named in a request, a path that climbs out or someone else's connection change nothing.
 */

const standInPath = fileURLToPath(new URL("../../../tests/support/nextcloud-server.mjs", import.meta.url));
let nextcloud: { url: string; stop(): void };
before(async () => {
  const child = spawn(process.execPath, [standInPath], { stdio: ["ignore", "pipe", "inherit"] });
  const line = await new Promise<string>((resolve) => createInterface({ input: child.stdout! }).once("line", resolve));
  nextcloud = { url: `http://127.0.0.1:${(JSON.parse(line) as { port: number }).port}`, stop: () => child.kill() };
});
after(() => nextcloud?.stop());

const asked = async () => (await (await fetch(`${nextcloud.url}/_stand-in/requests`)).json()) as { method: string; path: string; login: string }[];

test("AT-15: a read-only Nextcloud file is opened, its limits hold, and a forged user changes nothing", async (context) => {
  const { call, capability, mcp, person, app } = await accountsServer(context, { WORKSPACE_SOURCES_NEXTCLOUD_ADDRESSES: nextcloud.url });
  const ada = await person("ada", "member");
  const grace = await person("grace", "member");
  const assistant = await app("Ada's assistant", ada);
  const connect = (login: string, appPassword: string, address = nextcloud.url, who = ada) =>
    capability("drive.source.connect", { kind: "nextcloud", address, login, appPassword }, who);

  // The source says whose account it is; a wrong password and a server the deployment does not name are refused.
  assert.equal((await connect("alice", "bob-app-password")).status, 403);
  assert.equal((await connect("alice", "alice-app-password", "http://127.0.0.1:9")).status, 403);
  const made = await connect("alice", "alice-app-password");
  assert.equal(made.status, 200, JSON.stringify(made.body));
  assert.deepEqual([made.body.account, made.body.name, made.body.supports.read, made.body.supports.write, made.body.supports.shares], ["alice", "Alice Archer", true, false, false]);
  assert.equal(JSON.stringify(made.body).includes("alice-app-password"), false, "the app password is never shown again");
  const id = made.body.id as string;
  // Connecting takes a password, which MCP is not handed.
  const tools = (await mcp("tools/list", {}, assistant.headers)).body.result.tools as { name: string }[];
  assert.ok(tools.some((tool) => tool.name === "drive_source_browse"));
  assert.ok(!tools.some((tool) => tool.name === "drive_source_connect"));

  // Browsing, over HTTP and MCP alike: what the source allows, narrowed by what the prototype does.
  const browsed = await capability("drive.source.browse", { connection: id, path: "/Shared" }, ada);
  assert.equal(browsed.status, 200, JSON.stringify(browsed.body));
  const items = Object.fromEntries((browsed.body as { name: string; allowed: Record<string, boolean> }[]).map((item) => [item.name, item.allowed]));
  assert.deepEqual(items["budget.csv"], { read: true, download: true, edit: false, share: false, manageAccess: false, delete: false, rename: false, createChild: false });
  assert.equal(items["salaries.txt"].download, false, "a share that forbids downloading");
  assert.deepEqual([items["notes.txt"].edit, items["notes.txt"].share], [false, false], "editable and sharable at the source, read-only here");
  const overMcp = await mcp("tools/call", { name: "drive_source_browse", arguments: { connection: id, path: "/Shared" } }, assistant.headers);
  assert.equal(JSON.parse(overMcp.body.result.content[0].text).length, 4);

  // Opening: the read-only file is read; the one that may not leave stays at the source, on every way in.
  assert.equal((await capability("drive.source.read", { connection: id, path: "/Shared/budget.csv" }, ada)).body, JSON.stringify("Item,Cost\nPaper,12\n"));
  const opened = await call("GET", `/workspace-api/sources/${id}/content?path=${encodeURIComponent("/Shared/budget.csv")}`, undefined, ada);
  assert.deepEqual([opened.status, opened.body, opened.headers["cache-control"]], [200, "Item,Cost\nPaper,12\n", "no-store"]);
  assert.equal((await capability("drive.source.read", { connection: id, path: "/Shared/salaries.txt" }, ada)).status, 403);
  assert.equal((await call("GET", `/workspace-api/sources/${id}/content?path=${encodeURIComponent("/Shared/salaries.txt")}`, undefined, ada)).status, 403);
  assert.equal(JSON.parse((await mcp("tools/call", { name: "drive_source_read", arguments: { connection: id, path: "/Shared/salaries.txt" } }, assistant.headers)).body.result.isError), true);

  // A forged user: a field the capability does not take, a query the route ignores, a path that climbs, another's id.
  assert.equal((await capability("drive.source.browse", { connection: id, path: "/", user: "bob" }, ada)).status, 400);
  assert.equal((await call("GET", `/workspace-api/sources/${id}/content?path=${encodeURIComponent("/Private/salary-review.txt")}&user=bob`, undefined, { ...ada, "x-nextcloud-user": "bob" })).status, 404);
  assert.equal((await capability("drive.source.browse", { connection: id, path: "/../bob/Private" }, ada)).status, 400);
  assert.equal((await capability("drive.source.browse", { connection: id, path: "/" }, grace)).status, 404);
  assert.equal((await call("GET", `/workspace-api/sources/${id}/content?path=${encodeURIComponent("/Shared/budget.csv")}`, undefined, grace)).status, 404);
  assert.deepEqual((await capability("drive.source.list", {}, grace)).body, []);
  const logins = new Set((await asked()).filter((entry) => entry.path.startsWith("/remote.php")).map((entry) => `${entry.login} ${entry.path.split("/").slice(0, 5).join("/")}`));
  assert.deepEqual([...logins], ["alice /remote.php/dav/files/alice"], "every request reached Alice's own files as Alice");

  // Disconnected, the account is no longer reached, and its password is forgotten.
  assert.deepEqual((await capability("drive.source.disconnect", { id }, ada)).body, { removed: true });
  assert.equal((await capability("drive.source.browse", { connection: id, path: "/" }, ada)).status, 404);
  assert.deepEqual((await capability("drive.source.list", {}, ada)).body, []);
});

test("without a Nextcloud server named by the deployment, nothing is connected, and the catalog says why", async (context) => {
  const { call, capability, person } = await accountsServer(context);
  const ada = await person("ada", "member");
  const catalog = (await call("GET", "/workspace-api/capabilities", undefined, ada)).body as { id: string; availability: { state: string; reason?: string } }[];
  const browse = catalog.find((entry) => entry.id === "drive.source.browse")!;
  assert.equal(browse.availability.state, "not_configured");
  assert.match(browse.availability.reason!, /WORKSPACE_SOURCES_NEXTCLOUD_ADDRESSES/);
  assert.notEqual((await capability("drive.source.connect", { kind: "nextcloud", address: nextcloud.url, login: "alice", appPassword: "alice-app-password" }, ada)).status, 200);
});
