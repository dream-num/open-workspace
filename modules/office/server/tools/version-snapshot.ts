import { createHash } from "node:crypto";
import { buffer } from "node:stream/consumers";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { FileVersionEntry } from "@open-workspace/core/drive-approvals";
import { WorkspaceError } from "@open-workspace/core/errors";
import { contentRevision } from "@open-workspace/core/files";
import type { Capability } from "@open-workspace/server-core/capabilities";
import { placesOf, type ConfigurationService } from "@open-workspace/server-core/config/service";
import { callerOf, type Documents, type StoredFilePart } from "@open-workspace/server-core/documents";
import type { DriveApprovalsPort } from "@open-workspace/server-core/drive-approvals";
import type { BlobStorage } from "@open-workspace/server-core/storage";
import type { Collaboration } from "../collaboration.ts";
import { inlineBytes, partsToInline } from "../pictures.ts";
import { capability, id, query } from "./define.ts";

/*
 * Historical snapshot & current native revision capabilities (ADR 0081, ADR 0117).
 *
 * Allows any caller holding live `read` access (`viewer` included) to materialize a retained
 * historical Univer snapshot at a specific native revision or Drive version number, returned
 * alongside its immutable Drive approval stamps without mutating the live document.
 */

const COLLAB_NOTE_RE = /\bcollab:(\d+)\b/;
const NATIVE_REV_RE = /^(?:rev:|collab:)?(\d+)(?::[0-9a-f]{64})?$/;

export function parseNativeRevisionFromNote(note?: string): number | undefined {
  if (!note) return undefined;
  const match = COLLAB_NOTE_RE.exec(note);
  if (!match) return undefined;
  const parsed = Number(match[1]);
  return Number.isInteger(parsed) && parsed >= 1 ? parsed : undefined;
}

export function parseNativeRevisionString(value?: string): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  const match = NATIVE_REV_RE.exec(trimmed);
  if (!match) return undefined;
  const parsed = Number(match[1]);
  // Epoch millisecond timestamps (13+ digits) are Drive content revisions, not Univer native integer revisions.
  if (!Number.isInteger(parsed) || parsed < 1 || parsed >= 1_000_000_000_000) return undefined;
  return parsed;
}

function matchDriveVersion(
  versions: FileVersionEntry[],
  opts: { docVersion?: number; revision?: string; nativeRevision?: number },
): FileVersionEntry | undefined {
  if (opts.docVersion !== undefined) {
    const byNumber = versions.find((v) => v.versionNumber === opts.docVersion);
    if (byNumber) return byNumber;
  }
  if (opts.revision) {
    const trimmed = opts.revision.trim();
    const byRev = versions.find(
      (v) => v.id === trimmed || String(v.versionNumber) === trimmed || String(v.contentRevision) === trimmed,
    );
    if (byRev) return byRev;
  }
  if (opts.nativeRevision !== undefined) {
    const byNative = versions.find((v) => parseNativeRevisionFromNote(v.note) === opts.nativeRevision);
    if (byNative) return byNative;
  }
  return undefined;
}

export function versionSnapshotTools(options: {
  documents: Documents;
  collaboration?: Collaboration;
  blobs?: Pick<BlobStorage, "read">;
  configuration?: ConfigurationService;
  driveApprovals?: () => DriveApprovalsPort | undefined;
}): Capability[] {
  const { documents, collaboration, blobs, configuration, driveApprovals } = options;

  async function withParts(context: ExecutionContext, fileId: string, snapshot: unknown) {
    const caller = callerOf(context);
    const parts = new Map<string, StoredFilePart>();
    // Repeated drawings can expand one blob many times. Bound the whole copy by
    // the organization's Drive part budget, as Office does for portable templates.
    const megabytes = configuration?.definition("files.maxPartMegabytes")
      ? await configuration.value<number>("files.maxPartMegabytes", placesOf(context.workspace, context.actor.id)) : undefined;
    const size = await inlineBytes(snapshot, async name => {
      const part = await documents.part?.(caller, fileId, name, "export");
      if (part) parts.set(name, part);
      return part?.size;
    });
    if (size > (megabytes ?? 50) * 1024 * 1024) {
      throw new WorkspaceError("invalid_input", "The embedded files exceed the Drive part size limit.");
    }
    // Rewriting references must never change a revision cached by the collaboration service.
    const copy = structuredClone(snapshot);
    await partsToInline(copy, async name => {
      const part = parts.get(name);
      if (!part || !blobs) return undefined;
      const bytes = await buffer(await blobs.read(part.key, { start: 0, end: part.size }));
      if (bytes.length !== part.size || createHash("sha256").update(bytes).digest("hex") !== part.sha256) {
        throw new WorkspaceError("unavailable", "The embedded file failed its integrity check.");
      }
      return { bytes, mediaType: part.mediaType };
    }, { requirePictures: true });
    return copy;
  }

  const currentVersion = capability<{ id: string }>({
    ...query,
    id: "office.version.current",
    acts: [{ act: "read", resource: "drive.file", target: "id" }],
    description:
      "Reads the current Drive content revision and live Univer native collaboration revision of a readable Office file so evidence anchors and decision pins record an exact historical coordinate.",
    input: {
      type: "object",
      required: ["id"],
      additionalProperties: false,
      properties: { id },
    },
    output: {
      type: "object",
      required: ["fileId", "kind", "contentRevision"],
      properties: {
        fileId: { type: "string" },
        kind: { type: "string" },
        contentRevision: { type: "number" },
        nativeRevision: { type: "integer" },
        versionNumber: { type: "integer" },
      },
    },
  }, async ({ id: fileId }, context: ExecutionContext) => {
    const caller = callerOf(context);
    const file = await documents.find(caller, fileId);
    if (!file) throw new WorkspaceError("not_found", "There is no such file.");
    if (!await documents.allowed(caller, fileId, "read")) {
      throw new WorkspaceError("forbidden", "You do not have access to this file.");
    }
    let nativeRevision: number | undefined;
    if (collaboration) {
      try {
        const opened = await collaboration.open(caller, fileId);
        nativeRevision = opened.revision;
      } catch {
        // Non-collaborative or unopened file kinds fall back to Drive contentRevision only.
      }
    }
    let versionNumber: number | undefined;
    try {
      const info = await driveApprovals?.()?.versions?.(context, fileId);
      if (info?.currentVersion) versionNumber = info.currentVersion;
    } catch {
      // Optional Drive approval metadata.
    }
    return {
      fileId: file.id,
      kind: file.kind,
      contentRevision: contentRevision(file),
      ...(nativeRevision !== undefined ? { nativeRevision } : {}),
      ...(versionNumber !== undefined ? { versionNumber } : {}),
    };
  });

  const readSnapshot = capability<{
    id: string;
    revision?: string;
    nativeRevision?: number;
    docVersion?: number;
    inlineParts?: boolean;
  }>({
    ...query,
    id: "office.version.snapshot",
    acts: [
      { act: "read", resource: "drive.file", target: "id" },
      { act: "export", resource: "drive.file", target: "id", when: "inlineParts" },
    ],
    description:
      "Materializes a read-only historical snapshot of an Office document at a pinned native collaboration revision or Drive version number, returning its immutable approval stamps for any caller who currently holds live read permission (viewer included).",
    input: {
      type: "object",
      required: ["id"],
      additionalProperties: false,
      properties: {
        id,
        revision: { type: "string", minLength: 1, maxLength: 200, description: "Pinned revision token (Drive content revision, version ID, or `collab:<N>`)." },
        nativeRevision: { type: "integer", minimum: 1, description: "Exact Univer native collaboration revision number to materialize." },
        docVersion: { type: "integer", minimum: 1, description: "Drive version number (for example, version 2 from File Approvals)." },
        inlineParts: { type: "boolean", description: "Embed referenced file parts in an independent copy. Requires permission to export the source." },
      },
    },
    output: {
      type: "object",
      required: ["fileId", "name", "kind", "nativeRevision", "currentRevision", "isHistorical", "approvals", "snapshot"],
      properties: {
        fileId: { type: "string" },
        name: { type: "string" },
        kind: { type: "string" },
        nativeRevision: { type: "integer" },
        currentRevision: { type: "integer" },
        isHistorical: { type: "boolean" },
        versionNumber: { type: "integer" },
        createdAt: { type: "number" },
        createdByName: { type: "string" },
        note: { type: "string" },
        approvals: { type: "array", items: { type: "object" } },
        snapshot: {},
      },
    },
  }, async ({ id: fileId, revision, nativeRevision, docVersion, inlineParts }, context: ExecutionContext) => {
    const caller = callerOf(context);
    const file = await documents.find(caller, fileId);
    if (!file) throw new WorkspaceError("not_found", "There is no such file.");
    if (!await documents.allowed(caller, fileId, "read")) {
      throw new WorkspaceError("forbidden", "You do not have access to this file.");
    }
    if (file.protected) await documents.protect?.(caller, fileId, "open");
    if (inlineParts && (file.protected || file.watermark || !await documents.allowed(caller, fileId, "export"))) {
      throw new WorkspaceError("forbidden", "You cannot export this document with its embedded files.");
    }

    let versions: FileVersionEntry[] = [];
    try {
      const info = await driveApprovals?.()?.versions?.(context, fileId);
      versions = info?.versions ?? [];
    } catch {
      // Optional Drive approval metadata.
    }

    const matchedVersion = matchDriveVersion(versions, { docVersion, revision, nativeRevision });
    let resolvedNative = nativeRevision
      ?? parseNativeRevisionFromNote(matchedVersion?.note)
      ?? parseNativeRevisionString(revision);

    // If a Drive version matched by versionNumber/contentRevision without an explicit `collab:<N>` note
    // (for instance, version 1 saved via Drive before first collaboration edit), map version 1 -> native 1
    // or fallback to the nearest lower version note / current revision when it matches the latest version.
    if (resolvedNative === undefined && matchedVersion) {
      const latestVersion = versions[0]?.versionNumber;
      if (matchedVersion.versionNumber === 1) {
        resolvedNative = 1;
      } else if (latestVersion !== undefined && matchedVersion.versionNumber === latestVersion && collaboration) {
        const opened = await collaboration.open(caller, fileId);
        resolvedNative = opened.revision;
      }
    }

    if (!collaboration?.readAtRevision) {
      throw new WorkspaceError("unavailable", "Historical snapshot materialization requires the collaboration service.");
    }
    if (resolvedNative === undefined) {
      throw new WorkspaceError("not_found", "The requested historical revision is not retained.");
    }

    const materialized = await collaboration.readAtRevision(caller, fileId, resolvedNative);
    return {
      fileId: file.id,
      name: file.name,
      kind: materialized.kind,
      nativeRevision: materialized.revision,
      currentRevision: materialized.currentRevision,
      isHistorical: materialized.revision < materialized.currentRevision,
      ...(matchedVersion ? {
        versionNumber: matchedVersion.versionNumber,
        createdAt: matchedVersion.createdAt,
        ...(matchedVersion.createdByName ? { createdByName: matchedVersion.createdByName } : {}),
        ...(matchedVersion.note ? { note: matchedVersion.note } : {}),
      } : {}),
      approvals: matchedVersion?.approvals ?? [],
      snapshot: inlineParts ? await withParts(context, fileId, materialized.snapshot) : materialized.snapshot,
    };
  });

  return [currentVersion, readSnapshot];
}
