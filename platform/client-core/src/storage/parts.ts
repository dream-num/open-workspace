import { routes } from "@open-workspace/core/api";
import { FILE_PART_FILE_NAME_PARAMETER, FILE_PART_TYPE_PARAMETER, type FilePart } from "@open-workspace/core/file-parts";

/*
 * The parts of a file, for the page (OD1, decision 0093; the contract is platform/core/src/file-parts.ts): named
 * bytes a file owns beside its content, such as a picture placed in a document. They are kept by the workspace
 * server, under the file's own access; a page without a server has none, and keeps such bytes in the file's content.
 *
 * `call` is how the page asks the server: it answers the response of a request that succeeded and throws what the
 * server said of one that did not (remote.ts). Handing it in keeps this file free of the browser, so it is tested as
 * it is.
 */

export interface FilePartsStore {
  /** The parts a file owns, the oldest first. */
  list(id: string): Promise<FilePart[]>;
  /** A part's bytes, with its media type. */
  read(id: string, name: string): Promise<Blob>;
  /**
   * Adds bytes to a file as a part and answers it, named by the SHA-256 of the bytes. Bytes the file already has
   * answer the part there is: a part is written once and never rewritten.
   */
  put(id: string, bytes: Blob, options?: NewPartOptions): Promise<FilePart>;
}

export interface NewPartOptions {
  /** What the bytes are; the blob's own type when left out. */
  mediaType?: string;
  /** The name the bytes came under; a `File`'s own name when left out. */
  fileName?: string;
}

/** A `File` is a blob with a name; a bare blob has none. */
const nameOf = (bytes: Blob & { name?: unknown }) => typeof bytes.name === "string" ? bytes.name : undefined;

export function filePartsThrough(call: (path: string, init?: RequestInit) => Promise<Response>): FilePartsStore {
  return {
    list: async (id) => (await call(routes.fileParts(id))).json(),
    read: async (id, name) => (await call(routes.filePart(id, encodeURIComponent(name)))).blob(),
    async put(id, bytes, options = {}) {
      const query = new URLSearchParams({ [FILE_PART_TYPE_PARAMETER]: options.mediaType ?? bytes.type });
      const fileName = options.fileName ?? nameOf(bytes);
      if (fileName) query.set(FILE_PART_FILE_NAME_PARAMETER, fileName);
      // The body is bytes whatever they are: their own type travels in the address, where the server reads it.
      return (await call(`${routes.fileParts(id)}?${query}`, { method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: bytes })).json();
    },
  };
}
