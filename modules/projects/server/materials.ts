import { createHash } from "node:crypto";
import { buffer } from "node:stream/consumers";
import { gzipSync, gunzipSync } from "node:zlib";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { contentRevision } from "@open-workspace/core/files";
import type { GoalBinding } from "@open-workspace/core/projects";
import { readForConfirmation, type CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import { callerOf, type Documents } from "@open-workspace/server-core/documents";
import type { BlobStorage } from "@open-workspace/server-core/storage";
import type { ProjectMaterials } from "./material-repository.ts";

interface MaterialContent {
  fileId: string;
  name: string;
  kind: string;
  revision: string;
  nativeRevision?: number;
  snapshot?: unknown;
  dataBase64?: string;
  mediaType?: string;
}

const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const missing = () => new WorkspaceError("not_found", "The requested source revision is unavailable.");

export function projectMaterials(options: {
  repository: ProjectMaterials;
  documents(): Documents | undefined;
  registry(): CapabilityRegistry | undefined;
  blobs(): BlobStorage | undefined;
}) {
  const { repository } = options;

  async function preserve(context: ExecutionContext, binding: GoalBinding) {
    const { resource, pinnedNativeRevision: nativeRevision, pinnedRevision } = binding;
    if (resource.type !== "drive.file" || !pinnedRevision) return;
    const documents = options.documents();
    const registry = options.registry();
    const blobs = options.blobs();
    if (!documents || !registry || !blobs) throw new WorkspaceError("not_enabled", "The file provider is unavailable.");
    const caller = callerOf(context);
    const file = await documents.find(caller, resource.id);
    if (!file || file.protected || file.watermark || !await documents.allowed(caller, file.id, "read")
      || !await documents.allowed(caller, file.id, "export")) throw missing();
    const body: MaterialContent = { fileId: file.id, name: file.name, kind: file.kind, revision: pinnedRevision };
    if (nativeRevision !== undefined) {
      const value = await readForConfirmation(registry, "office.version.snapshot", { id: file.id, nativeRevision, inlineParts: true }, context) as {
        fileId: string; kind: string; nativeRevision: number; currentRevision: number; snapshot?: unknown;
      };
      if (value.fileId !== file.id || value.kind !== file.kind || value.nativeRevision !== nativeRevision ||
          value.currentRevision < nativeRevision || !value.snapshot) throw missing();
      body.nativeRevision = nativeRevision;
      body.snapshot = value.snapshot;
    } else {
      if (String(contentRevision(file)) !== pinnedRevision) throw missing();
      const stored = await documents.bytes?.(caller, file.id);
      if (stored) {
        const bytes = await buffer(await blobs.read(stored.key));
        if (stored.sha256 && digest(bytes) !== stored.sha256) throw missing();
        body.mediaType = stored.type;
        body.dataBase64 = bytes.toString("base64");
      } else {
        const data = await documents.read(caller, file.id);
        if (data.snapshot === undefined || String(data.revision) !== pinnedRevision) throw missing();
        body.snapshot = data.snapshot;
      }
      const confirmed = await documents.find(caller, file.id);
      if (!confirmed || String(contentRevision(confirmed)) !== pinnedRevision) throw missing();
    }
    const bytes = Buffer.from(JSON.stringify(body));
    await repository.insert({
      workspace: context.workspace, projectId: binding.projectId, bindingId: binding.id, fileId: file.id,
      revision: pinnedRevision, digest: digest(bytes), payload: gzipSync(bytes).toString("base64"),
    });
  }

  // The caller passes a binding obtained from the live, permission-filtered project, never a client object.
  async function read(context: ExecutionContext, binding: GoalBinding) {
    const row = await repository.find(context.workspace, binding.projectId, binding.id);
    if (!row || binding.resource.type !== "drive.file" || row.fileId !== binding.resource.id || row.revision !== binding.pinnedRevision) throw missing();
    const documents = options.documents();
    const caller = callerOf(context);
    const file = await documents?.find(caller, row.fileId);
    if (!documents || !file || file.protected || file.watermark || !await documents.allowed(caller, file.id, "read")
      || !await documents.allowed(caller, file.id, "export")) throw missing();
    if (binding.pinnedNativeRevision !== undefined) {
      const registry = options.registry();
      const check = await registry?.check("office.version.snapshot", { id: file.id, nativeRevision: binding.pinnedNativeRevision, inlineParts: true }, context);
      if (!check || check.refusal) throw missing();
    } else if (file.kind === "upload" && !await documents.bytes?.(caller, file.id)) throw missing();
    const bytes = gunzipSync(Buffer.from(row.payload, "base64"));
    if (digest(bytes) !== row.digest) throw missing();
    const body = JSON.parse(bytes.toString("utf8")) as MaterialContent;
    if (body.fileId !== row.fileId || body.kind !== file.kind || body.revision !== row.revision || body.nativeRevision !== binding.pinnedNativeRevision) throw missing();
    return body;
  }

  return {
    preserve, read,
    savedIds: (workspace: string, projectId: string) => repository.savedIds(workspace, projectId),
    release: (context: ExecutionContext, binding: GoalBinding) => repository.release(context.workspace, binding.projectId, binding.id),
  };
}
