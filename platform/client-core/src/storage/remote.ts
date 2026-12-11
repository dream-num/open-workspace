import { sessionEnded } from "../account";
import { CapabilityRefusal } from "../capabilities";
import { isMine, type WorkspaceFile } from "../model";
import { CONTENT_KIND, CONTENT_REVISION, routes } from "../server";
import { filePartsThrough, savedBody } from "./parts";
import type { FileStore } from "./store";

/*
 * The files as the workspace server keeps them (modules/drive/server). The server applies the catalog's rules
 * and says in words what it refuses; those words reach the person the same way a local refusal does.
 */

const at = (path: string) => window.location.origin + path;
const json = (method: string, body: unknown): RequestInit =>
  ({ method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
const bytes = (body: Blob): RequestInit => ({ method: "PUT", headers: { "Content-Type": "application/octet-stream" }, body });

/** The server no longer knows this browser: the session ran out, or the person signed out in another tab. */
function turnedAway(response: Response) {
  if (response.status === 401) sessionEnded();
  return response;
}

async function call(path: string, init?: RequestInit) {
  const response = turnedAway(await fetch(at(path), { cache: "no-store", ...init }));
  if (response.ok) return response;
  const body = await response.json().catch(() => undefined) as { code?: string; message?: unknown; detail?: unknown; hintCapabilities?: string[] } | undefined;
  throw new CapabilityRefusal(body?.code ?? "internal", typeof body?.message === "string" ? body.message : `The workspace server answered ${response.status}.`, body);
}

/**
 * The revision of each file's content as this page last read or saved it. A save names it, and the server
 * refuses one made from content that someone else has replaced since: another tab, or a program.
 */
const known = new Map<string, number>();

/** Whether the server has content for a file, and the content when it has. */
async function fetchContent(id: string, requireFile = false) {
  const response = turnedAway(await fetch(at(routes.fileContent(id)), { cache: "no-store" }));
  const revision = response.headers.get(CONTENT_REVISION);
  if (revision) known.set(id, Number(revision));
  // 204: the file has nothing saved yet. 404: the file itself is gone.
  if (response.status === 204) return undefined;
  if (response.status === 404) {
    if (requireFile) throw new Error("The uploaded file is unavailable.");
    return undefined;
  }
  if (!response.ok) throw new Error(`The workspace server answered ${response.status}.`);
  return response;
}

/** A preview may wait for a newly created entry's bytes. A missing or inaccessible file cannot be previewed. */
export async function remoteUpload(id: string): Promise<Blob | undefined> {
  const response = await fetchContent(id, true);
  if (!response) return undefined;
  if (response.headers.get(CONTENT_KIND) !== "bytes") throw new Error("The uploaded file is unavailable.");
  return response.blob();
}

export const remote: FileStore = {
  list: async () => (await call(routes.files)).json(),
  async content(id) {
    const response = await fetchContent(id);
    return response && (response.headers.get(CONTENT_KIND) === "snapshot" ? response.json() : response.blob());
  },
  async create(file, body) {
    const entry: WorkspaceFile = await (await call(routes.files, json("POST", file))).json();
    if (!body) return entry;
    try {
      return await (await call(routes.fileBytes(entry.id), bytes(body))).json();
    } catch (error) {
      // An entry whose bytes never arrived is of no use to anyone, so it goes again.
      await call(routes.file(entry.id), json("PATCH", { trashedAt: Date.now() }))
        .then(() => call(routes.file(entry.id), { method: "DELETE" })).catch(() => undefined);
      throw error;
    }
  },
  async update(id, patch) {
    // JSON drops a field that is undefined, so null says "present and empty", as when a file leaves Trash.
    await call(routes.file(id), json("PATCH", Object.fromEntries(Object.entries(patch).map(([key, value]) => [key, value ?? null]))));
  },
  async save(id, content, preview, options) {
    const saved: WorkspaceFile = await (await call(routes.fileContent(id), json("PUT", savedBody(content, preview, known.get(id), options)))).json();
    if (saved.savedAt) known.set(id, saved.savedAt);
  },
  copy: async (id, name) => (await call(routes.fileCopy(id), json("POST", { name }))).json(),
  convert: async (id, kind) => (await call(routes.fileConversion(id), json("POST", { kind }))).json(),
  remove: async (id) => (await (await call(routes.file(id), { method: "DELETE" })).json()).removed,
  parts: filePartsThrough(call),
};

/** The ids the server gave to files whose own were taken, kept by the caller in case the move is interrupted. */
export interface NewIds { read(): Record<string, string>; write(ids: Record<string, string>): void }

/**
 * Hands the files of `source` to a server that has none: the catalog as it is, then each file's content.
 * Run again after an interruption, it sends only the content that is still missing. A server that already
 * has files of its own is left alone, and the source keeps everything either way.
 *
 * A browser's ids are its own invention, and another person's files may have the same ones: the sample files
 * do in every browser. The server gives such a file a new id and says which; the content follows it there.
 */
export async function moveIn(source: FileStore, resuming: boolean, newIds: NewIds) {
  // What others share with this person is theirs; the server takes a browser's files for someone who has none.
  const there = (await remote.list()).filter(isMine);
  if (there.length && !resuming) return;
  const files = await source.list();
  if (!there.length && files.length) {
    const answer = await call(routes.catalogImport, json("POST", { files }));
    // A server from before files could be renamed answers with nothing, having kept every id.
    newIds.write(answer.status === 204 ? {} : (await answer.json()).ids ?? {});
  }
  const ids = newIds.read();
  const arrived = new Set(there.map((file) => file.id));
  for (const file of files) {
    const id = ids[file.id] ?? file.id;
    // After an interruption, a file the server does not have is one this move did not bring.
    if (resuming && there.length && !arrived.has(id)) continue;
    const content = await source.content(file.id);
    if (content === undefined || (resuming && await fetchContent(id))) continue;
    if (content instanceof Blob) await call(routes.fileBytes(id), bytes(content));
    else await call(routes.importedSnapshot(id), json("PUT", content));
  }
}
