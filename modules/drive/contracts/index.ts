import type { ExecutionContext } from "@open-workspace/core/context";

/*
 * What Drive asks of a connector to an outside source of files (W11; CON-01 to CON-04, NC-01, NC-04; architecture,
 * section 14). Nextcloud is the first; an SMB or WebDAV share would be another. Drive keeps the catalog entry of a
 * mounted file and decides what the workspace allows; the connector reaches the source and translates what the
 * source says into the terms below. Three rules shape the contract:
 *
 *  - Who is asking comes from the workspace alone. Every call is handed the verified `ExecutionContext`, and the
 *    connector finds the person's identity at the source from the binding the server keeps for that person. There
 *    is no parameter by which a page, a program or the source could name another user (CON-03).
 *  - The source is the authority (CON-02). A connector answers from the source at the time of the call; when the
 *    source cannot be asked, the call fails, and nothing remembered stands in for its answer.
 *  - What is unknown is not granted (NC-04). `SourceActions` holds only what the source said plainly; a permission
 *    the connector cannot read is `false`. Drive can narrow these further and never widens them.
 */

/** What a connector can do at all (CON-01). What it lacks is switched off in Drive, never imitated. */
export interface ProviderAbilities {
  read: boolean;
  /** Writing content back to the source. */
  write: boolean;
  /** Writing only when the source's version is still the one that was read. */
  conditionalWrite: boolean;
  locks: boolean;
  versions: boolean;
  /** Managing the source's own shares. Reading them to keep their limits needs no ability. */
  shares: boolean;
  /** Telling the workspace when something changes at the source. */
  events: boolean;
  atomicMove: boolean;
}

/** A file or folder at the source. The id is the source's own and stable; the path is where it is now. */
export interface SourceRef {
  /** The source's id of the file, which renaming and moving there do not change. Absent only to name a path to look up. */
  id?: string;
  /** From the top of what the person has at the source, with `/` between names and none at the start. Empty: the top. */
  path: string;
}

/**
 * What the source lets this person do with one file, already translated from the source's own terms. Reading is
 * not exporting, and sharing at the source is not managing access in the workspace: each is its own answer.
 */
export interface SourceActions {
  /** The content may be fetched for the person to look at. */
  read: boolean;
  /** The content may leave as a copy: a download, a duplicate, a print or an export. */
  export: boolean;
  /** The content may be replaced. */
  write: boolean;
  rename: boolean;
  move: boolean;
  delete: boolean;
  /** The person may share it further at the source. It never lets the workspace grant access to it. */
  share: boolean;
}

/** How a file reaches the person at the source when it is not their own: who shared it, and within what limits. */
export interface SourceShare {
  /** The source's account that shared it. */
  by: string;
  byName?: string;
  /** The limits of the share, in the same terms as `SourceActions`. */
  allowed: Pick<SourceActions, "read" | "export" | "write" | "delete" | "share">;
}

export interface SourceEntry {
  ref: Required<SourceRef>;
  name: string;
  container: boolean;
  mediaType?: string;
  size?: number;
  modifiedAt?: number;
  /** The source's version of the content, such as an ETag. Opaque; equal versions are equal content. */
  version: string;
  allowed: SourceActions;
  /** The shares through which the file reaches the person, when it is not their own. */
  shares?: SourceShare[];
}

/** Who a person is at the source, by the binding the server keeps for them. */
export interface SourceIdentity {
  /** The account at the source. */
  account: string;
  name?: string;
}

/** A file's content as the source hands it over, with the answer about access that goes with it. */
export interface OpenedSource {
  entry: SourceEntry;
  /** The bytes, read from the source as they are asked for. The connector stops at `limit` bytes. */
  bytes: AsyncIterable<Uint8Array>;
}

export interface DriveProvider {
  /** Names the connector in a mounted file's entry: `nextcloud`. Lower-case letters and digits. */
  id: string;
  /** What people call the source: `Nextcloud`. */
  name: string;
  supports: ProviderAbilities;
  /**
   * Who the caller is at the source, or `undefined` when no identity of theirs is bound. Never taken from the
   * caller's name or from anyone's parameter: only from what the server keeps for `as.actor` in `as.workspace`.
   */
  identity(as: ExecutionContext): Promise<SourceIdentity | undefined>;
  /** What a folder holds, as the caller may see it there. */
  list(folder: SourceRef, as: ExecutionContext): Promise<SourceEntry[]>;
  /**
   * One file as the caller may see it there now. With an id in `file`, the file at the path must still be that
   * one: a path that now holds another file is refused, not followed.
   */
  stat(file: SourceRef, as: ExecutionContext): Promise<SourceEntry>;
  /**
   * The content of a file the source lets the caller read, asked of the source at this call. Refuses when the
   * source does, when its answer cannot be read, and when the content is larger than `limit` bytes.
   */
  open(file: SourceRef, as: ExecutionContext, options: { limit: number; signal?: AbortSignal }): Promise<OpenedSource>;
}

/** Where connectors hand Drive their providers when the server starts. Drive provides it. */
export interface DriveSources {
  /** Adds a provider. Two with one id stop the server. */
  register(provider: DriveProvider): void;
}

/**
 * The handle of `DriveSources` among the server's services (DI-01). It has the shape of the server core's `Token`,
 * which the contracts cannot import: they depend on the core alone.
 */
export const DRIVE_SOURCES: { readonly key: string; readonly description: string; readonly type?: DriveSources } = {
  key: "drive.sources", description: "the outside sources of files Drive mounts, by connector",
};

/** The ids a provider may have. */
export const PROVIDER_ID = /^[a-z][a-z0-9]{0,31}$/;
