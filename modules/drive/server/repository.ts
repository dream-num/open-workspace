import type { ContentKind } from "@open-workspace/core/api";
import type { TeamDrive, TeamDriveMember } from "@open-workspace/core/team-drives";
import type { WorkspaceFile } from "@open-workspace/core/files";
import { token } from "@open-workspace/server-core/module";
import type { PendingState } from "@open-workspace/server-core/storage";

/*
 * What the files module asks of a database. The module's rules and routes use only this; the SQL that answers
 * it lives with each database (platform/database/src/sqlite/files.ts), so another database is another implementation of
 * this interface and nothing else changes. Every answer is a promise: SQLite could answer at once, and a
 * database across a network cannot.
 */

/**
 * What is stored for a file's content. A snapshot is kept as text. Bytes are kept in the deployment's store of bytes
 * (`BlobStorage`), under `blob`, with their size and SHA-256 as they were counted on arrival (DRV-03, DRV-09); content
 * stored before N1 names no key, and its bytes are under the file's id.
 */
export interface StoredContent { kind: ContentKind; body?: string; mediaType?: string; blob?: string; size?: number; sha256?: string }

/** An entry of an organization's catalog with whose it is. */
export type OwnedFile = WorkspaceFile & { owner: string; ownerName?: string };

/** One person's own marks on a file, which nobody else sees (W5). */
export interface FileMark { starred?: boolean; openedAt?: number }

/**
 * A resumable upload under way (K4): whose and for which file, how large, how much the store kept as last recorded,
 * and what the store needs to go on from there.
 */
export interface StoredUpload {
  id: string; fileId: string; user: string; size: number; offset: number;
  /** The SHA-256 the uploader announced, which the bytes must have. */
  sha256?: string;
  state: PendingState;
  createdAt: number; expiresAt: number;
}

/**
 * A person's connection to an outside source of files (W11, CON-03): the kind, the source's address, the account the
 * source said the login was, and the reference of the secret the server keeps sealed. It is the person's own.
 */
export interface StoredConnection { id: string; user: string; kind: string; address: string; account: string; name?: string; secret: string; createdAt: number }

/** The Drive's policy and the queried user's membership, including an explicit removal. */
export type StoredTeamDrive = Omit<TeamDrive, "members"> & { trashedAt?: number; removed: boolean };

export interface FilesRepository {
  /** Registers a newly created project and appoints its first manager in the same transaction. */
  createTeamDrive(workspace: string, id: string, creator: string): Promise<void>;
  /** Each Drive of the organization, with the queried user's role and removal state. */
  teamDrives(workspace: string, user: string): Promise<StoredTeamDrive[]>;
  teamDriveMembers(workspace: string, id: string): Promise<TeamDriveMember[]>;
  /** A removed member is kept without a role, so inherited grants cannot silently let them back in. */
  putTeamDriveMember(workspace: string, id: string, user: string, role: TeamDriveMember["role"] | null): Promise<void>;
  /** Advances the version only if the caller used the current settings. */
  putTeamDriveSettings(workspace: string, drive: Pick<TeamDrive, "id" | "settings" | "locks" | "settingsVersion">): Promise<boolean>;
  /** One person's own files in one organization. */
  list(workspace: string, owner: string): Promise<WorkspaceFile[]>;
  /** Every file of an organization, whoever's it is, with its owner and the owner's name. */
  catalog(workspace: string): Promise<OwnedFile[]>;
  /**
   * Adds an entry, as `owner`'s, or replaces the one with the same id in the organization, which keeps its owner.
   * Another organization's entry is never replaced. Stars and openings are not the entry's: they are marks.
   */
  put(workspace: string, owner: string, file: WorkspaceFile): Promise<void>;
  /** Hands a file of the organization to another owner (W13); answers whether the organization has the file. */
  setOwner(workspace: string, id: string, owner: string): Promise<boolean>;
  /** Which of these ids already name a file, in any organization. An id names one file in the whole deployment. */
  taken(ids: string[]): Promise<string[]>;
  /** Removes an organization's entries, what is stored of their content and everyone's marks on them. */
  remove(workspace: string, ids: string[]): Promise<void>;
  /** A person's marks on the files of an organization, by file. */
  marks(workspace: string, user: string): Promise<Record<string, FileMark>>;
  /** Sets what is given of a person's mark on a file, which must be the organization's. */
  putMark(workspace: string, user: string, file: string, mark: FileMark): Promise<void>;
  /** A file's content, when the file is the organization's. */
  content(workspace: string, id: string): Promise<StoredContent | undefined>;
  putContent(workspace: string, id: string, content: StoredContent): Promise<void>;
  /**
   * Which of these keys of the store of bytes a file's content names, in any organization: the cleanup removes the
   * others (DRV-09). A key without a dot is a file's id, which content stored before N1 names by having no key.
   */
  referencedBlobs(keys: string[]): Promise<string[]>;
  /** Records an upload begun on a file of the organization; one on another organization's file is not kept. */
  putUpload(workspace: string, upload: StoredUpload): Promise<void>;
  upload(workspace: string, id: string): Promise<StoredUpload | undefined>;
  /** Records how far an upload got, only if it was where the caller found it: answers whether it was. */
  advanceUpload(workspace: string, id: string, from: number, offset: number, state: PendingState): Promise<boolean>;
  removeUpload(workspace: string, id: string): Promise<void>;
  /** A person's connections to outside sources of files, in one organization. */
  connections(workspace: string, user: string): Promise<StoredConnection[]>;
  putConnection(workspace: string, connection: StoredConnection): Promise<void>;
  /** Removes a person's own connection; answers whether there was one. */
  removeConnection(workspace: string, user: string, id: string): Promise<boolean>;
  /** Uploads that can no longer go on, in every organization, with the organization each is in. */
  expiredUploads(before: number): Promise<(StoredUpload & { workspace: string })[]>;
  /**
   * Set by a store that only reads, such as an outside drive shared without write permission. What would
   * change it is then not offered: the capabilities that write say they are unsupported (AT-32).
   */
  readonly readOnly?: boolean;
  /**
   * Runs `change` so that either all of what it stores is kept or none of it. `change` reads and writes
   * through the repository it is handed, which works inside the transaction. The one outside does not.
   */
  atomically<T>(change: (store: FilesRepository) => Promise<T>): Promise<T>;
}

/** The file catalog's store. The server entry binds the database layer's answer to it. */
export const FILES_REPOSITORY = token<FilesRepository>("drive.files-repository", "the store of the file catalog");
