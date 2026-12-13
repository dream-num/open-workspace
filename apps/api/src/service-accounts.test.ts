import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import { CLIENT_ASSERTION_TYPE, serviceAccountCapabilities as ops, type ServiceAccount, type ServiceAccountIssue } from "@open-workspace/core/service-account";
import { teamDriveOperations } from "@open-workspace/core/team-drives";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer, bearer, kindGrant, PAGE, type Headers } from "./testing.ts";

/** Reading the organization's brand and active interface pack are Admin's non-administrative tools for every caller including service accounts (U4, U8). */
const everyone = new Set(["admin_brand_get", "admin_brand_color_check", "admin_interface_get"]);
/** Member self-service admin standing (`admin.me`, SR-I.2), personal appearance (U8), personal Takeout (BP37), and file-based export imports (BP53): non-administrative for human members, never offered to service accounts. */
const memberNonAdmin = new Set([
  ...everyone,
  "admin_appearance_get", "admin_appearance_update",
  "admin_me",
  "admin_feedback_get", "admin_feedback_list", "admin_feedback_submit",
  "admin_export_personal_sources", "admin_export_personal_create", "admin_export_personal_list", "admin_export_personal_get", "admin_export_personal_cancel",
  "admin_import_cancel", "admin_import_get", "admin_import_list", "admin_import_preview", "admin_import_start",
]);

/*
 * Service accounts and consent (K6, decision 0056; AGF-030 to AGF-032): the acceptance scenarios AGT-24, AGT-25 and
 * AGT-26 of docs/requirements-agent-friendly.md, through HTTP and through MCP, on SQLite and on PostgreSQL.
 *
 * Every secret here is made by the server under test, in a database that is thrown away with it; none is written
 * down, and what the tests say about a secret is where it does not appear.
 */

type Workspace = Awaited<ReturnType<typeof accountsServer>>;
const engines = ["sqlite", "postgres"] as const;
const needsPostgres = (engine: (typeof engines)[number]) => engine === "postgres" && !process.env.WORKSPACE_TEST_DATABASE_URL ? "requires the PostgreSQL test service" : false;

async function workspace(context: TestContext, engine: (typeof engines)[number], variables: Record<string, string> = {}) {
  const postgres = engine === "postgres" ? await startTestPostgres() : undefined;
  if (postgres) context.after(() => postgres.stop());
  return accountsServer(context, { ...variables, ...(postgres ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await postgres.database() } : {}) });
}

interface Tool { content?: { text?: string }[]; isError?: boolean; structuredContent?: { code?: string } }
/** What a tool answered over MCP, and whether it was a refusal. */
async function tool({ mcp }: Workspace, who: Headers, name: string, args: object = {}) {
  const answer = await mcp("tools/call", { name, arguments: args }, who);
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  const result = answer.body.result as Tool;
  const text = (result.content ?? []).map((part) => part.text ?? "").join("\n");
  // An answer comes as text: JSON, where the capability answers with an object.
  const value = (): unknown => { try { return JSON.parse(text); } catch { return undefined; } };
  return { refused: result.isError === true, error: result.isError ? result.structuredContent : undefined, text, value: value() };
}
/** Every tool the caller is listed, page by page. */
const toolNames = async ({ mcp }: Workspace, who: Headers) => {
  const names: string[] = [];
  for (let cursor: string | undefined, pages = 0; pages < 50; pages += 1) {
    const listed = await mcp("tools/list", cursor ? { cursor } : {}, who);
    assert.equal(listed.status, 200, JSON.stringify(listed.body));
    names.push(...(listed.body.result.tools as { name: string }[]).map((entry) => entry.name));
    cursor = listed.body.result.nextCursor as string | undefined;
    if (!cursor) break;
  }
  return names;
};
const basic = (id: string, secret: string): Headers => ({ authorization: `Basic ${Buffer.from(`${encodeURIComponent(id)}:${encodeURIComponent(secret)}`).toString("base64")}` });
const form = { "content-type": "application/x-www-form-urlencoded" };
/** A service account asks for a token with its secret, the way RFC 6749 has it: HTTP Basic and a form. */
const credentials = ({ call }: Workspace, id: string, secret: string, more: Record<string, string> = {}) =>
  call("POST", "/workspace-api/oauth/token", new URLSearchParams({ grant_type: "client_credentials", ...more }).toString(), { ...form, ...basic(id, secret) });

for (const engine of engines) {
  test(`${engine}: Ada, in two organizations, connects an assistant to each: the page names account and organization, and a grant reaches only its own (AGT-24)`,
    { skip: needsPostgres(engine), timeout: 120_000 }, async (context) => {
      const server = await workspace(context, engine);
      const { call, capability, person, organization, database, app, approval, token } = server;
      await organization("acme", "Acme");
      const ada = await person("ada", "member");
      const firstMembership = await database.organization.member("default", "ada");
      assert.ok(firstMembership);
      await database.organization.putMember("acme", "ada", "member", "active", "test", firstMembership.joinedAt + 1);
      await organization("elsewhere", "Elsewhere");
      const work = async (id: string) => assert.equal((await call("PUT", "/workspace-api/session/workspace", { workspace: id }, ada)).status, 200);

      // Ada has something in each organization.
      const mine = (await capability("drive.folder.create", { name: "Plans of the first" }, ada)).body.id as string;
      await work("acme");
      const acmes = (await capability("drive.folder.create", { name: "Plans of Acme" }, ada)).body.id as string;
      await work("default");

      // The assistant registers and sends her browser to the authorization endpoint. Nothing it adds to the address
      // reaches the page: not an answer, not an account, not an organization.
      const client = (await call("POST", "/workspace-api/oauth/register", {
        client_name: "Assistant", redirect_uris: ["http://127.0.0.1/callback"], grant_types: ["authorization_code", "refresh_token", "urn:ietf:params:oauth:grant-type:device_code"],
      })).body.client_id as string;
      const verifier = "v".repeat(64);
      const access = kindGrant("drive.file", "reach", "read", "trash");
      const request = {
        authorization_details: JSON.stringify([access]),
        response_type: "code", client_id: client, redirect_uri: "http://127.0.0.1:5000/callback", scope: "read write", state: "s-24",
        code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256",
      };
      const sent = await call("GET", `/workspace-api/oauth/authorize?${new URLSearchParams({ ...request, approve: "true", account: "ada", workspace: "acme", prompt: "none" })}`);
      assert.equal(sent.status, 302);
      const carried = new URLSearchParams(String(sent.headers.location).split("?")[1]);
      assert.deepEqual([...carried.keys()].sort(), Object.keys(request).sort());
      assert.equal(new URL(String(sent.headers.location)).origin, PAGE);

      // The page names her account and the organization the grant would be for, and the others she may choose.
      const asked = (await call("POST", "/workspace-api/oauth/request", request, ada)).body;
      assert.deepEqual(asked.person, { id: "ada", name: "ada", email: "ada@example.com" });
      assert.deepEqual(asked.workspace, { id: "default", name: "My organization" });
      assert.deepEqual(asked.workspaces, [{ id: "default", name: "My organization" }, { id: "acme", name: "Acme" }]);
      // She chooses Acme on the page and is shown Acme; an organization she is not in is not hers to choose.
      assert.deepEqual((await call("POST", "/workspace-api/oauth/request", { ...request, workspace: "acme" }, ada)).body.workspace, { id: "acme", name: "Acme" });
      assert.equal((await call("POST", "/workspace-api/oauth/request", { ...request, workspace: "elsewhere" }, ada)).status, 403);

      // An approval that does not name the account and the organization she was shown approves nothing, whatever
      // else it carries; neither does one for another account, or one for an organization she is not in.
      for (const answer of [{ approve: true }, { approve: true, workspace: "default" }, { approve: true, account: "ada" }, { approve: true, account: "grace", workspace: "default" }]) {
        const refused = await call("POST", "/workspace-api/oauth/consent", { ...request, ...answer }, ada);
        assert.equal(refused.status, 400, JSON.stringify(answer));
        assert.equal(refused.body.redirect, undefined);
      }
      assert.equal((await call("POST", "/workspace-api/oauth/consent", { ...request, approve: true, account: "ada", workspace: "elsewhere" }, ada)).status, 403);
      assert.equal((await call("POST", "/workspace-api/oauth/consent", { ...request, approve: true, account: "ada", workspace: "default" }, { cookie: ada.cookie })).status, 403,
        "an answer that does not come from the workspace's own page is not taken");
      assert.deepEqual((await capability("identity.app.list", {}, ada)).body, [], "nothing was granted along the way");

      // She approves for the first organization. The connection says which organization it is for.
      const answered = await call("POST", "/workspace-api/oauth/consent", { ...await approval(request, ada), selected: [{ index: 0, duration: "P7D" }] }, ada);
      const code = new URL(answered.body.redirect).searchParams.get("code")!;
      const first = (await token({ grant_type: "authorization_code", client_id: client, code, redirect_uri: request.redirect_uri, code_verifier: verifier })).body;
      assert.equal(first.organization_id, "default");
      assert.equal(first.organization_name, "My organization");
      const inFirst = bearer(first.access_token);

      // The assistant lists the first organization's tools and files, over HTTP and over MCP, and reaches nothing of the second.
      const helloFirst = await server.mcp("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "Assistant", version: "1" } }, inFirst);
      assert.equal(helloFirst.status, 200);
      assert.equal(helloFirst.body.result.serverInfo.name, "open-workspace");
      assert.equal(helloFirst.body.result.serverInfo.title, "Open Workspace — My organization");
      assert.ok((await toolNames(server, inFirst)).includes("drive_file_list"));
      const seen = await tool(server, inFirst, "drive_file_list");
      assert.match(seen.text, /Plans of the first/);
      assert.doesNotMatch(seen.text, /Plans of Acme/);
      assert.deepEqual((await capability("drive.file.list", {}, inFirst)).body.map((entry: { id: string }) => entry.id), [mine]);
      assert.equal((await capability("drive.access.explain", { id: acmes }, inFirst)).status, 404);
      const reached = await tool(server, inFirst, "drive_file_trash", { id: acmes });
      assert.equal(reached.refused, true);
      assert.equal(reached.error?.code, "not_found");
      // Her session moving to Acme does not move the grant.
      await work("acme");
      assert.deepEqual((await capability("drive.file.list", {}, inFirst)).body.map((entry: { id: string }) => entry.id), [mine]);

      // Connecting for the second organization is a grant of its own, shown under its name.
      const second = await app("Assistant", ada, { items: [access] }, "acme", client);
      assert.equal(second.tokens.organization_name, "Acme");
      const helloSecond = await server.mcp("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "Assistant", version: "1" } }, second.headers);
      assert.equal(helloSecond.status, 200);
      assert.equal(helloSecond.body.result.serverInfo.name, "open-workspace");
      assert.equal(helloSecond.body.result.serverInfo.title, "Open Workspace — Acme");
      assert.deepEqual((await capability("drive.file.list", {}, second.headers)).body.map((entry: { id: string }) => entry.id), [acmes]);
      assert.equal((await capability("drive.access.explain", { id: mine }, second.headers)).status, 404);
      const grants = (await capability("identity.app.list", {}, ada)).body as { grant: string; name: string; workspace: string; workspaceName: string }[];
      assert.deepEqual(grants.map((entry) => [entry.name, entry.workspace, entry.workspaceName]), [["Assistant", "acme", "Acme"], ["Assistant", "default", "My organization"]]);

      // Taking one back leaves the other.
      assert.equal((await capability("identity.app.revoke", { grant: grants.find((entry) => entry.workspace === "default")!.grant }, ada)).status, 200);
      assert.equal((await call("GET", "/workspace-api/files", undefined, inFirst)).status, 401);
      assert.equal((await mcpStatus(server, inFirst)), 401);
      assert.deepEqual((await capability("drive.file.list", {}, second.headers)).body.map((entry: { id: string }) => entry.id), [acmes]);
      assert.ok((await toolNames(server, second.headers)).includes("drive_file_list"));
      assert.deepEqual(((await capability("identity.app.list", {}, ada)).body as { workspaceName: string }[]).map((entry) => entry.workspaceName), ["Acme"]);
    });

  test(`${engine}: an administrator creates the service account "Invoices import"; a program signs in with its credential, which is rotated, then revoked (AGT-25)`,
    { skip: needsPostgres(engine), timeout: 180_000 }, async (context) => {
      const server = await workspace(context, engine);
      const { call, capability, person } = server;
      const grace = await person("grace", "admin", "default", 3 * 24 * 60 * 60 * 1000);
      const ada = await person("ada", "member", "default", 3 * 24 * 60 * 60 * 1000);

      // What the organization holds: a folder to read, a folder to write into, and one nobody gave the account.
      const reports = (await capability("drive.folder.create", { name: "Reports" }, grace)).body.id as string;
      const invoices = (await capability("drive.folder.create", { name: "Invoices" }, grace)).body.id as string;
      const personal = (await capability("drive.folder.create", { name: "Personal" }, grace)).body.id as string;
      const forEveryone = (await capability("drive.folder.create", { name: "For everyone" }, grace)).body.id as string;
      assert.equal((await capability("drive.access.grant", { id: forEveryone, subject: { kind: "members" }, role: "editor" }, grace)).status, 200);

      // Only an administrator creates one, and somebody of the organization answers for it.
      const wanted = { name: "Invoices import", purpose: "Brings the invoices of the accounting system in every night", responsible: "grace" };
      assert.equal((await capability(ops.create.id, wanted, ada)).status, 403);
      assert.equal((await capability(ops.create.id, { ...wanted, responsible: "nobody" }, grace)).status, 400);
      const created = await capability(ops.create.id, wanted, grace);
      assert.equal(created.status, 200, JSON.stringify(created.body));
      const issue = created.body as ServiceAccountIssue;
      const id = issue.account.id;
      const secret = issue.credential.secret!;
      assert.match(secret, /^ows_[\w-]{43}$/);
      assert.equal(issue.tokenEndpoint, `${PAGE}/workspace-api/oauth/token`);
      assert.deepEqual([issue.account.name, issue.account.scopes, issue.account.state, issue.account.administers, issue.account.responsible], ["Invoices import", ["read", "write"], "active", false, { id: "grace", name: "grace" }]);

      // The secret is in that one answer. The list has the credential without it, and the store has only its hash.
      const listed = await capability(ops.list.id, {}, grace);
      assert.equal(JSON.stringify(listed.body).includes(secret), false);
      assert.deepEqual((listed.body.accounts as ServiceAccount[]).map((entry) => [entry.name, entry.credentials.map((credential) => credential.kind)]), [["Invoices import", ["secret"]]]);
      const kept = await server.database.apps.serviceCredentials(id);
      assert.deepEqual(kept.map((entry) => entry.secretHash), [createHash("sha256").update(secret).digest("hex")]);
      assert.equal(JSON.stringify(kept).includes(secret), false);

      // It is nobody's member seat and not an app people use; it cannot sign in to the page.
      assert.equal(((await capability("organization.member.list", {}, grace)).body as { userId: string }[]).some((member) => member.userId === id), false);
      assert.deepEqual((await capability("identity.client.list", {}, grace)).body, []);
      assert.equal((await call("POST", "/workspace-api/oauth/device", new URLSearchParams({ client_id: id }).toString(), form)).status, 401, "nobody signs in through its client");

      // Grace gives it read on one folder and write on another, by name, as she would a person.
      assert.equal((await capability("drive.access.grant", { id: reports, subject: { kind: "user", id }, role: "viewer" }, grace)).status, 200);
      assert.equal((await capability("drive.access.grant", { id: invoices, subject: { kind: "user", id }, role: "editor" }, grace)).status, 200);
      assert.deepEqual((await capability("authorization.grant.list", { subject: { kind: "user", id } }, grace)).body.grants.map((entry: { id: string; role: string }) => [entry.id, entry.role]).sort(),
        [[invoices, "editor"], [reports, "viewer"]].sort());
      assert.equal((await capability("authorization.grant.list", { subject: { kind: "user", id } }, ada)).status, 403);

      // The program signs in with the credential. A wrong secret and an account that does not exist get one answer.
      const wrong = await credentials(server, id, `ows_${"x".repeat(43)}`);
      const unknown = await credentials(server, randomUUID(), secret);
      assert.equal(wrong.status, 401);
      assert.deepEqual(unknown.body, wrong.body);
      assert.equal((await credentials(server, id, secret, { scope: "read write administer" })).body.error, "invalid_scope", "it cannot ask for more than it was given");
      const signedIn = await credentials(server, id, secret);
      assert.equal(signedIn.status, 200, JSON.stringify(signedIn.body));
      assert.deepEqual([signedIn.body.token_type, signedIn.body.scope, signedIn.body.expires_in, signedIn.body.refresh_token, signedIn.body.organization_name],
        ["Bearer", "read write", 3600, undefined, "My organization"]);
      assert.equal(signedIn.headers["cache-control"], "no-store");
      const it = bearer(signedIn.body.access_token);
      // The same with the secret in the form instead of the header.
      const posted = await call("POST", "/workspace-api/oauth/token", new URLSearchParams({ grant_type: "client_credentials", client_id: id, client_secret: secret }).toString(), form);
      assert.equal(posted.status, 200);

      // Over MCP its tools are those of a caller that reads and writes; no administrative one is among them.
      const helloService = await server.mcp("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "Invoices", version: "1" } }, it);
      assert.equal(helloService.status, 200);
      assert.equal(helloService.body.result.serverInfo.name, "open-workspace");
      assert.equal(helloService.body.result.serverInfo.title, "Open Workspace — My organization");
      const tools = await toolNames(server, it);
      assert.ok(tools.includes("drive_file_list") && tools.includes("drive_folder_create"));
      assert.deepEqual(tools.filter((name) => !everyone.has(name) && /^(identity_serviceaccount|admin_|organization_member_(invite|change)|authorization_grant)/.test(name)), []);

      // Its files are those it was given by name: not the folder nobody gave it, and not what every member has.
      const seen = await tool(server, it, "drive_file_list");
      assert.match(seen.text, /Reports/);
      assert.match(seen.text, /Invoices/);
      assert.doesNotMatch(seen.text, /Personal|For everyone/);
      assert.deepEqual(((await capability("drive.file.list", {}, it)).body as { name: string }[]).map((entry) => entry.name).sort(), ["Invoices", "Reports"]);

      // It writes where it was given write, over MCP and over HTTP, and what it makes carries its name.
      const made = await tool(server, it, "drive_folder_create", { name: "March", folder: invoices });
      assert.equal(made.refused, false, made.text);
      const viaHttp = await capability("drive.folder.create", { name: "April", folder: invoices }, it);
      assert.equal(viaHttp.status, 200, JSON.stringify(viaHttp.body));
      assert.deepEqual(viaHttp.body.owner, { id, name: "Invoices import", me: true });
      // A write elsewhere is refused with the reason: where it only reads, and where it was given nothing.
      const readOnly = await tool(server, it, "drive_folder_create", { name: "Not here", folder: reports });
      assert.equal(readOnly.refused, true);
      assert.match(readOnly.text, /needs an editor's access/);
      const viaHttpRefused = await capability("drive.folder.create", { name: "Not here", folder: reports }, it);
      assert.equal(viaHttpRefused.status, 403);
      assert.match(viaHttpRefused.body.message, /needs an editor's access/);
      for (const folder of [personal, forEveryone]) {
        const refused = await capability("drive.folder.create", { name: "Not here", folder }, it);
        assert.equal(refused.status, 404, JSON.stringify(refused.body));
        assert.match(refused.body.message, /no such file, or it has not been shared with you/i);
      }
      // A shared drive: it is made a member with a role, as Google Drive takes a service account, and reaches the
      // drive by that role. It is one of the organization's own, so a drive that keeps guests out takes it all the same.
      const drive = (await capability(teamDriveOperations.create.id, { name: "Accounting" }, grace)).body as { id: string; settings: { allowGuests: boolean }; settingsVersion: number };
      assert.equal(drive.settings.allowGuests, false);
      const ledgers = (await capability("drive.folder.create", { name: "Ledgers", folder: drive.id }, grace)).body.id as string;
      assert.equal((await capability(teamDriveOperations.addMember.id, { id: drive.id, userId: id, role: "viewer" }, ada)).status, 404, "only the drive's manager adds members");
      const asMember = await capability(teamDriveOperations.addMember.id, { id: drive.id, userId: id, role: "viewer" }, grace);
      assert.equal(asMember.status, 200, JSON.stringify(asMember.body));
      assert.deepEqual(asMember.body.members.find((member: { userId: string }) => member.userId === id), { userId: id, role: "viewer", name: "Invoices import", kind: "service" });
      const joined = (await capability("admin.event.list", { type: "drive.drive.member.added" }, grace)).body as { data: { userId: string; kind?: string } }[];
      assert.deepEqual(joined.filter((entry) => entry.data.userId === id).map((entry) => entry.data), [{ id: drive.id, userId: id, role: "viewer", kind: "service" }]);
      // As a viewer it sees the drive and what is in it, over MCP and HTTP, and writes nothing there.
      const drives = await tool(server, it, "drive_drive_list");
      assert.deepEqual((drives.value as { id: string; role: string }[]).map((entry) => [entry.id, entry.role]), [[drive.id, "viewer"]]);
      assert.equal((await capability("drive.access.explain", { id: drive.id }, it)).body.role, "viewer");
      assert.equal((await capability("drive.access.explain", { id: ledgers }, it)).body.role, "viewer");
      const notHere = await tool(server, it, "drive_folder_create", { name: "Not here", folder: ledgers });
      assert.equal(notHere.refused, true);
      assert.match(notHere.text, /needs an editor's access/);
      assert.equal((await capability("drive.folder.create", { name: "Not here", folder: drive.id }, it)).status, 403);
      // Its manager may give it more on one folder there, as to any member of the organization, though guests are kept out.
      const granted = await capability("drive.access.grant", { id: ledgers, subject: { kind: "user", id }, role: "editor" }, grace);
      assert.equal(granted.status, 200, JSON.stringify(granted.body));
      const byGrant = await tool(server, it, "drive_folder_create", { name: "February", folder: ledgers });
      assert.equal(byGrant.refused, false, byGrant.text);
      assert.equal((await capability("drive.access.revoke", { id: ledgers, subject: { kind: "user", id } }, grace)).status, 200);
      // Letting guests in and keeping them out again leaves it where it was: a member of the drive.
      let settingsVersion = drive.settingsVersion;
      for (const allowGuests of [true, false]) {
        const changed = await capability(teamDriveOperations.update.id, { id: drive.id, settings: { allowGuests }, expectedVersion: settingsVersion }, grace);
        assert.equal(changed.status, 200, JSON.stringify(changed.body));
        settingsVersion = changed.body.settingsVersion;
      }
      assert.equal((await capability("drive.access.explain", { id: ledgers }, it)).body.role, "viewer");
      assert.deepEqual(((await tool(server, it, "drive_drive_list")).value as { id: string }[]).map((entry) => entry.id), [drive.id]);
      const roster = (await capability("drive.admin.drive.get", { id: drive.id }, grace)).body as { members: { userId: string; inactive?: boolean }[] };
      assert.equal(roster.members.find((member) => member.userId === id)?.inactive, undefined, "Admin shows it active");
      // Made a contributor, it adds files there; the drive's manager stays in charge of the drive itself. What it
      // changes in the editors is named in their version history: the next test.
      assert.equal((await capability(teamDriveOperations.updateMember.id, { id: drive.id, userId: id, role: "contributor" }, grace)).status, 200);
      const added = await tool(server, it, "drive_folder_create", { name: "March", folder: ledgers });
      assert.equal(added.refused, false, added.text);
      assert.equal((await tool(server, it, "drive_drive_update", { id: drive.id, name: "Mine now" })).refused, true);
      // Made a content manager, it moves files between the drive's folders, as a member with that role does: over
      // MCP and over HTTP, in a drive that keeps guests out.
      assert.equal((await capability(teamDriveOperations.updateMember.id, { id: drive.id, userId: id, role: "contentManager" }, grace)).status, 200);
      const archive = (await capability("drive.folder.create", { name: "Archive", folder: drive.id }, grace)).body.id as string;
      const march = (added.value as { id: string }).id;
      const movedOverMcp = await tool(server, it, "drive_file_update", { id: march, folder: archive });
      assert.equal(movedOverMcp.refused, false, movedOverMcp.text);
      assert.equal((movedOverMcp.value as { parentId: string }).parentId, archive);
      const movedBack = await capability("drive.file.update", { id: march, folder: ledgers }, it);
      assert.equal(movedBack.status, 200, JSON.stringify(movedBack.body));
      assert.equal(movedBack.body.parentId, ledgers);
      // Taken out of the drive, it reaches nothing of it again.
      assert.equal((await capability(teamDriveOperations.removeMember.id, { id: drive.id, userId: id }, grace)).status, 200);
      assert.equal((await capability("drive.access.explain", { id: ledgers }, it)).status, 404);
      assert.deepEqual((await tool(server, it, "drive_drive_list")).value, []);

      // A non-admin shared drive manager lists active service accounts of their organization (by id and name only,
      // with zero secrets) over HTTP and MCP to pick one, while non-managers and service accounts are refused.
      const adaDrive = (await capability(teamDriveOperations.create.id, { name: "Ada's team" }, ada)).body as { id: string };
      const picked = await capability(teamDriveOperations.serviceAccounts.id, { id: adaDrive.id }, ada);
      assert.equal(picked.status, 200, JSON.stringify(picked.body));
      assert.deepEqual(picked.body, { accounts: [{ id, name: "Invoices import" }] });
      assert.equal(JSON.stringify(picked.body).includes(secret), false);
      const adaApp = await server.app("Drive helper", ada, { items: [kindGrant("drive.drive", "read")] });
      const pickedOverMcp = await tool(server, adaApp.headers, "drive_drive_serviceaccount_list", { id: adaDrive.id });
      assert.equal(pickedOverMcp.refused, false, pickedOverMcp.text);
      assert.deepEqual(pickedOverMcp.value, { accounts: [{ id, name: "Invoices import" }] });
      assert.equal((await capability(teamDriveOperations.serviceAccounts.id, { id: drive.id }, ada)).status, 404);
      assert.equal((await capability(teamDriveOperations.addMember.id, { id: drive.id, userId: "ada", role: "contributor" }, grace)).status, 200);
      assert.equal((await capability(teamDriveOperations.serviceAccounts.id, { id: drive.id }, ada)).status, 403);
      assert.equal((await capability(teamDriveOperations.addMember.id, { id: adaDrive.id, userId: id, role: "manager" }, ada)).status, 200);
      assert.equal((await capability(teamDriveOperations.serviceAccounts.id, { id: adaDrive.id }, it)).status, 403);
      assert.equal((await capability(teamDriveOperations.removeMember.id, { id: adaDrive.id, userId: id }, ada)).status, 200);

      // Nothing of the directory, no app of anyone's, and no hand in service accounts, its own included.
      assert.equal((await capability("organization.member.list", {}, it)).status, 403);
      assert.equal((await capability("identity.app.list", {}, it)).status, 403);
      for (const [capabilityId, input] of [[ops.list.id, {}], [ops.rotate.id, { id }], [ops.update.id, { id, expectedVersion: 1, scopes: ["read", "write", "administer"] }]] as const) {
        assert.equal((await capability(capabilityId, input, it)).status, 403, capabilityId);
      }

      // The audit names it: what it did, what it was refused, and its signing in, without the secret.
      const audit = (await capability("admin.audit.list", { actor: id }, grace)).body as { actor: { name: string; kind: string }; capability: string; outcome: string; channel: string }[];
      assert.ok(audit.every((entry) => entry.actor.name === "Invoices import" && entry.actor.kind === "service"));
      const happened = audit.map((entry) => `${entry.capability} ${entry.outcome} ${entry.channel}`);
      for (const expected of ["drive.folder.create done mcp", "drive.folder.create done http", "drive.folder.create forbidden mcp", "drive.folder.create not_found http",
        "identity.serviceaccount.token done http", "identity.serviceaccount.token forbidden http", "identity.serviceaccount.rotate forbidden http"]) {
        assert.ok(happened.includes(expected), `${expected} is in the audit: ${happened.join("; ")}`);
      }
      const administration = (await capability("admin.audit.list", { actor: "grace" }, grace)).body as { capability: string; outcome: string }[];
      assert.ok(administration.some((entry) => entry.capability === ops.create.id && entry.outcome === "done"));
      assert.ok(administration.some((entry) => entry.capability === "drive.access.grant" && entry.outcome === "done"));
      assert.equal(JSON.stringify([audit, administration]).includes(secret), false);
      const events = (await capability("admin.event.list", { type: "identity.serviceaccount.created" }, grace)).body as { data: unknown }[];
      assert.deepEqual(events.map((entry) => entry.data), [{ account: id, credential: issue.credential.id }]);

      // The credential is rotated. The overlap is stated and bounded: the organization's setting is its longest.
      const tooLong = await capability(ops.rotate.id, { id, overlapSeconds: 8 * 24 * 60 * 60 }, grace);
      assert.equal(tooLong.status, 400);
      context.mock.timers.enable({ apis: ["Date"], now: Date.now() });
      const rotatedAt = Date.now();
      const rotated = (await capability(ops.rotate.id, { id, overlapSeconds: 3600 }, grace)).body as ServiceAccountIssue;
      const next = rotated.credential.secret!;
      assert.notEqual(next, secret);
      assert.equal(rotated.previousValidUntil, rotatedAt + 3600_000);
      assert.deepEqual(rotated.account.credentials.map((entry) => entry.expiresAt), [undefined, rotatedAt + 3600_000]);
      // Both work during the overlap, and the token made before the rotation still does.
      assert.equal((await credentials(server, id, next)).status, 200);
      assert.equal((await capability("drive.file.list", {}, it)).status, 200);
      context.mock.timers.setTime(rotatedAt + 3540_000);
      const late = await credentials(server, id, secret);
      assert.equal(late.status, 200, "the old credential works until the overlap ends");
      assert.ok(late.body.expires_in <= 60, "a token made with it does not outlive it");
      assert.equal((await capability("drive.file.list", {}, bearer(late.body.access_token))).status, 200);
      // The overlap ends: the old credential and every token made with it stop; the new one goes on.
      context.mock.timers.setTime(rotatedAt + 3601_000);
      assert.equal((await credentials(server, id, secret)).status, 401);
      assert.equal((await capability("drive.file.list", {}, bearer(late.body.access_token))).status, 401);
      assert.equal((await capability("drive.file.list", {}, it)).status, 401);
      const current = await credentials(server, id, next);
      assert.equal(current.status, 200);
      const now = bearer(current.body.access_token);
      assert.equal((await tool(server, now, "drive_file_list")).refused, false);
      assert.deepEqual(((await capability(ops.list.id, {}, grace)).body.accounts as ServiceAccount[])[0].credentials.map((entry) => entry.id), [rotated.credential.id]);

      // Revoked: the next call is refused, over HTTP and over MCP, and the credential signs nothing in.
      const revoked = await capability(ops.revoke.id, { id, credential: rotated.credential.id }, grace);
      assert.deepEqual(revoked.body, { revoked: 1 });
      assert.equal((await capability("drive.file.list", {}, now)).status, 401);
      assert.equal(await mcpStatus(server, now), 401);
      assert.equal((await credentials(server, id, next)).status, 401);
      assert.deepEqual(((await capability(ops.list.id, {}, grace)).body.accounts as ServiceAccount[])[0].credentials, []);
      // Its grants wait for it: with a new credential it reaches what it reached, until it is disabled.
      const again = (await capability(ops.rotate.id, { id, overlapSeconds: 0 }, grace)).body as ServiceAccountIssue;
      const back = bearer((await credentials(server, id, again.credential.secret!)).body.access_token);
      assert.deepEqual(((await capability("drive.file.list", {}, back)).body as { name: string }[]).map((entry) => entry.name).sort(), ["April", "Invoices", "March", "Reports"]);
      const version = ((await capability(ops.list.id, {}, grace)).body.accounts as ServiceAccount[])[0].version;
      assert.equal((await capability(ops.update.id, { id, expectedVersion: version + 1, state: "disabled" }, grace)).status, 409);
      assert.equal((await capability(ops.update.id, { id, expectedVersion: version, state: "disabled" }, grace)).body.state, "disabled");
      // Once disabled, it is no longer offered by the shared-drive picker.
      assert.deepEqual((await capability(teamDriveOperations.serviceAccounts.id, { id: adaDrive.id }, ada)).body, { accounts: [] });
      assert.equal((await capability("drive.file.list", {}, back)).status, 401);
      assert.equal((await credentials(server, id, again.credential.secret!)).status, 401);
      const kinds = ((await capability("admin.event.list", {}, grace)).body as { type: string }[]).map((entry) => entry.type).filter((type) => type.startsWith("identity.serviceaccount."));
      assert.deepEqual([...new Set(kinds)].sort(), ["identity.serviceaccount.changed", "identity.serviceaccount.created", "identity.serviceaccount.revoked", "identity.serviceaccount.rotated"]);
    });

  test(`${engine}: a change a service account made in a shared drive's sheet is named in the version history by its name, as an app (AGT-25)`,
    { skip: needsPostgres(engine), timeout: 180_000 }, async (context) => {
      // Document tools run as tasks: a worker runs beside the server, as in the other tests of the editors.
      const server = await workspace(context, engine, { WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50" });
      const { call, capability, person } = server;
      const grace = await person("grace", "admin", "default", 3 * 24 * 60 * 60 * 1000);
      const issue = (await capability(ops.create.id, { name: "Invoices import", purpose: "Brings the invoices in every night", responsible: "grace" }, grace)).body as ServiceAccountIssue;
      const id = issue.account.id;
      // A drive that keeps guests out: the organization's own service account is a member all the same.
      const drive = (await capability(teamDriveOperations.create.id, { name: "Accounting" }, grace)).body as { id: string };
      assert.equal((await capability(teamDriveOperations.addMember.id, { id: drive.id, userId: id, role: "contributor" }, grace)).status, 200);
      const it = bearer((await credentials(server, id, issue.credential.secret!)).body.access_token);

      // It makes a sheet in the drive and writes into it over MCP, as a program does.
      const imported = await tool(server, it, "office_document_create", { kind: "sheet", name: "March invoices", folder: drive.id, rows: [["Invoice", "Amount"]] });
      assert.equal(imported.refused, false, imported.text);
      const sheet = (imported.value as { id: string }).id;
      const written = await tool(server, it, "office_sheet_write", { id: sheet, cell: "A2", rows: [["INV-1", 120]] });
      assert.equal(written.refused, false, written.text);

      // Grace opens the version history: the change is the service account's, by its name and marked as an app.
      await server.server.app.listen({ port: 0, host: "127.0.0.1" });
      const port = (server.server.app.server.address() as AddressInfo).port;
      let creators: string[] = [];
      for (let attempt = 0; attempt < 50 && !creators.includes("Invoices import (app)"); attempt += 1) {
        const answer = await listened(port, `/universer-api/history/${encodeURIComponent(sheet)}/creators`, grace);
        assert.equal(answer.status, 200, answer.text);
        creators = ((JSON.parse(answer.text).creators ?? []) as { name: string }[]).map((creator) => creator.name);
        if (!creators.includes("Invoices import (app)")) await new Promise((resolve) => setTimeout(resolve, 100));
      }
      assert.ok(creators.includes("Invoices import (app)"), `the history names it: ${JSON.stringify(creators)}`);
      assert.ok(!creators.includes(""), "no change is left without a name");
      const versions = await listened(port, `/universer-api/history/${encodeURIComponent(sheet)}/list?length=20`, grace);
      assert.equal(versions.status, 200, versions.text);
      const users = Object.values((JSON.parse(versions.text).entities?.users ?? {}) as Record<string, { userID: string; name: string }>);
      assert.deepEqual(users.filter((user) => user.userID === id).map((user) => user.name), ["Invoices import (app)"]);
      // Beside comments too, and a person as before.
      const named = (await call("GET", `/universer-api/user/list?userIDs=${id},grace`, undefined, grace)).body.users as { name: string }[];
      assert.deepEqual(named.map((user) => user.name).sort(), ["Invoices import (app)", "grace"]);
    });

  test(`${engine}: a service account reaches nothing of another organization, and an administrator's app without the administration scope lists no administrative tool (AGT-26)`,
    { skip: needsPostgres(engine), timeout: 120_000 }, async (context) => {
      const server = await workspace(context, engine);
      const { call, capability, person, organization, database, app } = server;
      await organization("acme", "Acme");
      const grace = await person("grace", "owner");
      const hedy = await person("hedy", "admin", "acme");
      // Hedy also administers the deployment.
      await database.accounts.addAdministrator("hedy@example.com", Date.now());
      await database.accounts.claimAdministrator("hedy@example.com", "hedy");
      await database.organization.putMember("default", "hedy", "admin", "active", "test", Date.now());

      const theirs = (await capability("drive.folder.create", { name: "Acme's ledger" }, hedy)).body.id as string;
      const ours = (await capability("drive.folder.create", { name: "Our ledger" }, grace)).body.id as string;
      const issue = (await capability(ops.create.id, { name: "Ledger sync", purpose: "Keeps the ledger in step", responsible: "grace" }, grace)).body as ServiceAccountIssue;
      const id = issue.account.id;
      assert.equal((await capability("drive.access.grant", { id: ours, subject: { kind: "user", id }, role: "editor" }, grace)).status, 200);
      const it = bearer((await credentials(server, id, issue.credential.secret!)).body.access_token);

      // The other organization's file is not found, as for anyone outside it: over HTTP and over MCP, read and write alike.
      const outsider = await person("ada", "member");
      const asOutsider = await capability("drive.access.explain", { id: theirs }, outsider);
      const asService = await capability("drive.access.explain", { id: theirs }, it);
      assert.equal(asService.status, 404);
      assert.deepEqual([asService.status, asService.body.code, asService.body.message], [asOutsider.status, asOutsider.body.code, asOutsider.body.message]);
      for (const [name, args] of [["drive_file_read", { id: theirs }], ["drive_file_trash", { id: theirs }], ["drive_folder_create", { name: "In", folder: theirs }]] as const) {
        const answer = await tool(server, it, name, args);
        assert.equal(answer.refused, true, name);
        // The first refusal, including an ask-first rule, must not disclose whether the foreign file exists.
        const missing = await tool(server, it, name, "folder" in args ? { ...args, folder: "missing" } : { ...args, id: "missing" });
        assert.deepEqual([answer.refused, answer.text], [missing.refused, missing.text], name);
      }
      assert.deepEqual(((await capability("drive.file.list", {}, it)).body as { name: string }[]).map((entry) => entry.name), ["Our ledger"]);
      // The other organization can neither see nor name it: not as an account, and not as someone to share with.
      assert.deepEqual((await capability(ops.list.id, {}, hedy)).body, { accounts: [] });
      await call("PUT", "/workspace-api/session/workspace", { workspace: "acme" }, hedy);
      assert.equal((await capability(ops.rotate.id, { id }, hedy)).status, 404);
      assert.equal((await capability(ops.revoke.id, { id }, hedy)).status, 404);
      assert.equal((await capability(ops.update.id, { id, expectedVersion: 1, state: "disabled" }, hedy)).status, 404);
      assert.equal((await capability("drive.access.grant", { id: theirs, subject: { kind: "user", id }, role: "viewer" }, hedy)).status, 400);
      // Nor take it into a shared drive: to another organization it is an outsider, whatever the drive lets in.
      const books = (await capability(teamDriveOperations.create.id, { name: "Acme books" }, hedy)).body as { id: string; settingsVersion: number };
      assert.equal((await capability(teamDriveOperations.update.id, { id: books.id, settings: { allowGuests: true }, expectedVersion: books.settingsVersion }, hedy)).status, 200);
      const outside = await capability(teamDriveOperations.addMember.id, { id: books.id, userId: id, role: "viewer" }, hedy);
      assert.equal(outside.status, 400, JSON.stringify(outside.body));
      assert.match(outside.body.message, /service account of this organization/);
      // And it moves nothing in that drive, which it does not reach, over HTTP or MCP.
      const [shelf, box] = await Promise.all(["Shelf", "Box"].map(async (name) => (await capability("drive.folder.create", { name, folder: books.id }, hedy)).body.id as string));
      const movedAcross = await capability("drive.file.update", { id: box, folder: shelf }, it);
      assert.equal(movedAcross.status, 404, JSON.stringify(movedAcross.body));
      const movedAcrossOverMcp = await tool(server, it, "drive_file_update", { id: box, folder: shelf });
      assert.equal(movedAcrossOverMcp.refused, true);
      assert.match(movedAcrossOverMcp.text, /no such file/i);
      assert.equal((await capability("drive.file.list", {}, it)).status, 200, "nothing the other organization tried touched it");
      // Neither can the other organization's shared-drive manager see this organization's service account in its picker.
      assert.deepEqual((await capability(teamDriveOperations.serviceAccounts.id, { id: books.id }, hedy)).body, { accounts: [] });

      // Given administration by name, it still administers nothing until its organization opens administration to
      // programs; then it administers that organization, and still nothing of another.
      const version = ((await capability(ops.list.id, {}, grace)).body.accounts as ServiceAccount[])[0].version;
      const widened = (await capability(ops.update.id, { id, expectedVersion: version, scopes: ["read", "write", "administer"] }, grace)).body as ServiceAccount;
      assert.deepEqual([widened.scopes, widened.administers], [["read", "write", "administer"], false]);
      assert.equal((await capability("drive.file.list", {}, it)).status, 401, "a token made for what it had ends when that changes");
      const wider = bearer((await credentials(server, id, issue.credential.secret!)).body.access_token);
      assert.equal((await capability("organization.member.list", {}, wider)).status, 403);
      assert.equal((await toolNames(server, wider)).some((name) => name.startsWith("admin_") && !everyone.has(name)), false);
      assert.equal((await capability("admin.setting.change", { key: "workspace.mcpAdministration", value: true, expectedVersion: 0 }, grace)).status, 200);
      assert.equal(((await capability(ops.list.id, {}, grace)).body.accounts as ServiceAccount[])[0].administers, true);
      assert.equal((await capability("organization.member.list", {}, wider)).status, 200);
      assert.ok((await toolNames(server, wider)).includes("admin_audit_list"));
      assert.equal((await capability("drive.access.explain", { id: theirs }, wider)).status, 404);
      // Administering never makes it the deployment's administrator, and it still cannot make or change service accounts.
      assert.equal((await capability("organization.organization.create", { name: "Mine" }, wider)).status, 403);
      assert.equal((await capability("organization.organization.list", {}, wider)).status, 403);
      assert.equal((await capability(ops.create.id, { name: "Another", purpose: "More of me", responsible: "grace" }, wider)).status, 403);

      // A deployment administrator's app without the administration scope: no administrative tool is listed, and
      // none reads across organizations.
      const plain = await app("Hedy's assistant", hedy, { items: [kindGrant("drive.file", "reach", "read")] }, "acme");
      const tools = await toolNames(server, plain.headers);
      assert.ok(tools.includes("drive_file_list"));
      assert.deepEqual(tools.filter((name) => !memberNonAdmin.has(name) && /^(admin_|identity_serviceaccount|identity_client|identity_grant|authorization_grant|organization_(create|member_change|member_invite))/.test(name)), []);
      assert.equal((await capability(ops.list.id, {}, plain.headers)).status, 403);
      assert.equal((await capability("admin.audit.list", {}, plain.headers)).status, 403);
      assert.deepEqual(((await capability("drive.file.list", {}, plain.headers)).body as { name: string }[]).map((entry) => entry.name).sort(), ["Acme books", "Acme's ledger", "Box", "Shelf"]);
      assert.equal((await capability("drive.access.explain", { id: ours }, plain.headers)).status, 404);
      const acrossOverMcp = await tool(server, plain.headers, "drive_file_read", { id: ours });
      assert.equal(acrossOverMcp.refused, true);
      assert.match(acrossOverMcp.text, /no such file/i);
    });

  test(`${engine}: a service account signs in with a key, its attempts are limited, and an administrator's app manages it over MCP where that is opened (AGF-031)`,
    { skip: needsPostgres(engine), timeout: 120_000 }, async (context) => {
      const server = await workspace(context, engine, { WORKSPACE_IDENTITY_CREDENTIAL_ATTEMPTS: "3", WORKSPACE_IDENTITY_CREDENTIAL_LOCKOUT_SECONDS: "60" });
      const { call, capability, person, app } = server;
      const grace = await person("grace", "admin");
      const wanted = { name: "Nightly build", purpose: "Publishes the build's reports", responsible: "grace" };

      // A key: the program keeps the private half, and only the public half is registered. A private key is refused.
      const { publicKey, privateKey } = generateKeyPairSync("ed25519");
      const jwk = publicKey.export({ format: "jwk" });
      const leaked = await capability(ops.create.id, { ...wanted, publicKey: privateKey.export({ format: "jwk" }) }, grace);
      assert.equal(leaked.status, 400);
      assert.match(leaked.body.message, /private key/);
      const issue = (await capability(ops.create.id, { ...wanted, publicKey: jwk }, grace)).body as ServiceAccountIssue;
      const id = issue.account.id;
      assert.deepEqual([issue.credential.kind, issue.credential.algorithm, issue.credential.secret], ["key", "EdDSA", undefined]);
      const part = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
      const assertion = (claims: object, key = privateKey, header: object = { alg: "EdDSA", typ: "JWT" }) => {
        const signed = `${part(header)}.${part(claims)}`;
        return `${signed}.${sign(null, Buffer.from(signed), key).toString("base64url")}`;
      };
      const claims = () => ({ iss: id, sub: id, aud: `${PAGE}/workspace-api/oauth/token`, exp: Math.floor(Date.now() / 1000) + 120, jti: randomUUID() });
      const present = (value: string) => call("POST", "/workspace-api/oauth/token",
        new URLSearchParams({ grant_type: "client_credentials", client_assertion_type: CLIENT_ASSERTION_TYPE, client_assertion: value }).toString(), form);
      const good = assertion(claims());
      const signedIn = await present(good);
      assert.equal(signedIn.status, 200, JSON.stringify(signedIn.body));
      assert.equal((await capability("drive.file.list", {}, bearer(signedIn.body.access_token))).status, 200);
      // Presented a second time it is refused, and so is one signed by another key, for another audience, without
      // a signature's algorithm, or good for too long: each with the one answer a wrong secret gets.
      const other = generateKeyPairSync("ed25519").privateKey;
      const refusals = [good, assertion(claims(), other), assertion({ ...claims(), aud: "https://elsewhere.example/token" }),
        assertion(claims(), privateKey, { alg: "none" }), assertion({ ...claims(), exp: Math.floor(Date.now() / 1000) + 3600 })];
      for (const refused of refusals.slice(0, 3)) {
        const answer = await present(refused);
        assert.equal(answer.status, 401);
        assert.deepEqual(answer.body, { error: "invalid_client", error_description: "The client's credential is not valid." });
      }

      // Three failures were counted: further attempts are refused for a while, the right credential included, and the
      // answer is the same for an account that does not exist. The audit says so, once.
      const blocked = await present(assertion(claims()));
      assert.equal(blocked.status, 429);
      assert.equal(blocked.body.error, "slow_down");
      assert.ok(Number(blocked.headers["retry-after"]) > 0 && Number(blocked.headers["retry-after"]) <= 60);
      const nobody = randomUUID();
      const unknown = [];
      for (let attempt = 0; attempt < 4; attempt += 1) unknown.push(await credentials(server, nobody, "ows_wrong"));
      assert.deepEqual(unknown.map((answer) => answer.status), [401, 401, 401, 429]);
      const audit = (await capability("admin.audit.list", { actor: id, capability: "identity.serviceaccount.token" }, grace)).body as { outcome: string }[];
      assert.deepEqual(audit.map((entry) => entry.outcome).sort(), ["done", "forbidden", "forbidden", "rate_limited"]);
      // The delay passes, and the account signs in again.
      context.mock.timers.enable({ apis: ["Date"], now: Date.now() });
      context.mock.timers.setTime(Date.now() + 61_000);
      assert.equal((await present(assertion(claims()))).status, 200);
      for (const refused of refusals.slice(3)) assert.equal((await present(refused)).status, 401);
      context.mock.timers.reset();

      // An administrator's app manages service accounts over MCP only with the administration scope, and only where
      // the organization opened administration to programs. The secret is in the tool's one answer.
      const member = await app("Console helper", grace, "read write");
      assert.equal((await toolNames(server, member.headers)).includes("identity_serviceaccount_create"), false);
      const console = await app("Console", grace, { scope: "read write administer", items: [kindGrant("identity.serviceaccount", "create", "read")] });
      assert.equal((await toolNames(server, console.headers)).includes("identity_serviceaccount_create"), false, "administration is not opened to programs yet");
      assert.equal((await capability("admin.setting.change", { key: "workspace.mcpAdministration", value: true, expectedVersion: 0 }, grace)).status, 200);
      assert.ok((await toolNames(server, console.headers)).includes("identity_serviceaccount_create"));
      const viaMcp = await tool(server, console.headers, "identity_serviceaccount_create", { name: "Made over MCP", purpose: "Shows that programs can", responsible: "grace" });
      assert.equal(viaMcp.refused, false, viaMcp.text);
      const made = viaMcp.value as ServiceAccountIssue;
      assert.match(made.credential.secret!, /^ows_/);
      assert.equal((await credentials(server, made.account.id, made.credential.secret!)).status, 200);
      const viaMcpList = await tool(server, console.headers, "identity_serviceaccount_list");
      assert.equal(viaMcpList.text.includes(made.credential.secret!), false);
      assert.deepEqual((viaMcpList.value as { accounts: ServiceAccount[] }).accounts.map((entry) => entry.name), ["Made over MCP", "Nightly build"]);
      const revoke = await server.mcp("tools/call", { name: "identity_serviceaccount_revoke", arguments: { id: made.account.id } }, console.headers);
      assert.equal(revoke.status, 200);
      const refusal = revoke.body.result.structuredContent;
      assert.deepEqual([refusal.code, refusal.detail.resolution], ["forbidden", "approve_yourself"]);
      assert.equal((await capability(ops.revoke.id, { id: made.account.id }, grace)).status, 200);
      assert.equal((await credentials(server, made.account.id, made.credential.secret!)).status, 401);
      assert.equal((await tool(server, member.headers, "identity_serviceaccount_list")).refused, true);
    });
}

/** The status MCP answers a caller with, for a token that is no longer good. */
/** A GET to the server's own listener, where the Univer Server SDK's routes are, as the page sends it. */
function listened(port: number, path: string, who: Headers): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const sent = httpRequest({ host: "127.0.0.1", port, method: "GET", path, headers: { host: "127.0.0.1:4999", ...who } }, (response) => {
      let text = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => { text += chunk; });
      response.on("end", () => resolve({ status: response.statusCode ?? 0, text }));
    });
    sent.on("error", reject);
    sent.end();
  });
}

async function mcpStatus({ mcp }: Workspace, who: Headers) {
  return (await mcp("tools/list", {}, who)).status;
}
