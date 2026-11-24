import assert from "node:assert/strict";
import { test } from "node:test";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * The company home (S4; docs/design/sites.md, section 3): an administrator designates a Site an employee made, which
 * the organization then owns; sets its name, logo, colors, navigation, audience and publishers without a role on it and
 * without touching its HTML; a publisher publishes; the audience opens it at the workspace's own address and lands on it
 * unless the organization turned that off; and the audit log names who did each (SITE-12, SAT-13). Over HTTP, as the
 * page calls it, and over MCP, as a program does.
 */

const ORIGIN = "http://sites.localhost:4998";
const onOrigin = { host: "sites.localhost:4998" };
const PIXEL = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

async function server(context: Parameters<typeof accountsServer>[0], database: "sqlite" | "postgres") {
  const pg = database === "postgres" ? await startTestPostgres() : undefined;
  let made: Awaited<ReturnType<typeof accountsServer>>;
  try {
    made = await accountsServer(context, {
      WORKSPACE_MODULES: "files,drive,authorization,organization,admin,sites", WORKSPACE_SITES_ORIGIN: ORIGIN,
      ...(pg ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() } : {}),
    });
  } catch (error) {
    await pg?.stop();
    throw error;
  }
  if (pg) context.after(() => pg.stop());
  const tool = async (name: string, input: object, headers: Headers) => {
    const answer = await made.mcp("tools/call", { name, arguments: input }, headers);
    const result = answer.body.result as { isError?: boolean; content: { text: string }[] };
    return { error: Boolean(result.isError), body: result.isError ? result.content[0].text : JSON.parse(result.content[0].text) };
  };
  const frame = (input: object, who: Headers) => made.call("POST", "/workspace-api/sites/frame", input, { ...who, origin: "http://127.0.0.1:4999" });
  const fetchOnOrigin = async (url: string) => {
    const response = await made.server.app.inject({ method: "GET", url: new URL(url).pathname, headers: onOrigin });
    return { status: response.statusCode, body: response.body };
  };
  return { ...made, tool, frame, fetchOnOrigin };
}

for (const database of ["sqlite", "postgres"] as const) {
test(`${database}: SAT-13 an administrator designates, configures and a publisher publishes the company home; its audience opens it and lands on it; the audit names who did what`, async (context) => {
  const { capability, person, app, tool, call, frame, fetchOnOrigin } = await server(context, database);
  const ada = await person("ada", "member");
  const grace = await person("grace", "member");
  const eve = await person("eve", "member");
  const bob = await person("bob", "member");
  const alan = await person("alan", "member");
  const hedy = await person("hedy", "admin");
  const ok = async (id: string, input: object, who: Headers) => {
    const answer = await capability(id, input, who);
    assert.equal(answer.status, 200, `${id}: ${JSON.stringify(answer.body)}`);
    return answer.body;
  };

  // An employee makes Company Home and a handbook she shares with Eve alone.
  const site = (await ok("sites.project.create", { name: "Company Home", files: [{ path: "index.html", content: "<h1>Welcome to Acme</h1>" }, { path: "news.html", content: "<h1>News</h1>" }] }, ada)).id as string;
  const handbook = (await ok("drive.folder.create", { name: "Handbook" }, ada)).id as string;
  await ok("drive.access.grant", { id: handbook, subject: { kind: "user", id: "eve" }, role: "viewer" }, ada);
  const staff = (await ok("organization.group.save", { name: "Staff" }, hedy)).id as string;
  for (const member of ["eve", "bob"]) await ok("organization.group.add", { id: staff, kind: "user", member }, hedy);

  // Step 1. Nothing is designated yet, and only administrators designate.
  assert.deepEqual(await ok("sites.home.check", {}, eve), { open: false, published: false, landing: false });
  assert.equal((await capability("sites.home.get", {}, eve)).status, 404);
  assert.equal((await capability("sites.home.settings.get", {}, hedy)).status, 404);
  assert.equal((await capability("sites.home.designate", { site }, ada)).status, 403);
  assert.equal((await capability("sites.home.designate", { site: "nowhere" }, hedy)).status, 404);
  assert.equal((await capability("sites.home.designate", { site, drive: handbook }, hedy)).status, 400, "a folder is not a shared drive");
  const designated = await ok("sites.home.designate", { site }, hedy);
  assert.deepEqual([designated.site, designated.name, designated.siteName, designated.available, designated.version], [site, "Company Home", "Company Home", true, 1]);
  assert.deepEqual([designated.audience, designated.publishers, designated.navigation, designated.release, designated.landing, designated.logoBytes], [[], [], [], null, true, 256 * 1024]);
  assert.equal(designated.designatedBy.id, "hedy");
  // The Site now belongs to the organization: it is in a shared drive, and the employee who made it has nothing on it.
  const drive = designated.drive.id as string;
  const administered = await ok("drive.admin.file.get", { id: site }, hedy);
  assert.deepEqual([administered.file.driveId, administered.file.owner.id], [drive, drive]);
  assert.equal((await capability("sites.project.get", { site }, ada)).status, 404);
  assert.equal((await capability("sites.draft.update", { site, baseVersion: 1, put: [{ path: "index.html", content: "<h1>Mine</h1>" }] }, ada)).status, 404);

  // Its name, logo and colors, its navigation, its audience and its publisher, set without touching the HTML.
  assert.equal((await capability("sites.home.update", { name: "Acme" }, grace)).status, 403);
  assert.equal((await capability("sites.home.update", { logo: { content: Buffer.from("<svg onload=alert(1)>").toString("base64") } }, hedy)).status, 400);
  assert.equal((await capability("sites.home.update", { theme: { primary: "red" } }, hedy)).status, 400);
  // A logo is no larger than the organization's own limit, 256 KB unless its administrators set another.
  const large = Buffer.concat([Buffer.from(PIXEL, "base64"), Buffer.alloc(300 * 1024)]).toString("base64");
  const tooLarge = await capability("sites.home.update", { logo: { content: large } }, hedy);
  assert.equal(tooLarge.status, 400);
  assert.match(tooLarge.body.message, /at most 256 KB/);
  const dark = await capability("sites.home.update", { theme: { primary: "#0b8043", surface: "#202124" } }, hedy);
  assert.equal(dark.status, 400);
  assert.match(dark.body.message, /too dark/);
  const branded = await ok("sites.home.update", { name: "Acme", logo: { content: PIXEL }, theme: { primary: "#0B8043", surface: "#f8f9fa" }, expectedVersion: 1 }, hedy);
  assert.deepEqual([branded.name, branded.logo, branded.theme, branded.version], ["Acme", `data:image/png;base64,${PIXEL}`, { primary: "#0b8043", surface: "#f8f9fa" }, 2]);
  const stale = await capability("sites.home.navigation.set", { items: [], expectedVersion: 1 }, hedy);
  assert.equal(stale.status, 409);
  assert.match(stale.body.message, /version 2/);
  const items = [
    { label: "News", target: { page: "news.html" } },
    { label: "Handbook", target: { resource: { type: "drive.file", id: handbook } } },
    { label: "Support", target: { url: "https://example.com/support" } },
  ];
  assert.equal((await capability("sites.home.navigation.set", { items: [{ label: "Nowhere", target: {} }] }, hedy)).status, 400);
  assert.equal((await ok("sites.home.navigation.set", { items, expectedVersion: 2 }, hedy)).navigation.length, 3);
  assert.equal((await capability("sites.home.audience.set", { subjects: [{ kind: "user", id: "nobody" }] }, hedy)).status, 400);
  assert.equal((await capability("sites.home.audience.set", { subjects: [{ kind: "members" }] }, ada)).status, 403);
  const audience = await ok("sites.home.audience.set", { subjects: [{ kind: "group", id: staff }, { kind: "user", id: "alan" }] }, hedy);
  assert.deepEqual(audience.audience, [{ kind: "group", id: staff }, { kind: "user", id: "alan" }]);
  assert.equal((await capability("sites.home.publishers.set", { subjects: [{ kind: "members" }] }, hedy)).status, 400);
  const withPublisher = await ok("sites.home.publishers.set", { subjects: [{ kind: "user", id: "grace" }] }, hedy);
  assert.deepEqual([withPublisher.publishers, withPublisher.audience.length], [[{ kind: "user", id: "grace" }], 2]);
  // The whole list each time: Alan is taken out of the audience again.
  assert.deepEqual((await ok("sites.home.audience.set", { subjects: [{ kind: "group", id: staff }] }, hedy)).audience, [{ kind: "group", id: staff }]);

  // The audience has nothing to open before the first release; the publisher previews and publishes, and does not edit.
  assert.equal((await ok("sites.home.get", {}, eve)).release, null);
  assert.equal((await frame({ site }, eve)).status, 404);
  assert.equal((await capability("sites.release.publish", { site }, eve)).status, 403);
  assert.equal((await frame({ site, version: 1 }, grace)).status, 200);
  assert.equal((await capability("sites.draft.update", { site, baseVersion: 1, put: [{ path: "index.html", content: "<h1>Hers</h1>" }] }, grace)).status, 403);
  const first = await ok("sites.release.publish", { site }, grace);
  assert.deepEqual([first.release.number, first.release.version, first.release.publishedBy.id], [1, 1, "grace"]);
  // Suspending the employee who made it changes nothing for Company Home.
  await ok("organization.member.update", { userId: "ada", state: "suspended" }, hedy);
  assert.equal((await ok("sites.home.settings.get", {}, hedy)).release.number, 1);

  // Step 2. Someone in the audience: the entry, with the logo, the navigation they can open, and the published page.
  const seen = await ok("sites.home.get", {}, eve);
  assert.deepEqual([seen.site, seen.name, seen.logo, seen.theme, seen.release, seen.landing], [site, "Acme", `data:image/png;base64,${PIXEL}`, { primary: "#0b8043", surface: "#f8f9fa" }, 1, true]);
  assert.match(seen.url, /\/#\/company$/);
  // Whether there is one to open is an answer for everyone, never a refusal, so asking leaves nothing in the audit log.
  assert.deepEqual(await ok("sites.home.check", {}, eve), { open: true, published: true, landing: true });
  assert.deepEqual(await ok("sites.home.check", {}, alan), { open: false, published: false, landing: false });
  assert.deepEqual((await tool("sites_home_check", {}, (await app("Launcher", alan)).headers)).body, { open: false, published: false, landing: false });
  assert.deepEqual(seen.navigation.map((item: { label: string }) => item.label), ["News", "Handbook", "Support"]);
  const address = await call("GET", "/company", undefined, {});
  assert.deepEqual([address.status, address.headers.location], [302, "/#/company"]);
  assert.equal((await call("GET", "/company", undefined, onOrigin)).status, 404, "the Sites' origin serves no address of the workspace");
  const opened = await frame({ site: seen.site }, eve);
  assert.equal(opened.status, 200, JSON.stringify(opened.body));
  assert.deepEqual(opened.body.info.home, { name: "Acme", theme: { primary: "#0b8043", surface: "#f8f9fa" }, logo: `data:image/png;base64,${PIXEL}` });
  const page = await fetchOnOrigin(opened.body.url);
  assert.equal(page.status, 200);
  assert.match(page.body, /<h1>Welcome to Acme<\/h1>/);
  // A navigation item that points to a document is left out for someone who cannot open the document.
  assert.deepEqual((await ok("sites.home.get", {}, bob)).navigation.map((item: { label: string }) => item.label), ["News", "Support"]);
  // An account outside the audience is refused, at the entry and at the page.
  const outside = await capability("sites.home.get", {}, alan);
  assert.equal(outside.status, 403);
  assert.match(outside.body.message, /audience/);
  assert.equal((await frame({ site }, alan)).status, 404);
  // A program acting for someone in the audience reads the same; administration is not offered to it.
  const reader = await app("Assistant", eve);
  const viaMcp = await tool("sites_home_get", {}, reader.headers);
  assert.equal(viaMcp.error, false, String(viaMcp.body));
  assert.deepEqual([viaMcp.body.name, viaMcp.body.release, viaMcp.body.navigation.length], ["Acme", 1, 3]);
  assert.equal((await tool("sites_home_get", {}, (await app("Assistant", alan)).headers)).error, true);
  const console_ = await app("Console", hedy, "read write administer");
  assert.equal((await tool("sites_home_navigation_set", { items: [] }, console_.headers)).error, true);
  assert.equal((await tool("sites_home_navigation_set", { items: [] }, reader.headers)).error, true);

  // Step 3. The navigation changes in Admin, here by a program once the organization opened administration to apps,
  // and the update is published: the same entry shows it, and the HTML is the version it was.
  await ok("admin.setting.change", { key: "workspace.mcpAdministration", value: true, expectedVersion: 0 }, hedy);
  assert.equal((await tool("sites_home_navigation_set", { items: [] }, reader.headers)).error, true, "an app of a member still administers nothing");
  const read = await tool("sites_home_settings_get", {}, console_.headers);
  assert.equal(read.error, false, String(read.body));
  const renamed = await tool("sites_home_navigation_set", { items: [{ label: "Newsroom", target: { page: "news.html" } }, items[2]], expectedVersion: read.body.version }, console_.headers);
  assert.equal(renamed.error, false, String(renamed.body));
  const second = await ok("sites.release.publish", { site }, grace);
  assert.deepEqual([second.release.number, second.release.version], [2, 1]);
  const after = await ok("sites.home.get", {}, eve);
  assert.deepEqual([after.navigation.map((item: { label: string }) => item.label), after.release, after.site], [["Newsroom", "Support"], 2, site]);
  assert.match((await fetchOnOrigin((await frame({ site }, eve)).body.url)).body, /<h1>Welcome to Acme<\/h1>/);
  // The landing is the organization's setting: off, the entry still works.
  assert.equal((await capability("admin.setting.change", { key: "sites.home.landing", value: false, expectedVersion: 0 }, eve)).status, 403);
  await ok("admin.setting.change", { key: "sites.home.landing", value: false, expectedVersion: 0 }, hedy);
  const landed = await ok("sites.home.get", {}, eve);
  assert.deepEqual([landed.landing, landed.release], [false, 2]);
  assert.deepEqual(await ok("sites.home.check", {}, eve), { open: true, published: true, landing: false });
  assert.equal((await frame({ site }, eve)).status, 200);
  assert.equal((await ok("sites.home.settings.get", {}, hedy)).landing, false);

  // Step 4. The audit log names who designated it, changed its audience and its navigation, and published.
  const audited = async (id: string) => (await ok("admin.audit.list", { capability: id, outcome: "done" }, hedy)) as { actor: { id: string }; channel: string; delegation?: { name: string }; operation?: { resource?: { type: string; id: string } } }[];
  assert.deepEqual((await audited("sites.home.designate")).map((record) => record.actor.id), ["hedy"]);
  assert.deepEqual((await audited("sites.home.audience.set")).map((record) => record.actor.id), ["hedy", "hedy"]);
  assert.deepEqual((await audited("sites.home.publishers.set")).map((record) => record.actor.id), ["hedy"]);
  assert.deepEqual((await audited("sites.home.update")).map((record) => record.actor.id), ["hedy"]);
  assert.deepEqual((await audited("sites.home.navigation.set")).map((record) => [record.actor.id, record.channel, record.delegation?.name ?? null]), [["hedy", "mcp", "Console"], ["hedy", "http", null]]);
  assert.deepEqual((await audited("sites.home.publish")).map((record) => [record.actor.id, record.operation?.resource]), [["grace", { workspace: "default", type: "sites.site", id: site }], ["grace", { workspace: "default", type: "sites.site", id: site }]]);
  assert.equal((await audited("sites.release.publish")).length, 2);

  // An organization has one company home: designating another Site keeps its look, its audience, its publishers and its address.
  // Here an administrator's app designates it over MCP, and Drive hands Bob's Site to the same shared drive.
  const next = (await ok("sites.project.create", { name: "Intranet", files: [{ path: "index.html", content: "<h1>Intranet</h1>" }] }, bob)).id as string;
  const viaApp = await tool("sites_home_designate", { site: next }, console_.headers);
  assert.equal(viaApp.error, false, String(viaApp.body));
  const moved = viaApp.body;
  assert.equal((await ok("drive.admin.file.get", { id: next }, hedy)).file.driveId, drive);
  assert.equal((await capability("sites.draft.update", { site: next, baseVersion: 1, put: [{ path: "index.html", content: "<h1>Bob's</h1>" }] }, bob)).status, 403);
  assert.deepEqual([moved.site, moved.name, moved.drive.id, moved.audience, moved.publishers, moved.navigation.length, moved.release],
    [next, "Acme", drive, [{ kind: "group", id: staff }], [{ kind: "user", id: "grace" }], 2, null]);
  assert.deepEqual([(await ok("sites.home.get", {}, eve)).site, (await ok("sites.home.get", {}, eve)).release], [next, null]);
  await ok("sites.release.publish", { site: next }, grace);
  assert.match((await fetchOnOrigin((await frame({ site: next }, eve)).body.url)).body, /<h1>Intranet<\/h1>/);
  // Designating the Site it already is changes nothing but its version: it stays where the organization keeps it.
  const again = await ok("sites.home.designate", { site: next }, hedy);
  assert.deepEqual([again.site, again.drive.id, again.audience, again.release.number, again.version], [next, drive, [{ kind: "group", id: staff }], 1, moved.version + 1]);
  // A company home whose Site went to Trash is not available, and Admin says so.
  await ok("drive.file.trash", { id: next }, hedy);
  assert.equal((await capability("sites.home.get", {}, eve)).status, 404);
  assert.deepEqual(await ok("sites.home.check", {}, eve), { open: false, published: false, landing: false });
  const gone = await ok("sites.home.settings.get", {}, hedy);
  assert.deepEqual([gone.available, gone.site], [false, next]);
});
}
