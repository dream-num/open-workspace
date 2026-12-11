import type { ExecutionContext } from "@open-workspace/core/context";
import { agentCall } from "@open-workspace/server-core/agents";
import { callerOf, type Documents } from "@open-workspace/server-core/documents";
import { token } from "@open-workspace/server-core/module";

/*
 * Pictures a tool places in an Office document (BP19; GEN-009), kept the way the editors keep theirs: as parts of the
 * document's Drive file (OD2, decision 0093), named by the SHA-256 of their bytes, read and written under the file's
 * own access, copied and deleted with it and counted in its storage. The editors reach them through the Univer SDK's
 * file service (`/universer-api/file/:fileID/sign-url?unitID=`), which answers pictures from parts (embedded-parts.ts).
 * Where Drive keeps no parts, as in a test that binds no documents, the SDK's own store keeps them as before.
 */

export interface EmbeddedImageStore {
  /** Keeps validated picture bytes for the document `unitId` as the person or program of `context`, and answers the id its content names them by. */
  save(input: { unitId: string; context: ExecutionContext; name: string; contentType: string; bytes: Uint8Array }): Promise<{ fileId: string }>;
  /**
   * Takes back bytes kept for a change that failed. A part goes only with its file, so for a part this does nothing:
   * the same bytes placed again are the same part.
   */
  remove?(fileId: string, context: ExecutionContext): Promise<void>;
}

export const EMBEDDED_FILES = token<EmbeddedImageStore>("office.embeddedFiles", "binary assets embedded inside Office collaboration units");

/**
 * Keeps a tool's picture as a part of the document's file, named by the SHA-256 of its bytes: the same picture placed
 * again is the same part, and nothing is to take back. An agent's change to a document held for review goes to its
 * worktree, which is where it is reviewed, picture and all: the part is then for that content (`forDraft`), so the hold
 * does not refuse it. `holds` is the hold the document tools route by, so it is said only of a picture whose change is
 * a worktree's.
 */
export function pictureParts(documents: Pick<Documents, "putPart">, holds?: (context: ExecutionContext, unit: string) => Promise<unknown>): EmbeddedImageStore["save"] {
  return async ({ unitId, context, name, contentType, bytes }) => {
    const forDraft = agentCall(context) && Boolean(await holds?.(context, unitId).catch(() => false));
    const part = await documents.putPart!(callerOf(context), unitId, { bytes, mediaType: contentType, fileName: name, ...(forDraft ? { forDraft } : {}) });
    return { fileId: part.name };
  };
}
