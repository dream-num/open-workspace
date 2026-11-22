import type { EmbedRequest } from "@open-workspace/core/embedding";
import type { Actor } from "@open-workspace/core/context";

/** The database stores this grant under the hash of its opaque frame credential. */
export interface EmbedRecord {
  workspace: string;
  actor: Actor;
  grantId?: string;
  request: EmbedRequest;
  expiresAt: number;
}
export interface EmbedRepository {
  issue(hash: string, record: EmbedRecord): Promise<void>;
  find(hash: string, now: number): Promise<EmbedRecord | undefined>;
  expire(now: number): Promise<void>;
  atomically<T>(work: (store: EmbedRepository) => Promise<T>): Promise<T>;
}
