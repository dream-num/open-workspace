/*
 * Sources of files outside the workspace, such as a Nextcloud (W11; NC-01, NC-04, CON-01 to CON-04; architecture,
 * section 14). A connector answers `DriveProvider` for one kind of source and states what it supports; what it lacks
 * is switched off, never imitated. The source's own answer of what a person may do with an item is translated inside
 * the connector, into the actions below, and can only narrow what the workspace allows. Who the person is comes from
 * the workspace's session and the account they bound to the source themselves, never from a request.
 */

/** What a kind of source can do at all (CON-01). A prototype that only reads says so. */
export interface SourceSupports {
  read: boolean;
  write: boolean;
  conditionalWrite: boolean;
  locks: boolean;
  versions: boolean;
  shares: boolean;
  events: boolean;
  atomicMove: boolean;
}

/**
 * What the person may do with one item, as the source allows it (NC-04). Reading is not downloading, sharing is not
 * managing access, and what the source does not say is not allowed.
 */
export interface SourceActions {
  read: boolean;
  /** Take a copy of the bytes out: download, export, read through a program. */
  download: boolean;
  edit: boolean;
  /** Share it further with others, as the source's own sharing does. */
  share: boolean;
  /** Change who has access to it. Never what sharing allows alone. */
  manageAccess: boolean;
  delete: boolean;
  rename: boolean;
  createChild: boolean;
}

/** An item of a source, as one person sees it. */
export interface SourceEntry {
  /** Its path from the top of the person's files at the source, starting with `/`. */
  path: string;
  name: string;
  folder: boolean;
  mediaType?: string;
  size?: number;
  modifiedAt?: number;
  /** The source's version of its content, such as an ETag: what a conditional write would name. */
  version?: string;
  /** The source's own stable id of the item. */
  sourceId?: string;
  /** Someone else's, shared with the person. */
  shared: boolean;
  owner?: string;
  allowed: SourceActions;
}

/**
 * A person's own account at a source, bound by that person (CON-03): the address, the source's id of the account
 * as the source answered it, and the secret the server keeps sealed. Never taken from what a request names.
 */
export interface SourceAccount { address: string; user: string; secret: string }

export interface DriveProvider {
  /** The kind of source, such as `nextcloud`. */
  readonly kind: string;
  readonly supports: SourceSupports;
  /** Asks the source who a login is, with its secret: the source's answer is the account bound, or the login is refused. */
  verify(address: string, login: string, secret: string): Promise<{ user: string; name?: string }>;
  /** The items of a folder, or the folder itself when `path` names a file. */
  list(account: SourceAccount, path: string): Promise<SourceEntry[]>;
  entry(account: SourceAccount, path: string): Promise<SourceEntry | undefined>;
  /** A file's bytes, once the source allows them to be read out. */
  open(account: SourceAccount, path: string): Promise<{ entry: SourceEntry; bytes: AsyncIterable<Uint8Array> }>;
}

/** Nothing allowed: where an action starts before the source says otherwise. */
export const noActions: SourceActions = { read: false, download: false, edit: false, share: false, manageAccess: false, delete: false, rename: false, createChild: false };
