import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign, type JsonWebKey } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test, type TestContext } from "node:test";
import { routes } from "@open-workspace/core/api";
import type { FileView } from "@open-workspace/core/files";
import { teamDriveOperations, type TeamDrive } from "@open-workspace/core/team-drives";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { flowDslVersion } from "@open-workspace/automation-server/flows";
import { accountsServer, bearer, type Headers } from "./testing.ts";

/*
 * What is built, accepted and finished (EN1): the scenarios of the first enterprise release that the server answers,
 * through HTTP and MCP, on SQLite and on PostgreSQL.
 *
 * EAT-04: the three revocations of ENT-012, one after the other, against lists, search, a direct link, the content and
 *         its download, and the person's app; their other files and organizations stay as they were; an export they left
 *         waiting in the queue is cancelled when they are suspended.
 * EAT-07: a browser's files moved to the server, broken off, run again and run a third time, proved by drive.move.verify.
 * EAT-10: the company's provider sends a back-channel logout: the person's sessions end and their apps' tokens are refused.
 * EAT-11: a leaver's files and last-manager places, their Sites and their flows, are handed to a successor in one step;
 *         links and shares stay; the audit lists each file; a flow that ran as the leaver is off until the successor
 *         turns it on.
 * ENT-011: a session lasts no longer than its organization's maximum. ENT-013: downloads are in the audit.
 * ENT-015: the audit filtered by a period, a person, a file and a kind, and exported.
 */

type Engine = "sqlite" | "postgres";
const hash = (value: string) => createHash("sha256").update(value).digest("hex");

/** A stand-in for the company's OpenID Connect provider: its discovery document and the keys it signs with. */
const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
let provider: { issuer: string; server: Server };
before(async () => {
  const server = createServer((request, response) => {
    const issuer = provider.issuer;
    const send = (body: object) => response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
    if (request.url === "/.well-known/openid-configuration") {
      return send({
        issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`, jwks_uri: `${issuer}/jwks`,
        response_types_supported: ["code"], subject_types_supported: ["public"], id_token_signing_alg_values_supported: ["RS256"],
        backchannel_logout_supported: true, backchannel_logout_session_supported: true,
      });
    }
    if (request.url === "/jwks") return send({ keys: [{ ...keys.publicKey.export({ format: "jwk" }) as JsonWebKey, kid: "company-1", use: "sig", alg: "RS256" }] });
    response.writeHead(404).end();
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  provider = { issuer: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, server };
});
after(() => provider.server.close());

/** A logout token as the provider signs it (OpenID Connect Back-Channel Logout 1.0, section 2.4). */
function logoutToken(subject: string, change: Record<string, unknown> = {}) {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const head = encode({ alg: "RS256", kid: "company-1", typ: "logout+jwt" });
  const body = encode({
    iss: provider.issuer, aud: "workspace", iat: Math.floor(Date.now() / 1000), jti: randomUUID(), sub: subject, sid: "company-session",
    events: { "http://schemas.openid.net/event/backchannel-logout": {} }, ...change,
  });
  return `${head}.${body}.${sign("sha256", Buffer.from(`${head}.${body}`), keys.privateKey).toString("base64url")}`;
}

async function on(context: TestContext, engine: Engine, variables: Record<string, string> = {}) {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  if (pg) context.after(() => pg.stop());
  const server = await accountsServer(context, {
    ...(pg ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() } : {}), ...variables,
  });
  /** An MCP tool's answer, as its JSON, or its refusal. */
  const tool = async (name: string, input: object, who: Headers) => {
    const answer = await server.mcp("tools/call", { name: name.replaceAll(".", "_"), arguments: input }, who);
    const result = answer.body?.result;
    // A caller the endpoint does not take at all is refused before any tool: 401 or 403, with no result.
    if (!result) return { refused: true, body: answer.body };
    if (result.isError) return { refused: true, body: result.structuredContent ?? result.content?.[0]?.text };
    const text = result.content[0].text as string;
    // A tool answers JSON, or text when its output is a string.
    try { return { refused: false, body: JSON.parse(text) }; } catch { return { refused: false, body: text }; }
  };
  const json = (who: Headers) => ({ ...who, "content-type": "application/json" });
  /** An upload of `text` as a file of `who`'s. */
  async function upload(who: Headers, name: string, text: string, parentId: string | null = null) {
    const made = await server.call("POST", routes.files, { kind: "upload", name, parentId, mediaType: "text/plain", size: Buffer.byteLength(text) }, who);
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const stored = await server.call("PUT", routes.fileBytes(made.body.id), text, { ...who, "content-type": "application/octet-stream" });
    assert.equal(stored.status, 200, JSON.stringify(stored.body));
    return made.body as FileView;
  }
  return { ...server, tool, json, upload };
}

for (const engine of ["sqlite", "postgres"] as const) {
  const where = engine === "sqlite" ? "SQLite" : "PostgreSQL";

  test(`EAT-04 on ${where}: each of the three revocations reaches every way in, and nothing else`, async (context) => {
    const { call, capability, person, organization, database, app, tool, upload } = await on(context, engine);
    const ada = await person("ada", "member");
    const grace = await person("grace", "member");
    const hedy = await person("hedy", "admin");
    await organization("elsewhere", "Elsewhere Inc.");
    await database.organization.putMember("elsewhere", "grace", "member", "active", "test", Date.now());
    const graces = await app("Grace's assistant", grace, "read write");

    const budget = await upload(ada, "Budget 2027.txt", "Budget: 42");
    const notes = await upload(ada, "Team notes.txt", "Notes");
    for (const file of [budget, notes]) assert.equal((await capability("drive.access.grant", { id: file.id, subject: { kind: "user", id: "grace" }, role: "viewer" }, ada)).status, 200);
    const finance = (await capability(teamDriveOperations.create.id, { name: "Finance" }, ada)).body as TeamDrive;
    assert.equal((await capability(teamDriveOperations.addMember.id, { id: finance.id, userId: "grace", role: "viewer" }, ada)).status, 200);
    const forecast = (await call("POST", routes.files, { kind: "sheet", name: "Forecast", parentId: finance.id }, ada)).body as FileView;

    /** Every way in ENT-012 lists that this server answers alone, for one file, as Grace and her app. */
    async function reaches(file: FileView) {
      const listed = ((await call("GET", routes.files, undefined, grace)).body as FileView[] | { message: string });
      const found = (await capability("drive.file.search", { query: file.name.split(" ")[0] }, grace)).body as { files?: { id: string }[] };
      const link = await call("GET", routes.file(file.id), undefined, grace);
      const content = await call("GET", routes.fileContent(file.id), undefined, grace);
      const program = await tool("drive.file.read", { id: file.id }, graces.headers);
      return {
        list: Array.isArray(listed) && listed.some((entry) => entry.id === file.id),
        search: Boolean(found.files?.some((entry) => entry.id === file.id)),
        link: link.status === 200, content: content.status === 200 || content.status === 204, app: !program.refused,
      };
    }
    const everywhere = { list: true, search: true, link: true, content: true, app: true };
    const nowhere = { list: false, search: false, link: false, content: false, app: false };
    for (const file of [budget, notes, forecast]) assert.deepEqual(await reaches(file), everywhere, file.name);
    // Content and covers are kept by no cache (ENT-012).
    const read = await call("GET", routes.fileContent(budget.id), undefined, grace);
    assert.deepEqual([read.status, read.headers["cache-control"]], [200, "private, no-store"]);
    assert.equal((await call("GET", routes.files, undefined, grace)).headers["cache-control"], "private, no-store");

    // 1. Ada takes Grace off one file: that file is gone for her everywhere, the other stays.
    assert.equal((await capability("drive.access.revoke", { id: budget.id, subject: { kind: "user", id: "grace" } }, ada)).status, 200);
    assert.deepEqual(await reaches(budget), nowhere);
    assert.deepEqual(await reaches(notes), everywhere);
    assert.deepEqual(await reaches(forecast), everywhere);

    // 2. Ada removes Grace from the Team Drive: its file is gone for her, what was shared by name stays.
    assert.equal((await capability(teamDriveOperations.removeMember.id, { id: finance.id, userId: "grace" }, ada)).status, 200);
    assert.deepEqual(await reaches(forecast), nowhere);
    assert.deepEqual(await reaches(notes), everywhere);

    // 3. Hedy suspends Grace: nothing of the organization reaches her or her app; her other organization stays hers.
    const mine = await upload(grace, "Own plan.txt", "Plan", null);
    assert.equal((await call("PUT", routes.sessionWorkspace, { workspace: "elsewhere" }, grace)).status, 200);
    const elsewhere = await upload(grace, "Elsewhere plan.txt", "Plan");
    assert.equal((await call("PUT", routes.sessionWorkspace, { workspace: "default" }, grace)).status, 200);
    // An export of hers waits in the queue (the worker is off here), as conversions and exports do on a busy server.
    // Made empty: a sheet with rows is written by a task, which the worker, off here, would never run.
    const sheet = await capability("office.document.create", { kind: "sheet", name: "Grace's forecast" }, grace);
    assert.equal(sheet.status, 200, JSON.stringify(sheet.body));
    const queued = await capability("office.document.export", { id: sheet.body.id }, grace);
    assert.ok([200, 202].includes(queued.status), JSON.stringify(queued.body));
    assert.equal((await database.work.tasks.get(queued.body.id))?.state, "queued");
    assert.equal((await capability("organization.member.update", { userId: "grace", state: "suspended" }, hedy)).status, 200);
    // What she left waiting is cancelled, not left to be refused at its turn.
    const deadline = Date.now() + 5_000;
    while ((await database.work.tasks.get(queued.body.id))?.state !== "cancelled" && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal((await database.work.tasks.get(queued.body.id))?.state, "cancelled");
    for (const file of [notes, mine]) {
      assert.notEqual((await call("GET", routes.fileContent(file.id), undefined, grace)).status, 200, file.name);
      assert.equal((await tool("drive.file.read", { id: file.id }, graces.headers)).refused, true, file.name);
    }
    assert.notEqual((await capability("drive.file.list", {}, graces.headers)).status, 200);
    // Her session works in her other organization, where her file is as it was.
    const session = (await call("GET", routes.session, undefined, grace)).body as { principal: { workspace?: { id: string } } };
    assert.equal(session.principal.workspace?.id, "elsewhere");
    assert.equal((await call("GET", routes.fileContent(elsewhere.id), undefined, grace)).status, 200);
    // Ada's own files are untouched by any of it.
    for (const file of [budget, notes, forecast]) assert.equal((await call("GET", routes.file(file.id), undefined, ada)).status, 200);
  });

  test(`ENT-013 and ENT-015 on ${where}: every download is in the audit, which answers by period, person, file and kind and is exported`, async (context) => {
    const { call, capability, person, app, tool, upload } = await on(context, engine);
    const ada = await person("ada", "member");
    const grace = await person("grace", "member");
    const hedy = await person("hedy", "admin");
    const graces = await app("Grace's assistant", grace, "read");
    const start = Date.now();
    const report = await upload(ada, "Report.txt", "Quarter");
    const other = await upload(ada, "Other.txt", "Other");
    assert.equal((await capability("drive.access.grant", { id: report.id, subject: { kind: "user", id: "grace" }, role: "viewer" }, ada)).status, 200);
    assert.equal((await call("GET", routes.fileContent(report.id), undefined, grace)).status, 200);
    // A later range of the same download is the same copy.
    assert.equal((await call("GET", routes.fileContent(report.id), undefined, { ...grace, range: "bytes=3-" })).status, 206);
    assert.equal((await tool("drive.file.read", { id: report.id }, graces.headers)).body, "Quarter");
    assert.equal((await call("GET", routes.fileContent(other.id), undefined, ada)).status, 200);

    const downloads = (await capability("admin.audit.list", { kind: "drive.file.download", resource: report.id, from: start }, hedy)).body as {
      actor: { id: string }; channel: string; operation: { resource: { id: string } }; delegation?: { name: string };
    }[];
    assert.deepEqual(downloads.map((record) => [record.actor.id, record.channel, record.operation.resource.id, record.delegation?.name ?? ""]),
      [["grace", "mcp", report.id, "Grace's assistant"], ["grace", "page", report.id, ""]]);
    assert.deepEqual((await capability("admin.audit.list", { kind: "drive.file.download", actor: "ada" }, hedy)).body.map((record: { operation: { resource: { id: string } } }) => record.operation.resource.id), [other.id]);
    assert.deepEqual((await capability("admin.audit.list", { kind: "drive.file.download", to: start }, hedy)).body, []);

    const csv = await capability("admin.audit.export", { format: "csv", kind: "drive.file.download", resource: report.id }, hedy);
    assert.equal(csv.status, 200, JSON.stringify(csv.body));
    const lines = (csv.body.content as string).trimEnd().split("\r\n");
    assert.equal(lines.length, 3);
    assert.match(lines[1], new RegExp(`,grace,grace,person,Grace's assistant,mcp,drive\\.file\\.download,done,drive\\.file,${report.id},`));
    const exported = await capability("admin.audit.export", { format: "json", actor: "grace", kind: "drive." }, hedy);
    assert.equal(exported.body.mediaType, "application/json");
    assert.equal((JSON.parse(exported.body.content) as unknown[]).length, exported.body.count);
    // The export is in the audit too, and is for administrators alone.
    assert.equal((await capability("admin.audit.export", { format: "csv" }, ada)).status, 403);
    assert.equal((await capability("admin.audit.list", { capability: "admin.audit.export", actor: "hedy" }, hedy)).body.length, 2);
  });

  test(`EAT-07 on ${where}: a browser's files moved, broken off, run again and a third time, are proved the same as the source`, async (context) => {
    const { call, capability, person, app, tool } = await on(context, engine);
    const ada = await person("ada", "member");
    const adas = await app("Ada's assistant", ada, "read");
    const at = Date.UTC(2026, 10, 1);
    const snapshot = (rev: number, text: string) => ({ id: "unit", rev, body: { dataStream: `${text}\r\n` } });
    // What the browser held: a folder, a document and a sheet in it, and one whose id someone else's file has.
    const source = [
      { id: randomUUID(), kind: "folder", name: "Plans", parentId: null, createdAt: at, modifiedAt: at },
      { id: "", kind: "doc", name: "Launch", parentId: "", createdAt: at, modifiedAt: at, content: snapshot(7, "Launch in May") },
      { id: "", kind: "sheet", name: "Costs", parentId: "", createdAt: at, modifiedAt: at, content: snapshot(12, "Costs") },
    ];
    source[1].id = randomUUID();
    source[2].id = randomUUID();
    source[1].parentId = source[0].id;
    source[2].parentId = source[0].id;
    const described = source.map(({ id, kind, name, parentId, content }) => ({
      id, kind, name, parentId, ...(content ? { revision: content.rev, sha256: hash(JSON.stringify(content)) } : {}),
    }));
    const files = source.map(({ content: _content, ...entry }) => entry);

    // The catalog arrives, and the move breaks off after the first document's content.
    const imported = await call("POST", routes.catalogImport, { files }, ada);
    assert.equal(imported.status, 200, JSON.stringify(imported.body));
    const ids = imported.body.ids as Record<string, string>;
    assert.equal((await call("PUT", routes.importedSnapshot(ids[source[1].id] ?? source[1].id), source[1].content, ada)).status, 204);
    const broken = (await capability("drive.move.verify", { files: described, ids }, ada)).body;
    assert.equal(broken.same, false);
    assert.deepEqual(broken.files.filter((entry: { differences: unknown[] }) => entry.differences.length).map((entry: { id: string; differences: { field: string }[] }) => [entry.id, entry.differences.map((difference) => difference.field)]),
      [[source[2].id, ["content"]]]);

    // Run again: the catalog is not taken twice, the content that is missing arrives.
    assert.equal((await call("POST", routes.catalogImport, { files }, ada)).status, 409);
    assert.equal((await call("PUT", routes.importedSnapshot(ids[source[2].id] ?? source[2].id), source[2].content, ada)).status, 204);
    const proved = (await capability("drive.move.verify", { files: described, ids }, ada)).body;
    assert.deepEqual([proved.same, proved.checked], [true, 3]);

    // A third run changes nothing: the catalog is as it was, and the report over MCP is the same.
    const listed = (await call("GET", routes.files, undefined, ada)).body as FileView[];
    assert.equal((await call("POST", routes.catalogImport, { files }, ada)).status, 409);
    assert.deepEqual(((await call("GET", routes.files, undefined, ada)).body as FileView[]).map((file) => [file.id, file.parentId, file.modifiedAt]), listed.map((file) => [file.id, file.parentId, file.modifiedAt]));
    const overMcp = await tool("drive.move.verify", { files: described, ids }, adas.headers);
    assert.deepEqual(overMcp.body, proved);

    // A difference is named: a changed snapshot, a moved file, a file that never arrived.
    const changed = (await capability("drive.move.verify", { files: [
      { ...described[1], revision: 8 }, { ...described[2], parentId: null }, { id: "never-moved", parentId: null },
    ], ids }, ada)).body;
    assert.deepEqual(changed.files.map((entry: { differences: { field: string }[] }) => entry.differences.map((difference) => difference.field)), [["revision"], ["place"], ["missing"]]);
    assert.equal((await capability("drive.move.verify", { files: [{ id: "x", parentId: null, sha256: "not-a-hash" }] }, ada)).status, 400);
  });

  test(`ENT-004 on ${where}: an upload's original is proved by its SHA-256`, async (context) => {
    const { capability, person, upload } = await on(context, engine);
    const ada = await person("ada", "member");
    const text = `Minutes ${randomBytes(8).toString("hex")}`;
    const file = await upload(ada, "Minutes.txt", text);
    const report = (await capability("drive.move.verify", { files: [{ id: file.id, parentId: null, name: "Minutes.txt", kind: "upload", sha256: hash(text) }] }, ada)).body;
    assert.equal(report.same, true, JSON.stringify(report));
    const wrong = (await capability("drive.move.verify", { files: [{ id: file.id, parentId: null, sha256: hash("something else") }] }, ada)).body;
    assert.deepEqual(wrong.files[0].differences, [{ field: "sha256", source: hash("something else"), target: hash(text) }]);
  });

  test(`EAT-11 on ${where}: everything a leaver owns is handed to a successor in one step, links and shares kept, each file audited`, async (context) => {
    const { call, capability, person, app, tool, upload } = await on(context, engine);
    const ada = await person("ada", "member");
    const grace = await person("grace", "member");
    const bob = await person("bob", "member");
    const hedy = await person("hedy", "admin");
    const plans = (await call("POST", routes.files, { kind: "folder", name: "Plans", parentId: null }, ada)).body as FileView;
    const launch = (await call("POST", routes.files, { kind: "doc", name: "Launch", parentId: plans.id }, ada)).body as FileView;
    const minutes = await upload(ada, "Minutes.txt", "Minutes", plans.id);
    const bobs = (await call("POST", routes.files, { kind: "doc", name: "Bob's notes", parentId: null }, bob)).body as FileView;
    assert.equal((await capability("drive.access.grant", { id: plans.id, subject: { kind: "user", id: "bob" }, role: "editor" }, ada)).status, 200);
    const finance = (await capability(teamDriveOperations.create.id, { name: "Finance" }, ada)).body as TeamDrive;
    const research = (await capability(teamDriveOperations.create.id, { name: "Research" }, ada)).body as TeamDrive;
    // Research has a second manager, so Ada is not its last one.
    assert.equal((await capability(teamDriveOperations.addMember.id, { id: research.id, userId: "bob", role: "manager" }, ada)).status, 200);
    // Her Site, whose published site Bob sees; a flow kept as a file, off; and a flow of one step, on, running as her.
    const site = await capability("sites.project.create", { name: "Team page" }, ada);
    assert.equal(site.status, 200, JSON.stringify(site.body));
    assert.equal((await capability("sites.access.grant", { site: site.body.id, subject: { kind: "user", id: "bob" }, role: "viewer" }, ada)).status, 200);
    const drafted = await capability("automation.flow.create", { definition: { document: { dsl: flowDslVersion, namespace: "default", name: "weekly", version: "1.0.0" }, do: [{ note: { set: { count: 1 } } }] } }, ada);
    assert.equal(drafted.status, 200, JSON.stringify(drafted.body));
    const single = await capability("automation.flow.create", { name: "List on new files", starter: { event: "files.file.created" }, step: { capability: "drive.file.list", input: {} } }, ada);
    assert.equal(single.status, 200, JSON.stringify(single.body));
    assert.equal(single.body.enabled, true);
    // Both flows are files of her My Drive, as Sites are.
    const mine = [plans.id, launch.id, minutes.id, site.body.id as string, drafted.body.id as string, single.body.id as string].sort();

    // Ada leaves; Hedy hands everything of hers to Grace.
    assert.equal((await capability("organization.member.remove", { userId: "ada" }, hedy)).status, 200);
    // Ada, no longer a member, administers nothing here.
    assert.equal((await capability("drive.admin.owner.transfer", { from: "ada", to: "grace" }, ada)).status, 403);
    assert.equal((await capability("drive.admin.owner.transfer", { from: "ada", to: "nobody" }, hedy)).status, 400);
    const handed = await capability("drive.admin.owner.transfer", { from: "ada", to: "grace" }, hedy);
    assert.equal(handed.status, 200, JSON.stringify(handed.body));
    assert.deepEqual(handed.body.files.map((file: { id: string }) => file.id).sort(), mine);
    assert.deepEqual(handed.body.drives.map((drive: { id: string }) => drive.id), [finance.id]);
    assert.deepEqual(handed.body.kept, []);
    // Her flows are Grace's in the same step; the one that ran as Ada is off until Grace turns it on as herself.
    assert.deepEqual(handed.body.more.map((item: { module: string; kind: string; id: string }) => [item.module, item.kind, item.id]).sort(),
      [["automation", "flow", drafted.body.id], ["automation", "flow", single.body.id]].sort());
    const flows = (await capability("automation.flow.list", {}, grace)).body as { id: string; owner: { id: string }; enabled: boolean }[];
    assert.deepEqual(flows.filter((flow) => flow.id === single.body.id).map((flow) => [flow.owner.id, flow.enabled]), [["grace", false]]);
    const kept = (await capability("automation.flow.get", { id: drafted.body.id }, grace)).body as { owner: { id: string }; enabled: boolean };
    assert.deepEqual([kept.owner.id, kept.enabled], ["grace", false]);
    const transferred = (await capability("admin.event.list", { type: "automation.flow.transferred", limit: 10 }, hedy)).body as { data: { id: string; from: string; to: string } }[];
    assert.deepEqual(transferred.map((event) => [event.data.from, event.data.to]), [["ada", "grace"], ["ada", "grace"]]);
    // Her Site is Grace's to manage, and Bob still sees its published site.
    const sharing = (await capability("sites.access.get", { site: site.body.id }, grace)).body as { owner: string; grants: { subject: { id: string }; role: string }[] };
    assert.deepEqual([sharing.owner, sharing.grants.map((grant) => `${grant.subject.id} ${grant.role}`)], ["grace", ["bob viewer"]]);

    // Grace opens Ada's old links; the share Ada made stays, now from Grace; Bob's own file is still Bob's.
    for (const file of [plans, launch, minutes]) {
      const opened = await call("GET", routes.file(file.id), undefined, grace);
      assert.deepEqual([opened.status, opened.body.owner?.id], [200, "grace"], file.name);
    }
    assert.equal((await call("GET", routes.fileContent(minutes.id), undefined, grace)).status, 200);
    const shared = (await capability("drive.access.get", { id: plans.id }, grace)).body as { owner: string; grants: { subject: { id: string }; role: string }[] };
    assert.deepEqual([shared.owner, shared.grants.map((grant) => `${grant.subject.id} ${grant.role}`)], ["grace", ["bob editor"]]);
    assert.equal((await call("GET", routes.file(launch.id), undefined, bob)).status, 200);
    assert.equal((await call("GET", routes.file(bobs.id), undefined, bob)).body.owner?.id, "bob");
    // Grace manages Finance in Ada's place; Research kept its other manager and is not hers.
    const drives = (await capability("drive.drive.list", {}, grace)).body as TeamDrive[];
    assert.deepEqual(drives.map((drive) => [drive.id, drive.role]), [[finance.id, "manager"]]);

    // The audit lists each file handed over, whose it was and whose it became.
    const records = (await capability("admin.audit.list", { capability: "drive.admin.file.transfer" }, hedy)).body as { actor: { id: string }; operation: { resource: { id: string }; handover: { from: string; to: string } } }[];
    assert.deepEqual(records.map((record) => record.operation.resource.id).sort(), mine);
    assert.ok(records.every((record) => record.actor.id === "hedy" && record.operation.handover.from === "ada" && record.operation.handover.to === "grace"));
    assert.equal((await capability("admin.audit.list", { resource: launch.id, kind: "drive.admin." }, hedy)).body.length, 1);

    // Run again, over MCP where the organization opened administration to apps: nothing is Ada's any more.
    assert.equal((await capability("admin.setting.change", { key: "workspace.mcpAdministration", value: true, expectedVersion: 0 }, hedy)).status, 200);
    const hedys = await app("Hedy's console", hedy, "read write administer");
    const again = await tool("drive.admin.owner.transfer", { from: "ada", to: "grace" }, hedys.headers);
    assert.equal(again.refused, false, JSON.stringify(again.body));
    assert.deepEqual([again.body.files, again.body.drives, again.body.more], [[], [], []]);
  });

  test(`EAT-10 on ${where}: the provider's back-channel logout ends the person's sessions and their apps' tokens`, async (context) => {
    const { call, capability, person, app, database, form } = await on(context, engine, { WORKSPACE_OIDC_ISSUER: provider.issuer });
    const ada = await person("ada", "member");
    const grace = await person("grace", "member");
    await database.accounts.link(provider.issuer, "ada-at-company", "ada");
    await database.accounts.link(provider.issuer, "grace-at-company", "grace");
    const adas = await app("Ada's assistant", ada, "read write");
    const graces = await app("Grace's assistant", grace, "read write");
    const address = "/workspace-api/sign-in/oidc/back-channel-logout";
    const logout = (token: string) => call("POST", address, form({ logout_token: token }), { "content-type": "application/x-www-form-urlencoded" });
    assert.equal((await capability("drive.file.list", {}, adas.headers)).status, 200);

    // A token not signed by the provider, or for another client, ends nothing.
    const forged = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const good = logoutToken("ada-at-company");
    const [head, body] = good.split(".");
    assert.equal((await logout(`${head}.${body}.${sign("sha256", Buffer.from(`${head}.${body}`), forged.privateKey).toString("base64url")}`)).status, 400);
    assert.equal((await logout(logoutToken("ada-at-company", { aud: "another-tool" }))).status, 400);
    assert.equal((await call("GET", routes.session, undefined, ada)).body.principal?.user.id, "ada");

    const started = Date.now();
    const answered = await logout(good);
    assert.deepEqual([answered.status, answered.headers["cache-control"]], [200, "no-store"]);
    assert.ok(Date.now() - started < 60_000);
    // Her session is over and her app's token is refused; Grace is untouched.
    assert.equal((await call("GET", routes.session, undefined, ada)).body.principal, null);
    assert.equal((await capability("drive.file.list", {}, adas.headers)).status, 401);
    assert.equal((await call("POST", "/workspace-api/oauth/token", form({ grant_type: "refresh_token", refresh_token: adas.tokens.refresh_token, client_id: adas.client }), { "content-type": "application/x-www-form-urlencoded" })).status, 400);
    assert.equal((await call("GET", routes.session, undefined, grace)).body.principal?.user.id, "grace");
    assert.equal((await capability("drive.file.list", {}, graces.headers)).status, 200);
    // The same token again is refused; a subject nobody has is taken and ends nothing.
    assert.equal((await logout(good)).status, 400);
    assert.equal((await logout(logoutToken("someone-else"))).status, 200);
    // The organization's audit says her sessions ended.
    const hedy = await person("hedy", "admin");
    const ended = (await capability("admin.audit.list", { capability: "identity.session.end" }, hedy)).body as { actor: { id: string } }[];
    assert.deepEqual(ended.map((record) => record.actor.id), ["ada"]);
  });

  test(`ENT-011 on ${where}: a session lasts no longer than its organization's maximum`, async (context) => {
    const { call, capability, person, database } = await on(context, engine);
    const hedy = await person("hedy", "admin");
    await person("ada", "member");
    const session = async (startedHoursAgo: number) => {
      const token = randomBytes(16).toString("hex");
      const now = Date.now();
      await database.accounts.putSession(hash(token), "ada", now - startedHoursAgo * 3_600_000, now + 24 * 3_600_000);
      return { cookie: `ow_session=${token}`, origin: "http://127.0.0.1:4999" };
    };
    const older = await session(3);
    const newer = await session(0.5);
    // 14 days by default: a session of three hours stands.
    assert.equal((await call("GET", routes.session, undefined, older)).body.principal?.user.id, "ada");
    const shorter = await capability("admin.setting.change", { key: "identity.sessionMaxHours", value: 2, expectedVersion: 0 }, hedy);
    assert.equal(shorter.status, 200, JSON.stringify(shorter.body));
    assert.equal((await call("GET", routes.session, undefined, older)).body.principal, null);
    assert.equal((await call("GET", routes.files, undefined, older)).status, 401);
    assert.equal((await call("GET", routes.session, undefined, newer)).body.principal?.user.id, "ada");
    // The bounds are an hour and 30 days.
    assert.equal((await capability("admin.setting.change", { key: "identity.sessionMaxHours", value: 721, expectedVersion: 1 }, hedy)).status, 400);
  });
}
