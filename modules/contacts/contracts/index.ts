import type { JsonSchema } from "@open-workspace/core/capability";
import type { LocaleTag } from "@open-workspace/core/localization";
import { localeTagSchema } from "@open-workspace/core/localization";

export interface PersonName {
  full: string; given?: string; family?: string; middle?: string; prefix?: string; suffix?: string;
  phonetic?: { full?: string; given?: string; family?: string }; order?: "givenFirst" | "familyFirst"; language?: LocaleTag;
}
export const phoneKinds = ["mobile", "work", "home", "fax", "other"] as const;
export interface PhoneNumber { value: string; e164?: string; kind?: (typeof phoneKinds)[number] }
export interface PostalAddress {
  country: string; lines: string[]; locality?: string; dependentLocality?: string; region?: string; postalCode?: string;
  sortingCode?: string; formatted?: string; language?: LocaleTag; kind?: "home" | "work" | "other";
}
export interface ContactBirthday { month: number; day: number; year?: number }
export interface ContactDetails {
  starred?: boolean;
  photo?: string;
  extraFields?: { label: string; value: string }[];
  name: PersonName;
  emails: string[];
  phones: PhoneNumber[];
  addresses: PostalAddress[];
  birthday?: ContactBirthday;
  company?: string;
  title?: string;
  notes?: string;
  labelIds?: string[];
}
export const contactProviders = ["personal", "vcard", "csv", "carddav", "other"] as const;
export interface TrashedContact { contact: Contact; deletedAt: number; reason: "deleted" | "merged" }
export interface ContactOrigin { provider: (typeof contactProviders)[number]; id: string }
export interface Contact extends ContactDetails { id: string; version: number; sources: ContactOrigin[] }
export interface ContactChanges {
  starred?: boolean;
  photo?: string;
  extraFields?: { label: string; value: string }[];
  name: Partial<PersonName>;
  emails?: string[];
  phones?: PhoneNumber[];
  addresses?: PostalAddress[];
  birthday?: ContactBirthday;
  company?: string;
  title?: string;
  notes?: string;
  labelIds?: string[];
}
export interface ContactMatch { duplicate: Contact; reasons: ("name" | "email" | "phone")[] }
export interface DuplicatePair { primary: Contact; duplicate: Contact; reasons: ("name" | "email" | "phone")[] }

export interface ContactLabel {
  id: string;
  name: string;
  color?: string;
  contactCount: number;
  createdAt: number;
  updatedAt: number;
}

export const otherContactSources = ["mail", "drive", "calendar", "chat", "manual"] as const;
export type OtherContactSource = (typeof otherContactSources)[number];

export interface OtherContact {
  id: string;
  email: string;
  name: string;
  phone?: string;
  source: OtherContactSource;
  interactionCount: number;
  firstSeenAt: number;
  lastSeenAt: number;
}

export interface SharedExternalContactDetails {
  name: PersonName;
  emails: string[];
  phones: PhoneNumber[];
  addresses: PostalAddress[];
  company?: string;
  title?: string;
  notes?: string;
  /** Optional department ids restricting who sees this external contact. Empty/omitted = visible to all members. */
  departmentIds?: string[];
}

export interface SharedExternalContactChanges {
  name: Partial<PersonName>;
  emails?: string[];
  phones?: PhoneNumber[];
  addresses?: PostalAddress[];
  company?: string;
  title?: string;
  notes?: string;
  departmentIds?: string[];
}

export interface SharedExternalContact extends SharedExternalContactDetails {
  id: string;
  version: number;
  createdBy: string;
  createdAt: number;
  updatedAt: number;
}

export const contactExportFormats = ["google_csv", "outlook_csv", "vcard"] as const;
export type ContactExportFormat = (typeof contactExportFormats)[number];

export const contactImportCsvFormats = ["auto", "google_csv", "outlook_csv"] as const;
export type ContactImportCsvFormat = (typeof contactImportCsvFormats)[number];

export const object = (properties: Record<string, JsonSchema>, required: string[] = Object.keys(properties)): JsonSchema & { type: "object" } =>
  ({ type: "object", properties, required, additionalProperties: false });
const words = { type: "string", maxLength: 256 } as const;
const notesText = { type: "string", maxLength: 4000 } as const;
export const identifier = { type: "string", minLength: 1, maxLength: 256 } as const;
export const version = { type: "integer", minimum: 1 } as const;
const fieldsOfName = {
  full: words, given: words, family: words, middle: words, prefix: words, suffix: words,
  order: { enum: ["givenFirst", "familyFirst"] },
  language: localeTagSchema,
  phonetic: object({ full: words, given: words, family: words }, []),
};
const phone = object({ value: identifier, e164: words, kind: { enum: [...phoneKinds] } }, ["value"]);
const lines = { type: "array", maxItems: 20, items: words } as const;
const address = object({
  country: { type: "string", pattern: "^[a-zA-Z]{2}$" }, lines, locality: words, dependentLocality: words, region: words,
  postalCode: words, sortingCode: words, formatted: { type: "string", maxLength: 2048 }, language: localeTagSchema,
  kind: { enum: ["home", "work", "other"] },
}, ["country"]);
const birthday = object({
  month: { type: "integer", minimum: 1, maximum: 12 },
  day: { type: "integer", minimum: 1, maximum: 31 },
  year: { type: "integer", minimum: 1, maximum: 9999 },
}, ["month", "day"]);
export const listOf = (items: JsonSchema): JsonSchema => ({ type: "array", items });
const limited = (items: JsonSchema): JsonSchema => ({ type: "array", items, maxItems: 32 });
const detailFields = {
  starred: { type: "boolean" },
  photo: { type: "string", maxLength: 360000, pattern: "^($|data:image/(webp|png);base64,[A-Za-z0-9+/]+=*$)" },
  extraFields: limited(object({ label: words, value: words })),
  name: object(fieldsOfName, []),
  emails: limited({ type: "string", minLength: 1, maxLength: 320 }),
  phones: limited(phone),
  addresses: limited(address),
  birthday,
  company: words,
  title: words,
  notes: notesText,
  labelIds: limited(identifier),
};
export const detailsSchema = object(detailFields, ["name"]);
export const contactSchema = object({
  ...detailFields,
  name: object(fieldsOfName, ["full"]),
  id: identifier,
  version,
  sources: listOf(object({ provider: { enum: [...contactProviders] }, id: identifier })),
}, ["id", "version", "name", "emails", "phones", "addresses", "sources"]);

export const contactLabelSchema = object({
  id: identifier,
  name: { type: "string", minLength: 1, maxLength: 100 },
  color: { type: "string", maxLength: 32 },
  contactCount: { type: "integer", minimum: 0 },
  createdAt: { type: "integer", minimum: 0 },
  updatedAt: { type: "integer", minimum: 0 },
}, ["id", "name", "contactCount", "createdAt", "updatedAt"]);

export const otherContactSchema = object({
  id: identifier,
  email: { type: "string", minLength: 1, maxLength: 320 },
  name: words,
  phone: words,
  source: { enum: [...otherContactSources] },
  interactionCount: { type: "integer", minimum: 1 },
  firstSeenAt: { type: "integer", minimum: 0 },
  lastSeenAt: { type: "integer", minimum: 0 },
}, ["id", "email", "name", "source", "interactionCount", "firstSeenAt", "lastSeenAt"]);

const externalDetailFields = {
  name: object(fieldsOfName, []),
  emails: limited({ type: "string", minLength: 1, maxLength: 320 }),
  phones: limited(phone),
  addresses: limited(address),
  company: words,
  title: words,
  notes: notesText,
  departmentIds: limited(identifier),
};
export const sharedExternalDetailsSchema = object(externalDetailFields, ["name"]);
export const sharedExternalContactSchema = object({
  ...externalDetailFields,
  name: object(fieldsOfName, ["full"]),
  id: identifier,
  version,
  createdBy: identifier,
  createdAt: { type: "integer", minimum: 0 },
  updatedAt: { type: "integer", minimum: 0 },
}, ["id", "version", "name", "emails", "phones", "addresses", "createdBy", "createdAt", "updatedAt"]);
