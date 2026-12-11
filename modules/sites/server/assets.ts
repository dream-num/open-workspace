import { Readable } from "node:stream";
import { createHash } from "node:crypto";
import { createInterface } from "node:readline";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { PUBLISHED_SITE, siteFileType, sitePathProblem, type SiteFile, type SiteFileInput } from "@open-workspace/sites-contracts";
import type { Authorization } from "@open-workspace/server-core/authorization";
import { callerOf, type Documents } from "@open-workspace/server-core/documents";
import type { BlobStorage } from "@open-workspace/server-core/storage";
import type { RetainedFile, SitesRepository } from "./repository.ts";

const absent = () => new WorkspaceError("not_found", "This Drive file is unavailable.");
export const mediaType = (type: string) => /^(image|video|audio)\//.test(type);

export function siteAssets(documents: Documents, authorization: Authorization, blobs: BlobStorage, repository: SitesRepository, renderImage?: (context: ExecutionContext, id: string) => Promise<Uint8Array>) {
  async function source(context: ExecutionContext, id: string) {
    const entry = await documents.bytes?.(callerOf(context), id);
    if (!entry) throw absent();
    return entry;
  }
  async function checkReadable(context: ExecutionContext, id: string) {
    const entry = await documents.entry(context.workspace, id);
    if (!entry || entry.trashedAt || entry.inTrash) throw absent();
    await documents.protect?.(callerOf(context), id, "export");
    for (const action of ["read", "export"] as const) {
      await authorization.check(context, { workspace: context.workspace, type: "drive.file", id }, action);
    }
  }
  return {
    checkReadable,
    async prepare(context: ExecutionContext, path: string, id: string): Promise<{ file: SiteFile; pin?: RetainedFile; bytes?: Buffer }> {
      const problem = sitePathProblem(path);
      if (problem) throw new WorkspaceError("invalid_input", problem);
      const entry = await documents.find(callerOf(context), id);
      if (entry?.kind === "image") {
        if (siteFileType(path) !== "image/png") throw new WorkspaceError("invalid_input", "A rendered Drive image needs a PNG path.");
        if (!renderImage) throw new WorkspaceError("not_configured", "The image renderer is unavailable.");
        const bytes = Buffer.from(await renderImage(context, id));
        const hash = createHash("sha256").update(bytes).digest("hex");
        return { file: { path, type: "image/png", size: bytes.length, hash, driveFile: id, rendered: true }, bytes };
      }
      const file = await source(context, id);
      const type = file.type.split(";")[0].trim().toLowerCase();
      if (!mediaType(type) || type !== siteFileType(path).split(";")[0]) {
        throw new WorkspaceError("invalid_input", "A referenced picture, video or audio file needs a matching extension and Drive media type.");
      }
      const stat = await blobs.stat(file.key);
      if (!stat) throw absent();
      let hash = file.sha256;
      if (!hash) {
        const digest = createHash("sha256");
        for await (const chunk of await blobs.read(file.key)) digest.update(chunk);
        hash = digest.digest("hex");
      }
      return { file: { path, type, size: stat.size, hash, driveFile: id }, pin: { source: id, hash, key: file.key } };
    },
    async share(context: ExecutionContext, site: string, files: SiteFile[]) {
      const check = async () => {
        for (const id of new Set(files.flatMap((file) => file.driveFile ? [file.driveFile] : []))) {
          const ref = { workspace: context.workspace, type: "drive.file", id };
          if (!authorization.checkPublication) throw new WorkspaceError("not_configured", "Drive publication authorization is unavailable.");
          try {
            await checkReadable(context, id);
            await authorization.checkPublication(context, ref, [
              { workspace: context.workspace, type: PUBLISHED_SITE, id: site }, { workspace: context.workspace, type: "drive.file", id: site },
            ]);
          } catch { throw new WorkspaceError("forbidden", "Publishing these media requires permission to share and export each referenced Drive file to this Site’s viewers."); }
        }
      };
      if (authorization.withTransactionReads) await authorization.withTransactionReads(check);
      else await check();
    },
    async open(context: ExecutionContext, site: string, file: SiteFile, published: boolean) {
      if (!file.driveFile) throw absent();
      if (!published) await checkReadable(context, file.driveFile);
      if (file.rendered) {
        const bytes = (await repository.blobs(context.workspace, [file.hash])).get(file.hash);
        if (!bytes) throw absent();
        return Readable.from([Buffer.from(bytes, "base64")]);
      }
      const key = await repository.retainedFile(context.workspace, site, file.driveFile, file.hash);
      if (!key || !await blobs.stat(key)) throw absent();
      return blobs.read(key);
    },
    async bundle(context: ExecutionContext, id: string, limit: number) {
      const file = await source(context, id);
      const stat = await blobs.stat(file.key);
      if (!stat) throw absent();
      if (stat.size > limit) throw new WorkspaceError("invalid_input", "The draft upload exceeds the organization's upload limit.");
      const stream = await blobs.read(file.key);
      const lines = createInterface({ input: stream, crlfDelay: Infinity });
      const files: SiteFileInput[] = [];
      try {
        for await (const line of lines) {
          if (!line.trim()) continue;
          let value: Partial<SiteFileInput>;
          try { value = JSON.parse(line); } catch { throw new WorkspaceError("invalid_input", "A draft upload contains one JSON file descriptor per line."); }
          if (!value || typeof value.path !== "string" || (typeof value.content === "string") === (typeof value.driveFile === "string") ||
              (value.encoding !== undefined && (value.driveFile !== undefined || !["utf8", "base64"].includes(value.encoding))) ||
              ("sha256" in value && (typeof value.driveFile !== "string" || typeof value.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(value.sha256)))) {
            throw new WorkspaceError("invalid_input", "Each draft upload entry needs a path and either content or a Drive file.");
          }
          files.push(value as SiteFileInput);
        }
      } finally { lines.close(); stream.destroy(); }
      return files;
    },
  };
}
export type SiteAssets = ReturnType<typeof siteAssets>;
