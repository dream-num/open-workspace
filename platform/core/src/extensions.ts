/** Version of the deployment-installed extension manifest understood by the host and the public SDK. */
export const EXTENSION_API = 1;

export interface ExtensionText {
  "en-US": string;
  "zh-CN"?: string;
}

export interface ExtensionFileAction {
  /** A capability ID in the extension's namespace, for example northstar.review.copy. */
  id: string;
  label: ExtensionText;
  description: string;
  operation: "copy";
  /** The company rule applied at execution on every channel. */
  allowedKinds: string[];
  copyNamePrefix: ExtensionText;
}

export interface ExtensionManifest {
  apiVersion: typeof EXTENSION_API;
  id: string;
  /** A three-part numeric release, recorded separately from the host contract version. */
  version: string;
  name: ExtensionText;
  brand?: ExtensionText;
  navigation?: { label: ExtensionText; href: string }[];
  fileActions?: ExtensionFileAction[];
}

function object(input: unknown, fields: string[], where: string): Record<string, unknown> {
  if (typeof input !== "object" || input === null || Array.isArray(input)) throw new Error(where + " must be an object.");
  const result = input as Record<string, unknown>;
  for (const field of Object.keys(result)) {
    if (!fields.includes(field)) throw new Error(where + " does not support field " + field + ".");
  }
  return result;
}

function text(input: unknown, where: string): string {
  if (typeof input !== "string" || !input.trim() || input.length > 512) throw new Error(where + " needs 1 to 512 characters.");
  return input;
}

function translated(value: unknown, where: string): ExtensionText {
  const labels = object(value, ["en-US", "zh-CN"], where);
  return { "en-US": text(labels["en-US"], where + ".en-US"), ...(labels["zh-CN"] === undefined ? {} : { "zh-CN": text(labels["zh-CN"], where + ".zh-CN") }) };
}

function list<T>(value: unknown, where: string, read: (item: unknown) => T): T[] {
  if (!Array.isArray(value) || value.length > 64) throw new Error(where + " needs a list of at most 64 items.");
  return value.map(read);
}

function navigationLink(input: unknown) {
  const item = object(input, ["label", "href"], "navigation");
  const href = text(item.href, "navigation.href");
  if (!href.startsWith("#/")) {
    let url: URL;
    try { url = new URL(href); } catch { throw new Error("Navigation needs a workspace route or an HTTPS address."); }
    if (url.protocol !== "https:" || url.username || url.password) throw new Error("Navigation needs a workspace route or an HTTPS address without credentials.");
  }
  return { label: translated(item.label, "navigation.label"), href };
}

function fileAction(input: unknown, module: string): ExtensionFileAction {
  const item = object(input, ["id", "label", "description", "operation", "allowedKinds", "copyNamePrefix"], "fileActions");
  const id = text(item.id, "fileActions.id");
  if (!/^[a-z][a-z0-9]*(\.[a-z][a-z0-9]*){2,}$/.test(id) || id.split(".")[0] !== module) throw new Error("Each file action needs an ID in its module's capability namespace.");
  if (item.operation !== "copy") throw new Error("This version supports the copy file operation.");
  const allowedKinds = list(item.allowedKinds, "fileActions.allowedKinds", kind => {
    if (typeof kind !== "string" || !/^[a-z][a-z0-9-]*$/.test(kind)) throw new Error("A file kind must be a lowercase identifier.");
    return kind;
  });
  if (!allowedKinds.length || new Set(allowedKinds).size !== allowedKinds.length) throw new Error("A file action needs distinct allowed file kinds.");
  return { id, label: translated(item.label, "fileActions.label"), description: text(item.description, "fileActions.description"),
    operation: "copy", allowedKinds, copyNamePrefix: translated(item.copyNamePrefix, "fileActions.copyNamePrefix") };
}

/** Loads data only. Unknown fields and incompatible releases fail before an installed extension is replaced. */
export function parseExtension(input: unknown): ExtensionManifest {
  const item = object(input, ["apiVersion", "id", "version", "name", "brand", "navigation", "fileActions"], "extension");
  if (item.apiVersion !== EXTENSION_API) throw new Error("This host supports extension API version " + EXTENSION_API + ".");
  const id = text(item.id, "extension.id");
  if (!/^[a-z][a-z0-9]{1,62}$/.test(id)) throw new Error("An extension ID needs 2 to 63 lowercase letters and digits, beginning with a letter.");
  const version = text(item.version, "extension.version");
  if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version)) throw new Error("An extension release needs a major, minor and patch number.");
  const fileActions = item.fileActions === undefined ? undefined : list(item.fileActions, "fileActions", value => fileAction(value, id));
  if (fileActions && new Set(fileActions.map(action => action.id)).size !== fileActions.length) throw new Error("An extension declares each capability ID once.");
  return { id, apiVersion: EXTENSION_API, version, name: translated(item.name, "extension.name"),
    ...(item.brand === undefined ? {} : { brand: translated(item.brand, "extension.brand") }),
    ...(item.navigation === undefined ? {} : { navigation: list(item.navigation, "navigation", navigationLink) }),
    ...(fileActions ? { fileActions } : {}) };
}

/** A typed entry point for package authors. The deployment validates the same JSON before installing it. */
export const defineExtension = (manifest: ExtensionManifest) => parseExtension(manifest);

/** The host supplies its negotiated message fallback chain, preserving script and region boundaries. */
export function extensionText(value: ExtensionText, locales: readonly string[]): string {
  for (const locale of locales) {
    if (locale === "zh-CN" && value["zh-CN"]) return value["zh-CN"];
    if (locale === "en-US") return value["en-US"];
  }
  return value["en-US"];
}
