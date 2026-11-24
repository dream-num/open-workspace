import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createInterface } from "node:readline";
import { after, before, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { driveProviderContract } from "@open-workspace/drive-contracts/testing";
import type { SecretStore } from "@open-workspace/server-core/config/secrets";
import { referenceOf, sealedAccounts } from "./accounts.ts";
import { davUrl, nodesOf, segmentsOf } from "./dav.ts";
import { nextcloudDrive } from "./drive.ts";
import { actionsOf, downloadOf } from "./permissions.ts";
import { send } from "./transport.ts";
import { parseXml, XmlError } from "./xml.ts";

/*
 * The Nextcloud connector by itself (W11; NC-01, NC-04, CON-01, CON-03): the translation of Nextcloud's permissions,
 * the reading of its answers, where its requests may go, and the provider against the stand-in of
 * tests/support/nextcloud-server.mjs, which runs as a process of its own, as a Nextcloud would. AT-15 through the
 * server, over HTTP and MCP and on both databases, is in apps/api/src/nextcloud.test.ts.
 */

let standIn: { address: string; stop(): void };
before(async () => {
  const child = spawn(process.execPath, [fileURLToPath(new URL("../../tests/support/nextcloud-server.mjs", import.meta.url))], { stdio: ["ignore", "pipe", "inherit"] });
  const line = await new Promise<string>((resolve) => createInterface({ input: child.stdout! }).once("line", resolve));
  standIn = { address: `http://127.0.0.1:${(JSON.parse(line) as { port: number }).port}`, stop: () => child.kill() };
});
after(() => standIn.stop());
const control = async (path: string, input?: object) =>
  (await fetch(`${standIn.address}/__stand-in${path}`, input ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input) } : undefined)).json();
beforeEach(() => control("/reset", {}));
interface Seen { method: string; path: string; account: string | null; login: string | null }
const seen = () => control("/requests") as Promise<Seen[]>;

const as = (user: string, more: Partial<ExecutionContext> = {}): ExecutionContext =>
  ({ workspace: "acme", role: "member", actor: { id: user, name: user, kind: "person" }, scopes: ["read", "write"], channel: "http", requestId: "test", ...more });
const refused = async (work: Promise<unknown>) => {
  try { await work; } catch (error) { if (error instanceof WorkspaceError) return error.code; throw error; }
  assert.fail("it was not refused");
};
const textOf = async (bytes: AsyncIterable<Uint8Array>) => {
  const chunks: Buffer[] = [];
  for await (const chunk of bytes) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
};
/** Secrets kept in memory, as the server's sealed store keeps them by reference. */
function memorySecrets(): SecretStore & { values: Map<string, string> } {
  const values = new Map<string, string>();
  return { values, async write(value, reference) { values.set(reference!, value); return reference!; }, async read(reference) { return values.get(reference) || undefined; } };
}
/** A connector for the organization `acme`, whose Nextcloud is the stand-in, with Ada bound to alice and Grace to bob. */
async function connector(options: { address?: string; on?: boolean } = {}) {
  const secrets = memorySecrets();
  const accounts = sealedAccounts(secrets);
  const drive = nextcloudDrive({
    address: async (workspace) => workspace === "acme" ? options.address ?? standIn.address : undefined,
    rules: async () => ({ privateNetworks: false, loopback: true }), accounts, isOn: async () => options.on ?? true,
  });
  await accounts.write("acme", "ada", { address: standIn.address, account: "alice", login: "alice", password: "alice-app-password", boundAt: 1 });
  await accounts.write("acme", "grace", { address: standIn.address, account: "bob", login: "bob", password: "bob-app-password", boundAt: 1 });
  return { ...drive, accounts, secrets };
}
const MEGABYTE = 1024 * 1024;

// The contract every DriveProvider keeps (CON-04), on the stand-in: Ada is bound to alice, and Lin to nobody.
driveProviderContract("nextcloud", async () => ({
  provider: (await connector()).provider, bound: as("ada"), account: "alice", unbound: as("lin"),
  readable: { path: "Reports/Q3 notes.md", text: "# Third quarter\n\nRevenue rose 12%.\n" },
  unreadable: { path: "Confidential plan.txt" }, foreign: { path: "Private/Salaries.txt" },
}));

test("Nextcloud's permissions are translated letter by letter, and what is unknown grants nothing (NC-04)", () => {
  const all = { read: true, export: true, write: true, rename: true, move: true, delete: true, share: true };
  const none = { read: false, export: false, write: false, rename: false, move: false, delete: false, share: false };
  // A person's own file.
  assert.deepEqual(actionsOf({ permissions: "RGDNVW" }), all);
  // No permissions said, or none understood: nothing.
  assert.deepEqual(actionsOf({}), none);
  assert.deepEqual(actionsOf({ permissions: "XYZ" }), none);
  // Listed and not readable: no letter G, so no reading, whatever else is there.
  assert.deepEqual(actionsOf({ permissions: "DNVW" }), { ...none, rename: true, move: true, delete: true });
  // A read-only share: the share's own place can be renamed and removed there, its content cannot be changed or shared on.
  assert.deepEqual(actionsOf({ permissions: "SRGDNVW", sharePermissions: "1", shareAttributes: "[]" }), { ...none, read: true, export: true });
  // A share for editing with sharing on: what the bits give, and no more.
  assert.deepEqual(actionsOf({ permissions: "SRGDNVW", sharePermissions: "19", shareAttributes: "[]" }), { ...all, delete: false });
  // Download taken away, as `value` and as `enabled`: reading here would fetch the bytes, so there is none.
  for (const attributes of ['[{"scope":"permissions","key":"download","value":false}]', '[{"scope":"permissions","key":"download","enabled":false}]', '[{"scope":"permissions","key":"download"}]']) {
    assert.equal(actionsOf({ permissions: "SGDNV", sharePermissions: "1", shareAttributes: attributes }).read, false, attributes);
  }
  // A shared node whose limits are missing or unreadable is not read at all.
  assert.deepEqual(actionsOf({ permissions: "SGDNV" }), none);
  assert.deepEqual(actionsOf({ permissions: "SGDNV", sharePermissions: "1" }), none);
  assert.deepEqual(actionsOf({ permissions: "SGDNV", sharePermissions: "all", shareAttributes: "[]" }), none);
  assert.deepEqual(actionsOf({ permissions: "SGDNV", sharePermissions: "1", shareAttributes: "{not json" }), none);
  // The shares of the OCS API only narrow: one without read, or without download, takes it away from the node's own answer.
  assert.equal(actionsOf({ permissions: "SGDNV", sharePermissions: "1", shareAttributes: "[]", shares: [{ permissions: 1, attributes: null }] }).read, true);
  assert.equal(actionsOf({ permissions: "SGDNV", sharePermissions: "1", shareAttributes: "[]", shares: [{ permissions: 16, attributes: null }] }).read, false);
  assert.equal(actionsOf({ permissions: "SGDNV", sharePermissions: "1", shareAttributes: "[]", shares: [{ permissions: 1, attributes: '[{"scope":"permissions","key":"download","value":false}]' }] }).read, false);
  assert.equal(actionsOf({ permissions: "SGDNV", sharePermissions: "1", shareAttributes: "[]", shares: [{ permissions: "everything" }] }).read, false);
  // Sharing on at the source never appears without its bit, and a bit beyond the five known ones gives nothing.
  assert.equal(actionsOf({ permissions: "SRGDNV", sharePermissions: "1", shareAttributes: "[]" }).share, false);
  assert.deepEqual(actionsOf({ permissions: "SG", sharePermissions: "993", shareAttributes: "[]" }), { ...none, read: true, export: true });
  assert.equal(downloadOf(null), true);
  assert.equal(downloadOf("[]"), true);
  assert.equal(downloadOf(""), undefined);
  assert.equal(downloadOf('"yes"'), undefined);
});

test("a WebDAV answer is read as XML with namespaces, and a document type is refused", () => {
  const root = parseXml('<?xml version="1.0"?><a:multistatus xmlns:a="DAV:" xmlns="urn:x"><a:response><a:href>/x%20y</a:href><note title="a > b">R&amp;D &#x4e2d;<![CDATA[<raw>]]></note></a:response></a:multistatus>');
  assert.deepEqual([root.namespace, root.name], ["DAV:", "multistatus"]);
  const [href, note] = root.children[0].children;
  assert.deepEqual([href.namespace, href.name, href.text], ["DAV:", "href", "/x%20y"]);
  assert.deepEqual([note.namespace, note.name, note.text], ["urn:x", "note", "R&D 中<raw>"]);
  // An entity a document defines for itself is how an answer would make its reader expand or fetch something.
  assert.throws(() => parseXml('<!DOCTYPE d [<!ENTITY x SYSTEM "file:///etc/passwd">]><d>&x;</d>'), XmlError);
  assert.throws(() => parseXml("<d>&x;</d>"), XmlError);
  assert.throws(() => parseXml("<d><e></d>"), XmlError);
  assert.throws(() => parseXml("<p:d/>"), XmlError);
  assert.throws(() => parseXml(`${"<d>".repeat(100)}${"</d>".repeat(100)}`), XmlError);
});

test("a node outside the person's own tree is not read from an answer, and a property answered 404 is missing", () => {
  const propstat = (props: string, status = "200 OK") => `<d:propstat><d:prop>${props}</d:prop><d:status>HTTP/1.1 ${status}</d:status></d:propstat>`;
  const xml = `<d:multistatus xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns" xmlns:nc="http://nextcloud.org/ns">
    <d:response><d:href>/cloud/remote.php/dav/files/alice/Reports/Q3%20notes.md</d:href>${propstat("<oc:fileid>11</oc:fileid><oc:permissions>RGDNVW</oc:permissions><d:getcontentlength>34</d:getcontentlength><d:resourcetype/>")}${propstat("<nc:share-attributes/><oc:size/>", "404 Not Found")}</d:response>
    <d:response><d:href>/cloud/remote.php/dav/files/bob/Private/Salaries.txt</d:href>${propstat("<oc:fileid>51</oc:fileid><oc:permissions>RGDNVW</oc:permissions>")}</d:response>
    <d:response><d:href>https://elsewhere.example/cloud/remote.php/dav/files/alice/x</d:href>${propstat("<oc:fileid>9</oc:fileid>")}</d:response>
  </d:multistatus>`;
  const nodes = nodesOf(xml, "https://cloud.example.com/cloud", "alice");
  assert.deepEqual(nodes.map((node) => [node.path, node.fileId]), [["Reports/Q3 notes.md", "11"], ["x", "9"]]);
  assert.deepEqual([nodes[0].name, nodes[0].container, nodes[0].size, nodes[0].permissions, nodes[0].shareAttributes], ["Q3 notes.md", false, 34, "RGDNVW", undefined]);
  assert.equal(refusedSync(() => nodesOf("<html>Sign in</html>", "https://cloud.example.com", "alice")), "unavailable");
});
function refusedSync(work: () => unknown) {
  try { work(); } catch (error) { if (error instanceof WorkspaceError) return error.code; throw error; }
  assert.fail("it was not refused");
}

test("a path stays inside the person's own files: no name climbs out, and each is encoded on its own", () => {
  assert.deepEqual(segmentsOf("/Reports//Q3 notes.md/"), ["Reports", "Q3 notes.md"]);
  for (const path of ["../bob/Private/Salaries.txt", "Reports/../../bob", "Reports/./x", "a\\..\\b", "a\u0000b"]) assert.equal(refusedSync(() => segmentsOf(path)), "invalid_input", path);
  // An encoded slash or dot-dot is one odd name, sent as that name: the server looks for a file called so, and finds none.
  assert.equal(davUrl("https://cloud.example.com/nc", "alice", ["a%2F..%2Fb", "Q3 #1?.md"]), "https://cloud.example.com/nc/remote.php/dav/files/alice/a%252F..%252Fb/Q3%20%231%3F.md");
  assert.equal(davUrl("https://cloud.example.com", "a/../bob", ["x"]), "https://cloud.example.com/remote.php/dav/files/a%2F..%2Fbob/x");
});

test("requests go only where requests for someone else may go: https, and no address of the server's own network", async () => {
  const strict = { privateNetworks: false, loopback: false };
  const get = (url: string, rules = strict) => send({ method: "GET", url, headers: {}, rules, timeoutMs: 2000 });
  // Plain HTTP, also to this machine, outside the tests; a user name in the address; this machine, link-local and private addresses over https.
  assert.equal(await refused(get(`${standIn.address}/ocs/v2.php/cloud/user`)), "invalid_input");
  assert.equal(await refused(get("https://alice:secret@cloud.example.com/")), "invalid_input");
  for (const address of ["https://127.0.0.1/", "https://[::1]/", "https://169.254.169.254/latest/meta-data", "https://10.0.0.5/", "https://192.168.1.10/", "https://[::ffff:10.0.0.5]/", "https://0.0.0.0/"]) {
    assert.equal(await refused(get(address)), "not_configured", address);
  }
  // A name that resolves to this machine is refused by the lookup the connection itself uses.
  assert.equal(await refused(get("https://localhost/")), "not_configured");
  assert.deepEqual(await seen(), [], "nothing was sent");
  // With the tests' rule the stand-in on this machine is reached, and a private address still is not.
  const reached = await get(`${standIn.address}/ocs/v2.php/cloud/user`, { privateNetworks: false, loopback: true });
  reached.drop();
  assert.equal(reached.status, 401);
  assert.equal(await refused(get("https://10.0.0.5/", { privateNetworks: false, loopback: true })), "not_configured");
});

test("who someone is at Nextcloud is what the server keeps for them, in their organization, at the address it was verified at (CON-03)", async () => {
  const { provider, verify, accounts, secrets } = await connector();
  assert.deepEqual(await provider.identity(as("ada")), { account: "alice" });
  assert.deepEqual(await provider.identity(as("grace")), { account: "bob" });
  // Nobody is bound by having a name: a member called alice is not Nextcloud's alice, and Ada in another organization is nobody there.
  assert.equal(await provider.identity(as("alice")), undefined);
  assert.equal(await provider.identity(as("ada", { workspace: "other" })), undefined);
  assert.equal(await refused(provider.stat({ path: "Reports/Q3 notes.md" }, as("alice"))), "not_configured");
  assert.equal(await refused(provider.stat({ path: "Reports/Q3 notes.md" }, as("ada", { workspace: "other" }))), "not_configured");
  // The workspace itself has no account of anyone's.
  assert.equal(await refused(provider.stat({ path: "Reports/Q3 notes.md" }, as("ada", { actor: { id: "ada", name: "ada", kind: "system" } }))), "forbidden");
  assert.deepEqual(await seen(), [], "none of these reached Nextcloud");
  // The account is the one the Nextcloud server names for the sign-in, never the login typed.
  assert.deepEqual(await verify(standIn.address, "alice", "alice-app-password"), { account: "alice", name: "Alice Adams" });
  assert.equal(await refused(verify(standIn.address, "bob", "alice-app-password")), "invalid_input");
  assert.equal(await refused(verify(standIn.address, "alice:x", "alice-app-password")), "invalid_input");
  // A binding is one sealed secret under a reference of the secret store's own shape; forgetting it empties it.
  assert.match(referenceOf("acme", "ada"), /^secret:[0-9a-f-]{36}$/);
  assert.notEqual(referenceOf("acme", "ada"), referenceOf("other", "ada"));
  assert.equal(await accounts.forget("acme", "ada"), true);
  assert.equal(secrets.values.get(referenceOf("acme", "ada")), "");
  assert.equal(await provider.identity(as("ada")), undefined);
  assert.equal(await accounts.forget("acme", "ada"), false);
});

test("a sign-in is sent to the address it was verified at and nowhere else", async () => {
  // The organization's address changed after Ada connected: her app password does not follow it.
  const other = createServer((_request, response) => { hits.push(_request.headers.authorization ?? ""); response.writeHead(200).end("{}"); });
  const hits: string[] = [];
  await new Promise<void>((resolve) => other.listen(0, "127.0.0.1", resolve));
  const elsewhere = `http://127.0.0.1:${(other.address() as AddressInfo).port}`;
  try {
    const moved = await connector({ address: elsewhere });
    assert.equal(await moved.provider.identity(as("ada")), undefined);
    assert.equal(await refused(moved.provider.stat({ path: "Reports/Q3 notes.md" }, as("ada"))), "not_configured");
    // A Nextcloud that answers with a redirect is not followed there, so the sign-in does not travel with it.
    const { provider } = await connector();
    await control("/behavior", { redirectTo: elsewhere });
    assert.equal(await refused(provider.stat({ path: "Reports/Q3 notes.md" }, as("ada"))), "not_configured");
    assert.equal(await refused(provider.open({ id: "11", path: "Reports/Q3 notes.md" }, as("ada"), { limit: MEGABYTE })), "not_configured");
    assert.deepEqual(hits, [], "the other server was never asked");
  } finally {
    other.closeAllConnections();
    other.close();
  }
});

test("one file is opened as the person, with what Nextcloud lets them do, and nothing of anyone else's (NC-01, NC-04)", async () => {
  const { provider } = await connector();
  assert.deepEqual(provider.supports, { read: true, write: false, conditionalWrite: false, locks: false, versions: false, shares: false, events: false, atomicMove: false });
  const top = await provider.list({ path: "" }, as("ada"));
  assert.deepEqual(top.map((entry) => entry.name).sort(), ["Budget from Bob.txt", "Confidential plan.txt", "Listed only.txt", "Reports", "Team", "Unknown limits.txt"]);
  assert.deepEqual(top.map((entry) => [entry.name, entry.allowed.read]).filter(([, read]) => !read).map(([name]) => name).sort(), ["Confidential plan.txt", "Listed only.txt", "Unknown limits.txt"]);
  const own = await provider.stat({ path: "Reports/Q3 notes.md" }, as("ada"));
  assert.deepEqual({ ref: own.ref, name: own.name, container: own.container, mediaType: own.mediaType, size: own.size, allowed: own.allowed }, {
    ref: { id: "11", path: "Reports/Q3 notes.md" }, name: "Q3 notes.md", container: false, mediaType: "text/markdown", size: 35,
    allowed: { read: true, export: true, write: true, rename: true, move: true, delete: true, share: true },
  });
  assert.ok(own.version);
  const opened = await provider.open(own.ref, as("ada"), { limit: MEGABYTE });
  assert.equal(await textOf(opened.bytes), "# Third quarter\n\nRevenue rose 12%.\n");

  // Shared read-only by Bob: read, and nothing else; who shared it and within what limits comes from the Share API.
  const shared = await provider.stat({ path: "Budget from Bob.txt" }, as("ada"));
  assert.deepEqual(shared.allowed, { read: true, export: true, write: false, rename: false, move: false, delete: false, share: false });
  assert.deepEqual(shared.shares, [{ by: "bob", byName: "Bob Brown", allowed: { read: true, export: true, write: false, delete: false, share: false } }]);
  assert.equal(await textOf((await provider.open(shared.ref, as("ada"), { limit: MEGABYTE })).bytes), "Budget: 40 000");
  // Inside a folder shared for editing: no share is listed for the file itself, and its own properties carry the limits.
  assert.deepEqual((await provider.stat({ path: "Team/Roster.txt" }, as("ada"))).allowed, { read: true, export: true, write: true, rename: true, move: true, delete: true, share: false });

  // Download taken away, limits unknown, no read letter: none of them opens, and no bytes are asked for.
  for (const path of ["Confidential plan.txt", "Unknown limits.txt", "Listed only.txt"]) {
    assert.equal((await provider.stat({ path }, as("ada"))).allowed.read, false, path);
    assert.equal(await refused(provider.open({ path }, as("ada"), { limit: MEGABYTE })), "forbidden", path);
  }
  assert.deepEqual((await seen()).filter((request) => request.method === "GET" && /Confidential|Unknown|Listed/.test(decodeURIComponent(request.path)) && request.path.startsWith("/remote.php")), []);

  // Bob's own files are not Ada's by any path, and no request of hers ever names Bob's tree or signs in as anyone but alice.
  assert.equal(await refused(provider.stat({ path: "Private/Salaries.txt" }, as("ada"))), "not_found");
  assert.equal(await refused(provider.stat({ path: "../bob/Private/Salaries.txt" }, as("ada"))), "invalid_input");
  assert.equal(await refused(provider.open({ id: "51", path: "Private/Salaries.txt" }, as("ada"), { limit: MEGABYTE })), "not_found");
  const requests = await seen();
  assert.ok(requests.length > 0);
  assert.deepEqual([...new Set(requests.map((request) => request.account))], ["alice"]);
  assert.deepEqual(requests.filter((request) => request.path.startsWith("/remote.php/") && !request.path.startsWith("/remote.php/dav/files/alice")), []);
  // Grace, bound to bob, reads it as bob.
  assert.equal(await textOf((await provider.open({ id: "51", path: "Private/Salaries.txt" }, as("grace"), { limit: MEGABYTE })).bytes), "Salaries: secret");
});

test("the source decides at each opening: a file replaced, a share taken back, a failing answer and a file too large do not open", async () => {
  const { provider } = await connector();
  const mounted = { id: "21", path: "Budget from Bob.txt" };
  assert.equal(await textOf((await provider.open(mounted, as("ada"), { limit: MEGABYTE })).bytes), "Budget: 40 000");
  // The limits of a share cannot be kept when the Share API cannot be asked: nothing remembered stands in.
  await control("/behavior", { sharesFail: true });
  assert.equal(await refused(provider.open(mounted, as("ada"), { limit: MEGABYTE })), "unavailable");
  await control("/behavior", {});
  // Another file at the same path is not the file that was mounted.
  await control("/files", { account: "alice", path: "Budget from Bob.txt", text: "Something else", fileId: 77 });
  assert.equal(await refused(provider.open(mounted, as("ada"), { limit: MEGABYTE })), "conflict");
  // The share is taken back: the file is gone for her.
  await control("/remove", { account: "alice", path: "Budget from Bob.txt" });
  assert.equal(await refused(provider.open(mounted, as("ada"), { limit: MEGABYTE })), "not_found");
  // An app password Nextcloud no longer accepts.
  const revoked = await connector();
  await revoked.accounts.write("acme", "ada", { address: standIn.address, account: "alice", login: "alice", password: "revoked", boundAt: 2 });
  assert.equal(await refused(revoked.provider.stat({ path: "Reports/Q3 notes.md" }, as("ada"))), "not_configured");

  // Larger than the limit by what Nextcloud announces: refused before a byte is asked for.
  await control("/files", { account: "alice", path: "Reports/Large.bin", base64: Buffer.alloc(3 * MEGABYTE, 7).toString("base64"), contentType: "application/octet-stream" });
  assert.equal(await refused(provider.open({ path: "Reports/Large.bin" }, as("ada"), { limit: MEGABYTE })), "invalid_input");
  assert.deepEqual((await seen()).filter((request) => request.method === "GET" && request.path.endsWith("Large.bin")), []);
  // Larger than it says, and sent without a length: the transfer ends at the limit with the reason.
  await control("/files", { account: "alice", path: "Reports/Lying.bin", base64: Buffer.alloc(3 * MEGABYTE, 7).toString("base64"), contentType: "application/octet-stream", announce: 10, unannounced: true });
  const lying = await provider.open({ path: "Reports/Lying.bin" }, as("ada"), { limit: MEGABYTE });
  assert.equal(await refused(textOf(lying.bytes)), "invalid_input");
});

test("an organization that turned the connector off reaches nothing through it", async () => {
  const { provider } = await connector({ on: false });
  assert.equal(await provider.identity(as("ada")), undefined);
  assert.equal(await refused(provider.stat({ path: "Reports/Q3 notes.md" }, as("ada"))), "not_enabled");
  assert.deepEqual(await seen(), []);
});
