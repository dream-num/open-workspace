import { noActions, type SourceActions } from "@open-workspace/drive-contracts/sources";

/*
 * Nextcloud's permission bits, translated here and nowhere else (NC-04). WebDAV's `oc:permissions` is a string of
 * letters: S shared with the person, R may share it further, M on outside storage, G may read the bytes, D may delete,
 * N may rename, V may move, W may write a file, C may create a file and K a folder inside one. A share may carry
 * `nc:share-attributes`, of which `permissions/download` says whether its bytes may be taken out.
 *
 * Reading is not downloading: the bytes leave only with G, and for a shared item only when its share says that
 * downloading is allowed. Sharing further is not managing access, which is never allowed here. A letter this code
 * does not know grants nothing, and neither does an attribute that is missing.
 */

interface ShareAttribute { scope?: string; key?: string; value?: unknown }

export function actionsOf(permissions: string | undefined, attributes: string | undefined, folder: boolean): SourceActions {
  const has = (letter: string) => (permissions ?? "").includes(letter);
  const shared = has("S");
  let download: boolean | undefined;
  try {
    const parsed = attributes ? JSON.parse(attributes) as ShareAttribute[] : [];
    const said = Array.isArray(parsed) ? parsed.find((entry) => entry?.scope === "permissions" && entry.key === "download") : undefined;
    if (said) download = said.value === true;
  } catch {
    // Attributes that cannot be read say nothing, and nothing is granted by them.
  }
  return {
    ...noActions,
    // The item was listed to the person by the source, so they may see it.
    read: true,
    download: !folder && has("G") && (shared ? download === true : download !== false),
    edit: !folder && has("W"),
    share: has("R"),
    manageAccess: false,
    delete: has("D"),
    rename: has("N") && has("V"),
    createChild: folder && (has("C") || has("K")),
  };
}
