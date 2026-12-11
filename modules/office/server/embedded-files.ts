import type { ExecutionContext } from "@open-workspace/core/context";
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
