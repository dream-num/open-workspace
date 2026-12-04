import { token } from "@open-workspace/server-core/module";

/*
 * Embedded binary assets belonging to an Office collaboration unit (BP19; GEN-009). Backed by the Univer SDK's
 * UniverFileService (FileSource.UnitEmbedded, assigned to the document's unit ID) when the exchange module is running,
 * so generated illustrations and document images are stored once in the deployment's blob store (local or S3) and
 * served to live editors through `/universer-api/file/:fileID/sign-url` with Drive read-access checks.
 */

export interface EmbeddedImageStore {
  /** Persists validated image bytes assigned to `unitId` and returns its permanent Univer file ID. */
  save(input: { unitId: string; userId: string; name: string; contentType: string; bytes: Uint8Array }): Promise<{ fileId: string }>;
  /** Best-effort cleanup when a document commit fails after staging bytes. */
  remove?(fileId: string, userId: string): Promise<void>;
}

export const EMBEDDED_FILES = token<EmbeddedImageStore>("office.embeddedFiles", "binary assets embedded inside Office collaboration units");
