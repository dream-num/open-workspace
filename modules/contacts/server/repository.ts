import type { TrashedContact, Contact, ContactLabel, DuplicatePair, OtherContact, OtherContactSource, SharedExternalContact } from "@open-workspace/contacts-contracts";
import { token } from "@open-workspace/server-core/module";

export type { Contact, ContactLabel, DuplicatePair, OtherContact, OtherContactSource, SharedExternalContact };

export interface ArchivedContact extends TrashedContact { keeperBefore?: Contact; keeperVersion?: number }

export interface StoredOtherContact extends OtherContact {
  dismissed: boolean;
}

/** Personal contacts, labels and CardDAV sync state share one owner and one write lock. */
export const contactBook = (workspace: string, owner: string) => JSON.stringify([workspace, owner]);

/** Every operation is scoped by workspace (and owner for personal records), including opaque id lookups. */
export interface ContactsRepository {
  listForIndex(workspace: string, owner: string, after: string, limit: number): Promise<{ owner: string; id: string }[]>;
  atomically<T>(book: string, work: (store: ContactsRepository) => Promise<T>): Promise<T>;
  atomically<T>(work: (store: ContactsRepository) => Promise<T>): Promise<T>;
  list(workspace: string, owner: string): Promise<Contact[]>;
  get(workspace: string, owner: string, id: string): Promise<Contact | undefined>;
  modified(workspace: string, owner: string, id: string): Promise<number | undefined>;
  save(workspace: string, owner: string, contact: Contact): Promise<void>;
  remove(workspace: string, owner: string, id: string): Promise<void>;

  archive(workspace: string, owner: string, entry: ArchivedContact): Promise<void>;
  archived(workspace: string, owner: string, cutoff: number): Promise<ArchivedContact[]>;
  recordFrequency(workspace: string, owner: string, id: string, count: number): Promise<void>;
  frequencies(workspace: string, owner: string): Promise<{ id: string; count: number }[]>;
  sweepTrash(cutoff: number): Promise<void>;
  expire(workspace: string, owner: string, cutoff: number): Promise<void>;
  forget(workspace: string, owner: string, id: string): Promise<void>;
  dismissPair(workspace: string, owner: string, pair: string): Promise<void>;
  dismissedPairs(workspace: string, owner: string): Promise<string[]>;

  /* ---- Labels (BP50) ---- */
  listLabels(workspace: string, owner: string): Promise<ContactLabel[]>;
  getLabel(workspace: string, owner: string, id: string): Promise<ContactLabel | undefined>;
  saveLabel(workspace: string, owner: string, label: { id: string; name: string; color?: string; createdAt: number; updatedAt: number }): Promise<void>;
  removeLabel(workspace: string, owner: string, id: string): Promise<void>;
  listLabelContactIds(workspace: string, owner: string, labelId: string): Promise<string[]>;
  setContactLabels(workspace: string, owner: string, contactId: string, labelIds: string[]): Promise<void>;
  assignLabelMembers(workspace: string, owner: string, labelId: string, add: string[], remove: string[]): Promise<void>;

  /* ---- Other contacts (BP50) ---- */
  listOther(workspace: string, owner: string, options?: { includeDismissed?: boolean }): Promise<StoredOtherContact[]>;
  getOther(workspace: string, owner: string, id: string): Promise<StoredOtherContact | undefined>;
  getOtherByEmail(workspace: string, owner: string, emailLower: string): Promise<StoredOtherContact | undefined>;
  upsertOther(workspace: string, owner: string, entry: {
    id: string; email: string; name: string; phone?: string; source: OtherContactSource; now: number;
  }): Promise<StoredOtherContact & { created: boolean }>;
  dismissOther(workspace: string, owner: string, id: string): Promise<boolean>;
  removeOther(workspace: string, owner: string, id: string): Promise<void>;

  /* ---- Shared external contacts (BP50) ---- */
  listExternal(workspace: string): Promise<SharedExternalContact[]>;
  getExternal(workspace: string, id: string): Promise<SharedExternalContact | undefined>;
  saveExternal(workspace: string, contact: SharedExternalContact): Promise<void>;
  removeExternal(workspace: string, id: string): Promise<void>;

  /* ---- CardDAV sync state (BP50) ---- */
  getSyncCtag(workspace: string, owner: string): Promise<string>;
  bumpSyncCtag(workspace: string, owner: string, ctag: string, now: number): Promise<void>;
}
export const CONTACTS_REPOSITORY = token<ContactsRepository>("contacts.repository", "personal and workspace address books");
