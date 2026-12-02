import type { Contact, ContactChanges, ContactMatch, PhoneNumber } from "@open-workspace/contacts-contracts";
import { WorkspaceError } from "@open-workspace/core/errors";
import { contentLanguage, indexText, searchQuery } from "@open-workspace/intl/search";
import { isPlainDate } from "@open-workspace/intl/time";
import { checkedAddress, checkedName, phoneOf } from "./structures.ts";

export function invalid(message: string): never { throw new WorkspaceError("invalid_input", message); }
const fold = (value: string) => value.trim().normalize("NFKC").toLowerCase();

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
  return { name, emails, phones, addresses, ...(birthday && { birthday }) };
}

function duplicateKeys(contact: Contact) {
  return { name: [fold(contact.name.full)], email: contact.emails.map(fold), phone: contact.phones.filter(phone => phone.e164).map(phoneKey) };
}
export function matchingFields(a: Contact, b: Contact): ContactMatch["reasons"] {
  const left = duplicateKeys(a), right = duplicateKeys(b);
  return (["name", "email", "phone"] as const).filter(key => left[key].some(value => right[key].includes(value)));
}

export function searchContacts(rows: Contact[], query: string, locale: string, after: string | undefined, limit: number) {
  const phrase = query.trim(), direct = fold(phrase), question = searchQuery(phrase);
  const contacts = rows.filter(record => {
    if (!phrase) return true;
    const values = [record.name.full, ...Object.values(record.name.phonetic ?? {}), ...record.emails,
      ...record.phones.flatMap(phone => [phone.value, phone.e164 ?? ""])];
    return values.some(value => fold(value).includes(direct)) ||
      !!question.match(values.map(value => indexText("contact", value, record.name.language ?? contentLanguage(value, locale))));
  }).sort((a, b) => a.name.full.localeCompare(b.name.full, locale) || a.id.localeCompare(b.id));
  const offset = after ? contacts.findIndex(contact => contact.id === after) + 1 : 0;
  if (after && !offset) invalid("This page cursor is no longer in your search. Start from the first page.");
  const page = contacts.slice(offset, offset + limit);
  return { contacts: page, ...(offset + page.length < contacts.length && { next: page.at(-1)!.id }) };
}
