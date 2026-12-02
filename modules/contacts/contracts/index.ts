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
export interface ContactDetails { name: PersonName; emails: string[]; phones: PhoneNumber[]; addresses: PostalAddress[]; birthday?: ContactBirthday }
export interface ContactOrigin { provider: "personal" | "vcard"; id: string }
export interface Contact extends ContactDetails { id: string; version: number; sources: ContactOrigin[] }
export interface ContactChanges { name: Partial<PersonName>; emails?: string[]; phones?: PhoneNumber[]; addresses?: PostalAddress[]; birthday?: ContactBirthday }
export interface ContactMatch { duplicate: Contact; reasons: ("name" | "email" | "phone")[] }

export const object = (properties: Record<string, JsonSchema>, required: string[] = Object.keys(properties)): JsonSchema & { type: "object" } =>
  ({ type: "object", properties, required, additionalProperties: false });
const words = { type: "string", maxLength: 256 } as const;
export const identifier = { type: "string", minLength: 1, maxLength: 256 } as const;
export const version = { type: "integer", minimum: 1 } as const;
const fieldsOfName = { full: words, given: words, family: words, middle: words, prefix: words, suffix: words, order: { enum: ["givenFirst", "familyFirst"] },
  language: localeTagSchema, phonetic: object({ full: words, given: words, family: words }, []) };
const phone = object({ value: identifier, e164: words, kind: { enum: [...phoneKinds] } }, ["value"]);
const lines = { type: "array", maxItems: 20, items: words } as const;
const address = object({ country: { type: "string", pattern: "^[a-zA-Z]{2}$" }, lines, locality: words, dependentLocality: words, region: words,
  postalCode: words, sortingCode: words, formatted: { type: "string", maxLength: 2048 }, language: localeTagSchema, kind: { enum: ["home","work","other"] } }, ["country"]);
const birthday = object({ month: { type: "integer", minimum: 1, maximum: 12 }, day: { type: "integer", minimum: 1, maximum: 31 }, year: { type: "integer", minimum: 1, maximum: 9999 } }, ["month","day"]);
export const listOf = (items: JsonSchema): JsonSchema => ({ type: "array", items });
const limited = (items: JsonSchema): JsonSchema => ({ type: "array", items, maxItems: 32 });
const detailFields = { name: object(fieldsOfName, []), emails: limited({ type: "string", minLength: 1, maxLength: 320 }),
  phones: limited(phone), addresses: limited(address), birthday };
export const detailsSchema = object(detailFields, ["name"]);
export const contactSchema = object({ ...detailFields, name: object(fieldsOfName,["full"]), id: identifier, version,
  sources: listOf(object({ provider: { enum: ["personal","vcard"] }, id: identifier })) }, ["id","version","name","emails","phones","addresses","sources"]);
