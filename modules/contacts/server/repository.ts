import type { Contact, ContactLabel, DuplicatePair, OtherContact, OtherContactSource, SharedExternalContact } from "@open-workspace/contacts-contracts";
import { token } from "@open-workspace/server-core/module";

export type { Contact, ContactLabel, DuplicatePair, OtherContact, OtherContactSource, SharedExternalContact };

export interface StoredOtherContact extends OtherContact {
  dismissed: boolean;
}

/** Every operation is scoped by workspace (and owner for personal records), including opaque id lookups. */
export interface ContactsRepository {
  atomically<T>(work: (store: ContactsRepository) => Promise<T>): Promise<T>;
  list(workspace: string, owner: string): Promise<Contact[]>;
  get(workspace: string, owner: string, id: string): Promise<Contact | undefined>;
  modified(workspace: string, owner: string, id: string): Promise<number | undefined>;
  save(workspace: string, owner: string, contact: Contact): Promise<void>;
  remove(workspace: string, owner: string, id: string): Promise<void>;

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
