import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { WorkspaceError } from "@open-workspace/core/errors";

/*
 * Files going with a message, for providers that take a message whole rather than its parts uploaded first, as Gmail,
 * Microsoft Graph and SMTP do: kept under the module's folder of the data directory, by mailbox, until they are sent
 * or a day has passed, which is as long as a person reasonably leaves a message open.
 */

const DAY = 24 * 60 * 60 * 1000;
export const UPLOAD = /^up_[0-9a-f-]{36}$/;

export function uploadStore(directory: () => Promise<string>) {
  const folder = async (mailbox: string) => {
    const path = join(await directory(), "uploads", mailbox.replace(/[^A-Za-z0-9_-]/g, "_"));
    await mkdir(path, { recursive: true });
    return path;
  };
  return {
    async put(mailbox: string, bytes: Uint8Array, type: string) {
      const path = await folder(mailbox);
      const id = `up_${randomUUID()}`;
      await writeFile(join(path, id), bytes);
      await writeFile(join(path, `${id}.type`), type);
      // Whatever was left a day ago goes now.
      for (const name of await readdir(path)) {
        const at = join(path, name);
        if (Date.now() - (await stat(at).catch(() => ({ mtimeMs: Date.now() }))).mtimeMs > DAY) await rm(at, { force: true });
      }
      return id;
    },
    async get(mailbox: string, id: string) {
      if (!UPLOAD.test(id)) throw new WorkspaceError("invalid_input", "That is not a file uploaded to attach.");
      const path = await folder(mailbox);
      const bytes = await readFile(join(path, id)).catch(() => { throw new WorkspaceError("not_found", "The file to attach is no longer there. Upload it again."); });
      return { bytes: new Uint8Array(bytes), type: await readFile(join(path, `${id}.type`), "utf8").catch(() => "application/octet-stream") };
    },
  };
}

export type UploadStore = ReturnType<typeof uploadStore>;
