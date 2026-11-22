import assert from "node:assert/strict";
import { test } from "node:test";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * The company home (S4; SITE-12, SAT-13): an administrator designates a Site an employee made, which moves into a team
 * Drive of the organization; the workspace draws its name, logo, theme and navigation around it, each navigation item
 * shown to whoever may open what it points at; its audience and publishers are the Site's sharing; people land on it
 * after signing in until the organization turns that off; and the audit log names who did each thing.
 */

const PIXEL = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

test("an administrator designates and configures the company home, which belongs to the organization (SAT-13)", async (context) => {
  const { capability, call, person, app, mcp } = await accountsServer(context, { WORKSPACE_SITES_ORIGIN: "http://sites.localhost:4998" });
  const hedy = await person("hedy", "admin");
  const ada = await person("ada", "member");
  const grace = await person("grace", "member");
  const katherine = await person("katherine", "member");
  const alan = await person("alan", "member");
  const ok = async (id: string, input: object, who: Headers) => {
    const answer = await capability(id, input, who);
    assert.equal(answer.status, 200, `${id}: ${JSON.stringify(answer.body)}`);
    return answer.body;
  };

  // Ada makes the Site; a handbook she keeps to herself.
  const site = (await ok("sites.project.create", { name: "Company Home", files: [{ path: "index.html", content: "<h1>Welcome to Acme</h1>" }, { path: "benefits.html", content: "<h1>Benefits</h1>" }] }, ada)).id as string;
  const handbook = (await ok("office.document.create", { kind: "doc", name: "Handbook" }, ada)).id as string;
  assert.equal((await capability("sites.home.designate", { site }, ada)).status, 403, "designating is the administrators'");

  // Step 1: Hedy designates it; it moves into the organization's team Drive.
  assert.ok((await ok("sites.home.candidates", {}, hedy)).some((entry: { id: string }) => entry.id === site), "an administrator finds the Sites of the organization");
  const designated = await ok("sites.home.designate", { site }, hedy);
  assert.ok(designated.drive, JSON.stringify(designated));
  const entry = (await call("GET", `/workspace-api/files/${site}`, undefined, hedy)).body;
  assert.equal(entry.driveId, designated.drive);
  assert.deepEqual([entry.owner.id, entry.owner.me], [designated.drive, false], "the Site belongs to the Drive, not to a person");
  assert.equal((await capability("sites.draft.update", { site, baseVersion: 1, put: [{ path: "about.html", content: "<p>About</p>" }] }, ada)).status, 200, "Ada keeps editing it");

  await ok("sites.home.update", {
    name: "Acme", logo: { type: "image/png", data: PIXEL }, theme: { primary: "#0b8043" }, expectedVersion: designated.version,
    navigation: [{ label: "Handbook", target: { resource: { type: "drive.file", id: handbook } } }, { label: "Benefits", target: { page: "benefits.html" } }],
  }, hedy);
  // The audience and the publisher are the Site's sharing.
  await ok("sites.access.grant", { site, subject: { kind: "user", id: "grace" }, role: "viewer" }, hedy);
  await ok("sites.access.grant", { site, subject: { kind: "user", id: "katherine" }, role: "editor" }, hedy);
  assert.equal((await ok("sites.release.publish", { site }, katherine)).release.number, 1, "the publisher publishes the first release");
  // Suspending the employee who made it changes nothing for the company home.
  await ok("organization.member.update", { userId: "ada", state: "suspended" }, hedy);

  // Step 2: Grace is in the audience; the Handbook item is hidden from her until she may open the handbook.
  const seen = await ok("sites.home.get", {}, grace);
  assert.deepEqual([seen.canView, seen.name, seen.landing, seen.published], [true, "Acme", true, true]);
  assert.match(seen.logo, /^data:image\/png;base64,/);
  assert.deepEqual(seen.navigation.map((item: { label: string }) => item.label), ["Benefits"]);
  const frame = await call("POST", "/workspace-api/sites/frame", { home: true }, { ...grace, origin: "http://127.0.0.1:4999" });
  assert.equal(frame.status, 200, JSON.stringify(frame.body));
  assert.deepEqual([frame.body.info.name, frame.body.info.theme.primary, frame.body.info.navigation.length], ["Acme", "#0b8043", 1]);
  // Alan is outside the audience: he is told only that it is not his to see.
  assert.deepEqual(await ok("sites.home.get", {}, alan), { designated: true, canView: false, name: "Acme" });
  assert.equal((await call("POST", "/workspace-api/sites/frame", { home: true }, { ...alan, origin: "http://127.0.0.1:4999" })).status, 403);
  await ok("organization.member.update", { userId: "ada", state: "active" }, hedy);
  await ok("drive.access.grant", { id: handbook, subject: { kind: "user", id: "grace" }, role: "viewer" }, ada);
  assert.deepEqual((await ok("sites.home.get", {}, grace)).navigation.map((item: { label: string }) => item.label), ["Handbook", "Benefits"]);
  // An assistant Grace signed in sees the same home over MCP; designating and configuring are not tools (administrative).
  const agent = await app("Claude", grace);
  const overMcp = (await mcp("tools/call", { name: "sites_home_get", arguments: {} }, agent.headers)).body.result as { isError?: boolean; content: { text: string }[] };
  assert.deepEqual(JSON.parse(overMcp.content[0].text).navigation.map((item: { label: string }) => item.label), ["Handbook", "Benefits"]);
  assert.ok((await mcp("tools/call", { name: "sites_home_update", arguments: { name: "Mine" } }, agent.headers)).body.result?.isError ?? true);

  // Step 3: the navigation changes in Admin and shows at the same entry, with no change of the HTML; landing can be turned off.
  const current = await ok("sites.home.get", {}, hedy);
  await ok("sites.home.update", { navigation: [{ label: "Benefits", target: { page: "benefits.html" } }, { label: "Status", target: { url: "https://status.example.com" } }], expectedVersion: current.version }, hedy);
  assert.equal((await capability("sites.home.update", { name: "Stale", expectedVersion: current.version }, hedy)).status, 409);
  assert.deepEqual((await ok("sites.home.get", {}, grace)).navigation.map((item: { label: string }) => item.label), ["Benefits", "Status"]);
  await ok("admin.setting.change", { key: "sites.home.landing", value: false, expectedVersion: 0 }, hedy);
  assert.equal((await ok("sites.home.get", {}, grace)).landing, false);

  // Step 4: the audit log names who designated it, changed its audience and navigation, and published.
  const audit = await ok("admin.audit.list", { limit: 200 }, hedy) as { capability: string; actor: { id: string }; outcome: string }[];
  const did = (capabilityId: string) => audit.filter((record) => record.capability === capabilityId && record.outcome === "done").map((record) => record.actor.id);
  assert.ok(did("sites.home.designate").includes("hedy"));
  assert.ok(did("sites.home.update").includes("hedy"));
  assert.ok(did("sites.access.grant").includes("hedy"));
  assert.ok(did("sites.release.publish").includes("katherine"));

  // An organization has at most one: designating none leaves the address without a Site.
  await ok("sites.home.designate", { site: null }, hedy);
  assert.deepEqual(await ok("sites.home.get", {}, grace), { designated: false, canView: false });
});
