import type { Contact } from "@open-workspace/contacts-contracts";
import { token } from "@open-workspace/server-core/module";

/** Every operation is scoped by both keys, including lookups by an opaque contact id. */
export interface ContactsRepository {
  atomically<T>(work: (store: ContactsRepository) => Promise<T>): Promise<T>;
  list(workspace: string, owner: string): Promise<Contact[]>;
  get(workspace: string, owner: string, id: string): Promise<Contact | undefined>;
  modified(workspace: string, owner: string, id: string): Promise<number | undefined>;
  save(workspace: string, owner: string, contact: Contact): Promise<void>;
  remove(workspace: string, owner: string, id: string): Promise<void>;
}
export const CONTACTS_REPOSITORY = token<ContactsRepository>("contacts.repository", "personal address books");
