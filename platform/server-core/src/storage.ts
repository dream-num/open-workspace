import type { Readable } from "node:stream";
import { token } from "./module.ts";

/*
 * Where bytes are kept (DRV-03, DRV-09, NAS-01; architecture, section 14): a directory the application owns, or an
 * S3-compatible object store (connectors/storage). A module keeps the bytes of what it stores here, under keys it
 * makes from stable ids, and the names, folders, owners and permissions of those bytes in its own tables. The store
 * knows nothing of organizations, folders or people.
 *
 * An object has three states. Pending: begun under its key and written in order, read by nobody, and given up when
 * it is abandoned. Committed: verified against what was announced and readable under its key. Referenced: named by
 * a row of the module that wrote it, in the same transaction as the change it belongs to. A key is written once,
 * so that a failed retry never touches the object a row already refers to; an object nothing refers to is removed
 * after the change commits, or by the module's sweep when the process ended before it could be (DRV-09).
 */

/** What a committed object is, as the store counted it while the bytes arrived. */
export interface BlobFacts { size: number; sha256: string }

/**
 * What is recorded of a pending object so that another request, or another process, picks it up where the last one
 * stopped (K4). `offset` is how many bytes the store has kept; `store` is the store's own, as JSON.
 */
export interface PendingState { key: string; offset: number; store: Record<string, unknown> }

/** An object being written. Nothing reads it until it is committed. */
export interface PendingBlob {
  readonly state: PendingState;
  /**
   * Writes `bytes` after what is kept, and answers the state afterwards. With `final`, these are the last bytes.
   * A store may keep fewer bytes than it was sent, at a boundary of its own (an S3 store keeps whole parts until
   * the last write); the offset says how many, and the writer sends the rest again from there. When `bytes` break
   * off, the write is refused with their error, and `state` still says what was kept.
   */
  write(bytes: AsyncIterable<Uint8Array> | Iterable<Uint8Array>, options?: { final?: boolean }): Promise<PendingState>;
  /**
   * Makes the bytes readable under the key once what `expect` names holds, and answers what they are. An object
   * that does not match is removed, and the commit refused with `invalid_input`.
   */
  commit(expect?: Partial<BlobFacts>): Promise<BlobFacts>;
  /** Gives the object up; what was written of it goes. */
  abort(): Promise<void>;
}

/** A committed object, as a listing names it. */
export interface StoredBlob { key: string; size: number; modifiedAt: number }

/**
 * One area of the store: a folder of the data directory, or a prefix in the bucket. A key is a plain name, of
 * letters, digits, `.`, `_` and `-`, that does not start with a dot; the area keeps it as it is.
 */
export interface BlobStorage {
  /** A write that is not the last keeps a multiple of this many bytes: 1 for a directory, a part for an object store. */
  readonly granularity: number;
  begin(key: string): Promise<PendingBlob>;
  /** A pending object again, from the state recorded of it. Refused with `not_found` once it is gone. */
  resume(state: PendingState): Promise<PendingBlob>;
  /** The object's bytes, or the bytes from `start` up to and including `end`. `not_found` when there is none. */
  read(key: string, range?: { start: number; end?: number }): Promise<Readable>;
  stat(key: string): Promise<StoredBlob | undefined>;
  /** Copies a committed object to a new key, inside the store; `undefined` when there is none to copy. */
  copy(from: string, to: string): Promise<StoredBlob | undefined>;
  /** Removes an object. One that is not there is already removed. */
  remove(key: string): Promise<void>;
  /** Every committed object of the area. */
  list(): AsyncIterable<StoredBlob>;
  /** Removes what pending objects begun before `before` left behind, and answers how many there were. */
  abandon(before: number): Promise<number>;
}

/** The deployment's store, with an area for each module that keeps bytes. */
export interface BlobStores {
  /** `local`, the data directory, or `s3`, an object store. */
  readonly kind: "local" | "s3";
  /** Where the bytes are, in words that name no secret: the folder, or the bucket at its address. */
  readonly where: string;
  area(name: string): BlobStorage;
  /** Answers once the store does: what readiness asks. */
  ping(): Promise<void>;
  close(): Promise<void>;
}

/** Keys of the form every store keeps as it is. */
export const BLOB_KEY = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,199}$/;

/** The deployment's store of bytes. The server entry binds it, from the connector the settings choose. */
export const BLOB_STORAGE = token<BlobStores>("workspace.blob-storage", "where bytes are kept: the data directory or an object store");
