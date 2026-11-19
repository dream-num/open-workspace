import type { WorkspaceFile } from "../model";
import { CONTENT_KIND, routes } from "../server";
import type { FileStore } from "./store";

/*
 * The files as the workspace server keeps them (server/modules/files). The server applies the catalog's rules
 * and says in words what it refuses; those words reach the person the same way a local refusal does.
 */

const at = (path: string) => window.location.origin + path;
const json = (method: string, body: unknown): RequestInit =>
  ({ method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
const bytes = (body: Blob): RequestInit => ({ method: "PUT", headers: { "Content-Type": "application/octet-stream" }, body });

async function call(path: string, init?: RequestInit) {
  const response = await fetch(at(path), { cache: "no-store", ...init });
  if (response.ok) return response;
  const message: unknown = await response.json().then((body) => body?.message, () => undefined);
  throw new Error(typeof message === "string" ? message : `The workspace server answered ${response.status}.`);
}

/** Whether the server has content for a file, and the content when it has. */
async function fetchContent(id: string) {
  const response = await fetch(at(routes.fileContent(id)), { cache: "no-store" });
  // 204: the file has nothing saved yet. 404: the file itself is gone.
  if (response.status === 204 || response.status === 404) return undefined;
  if (!response.ok) throw new Error(`The workspace server answered ${response.status}.`);
  return response;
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
  async save(id, content, preview) { await call(routes.fileContent(id), json("PUT", { content, preview })); },
  copy: async (id, name) => (await call(routes.fileCopy(id), json("POST", { name }))).json(),
  convert: async (id, kind) => (await call(routes.fileConversion(id), json("POST", { kind }))).json(),
  remove: async (id) => (await (await call(routes.file(id), { method: "DELETE" })).json()).removed,
};

/**
 * Hands the files of `source` to a server that has none: the catalog as it is, then each file's content.
 * Run again after an interruption, it sends only the content that is still missing. A server that already
 * has files of its own is left alone, and the source keeps everything either way.
 */
export async function moveIn(source: FileStore, resuming: boolean) {
  const there: WorkspaceFile[] = await remote.list();
  if (there.length && !resuming) return;
  const files = await source.list();
  if (!there.length && files.length) await call(routes.catalogImport, json("POST", { files }));
  for (const file of files) {
    const content = await source.content(file.id);
    if (content === undefined || (resuming && await fetchContent(file.id))) continue;
    if (content instanceof Blob) await call(routes.fileBytes(file.id), bytes(content));
    else await call(routes.importedSnapshot(file.id), json("PUT", content));
  }
}
