// A stand-in for a Nextcloud server, for the tests of the Nextcloud connector (W11, connectors/nextcloud): the WebDAV
// files of two people, with the permission bits and share attributes Nextcloud gives each item, and the OCS request
// that says who a login is. It answers the way Nextcloud 28 to 31 answer, and is never a real Nextcloud: what needs one
// is written in connectors/nextcloud/README.md.
//
//   PROPFIND /remote.php/dav/files/<user>/<path>     Depth 0 or 1: the item, and a folder's children
//   GET      /remote.php/dav/files/<user>/<path>     a file's bytes; 403 where its share forbids downloading
//   GET      /ocs/v2.php/cloud/user?format=json      who the login is
//   GET      /_stand-in/requests                     what it was asked: method, path and the login it came with
//
// Every request is signed in with Basic and an app password; one person's files are another's only through a share,
// and a path of someone else's files is refused, as Nextcloud refuses it.
//
// `node tests/support/nextcloud-server.mjs` starts one on PORT, or a free port, and prints {"port":…} on its first line.
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";

export const NEXTCLOUD_PEOPLE = {
  alice: { password: "alice-app-password", name: "Alice Archer" },
  bob: { password: "bob-app-password", name: "Bob Baker" },
};

const noDownload = JSON.stringify([{ scope: "permissions", key: "download", value: false }]);
const mayDownload = JSON.stringify([{ scope: "permissions", key: "download", value: true }]);
/** Each person's files: a path, then what Nextcloud says of it. */
const trees = {
  alice: {
    "/": { folder: true, permissions: "RGDNVCK", id: 1 },
    "/Documents": { folder: true, permissions: "RGDNVCK", id: 2 },
    "/Documents/plan.md": { permissions: "RGDNVW", id: 3, type: "text/markdown", body: "# Plan\n\nShip in May.\n" },
    "/Shared": { folder: true, permissions: "SRGDNVCK", id: 4, owner: "Bob Baker" },
    "/Shared/budget.csv": { permissions: "SG", id: 5, type: "text/csv", body: "Item,Cost\nPaper,12\n", owner: "Bob Baker", attributes: mayDownload },
    "/Shared/salaries.txt": { permissions: "SG", id: 6, type: "text/plain", body: "Not to be taken out.\n", owner: "Bob Baker", attributes: noDownload },
    "/Shared/notes.txt": { permissions: "SRGNVW", id: 7, type: "text/plain", body: "Editable notes.\n", owner: "Bob Baker", attributes: mayDownload },
    // A share from an older server, which says nothing about downloading.
    "/Shared/old.txt": { permissions: "S", id: 8, type: "text/plain", body: "From before attributes.\n", owner: "Bob Baker" },
  },
  bob: {
    "/": { folder: true, permissions: "RGDNVCK", id: 101 },
    "/Private": { folder: true, permissions: "RGDNVCK", id: 102 },
    "/Private/salary-review.txt": { permissions: "RGDNVW", id: 103, type: "text/plain", body: "Bob's own.\n" },
  },
};

const escape = (text) => String(text).replace(/[<>&'"]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", "'": "&apos;", '"': "&quot;" })[c]);
const MODIFIED = new Date("2026-11-20T10:00:00Z").toUTCString();

function response(user, path, item) {
  const href = `/remote.php/dav/files/${user}${path.split("/").map(encodeURIComponent).join("/")}${item.folder && path !== "/" ? "/" : ""}`;
  const props = [
    `<d:getlastmodified>${MODIFIED}</d:getlastmodified>`,
    `<d:getetag>&quot;etag-${item.id}&quot;</d:getetag>`,
    item.folder ? "<d:resourcetype><d:collection/></d:resourcetype>" : "<d:resourcetype/>",
    item.folder ? "" : `<d:getcontenttype>${item.type}</d:getcontenttype><d:getcontentlength>${Buffer.byteLength(item.body)}</d:getcontentlength>`,
    `<oc:fileid>${item.id}</oc:fileid>`,
    `<oc:permissions>${item.permissions}</oc:permissions>`,
    item.owner ? `<oc:owner-display-name>${escape(item.owner)}</oc:owner-display-name>` : "",
    item.attributes ? `<nc:share-attributes>${escape(item.attributes)}</nc:share-attributes>` : "",
  ].join("");
  return `<d:response><d:href>${href}</d:href><d:propstat><d:prop>${props}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`;
}

export async function startNextcloudStandIn({ port = 0 } = {}) {
  const requests = [];
  const server = createServer((request, reply) => {
    const url = new URL(request.url, "http://stand-in");
    if (url.pathname === "/_stand-in/requests") {
      reply.writeHead(200, { "Content-Type": "application/json" });
      return reply.end(JSON.stringify(requests));
    }
    const [login, password] = Buffer.from((request.headers.authorization ?? "").replace(/^Basic /, ""), "base64").toString().split(":");
    requests.push({ method: request.method, path: decodeURIComponent(url.pathname), login });
    const person = NEXTCLOUD_PEOPLE[login];
    if (!person || person.password !== password) {
      reply.writeHead(401, { "Content-Type": "application/xml", "WWW-Authenticate": 'Basic realm="Nextcloud"' });
      return reply.end('<?xml version="1.0"?><d:error xmlns:d="DAV:"><s:message xmlns:s="http://sabredav.org/ns">No public access to this resource.</s:message></d:error>');
    }
    if (url.pathname === "/ocs/v2.php/cloud/user") {
      reply.writeHead(200, { "Content-Type": "application/json" });
      return reply.end(JSON.stringify({ ocs: { meta: { status: "ok", statuscode: 200 }, data: { id: login, displayname: person.name } } }));
    }
    const dav = /^\/remote\.php\/dav\/files\/([^/]+)(\/.*)?$/.exec(url.pathname);
    if (!dav) { reply.writeHead(404); return reply.end(); }
    const owner = decodeURIComponent(dav[1]);
    // Another person's files are not this login's to read, whatever the path says.
    if (owner !== login) { reply.writeHead(403); return reply.end(); }
    const path = decodeURIComponent(dav[2] ?? "/").replace(/\/+$/, "") || "/";
    const tree = trees[login];
    const item = tree[path];
    if (!item) { reply.writeHead(404); return reply.end(); }
    if (request.method === "PROPFIND") {
      const children = request.headers.depth === "1" && item.folder
        ? Object.entries(tree).filter(([other]) => other !== path && other.startsWith(path === "/" ? "/" : `${path}/`) && !other.slice(path === "/" ? 1 : path.length + 1).includes("/"))
        : [];
      reply.writeHead(207, { "Content-Type": "application/xml; charset=utf-8" });
      return reply.end(`<?xml version="1.0"?><d:multistatus xmlns:d="DAV:" xmlns:s="http://sabredav.org/ns" xmlns:oc="http://owncloud.org/ns" xmlns:nc="http://nextcloud.org/ns">${[[path, item], ...children].map(([at, entry]) => response(login, at, entry)).join("")}</d:multistatus>`);
    }
    if (request.method === "GET" && !item.folder) {
      if (item.attributes === noDownload || !item.permissions.includes("G")) {
        reply.writeHead(403, { "Content-Type": "application/xml" });
        return reply.end('<?xml version="1.0"?><d:error xmlns:d="DAV:"><s:message xmlns:s="http://sabredav.org/ns">Access to this shared resource has been denied because its download permission is disabled.</s:message></d:error>');
      }
      reply.writeHead(200, { "Content-Type": item.type, "Content-Length": Buffer.byteLength(item.body), ETag: `"etag-${item.id}"` });
      return reply.end(item.body);
    }
    reply.writeHead(405);
    return reply.end();
  });
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  const { port: bound } = server.address();
  return { port: bound, url: `http://127.0.0.1:${bound}`, close: () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); }) };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const standIn = await startNextcloudStandIn({ port: Number(process.env.PORT ?? 0) });
  console.log(JSON.stringify({ port: standIn.port }));
}
