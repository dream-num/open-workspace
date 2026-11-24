import type { SourceActions, SourceShare } from "@open-workspace/drive-contracts";

/*
 * Nextcloud's permissions, translated here and nowhere else (NC-04). Nextcloud says what a person may do with a file
 * in three places, and the connector reads all three:
 *
 *  - `oc:permissions`, a WebDAV property: a string of letters, each one ability of this person on this node.
 *    S: it reaches them through a share; R: they may share it on; M: it is on mounted storage; G: they may read it;
 *    D: delete it; N and V: rename and move it; W: replace a file's content; C and K: add files and folders to a
 *    folder.
 *  - `ocs:share-permissions`, a WebDAV property, and `permissions` of a share in the OCS Share API: a sum of
 *    1 read, 2 update, 4 create, 8 delete, 16 share.
 *  - `nc:share-attributes`, a WebDAV property, and `attributes` of a share: a JSON list, in which
 *    `{ scope: "permissions", key: "download", value: false }` (`enabled` in place of `value` on older servers) takes
 *    away downloading.
 *
 * The rules of the translation:
 *  - Only a letter, a bit or an attribute that is there and understood grants anything. A property that is missing
 *    or cannot be read grants nothing: an unknown ability is never let through (NC-04).
 *  - The sources only narrow each other. What a share's limits take away, a letter does not give back.
 *  - Reading here means fetching the file's bytes into the workspace. A share whose download is taken away is
 *    therefore not readable here at all: Nextcloud shows such a file in its own viewer only, and so must we.
 *  - Sharing at the source (`share`) is reported and nothing more: it never lets the workspace give anyone access.
 */

const READ = 1, UPDATE = 2, DELETE = 8, SHARE = 16;
const LETTERS = new Set("SRMGDNVWCK");

/** What a node's WebDAV properties and the shares of the OCS API say, as they came: nothing is filled in. */
export interface NodeFacts {
  /** `oc:permissions`. */
  permissions?: string;
  /** `ocs:share-permissions`, as its text. */
  sharePermissions?: string;
  /** `nc:share-attributes`, as its text. */
  shareAttributes?: string;
  /** The shares through which the node reaches the person, from the OCS Share API. */
  shares?: OcsShare[];
}

/** A share as the OCS Share API lists it; only the fields the connector reads. */
export interface OcsShare {
  uid_owner?: unknown;
  displayname_owner?: unknown;
  permissions?: unknown;
  attributes?: unknown;
  file_source?: unknown;
}

/** A sum of permission bits, or `undefined` for anything that is not plainly one. */
function bitsOf(value: unknown): number | undefined {
  const number = typeof value === "number" ? value : typeof value === "string" && /^\d{1,4}$/.test(value.trim()) ? Number(value.trim()) : NaN;
  return Number.isInteger(number) && number >= 0 && number < 1024 ? number : undefined;
}

/**
 * Whether a share's attributes leave downloading allowed: `true` when the list is there and does not take it
 * away, `false` when it does, `undefined` when the attributes cannot be read, which is treated as taking it away.
 */
export function downloadOf(attributes: unknown): boolean | undefined {
  let list: unknown = attributes;
  if (typeof attributes === "string") {
    if (!attributes.trim()) return undefined;
    try { list = JSON.parse(attributes); } catch { return undefined; }
  }
  // The OCS API says `null` for a share without attributes: nothing is taken away.
  if (list === null) return true;
  if (!Array.isArray(list)) return undefined;
  let allowed = true;
  for (const entry of list as unknown[]) {
    if (!entry || typeof entry !== "object") return undefined;
    const { scope, key, value, enabled } = entry as Record<string, unknown>;
    if (scope !== "permissions" || key !== "download") continue;
    const says = typeof value === "boolean" ? value : typeof enabled === "boolean" ? enabled : undefined;
    // An entry about downloading that does not plainly allow it takes it away.
    if (says !== true) allowed = false;
  }
  return allowed;
}

const nothing: SourceActions = { read: false, export: false, write: false, rename: false, move: false, delete: false, share: false };

/** What Nextcloud lets the person do with a node, from everything it said about it. */
export function actionsOf(facts: NodeFacts): SourceActions {
  if (typeof facts.permissions !== "string") return nothing;
  const letters = new Set([...facts.permissions].filter((letter) => LETTERS.has(letter)));
  const has = (letter: string) => letters.has(letter);
  let limits = { read: true, update: true, delete: true, share: true, download: true };
  if (has("S")) {
    // A shared node is held to the share's limits, as the node's own properties state them and as each share does.
    const bits = bitsOf(facts.sharePermissions);
    const download = downloadOf(facts.shareAttributes);
    if (bits === undefined || download === undefined) return nothing;
    limits = { read: Boolean(bits & READ), update: Boolean(bits & UPDATE), delete: Boolean(bits & DELETE), share: Boolean(bits & SHARE), download };
    for (const share of facts.shares ?? []) {
      const own = bitsOf(share.permissions);
      const ownDownload = downloadOf(share.attributes ?? null);
      if (own === undefined || ownDownload === undefined) return nothing;
      limits = {
        read: limits.read && Boolean(own & READ), update: limits.update && Boolean(own & UPDATE), delete: limits.delete && Boolean(own & DELETE),
        share: limits.share && Boolean(own & SHARE), download: limits.download && ownDownload,
      };
    }
  }
  const read = has("G") && limits.read && limits.download;
  return {
    read, export: read,
    write: read && has("W") && limits.update,
    rename: has("N") && has("V") && limits.update, move: has("N") && has("V") && limits.update,
    delete: has("D") && limits.delete,
    share: has("R") && limits.share,
  };
}

/** The shares as the contract describes them: who shared, within what limits. One that cannot be read is left out of the description, and has already refused everything above. */
export function sharesOf(shares: OcsShare[]): SourceShare[] {
  return shares.flatMap((share) => {
    const bits = bitsOf(share.permissions);
    const download = downloadOf(share.attributes ?? null);
    if (typeof share.uid_owner !== "string" || bits === undefined) return [];
    return [{
      by: share.uid_owner, ...(typeof share.displayname_owner === "string" && share.displayname_owner ? { byName: share.displayname_owner } : {}),
      allowed: { read: Boolean(bits & READ) && download === true, export: Boolean(bits & READ) && download === true, write: Boolean(bits & UPDATE), delete: Boolean(bits & DELETE), share: Boolean(bits & SHARE) },
    }];
  });
}
