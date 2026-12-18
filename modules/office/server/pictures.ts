import type { IDatabaseAdapter } from "@univerjs-pro/collaboration-service";
import { WorkspaceError } from "@open-workspace/core/errors";
import { FILE_PART_NAME } from "@open-workspace/core/file-parts";

/*
 * The pictures and attachments a document's content names (OD2): every kind of the editors keeps one as the place of
 * its bytes and, beside it, how to read it: `source` with `imageSourceType` for a picture (a drawing in a doc, a
 * floating or cell picture in a sheet, an image or a background on a slide or a board) or with `sourceType` for an
 * attachment (a Base's attachment field) and a text's picture fill, and `fillImageSource` with `fillImageSourceType`
 * for the picture that fills a shape, a SmartArt's shapes included. `UUID` names a file of the SDK's file service, which
 * is a part of the document's Drive file; `BASE64` carries the bytes as a data URL; `URL` points elsewhere. The type may
 * be left out, and some places have none, as a list's picture bullet and a media element with its `poster`: those are
 * read by the shape of the address.
 *
 * The SDK keeps the drawings of a sheet and the data of other plugins as JSON text in `resources[].data`: that text
 * is read and, when a picture in it changes, written again.
 *
 * These places are what is carried into a template and what an import turns into parts. Which parts are in use is not
 * judged by them: a place missed here would lose a picture for good, so for that the content is searched as text
 * (`partNamesInText` in the core).
 */

/** Where a content keeps the address of one picture or attachment, and where it says how to read it. */
interface Reference {
  holder: Record<string, unknown>;
  sourceKey: "source" | "fillImageSource" | "poster";
  /** Where the type is said, or is said once the address changes. Without one, the place has none. */
  typeKey?: "imageSourceType" | "sourceType" | "fillImageSourceType";
  type: "UUID" | "BASE64" | "URL";
}

const TYPES = new Set(["UUID", "BASE64", "URL"]);
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

/** What an address without a stated type is, by its shape. */
function shapeOf(source: string): Reference["type"] {
  if (source.startsWith("data:")) return "BASE64";
  if (/^(?:[a-z][a-z0-9+.-]*:|\/)/i.test(source)) return "URL";
  return "UUID";
}

const PLACES = [["source", ["imageSourceType", "sourceType"]], ["fillImageSource", ["fillImageSourceType"]], ["poster", []]] as const;

function* referencesOf(value: Record<string, unknown>): Generator<Reference> {
  for (const [sourceKey, typeKeys] of PLACES) {
    const source = value[sourceKey];
    if (typeof source !== "string" || !source) continue;
    const stated = typeKeys.find((key) => typeof value[key] === "string" && TYPES.has(value[key]));
    if (stated) { yield { holder: value, sourceKey, typeKey: stated, type: value[stated] as Reference["type"] }; continue; }
    // A slide's or a board's image, its background and a placeholder's image have a type they may leave out.
    const optional = sourceKey === "fillImageSource" ? "fillImageSourceType" : value.type === "image" || value.kind === "image" ? "imageSourceType" : undefined;
    yield { holder: value, sourceKey, ...(optional ? { typeKey: optional } : {}), type: shapeOf(source) };
  }
}

/** A plugin's resource as JSON text, read, or `undefined` when it is not JSON. */
function parsed(text: string): unknown {
  const first = text.trimStart()[0];
  if (first !== "{" && first !== "[") return undefined;
  try { return JSON.parse(text); } catch { return undefined; }
}

/**
 * Visits every reference in `value`, the JSON text of resources included. `visit` may change a reference's holder and
 * answers whether it did; the resources it changed are written again. Answers whether anything changed.
 */
async function walk(value: unknown, visit: (reference: Reference) => boolean | Promise<boolean>, seen = new Set<unknown>()): Promise<boolean> {
  if (!isObject(value) || seen.has(value)) return false;
  seen.add(value);
  let changed = false;
  for (const reference of referencesOf(value)) if (await visit(reference)) changed = true;
  for (const [key, child] of Object.entries(value)) {
    if (key === "data" && typeof child === "string" && typeof value.name === "string") {
      const inner = parsed(child);
      if (inner !== undefined && await walk(inner, visit, seen)) {
        value.data = JSON.stringify(inner);
        changed = true;
      }
    } else if (isObject(child) && await walk(child, visit, seen)) changed = true;
  }
  return changed;
}

/** The most revisions looked through for a name, the newest first: some days of steady editing. */
const HISTORY_REVISIONS = 5_000;
/** The revisions read at once. */
const HISTORY_SLICE = 250;

/**
 * Which of `arrived`, parts whose bytes came lately and once, some committed change of a document names (OD2). Bytes come
 * before the content that names them, so a part a change names has arrived, and one the document no longer shows was
 * taken out by an edit; a part no change names may still be on its way. The changes are searched as text, the newest
 * first; a name not found within `HISTORY_REVISIONS` is not said, which only leaves the part alone for longer.
 */
export async function namedInHistory(database: Pick<IDatabaseAdapter, "getChangesets">, unit: string, head: number, arrived: readonly string[]): Promise<string[]> {
  // A short name a module gave could stand in a change by chance; the SDK's ids and hashes cannot.
  const open = new Set(arrived.filter((name) => name.length >= 16));
  const found: string[] = [];
  for (let to = head; to > 0 && open.size && head - to < HISTORY_REVISIONS; to -= HISTORY_SLICE) {
    const records = await database.getChangesets({ userID: "workspace", customData: {}, request: {} }, unit, { from: Math.max(0, to - HISTORY_SLICE), to });
    if (!records) break;
    for (const { mutations } of records) {
      for (const name of open) {
        if (!mutations.some((mutation) => mutation.data.includes(name))) continue;
        open.delete(name);
        found.push(name);
      }
    }
  }
  return found;
}

/** An uploaded template has no Drive file whose private parts or external URLs it could reuse. */
export async function embeddedPicturesOnly(snapshot: unknown) {
  let valid = true;
  await walk(snapshot, ({ holder, sourceKey, typeKey, type }) => {
    // A board connector can refer to its source element by local id.
    if (type === "UUID" && sourceKey === "source" && !typeKey && ("target" in holder || "targetId" in holder)) return false;
    const value = holder[sourceKey] as string;
    if (type !== "BASE64" || !/^data:image\/(?:jpeg|png|webp|gif);base64,[a-z0-9+/]+=*$/i.test(value)) valid = false;
    return false;
  });
  return valid;
}

const DATA_URL = /^data:([^;,]*)(?:;[^,]*)?;base64,([\s\S]*)$/i;

/**
 * Puts the pictures a content carries as data URLs, as an import makes them, as parts of its file, and names each by
 * its part instead (OD2): the content handed in is changed in place. `put` answers the part's name, or `undefined`
 * when the bytes stay where they are, as a picture refused for its size does, and as those do in a place that cannot say
 * that its address is a name. The same bytes are put once. Answers how many pictures now name a part.
 */
export async function inlinePicturesToParts(snapshot: unknown, put: (bytes: Uint8Array, mediaType: string) => Promise<string | undefined>): Promise<number> {
  const named = new Map<string, string | undefined>();
  let moved = 0;
  await walk(snapshot, async ({ holder, sourceKey, typeKey, type }) => {
    if (type !== "BASE64" || !typeKey) return false;
    const source = holder[sourceKey] as string;
    const found = DATA_URL.exec(source);
    if (!found) return false;
    if (!named.has(source)) {
      const bytes = Buffer.from(found[2].replace(/\s+/g, ""), "base64");
      named.set(source, bytes.byteLength ? await put(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength), found[1] || "application/octet-stream") : undefined);
    }
    const name = named.get(source);
    if (!name) return false;
    holder[sourceKey] = name;
    holder[typeKey] = "UUID";
    moved += 1;
    return true;
  });
  return moved;
}

/**
 * How many bytes of pictures a content would hold if each that is a part were carried inline (`partsToInline`), those
 * inline already included. A picture counts each time the content holds it, as a document does twice, since that is
 * what is kept. `sizeOf` answers a part's size, or `undefined` for a name that stays a name. Nothing is changed.
 */
export async function inlineBytes(snapshot: unknown, sizeOf: (name: string) => Promise<number | undefined>): Promise<number> {
  const sizes = new Map<string, number>();
  let total = 0;
  await walk(snapshot, async ({ holder, sourceKey, type }) => {
    const source = holder[sourceKey] as string;
    if (type === "BASE64") total += Math.floor((source.length - source.indexOf(",") - 1) * 3 / 4);
    else if (type === "UUID" && FILE_PART_NAME.test(source)) {
      if (!sizes.has(source)) sizes.set(source, await sizeOf(source) ?? 0);
      total += sizes.get(source)!;
    }
    return false;
  });
  return total;
}

/**
 * Carries the pictures of a content that are parts of the file it came from inline, as data URLs, for content that
 * leaves that file to be the start of others, as an organization's template does (OD2): a document made from it then
 * owns its pictures, made parts as its unit is made (`inlinePicturesToParts`), and does not lean on a file that may
 * change, go, or be closed to its readers. `read` answers a part's bytes, or `undefined` for a name the file has no
 * part of. Templates leave missing references as they are. A print job refuses a missing picture.
 * The content handed in is changed in place and the result counts the pictures carried.
 */
export async function partsToInline(
  snapshot: unknown,
  read: (name: string) => Promise<{ bytes: Uint8Array; mediaType: string } | undefined>,
  options?: { requirePictures?: boolean },
): Promise<number> {
  const carried = new Map<string, string | undefined>();
  let count = 0;
  await walk(snapshot, async ({ holder, sourceKey, typeKey, type }) => {
    if (type !== "UUID") return false;
    const name = holder[sourceKey] as string;
    if (!FILE_PART_NAME.test(name)) return false;
    if (!carried.has(name)) {
      const part = await read(name);
      carried.set(name, part && `data:${part.mediaType};base64,${Buffer.from(part.bytes).toString("base64")}`);
    }
    const inline = carried.get(name);
    if (!inline) {
      // An untyped source can be a diagram link or other text rather than a picture.
      if (options?.requirePictures && (typeKey || sourceKey === "poster")) {
        throw new WorkspaceError("invalid_input", "A picture in this document is unavailable for printing.");
      }
      return false;
    }
    holder[sourceKey] = inline;
    if (typeKey) holder[typeKey] = "BASE64";
    count += 1;
    return true;
  });
  return count;
}
