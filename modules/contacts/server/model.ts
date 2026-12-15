import type {
  Contact, ContactChanges, ContactMatch, DuplicatePair, PhoneNumber,
  SharedExternalContact, SharedExternalContactChanges, SharedExternalContactDetails,
} from "@open-workspace/contacts-contracts";
import { WorkspaceError } from "@open-workspace/core/errors";
import { contentLanguage, indexText, searchQuery } from "@open-workspace/intl/search";
import { isPlainDate } from "@open-workspace/intl/time";
import { checkedAddress, checkedName, phoneOf } from "./structures.ts";

export function invalid(message: string): never { throw new WorkspaceError("invalid_input", message); }
export const fold = (value: string) => value.trim().normalize("NFKC").toLowerCase();

export function unique<T>(values: T[], key: (value: T) => string) {
  const found = new Set<string>();
  return values.filter(value => {
    const id = key(value);
    if (found.has(id)) return false;
    found.add(id);
    return true;
  });
}

function phoneKey(phone: PhoneNumber) {
  const extension = /(?:ext\.?|x)\s*(\d+)$/i.exec(phone.value)?.[1];
  return phone.e164 ? phone.e164 + (extension ? "x" + extension : "") : phone.value;
}

function cleanOptionalText(value: string | undefined, max: number, label: string): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (Array.from(trimmed).length > max) invalid(`${label} may contain up to ${max} characters.`);
  return trimmed;
}

export function checkedDetails(input: ContactChanges) {
  const name = checkedName(input.name);
  if (name.language) {
    try { Intl.getCanonicalLocales(name.language); }
    catch { invalid("The language of the contact name is not a valid language tag."); }
  }
  const emails = unique((input.emails ?? []).map(value => value.trim()), fold);
  if (emails.some(email => email.length > 320 || !/^[^\s@]+@[^\s@]+$/.test(email))) {
    invalid("A contact email needs a local part and a domain.");
  }
  const phones = unique((input.phones ?? []).map(phone => phoneOf(phone.value, phone.kind)), phoneKey);
  const addresses = unique((input.addresses ?? []).map(checkedAddress), address => JSON.stringify(address));
  if (Math.max(emails.length, phones.length, addresses.length) > 32) {
    invalid("A contact can keep up to 32 email addresses, phones and postal addresses of each kind.");
  }
  // A name assembled from separate parts and fields from an import obey the same bounds as a direct edit.
  const fields = [name.full, name.given, name.family, name.middle, name.prefix, name.suffix, ...phones.map(phone => phone.value)];
  for (const address of addresses) {
    if (address.lines.length > 20) invalid("A postal address can have up to twenty lines.");
    fields.push(...address.lines, address.locality, address.region, address.postalCode);
  }
  if (fields.some(value => value && Array.from(value).length > 256)) invalid("Contact fields may contain up to 256 characters.");
  const birthday = input.birthday;
  if (birthday) {
    const { year = 2000, month, day } = birthday;
    const date = [String(year).padStart(4, "0"), String(month).padStart(2, "0"), String(day).padStart(2, "0")].join("-");
    if (year < 1 || year > 9999 || !isPlainDate(date)) invalid("The birthday is not a calendar date.");
  }
  const company = cleanOptionalText(input.company, 256, "Company");
  const title = cleanOptionalText(input.title, 256, "Job title");
  const notes = cleanOptionalText(input.notes, 4000, "Notes");
  if (input.photo && (input.photo.length > 360000 || !/^data:image\/(?:png|webp);base64,[A-Za-z0-9+/]+=*$/.test(input.photo))) invalid("Choose a small PNG or WebP picture.");
  if (input.extraFields?.some(field => !field.label.trim() || field.label.length > 256 || field.value.length > 256)) invalid("Custom fields need a label and at most 256 characters per value.");
  if ((input.extraFields?.length ?? 0) > 32) invalid("A contact can keep up to 32 custom fields.");
  const labelIds = input.labelIds ? unique(input.labelIds.map(id => id.trim()).filter(Boolean), id => id) : undefined;
  if (labelIds && labelIds.length > 32) invalid("A contact can have up to 32 labels.");
  return {
    name, emails, phones, addresses,
    ...(birthday && { birthday }),
    ...(company && { company }),
    ...(title && { title }),
    ...(notes && { notes }),
    ...(input.photo && { photo: input.photo }),
    ...(input.extraFields?.length && { extraFields: input.extraFields }),
    ...(input.starred && { starred: true }),
    ...(labelIds && labelIds.length > 0 && { labelIds }),
  };
}

export function checkedExternalDetails(input: SharedExternalContactChanges): SharedExternalContactDetails {
  const base = checkedDetails(input);
  const departmentIds = input.departmentIds ? unique(input.departmentIds.map(id => id.trim()).filter(Boolean), id => id) : undefined;
  if (departmentIds && departmentIds.length > 32) invalid("A shared external contact can be scoped to at most 32 departments.");
  return {
    name: base.name,
    emails: base.emails,
    phones: base.phones,
    addresses: base.addresses,
    ...(base.company && { company: base.company }),
    ...(base.title && { title: base.title }),
    ...(base.notes && { notes: base.notes }),
    ...(departmentIds && departmentIds.length > 0 && { departmentIds }),
  };
}

function duplicateKeys(contact: Contact) {
  return { name: [fold(contact.name.full)], email: contact.emails.map(fold), phone: contact.phones.filter(phone => phone.e164).map(phoneKey) };
}
export function matchingFields(a: Contact, b: Contact): ContactMatch["reasons"] {
  const left = duplicateKeys(a), right = duplicateKeys(b);
  return (["name", "email", "phone"] as const).filter(key => left[key].some(value => right[key].includes(value)));
}

export function allDuplicatePairs(contacts: Contact[], locale: string): DuplicatePair[] {
  const sorted = [...contacts].sort((a, b) => a.name.full.localeCompare(b.name.full, locale) || a.id.localeCompare(b.id));
  const pairs: DuplicatePair[] = [];
  for (let i = 0; i < sorted.length; i++) {
    for (let j = i + 1; j < sorted.length; j++) {
      const reasons = matchingFields(sorted[i], sorted[j]);
      if (reasons.length) pairs.push({ primary: sorted[i], duplicate: sorted[j], reasons });
    }
  }
  return pairs;
}

export function matchesContactQuery(record: { name: Contact["name"]; emails: string[]; phones: PhoneNumber[]; company?: string; title?: string }, query: string, locale: string): boolean {
  const phrase = query.trim();
  if (!phrase) return true;
  const direct = fold(phrase), question = searchQuery(phrase);
  const values = [
    record.name.full, ...Object.values(record.name.phonetic ?? {}), ...record.emails,
    ...record.phones.flatMap(phone => [phone.value, phone.e164 ?? ""]),
    ...(record.company ? [record.company] : []),
    ...(record.title ? [record.title] : []),
  ];
  return values.some(value => fold(value).includes(direct)) ||
    !!question.match(values.map(value => indexText("contact", value, record.name.language ?? contentLanguage(value, locale))));
}

export function searchContacts(rows: Contact[], query: string, locale: string, after: string | undefined, limit: number, labelId?: string) {
  const filtered = labelId ? rows.filter(record => record.labelIds?.includes(labelId)) : rows;
  const contacts = filtered.filter(record => matchesContactQuery(record, query, locale))
    .sort((a, b) => a.name.full.localeCompare(b.name.full, locale) || a.id.localeCompare(b.id));
  const offset = after ? contacts.findIndex(contact => contact.id === after) + 1 : 0;
  if (after && !offset) invalid("This page cursor is no longer in your search. Start from the first page.");
  const page = contacts.slice(offset, offset + limit);
  return { contacts: page, total: contacts.length, ...(offset + page.length < contacts.length && { next: page.at(-1)!.id }) };
}

export function searchExternalContacts(rows: SharedExternalContact[], query: string, locale: string, after: string | undefined, limit: number) {
  const contacts = rows.filter(record => matchesContactQuery(record, query, locale))
    .sort((a, b) => a.name.full.localeCompare(b.name.full, locale) || a.id.localeCompare(b.id));
  const offset = after ? contacts.findIndex(contact => contact.id === after) + 1 : 0;
  if (after && !offset) invalid("This page cursor is no longer in your search. Start from the first page.");
  const page = contacts.slice(offset, offset + limit);
  return { contacts: page, ...(offset + page.length < contacts.length && { next: page.at(-1)!.id }) };
}
