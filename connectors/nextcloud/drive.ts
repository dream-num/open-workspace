import { WorkspaceError } from "@open-workspace/core/errors";
import type { DriveProvider, SourceAccount, SourceEntry } from "@open-workspace/drive-contracts/sources";
import { actionsOf } from "./permissions.ts";

/*
 * Nextcloud as a source of files (W11, NC-01): its WebDAV for files, its OCS API for who a login is, as the person
 * signed in with an app password of their own (CON-03). The prototype reads: it lists folders, says what the person
 * may do with each item as Nextcloud does (permissions.ts), and hands out a file's bytes where Nextcloud lets them
 * out. Writing back, locks, versions, shares and events are P1 and stated as unsupported.
 *
 * The account a request reaches is always the one bound to the person: the path of its WebDAV root is the account's
 * id as Nextcloud answered it when the person connected, and a path a request names stays inside it.
 */

const PROPS = `<?xml version="1.0"?>
<d:propfind xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns" xmlns:nc="http://nextcloud.org/ns"><d:prop>
<d:getlastmodified/><d:getetag/><d:getcontenttype/><d:getcontentlength/><d:resourcetype/>
<oc:fileid/><oc:permissions/><oc:owner-display-name/><nc:share-attributes/>
</d:prop></d:propfind>`;

const decode = (text: string) => text.replace(/&(lt|gt|amp|apos|quot|#\d+);/g, (entity, name: string) =>
  name.startsWith("#") ? String.fromCodePoint(Number(name.slice(1))) : ({ lt: "<", gt: ">", amp: "&", apos: "'", quot: '"' } as Record<string, string>)[name]);
/** The text of a property, whatever prefix the server gives its namespace. */
const property = (xml: string, name: string) => {
  const found = new RegExp(`<(?:[\\w-]+:)?${name}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:[\\w-]+:)?${name}>`, "i").exec(xml);
  return found ? decode(found[1].trim()) : undefined;
};

/** A path inside the person's files: `/` and names, never `..`, which no request may use to step outside. */
export function sourcePath(path: string | undefined) {
  const names = (path ?? "/").split("/").filter((name) => name && name !== ".");
  if (names.some((name) => name === ".." || /[\u0000-\u001f]/.test(name))) throw new WorkspaceError("invalid_input", "A path inside the source names folders and files, never `..`.");
  return `/${names.join("/")}`;
}

const basic = (login: string, secret: string) => `Basic ${Buffer.from(`${login}:${secret}`).toString("base64")}`;

/** The address of a Nextcloud, without a slash at its end; one that is not http or https is refused. */
export function nextcloudAddress(address: string) {
  let url: URL;
  try { url = new URL(address); } catch { throw new WorkspaceError("invalid_input", `${address} is not the address of a Nextcloud.`); }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new WorkspaceError("invalid_input", "A Nextcloud is reached over HTTPS or HTTP.");
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

async function reach(url: string, init: RequestInit) {
  try {
    return await fetch(url, { ...init, redirect: "manual", signal: AbortSignal.timeout(30_000) });
  } catch (error) {
    throw new WorkspaceError("unavailable", `Nextcloud could not be reached: ${error instanceof Error ? error.message : String(error)}.`);
  }
}

function refusal(status: number): never {
  if (status === 401) throw new WorkspaceError("forbidden", "Nextcloud no longer accepts the app password this connection was made with. Connect it again.");
  if (status === 403) throw new WorkspaceError("forbidden", "Nextcloud does not let you do this with this item.");
  if (status === 404) throw new WorkspaceError("not_found", "There is no such item in your Nextcloud, or it is no longer shared with you.");
  throw new WorkspaceError("unavailable", `Nextcloud answered ${status}.`);
}

export function nextcloudDrive(): DriveProvider {
  const root = (account: SourceAccount) => `${account.address}/remote.php/dav/files/${encodeURIComponent(account.user)}`;
  const urlOf = (account: SourceAccount, path: string) => `${root(account)}${sourcePath(path).split("/").map(encodeURIComponent).join("/")}`;
  const headers = (account: SourceAccount) => ({ Authorization: basic(account.user, account.secret) });

  function entryOf(account: SourceAccount, xml: string): SourceEntry {
    const href = decodeURIComponent(property(xml, "href") ?? "");
    const prefix = new URL(root(account)).pathname;
    const at = href.startsWith(decodeURIComponent(prefix)) ? href.slice(decodeURIComponent(prefix).length) : href;
    const path = sourcePath(at);
    const folder = /<(?:[\w-]+:)?collection\s*\/?>/i.test(property(xml, "resourcetype") ?? "");
    const permissions = property(xml, "permissions");
    const modified = Date.parse(property(xml, "getlastmodified") ?? "");
    const size = Number(property(xml, "getcontentlength"));
    const owner = property(xml, "owner-display-name");
    return {
      path, name: path === "/" ? "" : path.split("/").pop()!, folder,
      ...(folder ? {} : { mediaType: property(xml, "getcontenttype") || "application/octet-stream" }),
      ...(Number.isFinite(size) && !folder ? { size } : {}),
      ...(Number.isFinite(modified) ? { modifiedAt: modified } : {}),
      ...(property(xml, "getetag") ? { version: property(xml, "getetag")!.replace(/^"|"$/g, "") } : {}),
      ...(property(xml, "fileid") ? { sourceId: property(xml, "fileid") } : {}),
      shared: (permissions ?? "").includes("S"),
      ...(owner && (permissions ?? "").includes("S") ? { owner } : {}),
      allowed: actionsOf(permissions, property(xml, "share-attributes"), folder),
    };
  }

  async function propfind(account: SourceAccount, path: string, depth: 0 | 1) {
    const answer = await reach(urlOf(account, path), {
      method: "PROPFIND", headers: { ...headers(account), Depth: String(depth), "Content-Type": "application/xml; charset=utf-8" }, body: PROPS,
    });
    if (answer.status !== 207) refusal(answer.status);
    const xml = await answer.text();
    return [...xml.matchAll(/<(?:[\w-]+:)?response(?:\s[^>]*)?>([\s\S]*?)<\/(?:[\w-]+:)?response>/gi)].map((match) => entryOf(account, match[1]));
  }

  return {
    kind: "nextcloud",
    supports: { read: true, write: false, conditionalWrite: false, locks: false, versions: false, shares: false, events: false, atomicMove: false },
    async verify(address, login, secret) {
      const answer = await reach(`${nextcloudAddress(address)}/ocs/v2.php/cloud/user?format=json`, {
        headers: { Authorization: basic(login, secret), "OCS-APIRequest": "true", Accept: "application/json" },
      });
      if (answer.status === 401) throw new WorkspaceError("forbidden", "Nextcloud did not accept this login and app password.");
      if (!answer.ok) refusal(answer.status);
      const data = (await answer.json().catch(() => undefined) as { ocs?: { data?: { id?: unknown; displayname?: unknown } } } | undefined)?.ocs?.data;
      if (typeof data?.id !== "string" || !data.id) throw new WorkspaceError("unavailable", "Nextcloud did not say who this login is.");
      return { user: data.id, ...(typeof data.displayname === "string" ? { name: data.displayname } : {}) };
    },
    async list(account, path) {
      const [self, ...children] = await propfind(account, path, 1);
      return self?.folder ? children : self ? [self] : [];
    },
    async entry(account, path) {
      return (await propfind(account, path, 0).catch((error: unknown) => {
        if (error instanceof WorkspaceError && error.code === "not_found") return [];
        throw error;
      }))[0];
    },
    async open(account, path) {
      const [entry] = await propfind(account, path, 0);
      if (!entry || entry.folder) throw new WorkspaceError("invalid_input", "A folder has no bytes of its own.");
      // What the source does not let out is not asked for.
      if (!entry.allowed.download) throw new WorkspaceError("forbidden", "Nextcloud does not let this file be downloaded.");
      const answer = await reach(urlOf(account, path), { headers: headers(account) });
      if (!answer.ok || !answer.body) refusal(answer.status);
      return { entry, bytes: answer.body as unknown as AsyncIterable<Uint8Array> };
    },
  };
}
