import { WorkspaceError } from "@open-workspace/core/errors";
import type { NodeFacts } from "./permissions.ts";
import { child, children, parseXml, XmlError, type XmlElement } from "./xml.ts";

/*
 * Nextcloud's WebDAV, as far as the connector uses it (W11): PROPFIND on `remote.php/dav/files/<account>/<path>` for
 * one node or a folder's children, and its 207 answer. Written from Nextcloud's published WebDAV documentation; the
 * properties asked for are the ones below and no others.
 */

export const DAV = "DAV:";
export const OC = "http://owncloud.org/ns";
export const NC = "http://nextcloud.org/ns";
export const OCS = "http://open-collaboration-services.org/ns";

/** The body of the PROPFIND: exactly what is read, so that a server sends nothing else. */
export const PROPFIND = `<?xml version="1.0" encoding="UTF-8"?>
<d:propfind xmlns:d="${DAV}" xmlns:oc="${OC}" xmlns:nc="${NC}" xmlns:ocs="${OCS}">
  <d:prop>
    <d:resourcetype/><d:getetag/><d:getcontenttype/><d:getcontentlength/><d:getlastmodified/>
    <oc:fileid/><oc:permissions/><oc:size/><oc:owner-id/><oc:owner-display-name/>
    <nc:share-attributes/><ocs:share-permissions/>
  </d:prop>
</d:propfind>`;

/** One node as a PROPFIND describes it. */
export interface DavNode extends NodeFacts {
  /** The node's path under the person's files, decoded, without a slash at either end. */
  path: string;
  name: string;
  container: boolean;
  fileId?: string;
  etag?: string;
  mediaType?: string;
  size?: number;
  modifiedAt?: number;
  owner?: string;
  ownerName?: string;
}

/** A path at the source as its names, or a refusal: no name is `.` or `..`, none holds a slash, a backslash or a control character. */
export function segmentsOf(path: string): string[] {
  if (typeof path !== "string" || path.length > 4096) throw new WorkspaceError("invalid_input", "The path is not one Nextcloud could have.");
  const segments = path.split("/").filter((segment) => segment !== "");
  for (const segment of segments) {
    // A name that climbs out of the person's own files, or hides one that does, is never sent.
    if (segment === "." || segment === ".." || /[\u0000-\u001f\u007f\\]/.test(segment)) {
      throw new WorkspaceError("invalid_input", "A path names files and folders from the top of your files in Nextcloud, without . or .. in it.");
    }
  }
  return segments;
}

/** The address of a node: the person's own tree, by the account the server verified, and each name encoded on its own. */
export function davUrl(address: string, account: string, segments: string[]) {
  return `${address}/remote.php/dav/files/${encodeURIComponent(account)}${segments.map((segment) => `/${encodeURIComponent(segment)}`).join("")}`;
}

const unreadable = (why: string) => new WorkspaceError("unavailable", `Nextcloud's answer could not be read: ${why}`);

/** The nodes of a 207 answer that lie in the person's own tree, by their paths there. Anything else in it is not read. */
export function nodesOf(xml: string, address: string, account: string): DavNode[] {
  let root: XmlElement;
  try {
    root = parseXml(xml);
  } catch (error) {
    throw unreadable(error instanceof XmlError ? error.message : "It is not XML.");
  }
  if (root.namespace !== DAV || root.name !== "multistatus") throw unreadable("It is not a WebDAV answer.");
  const base = new URL(`${address}/remote.php/dav/files/${encodeURIComponent(account)}`).pathname;
  const nodes: DavNode[] = [];
  for (const response of children(root, DAV, "response")) {
    const href = child(response, DAV, "href")?.text.trim();
    if (!href) continue;
    let pathname: string;
    try { pathname = new URL(href, address).pathname; } catch { continue; }
    // A node outside the tree that was asked about is none of this person's files, whatever the answer says of it.
    if (pathname !== base && !pathname.startsWith(`${base}/`)) continue;
    let segments: string[];
    try { segments = pathname.slice(base.length).split("/").filter(Boolean).map(decodeURIComponent); } catch { continue; }
    if (segments.some((segment) => segment === "." || segment === ".." || segment.includes("/"))) continue;
    // Only the properties the server answered with 200 are there; the others are missing, not empty.
    const props = new Map<string, XmlElement>();
    for (const propstat of children(response, DAV, "propstat")) {
      if (!/^HTTP\/\d(?:\.\d)? 200\b/.test(child(propstat, DAV, "status")?.text.trim() ?? "")) continue;
      for (const prop of child(propstat, DAV, "prop")?.children ?? []) props.set(`${prop.namespace} ${prop.name}`, prop);
    }
    const text = (namespace: string, name: string) => props.get(`${namespace} ${name}`)?.text.trim() || undefined;
    const number = (value: string | undefined) => value !== undefined && /^\d{1,16}$/.test(value) ? Number(value) : undefined;
    const container = Boolean(child(props.get(`${DAV} resourcetype`), DAV, "collection"));
    const modified = Date.parse(text(DAV, "getlastmodified") ?? "");
    nodes.push({
      path: segments.join("/"), name: segments.at(-1) ?? "", container,
      fileId: text(OC, "fileid"), etag: text(DAV, "getetag"), mediaType: container ? undefined : text(DAV, "getcontenttype"),
      size: number(container ? text(OC, "size") : text(DAV, "getcontentlength")), ...(Number.isFinite(modified) ? { modifiedAt: modified } : {}),
      owner: text(OC, "owner-id"), ownerName: text(OC, "owner-display-name"),
      permissions: props.get(`${OC} permissions`)?.text.trim(), sharePermissions: text(OCS, "share-permissions"),
      shareAttributes: props.get(`${NC} share-attributes`)?.text,
    });
  }
  return nodes;
}
