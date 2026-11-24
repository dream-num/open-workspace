// A stand-in for a Nextcloud server, for the tests of the Nextcloud connector (W11, AT-15). No Nextcloud is installed
// for the tests, so this speaks the few parts of Nextcloud's HTTP interfaces the connector uses, written from
// Nextcloud's published API documentation and NOT checked against a real server:
//
//   GET      /ocs/v2.php/cloud/user?format=json
//            who an app password belongs to: { ocs: { meta, data: { id, displayname, "display-name" } } }
//   PROPFIND /remote.php/dav/files/<account>/<path>        Depth: 0 or 1
//            207 with d:resourcetype, d:getetag, d:getcontenttype, d:getcontentlength, d:getlastmodified, oc:fileid,
//            oc:permissions, oc:size, oc:owner-id, oc:owner-display-name, nc:share-attributes, ocs:share-permissions;
//            a property a node does not have comes back in a propstat of its own with 404, as WebDAV has it
//   GET      /remote.php/dav/files/<account>/<path>        the file's bytes, with ETag and Content-Type
//   GET      /ocs/v2.php/apps/files_sharing/api/v1/shares?format=json&shared_with_me=true&path=/<path>
//            the shares through which a node reaches the caller: { ocs: { meta, data: [{ id, share_type, uid_owner,
//            displayname_owner, permissions, attributes, file_source, path, item_type, share_with }] } }
//
// Every request signs in with HTTP Basic, a login name and an app password; OCS requests carry `OCS-APIRequest: true`.
// The files of an account are only under that account's own address: another account's answers 404, as a path that is
// not there does. A share whose download is taken away answers its GET with 403.
//
// The stand-in keeps every request it was sent, with who signed in, and the tests read them back: that is how they
// show that a forged user never reached it. It is driven over HTTP under /__stand-in/, so that a test in another
// process, or in the browser tests, can use it:
//
//   node tests/support/nextcloud-server.mjs      prints {"port": …} on one line once it listens
//   GET  /__stand-in/requests                    what it was sent, oldest first
//   POST /__stand-in/reset                       the files and behavior it starts with, and no requests
//   POST /__stand-in/files   { account, path, text | base64, contentType?, permissions?, sharePermissions?,
//                              shareAttributes?, shares?, deny?, unannounced? }      adds or replaces a file
//   POST /__stand-in/remove  { account, path }
//   POST /__stand-in/behavior { redirectTo?, sharesFail? }
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";

const DAV = "DAV:", OC = "http://owncloud.org/ns", NC = "http://nextcloud.org/ns", OCS = "http://open-collaboration-services.org/ns";

/** The accounts the stand-in has, with the app password of each. They are made up for the tests. */
export const accounts = {
  alice: { password: "alice-app-password", name: "Alice Adams" },
  bob: { password: "bob-app-password", name: "Bob Brown" },
};

const folder = (fileId, more = {}) => ({ fileId, folder: true, permissions: "RGDNVCK", ...more });
const file = (fileId, text, more = {}) => ({ fileId, body: Buffer.from(text), contentType: "text/plain", permissions: "RGDNVW", ...more });
const share = (id, node, path, more = {}) => ({
  id, share_type: 0, uid_owner: "bob", displayname_owner: "Bob Brown", permissions: 1, attributes: null, file_source: node, path, item_type: "file", share_with: "alice", ...more,
});
const noDownload = JSON.stringify([{ scope: "permissions", key: "download", value: false }]);

/** What each account sees under its own files, by path. A node of an account that has it through a share says so. */
function fixture() {
  return {
    alice: new Map(Object.entries({
      "": folder(1),
      Reports: folder(10),
      "Reports/Q3 notes.md": file(11, "# Third quarter\n\nRevenue rose 12%.\n", { contentType: "text/markdown" }),
      // Shared by Bob, read only: the letters of a share's own place (delete, rename, move) are there, writing is not.
      "Budget from Bob.txt": file(21, "Budget: 40 000", { owner: "bob", permissions: "SGDNV", sharePermissions: "1", shareAttributes: "[]", shares: [share(5, 21, "/Budget from Bob.txt")] }),
      // Shared by Bob without download: Nextcloud shows it in its own viewer only, and refuses its bytes.
      "Confidential plan.txt": file(22, "Do not copy", {
        owner: "bob", permissions: "SGDNV", sharePermissions: "1", shareAttributes: noDownload, deny: true,
        shares: [share(6, 22, "/Confidential plan.txt", { attributes: noDownload })],
      }),
      // Inside a folder Bob shared for editing: the share is listed for the folder, and the file's own properties carry its limits.
      Team: folder(30, { owner: "bob", permissions: "SGDNVCK", sharePermissions: "15", shareAttributes: "[]", shares: [share(7, 30, "/Team", { permissions: 15, item_type: "folder" })] }),
      "Team/Roster.txt": file(31, "Roster", { owner: "bob", permissions: "SGDNVW", sharePermissions: "15", shareAttributes: "[]" }),
      // A shared node whose server says nothing of the share's limits, as one that does not know these properties.
      "Unknown limits.txt": file(41, "Limits unknown", { owner: "bob", permissions: "SGDNV" }),
      // A node the account may see and not read.
      "Listed only.txt": file(42, "Not for reading", { permissions: "DNV" }),
    })),
    bob: new Map(Object.entries({
      "": folder(2),
      Private: folder(50),
      "Private/Salaries.txt": file(51, "Salaries: secret"),
      "Budget.txt": file(21, "Budget: 40 000"),
    })),
  };
}

const escaped = (text) => String(text).replace(/[&<>"]/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;" })[character]);
const etagOf = (node) => `"${createHash("sha1").update(node.folder ? String(node.fileId) : node.body).digest("hex").slice(0, 20)}"`;

function response(account, path, node) {
  const href = `/remote.php/dav/files/${encodeURIComponent(account)}${path.split("/").filter(Boolean).map((name) => `/${encodeURIComponent(name)}`).join("")}${node.folder ? "/" : ""}`;
  const owner = node.owner ?? account;
  const found = {
    "d:resourcetype": node.folder ? "<d:collection/>" : "",
    "d:getetag": escaped(etagOf(node)),
    "d:getlastmodified": "Mon, 23 Nov 2026 10:00:00 GMT",
    "oc:fileid": String(node.fileId),
    "oc:permissions": escaped(node.permissions),
    "oc:owner-id": escaped(owner),
    "oc:owner-display-name": escaped(accounts[owner]?.name ?? owner),
  };
  const missing = [];
  if (node.folder) { found["oc:size"] = "0"; missing.push("d:getcontenttype", "d:getcontentlength"); }
  else { found["d:getcontenttype"] = escaped(node.contentType); found["d:getcontentlength"] = String(node.announce ?? node.body.length); missing.push("oc:size"); }
  if (node.shareAttributes === undefined) missing.push("nc:share-attributes"); else found["nc:share-attributes"] = escaped(node.shareAttributes);
  if (node.sharePermissions === undefined) missing.push("ocs:share-permissions"); else found["ocs:share-permissions"] = escaped(node.sharePermissions);
  const props = (names, value) => names.map((name) => value(name) === "" ? `<${name}/>` : `<${name}>${value(name)}</${name}>`).join("");
  return `<d:response><d:href>${escaped(href)}</d:href>`
    + `<d:propstat><d:prop>${props(Object.keys(found), (name) => found[name])}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat>`
    + (missing.length ? `<d:propstat><d:prop>${props(missing, () => "")}</d:prop><d:status>HTTP/1.1 404 Not Found</d:status></d:propstat>` : "")
    + "</d:response>";
}

const ocs = (statuscode, data) => JSON.stringify({ ocs: { meta: { status: statuscode === 200 ? "ok" : "failure", statuscode, message: statuscode === 200 ? "OK" : "Failed" }, data } });

/** Starts the stand-in on this machine, on a port of its own unless one is given. */
export async function startNextcloud(port = 0) {
  let trees = fixture();
  let behavior = {};
  let requests = [];
  const body = (request) => new Promise((resolve) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });

  async function control(request, answer, path) {
    const send = (status, value) => answer.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
    const input = request.method === "POST" ? JSON.parse(await body(request) || "{}") : {};
    if (path === "/requests" && request.method === "GET") return send(200, requests);
    if (path === "/reset") { trees = fixture(); behavior = {}; requests = []; return send(200, {}); }
    if (path === "/behavior") { behavior = input; return send(200, {}); }
    if (path === "/remove") { trees[input.account]?.delete(input.path); return send(200, {}); }
    if (path === "/files") {
      const { account, path: at, text, base64, ...more } = input;
      const before = trees[account]?.get(at);
      trees[account].set(at, file(more.fileId ?? before?.fileId ?? 1000 + trees[account].size, "", { ...more, body: base64 !== undefined ? Buffer.from(base64, "base64") : Buffer.from(text ?? "") }));
      return send(200, { fileId: trees[account].get(at).fileId });
    }
    return send(404, {});
  }

  const server = createServer(async (request, answer) => {
    const url = new URL(request.url ?? "/", "http://stand-in");
    if (url.pathname.startsWith("/__stand-in/")) return control(request, answer, url.pathname.slice("/__stand-in".length));
    // Who signed in, by HTTP Basic. The login name is what is in the header and nothing else.
    const [login, password] = /^Basic (.+)$/.test(request.headers.authorization ?? "")
      ? Buffer.from(request.headers.authorization.slice(6), "base64").toString("utf8").split(/:(.*)/s) : [];
    const account = login !== undefined && accounts[login]?.password === password ? login : null;
    requests.push({ method: request.method, path: url.pathname, query: url.search, account, login: login ?? null, depth: request.headers.depth ?? null });
    await body(request);
    if (behavior.redirectTo) return answer.writeHead(302, { location: `${behavior.redirectTo}${url.pathname}${url.search}` }).end();
    if (!account) return answer.writeHead(401, { "www-authenticate": "Basic realm=\"Nextcloud\"" }).end();

    if (url.pathname.startsWith("/ocs/")) {
      const json = (status, text) => answer.writeHead(status, { "content-type": "application/json; charset=utf-8" }).end(text);
      if (request.headers["ocs-apirequest"] !== "true") return json(412, ocs(412, []));
      if (url.pathname === "/ocs/v2.php/cloud/user") {
        return json(200, ocs(200, { id: account, displayname: accounts[account].name, "display-name": accounts[account].name, email: null }));
      }
      if (url.pathname === "/ocs/v2.php/apps/files_sharing/api/v1/shares" && url.searchParams.get("shared_with_me") === "true") {
        if (behavior.sharesFail) return json(500, ocs(996, []));
        const node = trees[account].get((url.searchParams.get("path") ?? "").replace(/^\/+/, ""));
        return node ? json(200, ocs(200, node.shares ?? [])) : json(404, ocs(404, []));
      }
      return json(404, ocs(404, []));
    }

    const prefix = "/remote.php/dav/files/";
    if (!url.pathname.startsWith(prefix)) return answer.writeHead(404).end();
    let names;
    try { names = url.pathname.slice(prefix.length).split("/").filter(Boolean).map(decodeURIComponent); } catch { return answer.writeHead(400).end(); }
    // Another account's files are not there for this one, whoever asks for them and however.
    if (names[0] !== account) return answer.writeHead(404).end();
    const path = names.slice(1).join("/");
    const node = trees[account].get(path);
    if (!node) return answer.writeHead(404).end();
    if (request.method === "PROPFIND") {
      const children = request.headers.depth === "1" && node.folder
        ? [...trees[account]].filter(([at]) => at !== "" && at !== path && (path ? at.startsWith(`${path}/`) : true) && !at.slice(path ? path.length + 1 : 0).includes("/")) : [];
      const xml = `<?xml version="1.0"?>\n<d:multistatus xmlns:d="${DAV}" xmlns:oc="${OC}" xmlns:nc="${NC}" xmlns:ocs="${OCS}">`
        + response(account, path, node) + children.map(([at, child]) => response(account, at, child)).join("") + "</d:multistatus>";
      return answer.writeHead(207, { "content-type": "application/xml; charset=utf-8" }).end(xml);
    }
    if (request.method === "GET") {
      if (node.folder) return answer.writeHead(405).end();
      if (node.deny) return answer.writeHead(403).end();
      // A file whose size is not announced arrives in pieces, as a server that streams sends it.
      const headers = { "content-type": node.contentType, etag: etagOf(node), ...(node.unannounced ? {} : { "content-length": node.body.length }) };
      answer.writeHead(200, headers);
      return answer.end(node.body);
    }
    return answer.writeHead(405).end();
  });
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  const listening = server.address().port;
  return {
    port: listening,
    /** The address an administrator gives the organization. */
    address: `http://127.0.0.1:${listening}`,
    async stop() {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const started = await startNextcloud(Number(process.env.STAND_IN_PORT ?? 0));
  console.log(JSON.stringify({ port: started.port }));
}
