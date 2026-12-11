import type { IDatabaseAdapter } from "@univerjs-pro/collaboration-service";
import { FILE_PART_NAME } from "@open-workspace/core/file-parts";

/*
 * The pictures and attachments a document's content names (OD2): every kind of the editors keeps one as an object
 * with its bytes' place in `source` and how to read it beside it, `imageSourceType` for a picture (a drawing in a doc,
 * a floating or cell picture in a sheet, an image on a slide or a board) and `sourceType` for an attachment (a Base's
 * attachment field). `UUID` names a file of the SDK's file service, which is a part of the document's Drive file;
 * `BASE64` carries the bytes as a data URL; `URL` points elsewhere. A slide's image may leave its type out, and is then
 * read by the shape of `source`.
 *
 * The SDK keeps the drawings of a sheet and the data of other plugins as JSON text in `resources[].data`: that text
 * is read and, when a picture in it changes, written again.
 *
 * Reading is generous on purpose: a name the content may use is in use, since what is in use is never removed.
 */

type SourceKey = "imageSourceType" | "sourceType";
interface Reference { holder: Record<string, unknown>; typeKey: SourceKey; type: "UUID" | "BASE64" | "URL"; /** Whether a picture of its own replaces bytes given inline: not a media element's, which says no type. */ convertible: boolean }

const TYPES = new Set(["UUID", "BASE64", "URL"]);
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

/** What a `source` without a stated type is, by its shape. */
function shapeOf(source: string): Reference["type"] {
  if (source.startsWith("data:")) return "BASE64";
  if (/^(?:[a-z][a-z0-9+.-]*:|\/)/i.test(source)) return "URL";
  return "UUID";
}

function referenceOf(value: Record<string, unknown>): Reference | undefined {
  if (typeof value.source !== "string" || !value.source) return undefined;
  for (const typeKey of ["imageSourceType", "sourceType"] as const) {
    const type = value[typeKey];
    if (typeof type === "string" && TYPES.has(type)) return { holder: value, typeKey, type: type as Reference["type"], convertible: true };
  }
  // A slide's or a board's image, a board's background picture and a slide's or a board's media may say no type.
  if (value.type === "image" || value.type === "media") return { holder: value, typeKey: "imageSourceType", type: shapeOf(value.source), convertible: value.type === "image" };
  return undefined;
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
  const reference = referenceOf(value);
  if (reference && await visit(reference)) changed = true;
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

/** The names of the files a document's content names: its pictures' and attachments' parts, each once. */
export async function partNamesIn(snapshot: unknown): Promise<string[]> {
  const names = new Set<string>();
  await walk(snapshot, ({ holder, type }) => {
    const source = holder.source as string;
    if (type === "UUID" && FILE_PART_NAME.test(source)) names.add(source);
    return false;
  });
  return [...names];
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

const DATA_URL = /^data:([^;,]*)(?:;[^,]*)?;base64,([\s\S]*)$/i;

/**
 * Puts the pictures a content carries as data URLs, as an import makes them, as parts of its file, and names each by
 * its part instead (OD2): the content handed in is changed in place. `put` answers the part's name, or `undefined`
 * when the bytes stay where they are, as a picture refused for its size does. The same bytes are put once. Answers
 * how many pictures now name a part.
 */
export async function inlinePicturesToParts(snapshot: unknown, put: (bytes: Uint8Array, mediaType: string) => Promise<string | undefined>): Promise<number> {
  const named = new Map<string, string | undefined>();
  let moved = 0;
  await walk(snapshot, async ({ holder, typeKey, type, convertible }) => {
    if (type !== "BASE64" || !convertible) return false;
    const source = holder.source as string;
    const found = DATA_URL.exec(source);
    if (!found) return false;
    if (!named.has(source)) {
      const bytes = Buffer.from(found[2].replace(/\s+/g, ""), "base64");
      named.set(source, bytes.byteLength ? await put(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength), found[1] || "application/octet-stream") : undefined);
    }
    const name = named.get(source);
    if (!name) return false;
    holder.source = name;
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
  await walk(snapshot, async ({ holder, type, convertible }) => {
    const source = holder.source as string;
    if (type === "BASE64") total += Math.floor((source.length - source.indexOf(",") - 1) * 3 / 4);
    else if (type === "UUID" && convertible && FILE_PART_NAME.test(source)) {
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
 * part of, which stays as it is. The content handed in is changed in place; answers how many pictures were carried.
 */
export async function partsToInline(snapshot: unknown, read: (name: string) => Promise<{ bytes: Uint8Array; mediaType: string } | undefined>): Promise<number> {
  const carried = new Map<string, string | undefined>();
  let count = 0;
  await walk(snapshot, async ({ holder, typeKey, type, convertible }) => {
    if (type !== "UUID" || !convertible) return false;
    const name = holder.source as string;
    if (!FILE_PART_NAME.test(name)) return false;
    if (!carried.has(name)) {
      const part = await read(name);
      carried.set(name, part && `data:${part.mediaType};base64,${Buffer.from(part.bytes).toString("base64")}`);
    }
    const inline = carried.get(name);
    if (!inline) return false;
    holder.source = inline;
    holder[typeKey] = "BASE64";
    count += 1;
    return true;
  });
  return count;
}
