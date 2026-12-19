import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import fastify from "fastify";
import { localBlobStores } from "@open-workspace/connector-storage";
import { portableSnapshot } from "@open-workspace/core/files";
import { organizationStyleTemplates } from "@open-workspace/office-server/repository";
import { accountsServer } from "./testing.ts";

const options = {
  WORKSPACE_MODULES: "organization,admin,authorization,files,drive,exchange,office,sites",
  WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50",
};

test("a delegated template administrator cannot reach sibling templates or widen the audience", async t => {
  const { capability, person, organization, database, mcp } = await accountsServer(t, options);
  await organization("other", "Other");
  const owner = await person("owner", "owner");
  const manager = await person("manager", "member");
  const reader = await person("reader", "member");
  const outside = await person("visitor", "admin", "other");
  async function ok(name: string, input: object, as = owner) {
    const { status, body } = await capability(name, input, as);
    assert.equal(status, 200, `${name} ${JSON.stringify(body)}`);
    return body;
  }

  const engineering = await ok("organization.department.create", { name: "Engineering", code: "ENG" });
  const finance = await ok("organization.department.create", { name: "Finance", code: "FIN" });
  const move = (primaryDepartmentId: string) => ok("organization.member.departments.set", { userId: "reader", primaryDepartmentId });
  await move(engineering.id);
  const role = await ok("admin.role.create", {
    name: "Local templates", description: "Manage one library", privileges: ["office.library.manage"],
  });
  const grant = await ok("admin.role.assignment.assign", {
    roleId: role.id, principalKind: "user", principalId: "manager", scopeKind: "department",
    scopes: [{ departmentId: engineering.id, includeDescendants: false }],
  });
  const settings = await ok("office.template.type.list", {}, manager);
  assert.equal(settings.organization, false);
  assert.equal(settings.deployment, false);
  assert.deepEqual(settings.departments.map((item: { id: string }) => item.id), [engineering.id]);
  const starter = { kind: "doc", scope: "department", departmentId: engineering.id, id: "annualreport", hidden: true };
  const visibility = "office.template.builtin.visibility";
  const hidden = "office.template.builtin.hidden";
  assert.equal((await capability(visibility, { ...starter, departmentId: finance.id }, manager)).status, 403);
  assert.equal((await capability(visibility, { ...starter, scope: "organization", departmentId: undefined }, manager)).status, 403);
  await ok(visibility, starter, manager);
  assert.deepEqual(await ok(hidden, {}, reader), [{ id: "annualreport", kind: "doc" }]);
  const hiddenTool = await mcp("tools/call", { name: "office_template_builtin_hidden", arguments: { kind: "doc" } }, reader);
  assert.match(JSON.stringify(hiddenTool.body.result), /annualreport/);
  assert.deepEqual(await ok(hidden, { managedOnly: true }, reader), []);
  assert.deepEqual(await ok(hidden, {}, outside), []);
  await move(finance.id);
  assert.deepEqual(await ok(hidden, {}, reader), []);
  await move(engineering.id);
  await ok(visibility, { ...starter, hidden: false }, manager);
  assert.deepEqual(await ok(hidden, {}, reader), []);
  const brief = { name: "Briefs", scope: "department", kind: "doc" };
  const sibling = await ok("office.template.type.create", { ...brief, departmentId: finance.id });
  const team = await ok("office.template.type.create", { ...brief, departmentId: engineering.id }, manager);
  for (const scope of ["organization", "deployment"]) {
    assert.equal((await capability("office.template.type.create", { ...brief, scope }, manager)).status, 403);
  }
  assert.equal((await capability("office.template.type.create", { ...brief, departmentId: finance.id }, manager)).status, 403);
  assert.equal((await capability("office.template.org.publish", { title: "Bypass", kind: "doc" }, manager)).status, 403);
  assert.equal((await capability("office.template.org.publish", { title: "Bypass", typeId: sibling.id }, manager)).status, 404);
  const title = "Quarterly brief";
  await ok("office.template.org.publish", { title, typeId: sibling.id, text: "Finance only" });
  const entry = await ok("office.template.org.publish", { title, typeId: team.id, text: "Engineering only" }, manager);
  const list = (as: typeof owner) => ok("office.template.org.list", { kind: "doc" }, as);
  assert.deepEqual((await list(reader)).map((row: { id: string }) => row.id), [entry.id]);
  assert.deepEqual(await list(outside), []);
  assert.deepEqual(await organizationStyleTemplates(database.office, "default"), []);
  const cover = (as: typeof owner, managedOnly = false) =>
    capability("office.template.org.cover", { id: entry.id, version: entry.version, managedOnly }, as);
  assert.deepEqual((await cover(reader)).body, { state: "unavailable" });
  assert.equal((await cover(outside)).status, 404);
  assert.equal((await cover(reader, true)).status, 404);
  const use = (as: typeof owner) => capability("office.template.org.use", { id: entry.id }, as);
  assert.equal((await use(outside)).status, 404);
  const made = await use(reader);
  assert.equal(made.status, 200, JSON.stringify(made.body));
  assert.equal((await capability("office.template.type.update", { id: team.id, name: "Fake", expectedVersion: 2 }, manager)).status, 409);
  await ok("office.template.type.update", { id: team.id, expectedVersion: 1, name: "New briefs", position: 3 }, manager);
  assert.equal((await list(reader))[0].category, "New briefs");
  await ok("office.template.type.update", { id: team.id, expectedVersion: 2, archived: true }, manager);
  assert.equal((await use(reader)).status, 404);
  assert.equal((await cover(reader)).status, 404);
  assert.equal((await cover(manager, true)).status, 200);
  assert.deepEqual(await ok("office.template.org.list", { includeArchived: true }, reader), []);
  await ok("office.template.type.update", { id: team.id, expectedVersion: 3, archived: false }, manager);
  assert.equal((await list(reader))[0].id, entry.id);
  await move(finance.id);
  assert.equal((await cover(reader)).status, 404);
  assert.equal((await use(reader)).status, 404);
  assert.equal((await list(reader))[0].typeId, sibling.id);
  assert.equal((await capability("office.template.org.delete", { id: entry.id, expectedVersion: 2 }, manager)).status, 409);
  await ok("admin.role.assignment.revoke", { id: grant.id }, owner);
  assert.equal((await capability("office.template.org.update", { id: entry.id, expectedVersion: 1, title: "Forbidden" }, manager)).status, 403);
  assert.equal((await ok("office.template.org.delete", { id: entry.id, expectedVersion: 1 })).deleted, true);
  assert.match(JSON.stringify(await ok("office.doc.read", { id: made.body.id }, reader)), /Engineering only/);
});

test("only a deployment administrator can share across organizations", async t => {
  const { capability, database, person, organization } = await accountsServer(t, options);
  await organization("other", "Other");
  const owner = await person("owner", "owner");
  const admin = await person("admin", "owner");
  const outside = await person("visitor", "owner", "other");
  await database.accounts.addAdministrator("admin@example.com", Date.now());
  await database.accounts.claimAdministrator("admin@example.com", "admin");
  const input = { name: "Planning", kind: "sheet", scope: "deployment" };
  assert.equal((await capability("office.template.type.create", input, owner)).status, 403);
  const type = await capability("office.template.type.create", input, admin);
  assert.equal(type.status, 200, JSON.stringify(type.body));
  const shared = await capability("office.template.org.publish", { typeId: type.body.id, title: "Expenses", rows: [["Total"], [250]] }, admin);
  assert.equal(shared.status, 200, JSON.stringify(shared.body));
  const id = shared.body.id;
  assert.deepEqual(await organizationStyleTemplates(database.office, "default"), []);
  for (const rules of [{ noDownload: true }, { noExternalSharing: true }]) {
    const source = await capability("office.document.create", { kind: "sheet", name: "Restricted", rows: [["Internal"]] }, admin);
    const label = await capability("drive.label.definition.create", { name: Object.keys(rules)[0], rules }, admin);
    const applied = await capability("drive.file.label.set", { id: source.body.id, labelId: label.body.id, values: {} }, admin);
    assert.equal(applied.status, 200, JSON.stringify(applied.body));
    const restricted = { sourceFileId: source.body.id };
    assert.equal((await capability("office.template.org.publish", { ...restricted, typeId: type.body.id, title: "Internal" }, admin)).status, 403);
    assert.equal((await capability("office.template.org.update", { ...restricted, id, expectedVersion: 1 }, admin)).status, 403);
  }
  const list = await capability("office.template.org.list", {}, outside);
  assert.equal(list.body.length, 1);
  assert.equal(list.body[0].scope, "deployment");
  assert.equal(list.body[0].createdBy, "");
  assert.equal((await capability("office.template.org.use", { id }, outside)).status, 200);
  assert.equal((await capability("office.template.org.update", { id, expectedVersion: 1, title: "Override" }, outside)).status, 404);
  await database.accounts.removeAdministrator("admin@example.com");
  assert.equal((await capability("office.template.org.update", { id, expectedVersion: 1, status: "archived" }, admin)).status, 404);
});

test("a shared Site starts as an unbound draft, without the source workbook or future edits", async t => {
  const { capability, person } = await accountsServer(t, options);
  const owner = await person("owner", "owner");
  const reader = await person("reader", "member");
  async function ok(name: string, input: object, as = owner) {
    const { status, body } = await capability(name, input, as);
    assert.equal(status, 200, name + " " + JSON.stringify(body));
    return body;
  }
  const type = await ok("office.template.type.create", { kind: "site", scope: "organization", name: "Reports" });
  const publish = { title: "Growth", typeId: type.id };
  const home = { path: "index.html", content: "<h1>New report</h1>" };
  for (const files of [[home, { path: "../x", content: "bad" }], [{ path: "app.js", content: "x" }], [home, home]]) {
    assert.equal((await capability("office.template.org.publish", { ...publish, files }, owner)).status, 400);
  }
  assert.deepEqual(await ok("office.template.org.list", {}, reader), []);
  const source = await ok("office.document.create", { kind: "sheet", name: "Private totals", rows: [["Visitor"], [100]] });
  const site = await ok("sites.project.create", { name: "Old report", template: "growth" });
  await ok("sites.binding.create", { site: site.id, baseVersion: 1, binding: {
    name: "totals", source: source.id, target: { range: "A1:A2", as: "Totals" }, operations: ["list"],
    fields: [{ header: "Visitor", type: "number" }],
  } });
  const { id } = await ok("office.template.org.publish", { ...publish, sourceFileId: site.id });
  const copy = await ok("office.template.org.use", { id }, reader);
  const draft = await ok("sites.project.get", { site: copy.id }, reader);
  assert.equal(draft.version, 1);
  assert.equal(draft.published, null);
  assert.deepEqual((await ok("sites.binding.list", { site: copy.id }, reader)).bindings, []);
  assert.equal(JSON.stringify(draft).includes(source.id), false);
  await ok("office.template.org.update", { id, expectedVersion: 1, files: [home] });
  const second = await ok("office.template.org.use", { id }, reader);
  const read = async (site: string) => (await ok("sites.file.read", { site, path: home.path }, reader)).content;
  assert.equal(await read(second.id), home.content);
  assert.notEqual(await read(copy.id), home.content);
});

test("an existing organization template grant covers types and retired types leave organization learning", async t => {
  const { capability, person, database } = await accountsServer(t, options);
  const owner = await person("owner", "owner");
  const manager = await person("manager", "member");
  const role = await capability("admin.role.create", { name: "Branding", description: "Maintain templates", privileges: ["office.templates.manage"] }, owner);
  const assigned = await capability("admin.role.assignment.assign", {
    roleId: role.body.id, principalKind: "user", principalId: "manager", scopeKind: "organization",
  }, owner);
  assert.equal(assigned.status, 200, JSON.stringify(assigned.body));
  async function asManager(name: string, input: object) {
    const result = await capability(name, input, manager);
    assert.equal(result.status, 200, name + " " + JSON.stringify(result.body));
    return result.body;
  }
  assert.equal((await asManager("office.template.type.list", {})).organization, true);
  const { id } = await asManager("office.template.type.create", { name: "Briefs", kind: "doc", scope: "organization" });
  await asManager("office.template.org.publish", { typeId: id, title: "Launch", text: "A public brief" });
  const categories = async () => (await organizationStyleTemplates(database.office, "default")).map(item => item.category);
  await asManager("office.template.type.update", { id, expectedVersion: 1, name: "Announcements" });
  assert.deepEqual(await categories(), ["Announcements"]);
  await asManager("office.template.type.update", { id, expectedVersion: 2, archived: true });
  assert.deepEqual(await categories(), []);
  await asManager("office.template.type.update", { id, expectedVersion: 3, archived: false });
  assert.deepEqual(await categories(), ["Announcements"]);
  const events = (await capability("admin.event.list", { limit: 200 }, owner)).body;
  assert.equal((events.events ?? events).filter((event: { type: string }) => event.type === "office.template.type.changed").length, 4);
});

test("an uploaded portable snapshot is validated before publishing or replacing a template", async t => {
  const { capability, person } = await accountsServer(t, options);
  const admin = await person("admin", "owner");
  const member = await person("member", "member");
  const template = { title: "Store counts" };
  const file = await capability("office.document.create", { name: "Source", kind: "sheet", rows: [["Apples", 5]] }, admin);
  async function read(id: string, as: typeof admin) {
    const payload = JSON.parse((await capability("drive.file.read", { id }, as)).body);
    return typeof payload === "string" ? JSON.parse(payload) : payload;
  }
  const source = await read(file.body.id, admin);
  const publish = (upload: string) => capability("office.template.org.publish", { ...template, upload }, admin);
  const sheet = (payload: object) => portableSnapshot("sheet", template.title, payload);
  const broken = [
    "null", "not-json", sheet({}), sheet({ ...source, sheetOrder: ["absent"] }), portableSnapshot("doc", template.title, source),
    sheet({ ...source, drawings: { a: { source: "https://example.org/image.png" } } }),
    sheet({ ...source, resources: [{ name: "unsafe", data: JSON.stringify({ fillImageSource: "secret-part" }) }] }),
    sheet({ ...source, formula: { f: '=IMAGE("https://example.org/track")' } }),
  ];
  for (const upload of broken) assert.equal((await publish(upload)).status, 400);
  assert.deepEqual((await capability("office.template.org.list", {}, member)).body, []);
  const result = await publish(sheet(source));
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.match(result.body.preview, /Apples\t5/);
  const { id, version } = result.body;
  assert.equal((await capability("office.template.org.update", { id, expectedVersion: version, upload: broken[2] }, admin)).status, 400);
  const used = await capability("office.template.org.use", { id }, member);
  const copy = await read(used.body.id, member);
  assert.notEqual(copy.id, file.body.id);
  assert.equal(copy.id, used.body.id);
  assert.equal(copy.sheets[copy.sheetOrder[0]].cellData[0][0].v, "Apples");
});

test("publishing queues one cover per current version and skips a deleted template", async t => {
  const provider = fastify();
  const image = "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAGUlEQVR4nGOsNvrAQApgIkn1qIZRDUNKAwAhfAG9746y8gAAAABJRU5ErkJggg==";
  const rendered: string[] = [];
  let hold = true;
  provider.post("/cover/doc", async (request, reply) => {
    rendered.push(JSON.stringify(request.body));
    while (rendered.length === 1 && hold) await wait(10);
    return reply.type("image/png").send(Buffer.from(image, "base64"));
  });
  const address = await provider.listen({ host: "127.0.0.1", port: 0 });
  t.after(async () => { hold = false; await provider.close(); });
  const { capability, person, mcp, data } = await accountsServer(t, { ...options, WORKSPACE_COVERS_URL: address });
  const admin = await person("owner", "owner");
  const reader = await person("reader", "member");
  async function change(action: string, input: object) {
    const reply = await capability(`office.template.org.${action}`, input, admin);
    assert.equal(reply.status, 200, JSON.stringify(reply.body));
    return reply.body;
  }
  const { id } = await change("publish", { title: "News", kind: "doc", text: "First edition" });
  const cover = (version: number) => capability("office.template.org.cover", { id, version }, reader);
  try {
    for (let i = 0; i < 100 && !rendered.length; i++) await wait(50);
    assert.equal(rendered.length, 1, "publication itself schedules the render");
    assert.equal((await cover(1)).body.state, "queued");
    const obsolete = await change("publish", { title: "Unused", kind: "doc", text: "Discard" });
    await change("delete", { id: obsolete.id, expectedVersion: 1 });
    await change("update", { id, expectedVersion: 1, text: "Second edition" });
    assert.equal((await cover(1)).status, 404);
    assert.equal((await cover(2)).body.state, "queued");
    assert.equal(rendered.length, 1);
  } finally { hold = false; }
  for (let i = 0; i < 100 && (await cover(2)).body.state === "queued"; i++) await wait(50);
  assert.deepEqual((await cover(2)).body, { state: "ready", image: `data:image/png;base64,${image}` });
  const tool = await mcp("tools/call", { name: "office_template_org_cover", arguments: { id, version: 2 } }, reader);
  assert.ok(JSON.stringify(tool.body.result).includes(image));
  assert.equal(rendered.length, 2);
  assert.match(rendered[1], /Second edition/);
  const area = localBlobStores(data).area("template-covers");
  for await (const item of area.list()) await area.remove(item.key);
  // Simultaneous cache misses for a completed job share a single repair.
  await Promise.all([cover(2), cover(2)]);
  for (let i = 0; i < 100 && (await cover(2)).body.state === "queued"; i++) await wait(50);
  assert.equal((await cover(2)).body.state, "ready");
  assert.equal(rendered.length, 3);
  await change("delete", { id, expectedVersion: 2 });
  assert.equal((await cover(2)).status, 404);
  for await (const item of area.list()) assert.fail(`Unexpected retained template image ${item.key}`);
});
