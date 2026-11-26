import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { CapabilityDefinition, JsonSchema } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { FileView } from "@open-workspace/core/files";
import type { Capability } from "@open-workspace/server-core/capabilities";
import { callerOf, type Caller } from "@open-workspace/server-core/documents";
import type { BlobStorage } from "@open-workspace/server-core/storage";
import type { FilesAccess } from "./access.ts";
import { blobOf } from "./blobs.ts";
import type { FilesRepository, StoredContent } from "./repository.ts";

/*
 * A move proved, not assumed (ENT-004, EAT-07). Whoever moved files (the page moving a browser's files to the server,
 * a program moving a batch) describes what the source held: each file's id, its place in the tree, the SHA-256 of its
 * original bytes or of its snapshot, and the revision of its Univer snapshot. The report compares each with what Drive
 * keeps and lists every difference. Asking changes nothing but this: an original kept before Drive recorded hashes
 * gets its SHA-256 recorded the first time it is asked about, so that every original has one from then on.
 */

/** What the source held of one file. */
export interface MovedFile {
  id: string;
  /** Its folder in the source; null at the top. */
  parentId: string | null;
  name?: string;
  kind?: string;
  /** The SHA-256 of its bytes, for an upload; of its snapshot's JSON text, for an editor's file. */
  sha256?: string;
  /** The `rev` of its Univer snapshot, for an editor's file. */
  revision?: number;
}

/** What differs for one file: what the source said and what Drive keeps. */
export interface MoveDifference { field: "missing" | "place" | "name" | "kind" | "sha256" | "revision" | "content"; source?: unknown; target?: unknown }

export interface MoveReport {
  /** Whether every file is where and as the source had it. */
  same: boolean;
  checked: number;
  files: { id: string; target: string; differences: MoveDifference[] }[];
}

const HASH = /^[0-9a-f]{64}$/;
const sha256 = (text: string | Buffer) => createHash("sha256").update(text).digest("hex");

/** The `rev` of a stored snapshot, when it has one. */
function revisionOf(body: string | undefined) {
  try {
    const rev = (JSON.parse(body ?? "null") as { rev?: unknown } | null)?.rev;
    return typeof rev === "number" ? rev : undefined;
  } catch {
    return undefined;
  }
}

export function moveVerification(options: { repository: FilesRepository; access: FilesAccess; blobs: BlobStorage }) {
  const { repository, access, blobs } = options;

  /** The SHA-256 of an original, as recorded; computed from its bytes and recorded when it was kept before hashes were. */
  async function hashOf(caller: Caller, id: string, stored: StoredContent): Promise<string | undefined> {
    if (stored.kind === "snapshot") return sha256(stored.body ?? "");
    if (stored.sha256) return stored.sha256;
    const key = blobOf(id, stored);
    if (!key) return undefined;
    const counted = createHash("sha256");
    for await (const chunk of await blobs.read(key)) counted.update(chunk as Buffer);
    const digest = counted.digest("hex");
    // Recorded only if the content is still what was read: a save in between keeps its own hash.
    await repository.atomically(async (store) => {
      if (isDeepStrictEqual(await store.content(caller.workspace, id), stored)) await store.putContent(caller.workspace, id, { ...stored, sha256: digest });
    });
    return digest;
  }

  async function verify(caller: Caller, files: MovedFile[], ids: Record<string, string>): Promise<MoveReport> {
    const seen = new Set<string>();
    for (const file of files) {
      if (typeof file.id !== "string" || seen.has(file.id)) throw new WorkspaceError("invalid_input", "Each file of the source is named once, by its id.");
      if (file.sha256 !== undefined && !HASH.test(file.sha256.toLowerCase())) throw new WorkspaceError("invalid_input", `The SHA-256 of ${file.id} is not 64 hexadecimal digits.`);
      seen.add(file.id);
    }
    const { views } = await access.visible(caller);
    const byId = new Map<string, FileView>(views.map((view) => [view.id, view]));
    const target = (id: string) => ids[id] ?? id;
    const report: MoveReport["files"] = [];
    for (const file of files) {
      const there = byId.get(target(file.id));
      const differences: MoveDifference[] = [];
      if (!there) {
        report.push({ id: file.id, target: target(file.id), differences: [{ field: "missing", source: file.id }] });
        continue;
      }
      const parent = file.parentId === null ? null : target(file.parentId);
      if (parent !== there.parentId) differences.push({ field: "place", source: parent, target: there.parentId });
      if (file.name !== undefined && file.name !== there.name) differences.push({ field: "name", source: file.name, target: there.name });
      if (file.kind !== undefined && file.kind !== there.kind) differences.push({ field: "kind", source: file.kind, target: there.kind });
      if (file.sha256 !== undefined || file.revision !== undefined) {
        const stored = await repository.content(caller.workspace, there.id);
        if (!stored) differences.push({ field: "content", source: "kept", target: "none" });
        else {
          const hash = file.sha256 === undefined ? undefined : await hashOf(caller, there.id, stored);
          if (file.sha256 !== undefined && file.sha256.toLowerCase() !== hash) differences.push({ field: "sha256", source: file.sha256.toLowerCase(), target: hash });
          const revision = stored.kind === "snapshot" ? revisionOf(stored.body) : undefined;
          if (file.revision !== undefined && file.revision !== revision) differences.push({ field: "revision", source: file.revision, target: revision });
        }
      }
      report.push({ id: file.id, target: there.id, differences });
    }
    return { same: report.every((entry) => !entry.differences.length), checked: report.length, files: report };
  }

  const movedSchema: JsonSchema = {
    type: "object", required: ["id", "parentId"], additionalProperties: false,
    properties: {
      id: { type: "string", description: "The file's id in the source." },
      parentId: { type: ["string", "null"], description: "Its folder's id in the source; null at the top." },
      name: { type: "string", description: "Its name in the source." },
      kind: { type: "string", description: "What it is: folder, sheet, doc, upload and so on." },
      sha256: { type: "string", description: "The SHA-256 of its original bytes, or of its snapshot's JSON text, as 64 hexadecimal digits." },
      revision: { type: "integer", description: "The rev of its Univer snapshot." },
    },
  };
  const definition: CapabilityDefinition = {
    id: "drive.move.verify", version: 1, module: "drive", kind: "query", effect: "none", idempotent: true, openWorld: false, execution: "inline",
    acts: [{ act: "read", resource: "drive.file" }],
    channels: ["http", "mcp", "cli"], requires: { scopes: ["read"] },
    leftOut: { automation: "A move is begun by the page or a program that holds the source's description; a flow has no source to describe, so it has nothing to compare." },
    description: "Proves a move of files to the workspace (ENT-004): give what the source held, each file's id, folder, name, kind, the SHA-256 of its bytes or snapshot and the rev of its snapshot, with the new ids the move gave to files whose own were taken. Answers, for each file, every difference from what Drive keeps, and whether there is none. Asking again changes nothing.",
    input: {
      type: "object", required: ["files"], additionalProperties: false,
      properties: {
        files: { type: "array", maxItems: 10_000, items: movedSchema, description: "What the source held, one entry per file." },
        ids: { type: "object", additionalProperties: { type: "string" }, description: "The new id of each file whose own was taken, as the move answered: source id to Drive id." },
      },
      examples: [{ files: [{ id: "folder-1", parentId: null, name: "Plans", kind: "folder" }, { id: "sheet-1", parentId: "folder-1", kind: "sheet", revision: 12 }] }],
    },
    output: {
      type: "object", required: ["same", "checked", "files"],
      properties: {
        same: { type: "boolean", description: "Whether every file is where and as the source had it." },
        checked: { type: "integer", description: "How many files were compared." },
        files: {
          type: "array", items: {
            type: "object", required: ["id", "target", "differences"],
            properties: {
              id: { type: "string", description: "The file's id in the source." },
              target: { type: "string", description: "Its id in Drive." },
              differences: { type: "array", items: { type: "object", required: ["field"], properties: { field: { type: "string", description: "missing, place, name, kind, sha256, revision or content." }, source: { description: "What the source said." }, target: { description: "What Drive keeps." } } } },
            },
          },
        },
      },
    },
  };
  const capability: Capability<{ files: MovedFile[]; ids?: Record<string, string> }> = {
    definition,
    run: ({ files, ids }, context: ExecutionContext) => verify(callerOf(context), files, ids ?? {}),
  };
  return { verify, capability };
}
