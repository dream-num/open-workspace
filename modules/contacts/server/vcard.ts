import { createHash } from "node:crypto";
import type { Contact, ContactChanges, PhoneNumber, PostalAddress, SharedExternalContact } from "@open-workspace/contacts-contracts";
import { WorkspaceError } from "@open-workspace/core/errors";

const invalid = (reason: string): never => { throw new WorkspaceError("invalid_input", reason); };

/** Split before unescaping, so a literal semicolon in a street or family name stays in that component. */
function parts(value: string, separator: string) {
  const pieces: string[] = []; let part = "";
  for (let i = 0; i < value.length; i++) {
    if (value[i] === "\\" && i + 1 < value.length) { part += value[i] + value[++i]; continue; }
    if (value[i] === separator) { pieces.push(part); part = ""; } else part += value[i];
  }
  pieces.push(part); return pieces;
}
const text = (value: string) => value.replace(/\\([nN,;\\])/g, (_all, escaped: string) => escaped.toLowerCase() === "n" ? "\n" : escaped);
const component = (entry = "") => parts(entry, ",").map(text).join(" ");

export function readVCards(input: string, options: { maxCards?: number } = {}): { source: string; details: ContactChanges; categories: string[] }[] {
  const maxCards = options.maxCards ?? 100;
  const entries: { source: string; details: ContactChanges; categories: string[] }[] = [];
  let fields: string[] | undefined;
  for (const line of input.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").replace(/\n[ \t]/g, "").split("\n")) {
    if (!line.trim()) continue;
    if (line.toUpperCase() === "BEGIN:VCARD") { if (fields) invalid("Finish the current vCard before starting the next."); fields = []; continue; }
    if (line.toUpperCase() !== "END:VCARD") {
      if (!fields) invalid("A contact file must contain vCard records.");
      fields!.push(line); continue;
    }
    if (!fields || entries.length >= maxCards) invalid(`Import between one and ${maxCards} vCards at a time.`);
    const details: ContactChanges = { name: {}, emails: [], phones: [], addresses: [] };
    const categories: string[] = [];
    let uid: string | undefined, version: string | undefined;
    for (const property of fields!) {
      // A quoted parameter can include a colon; the property value starts after the first unquoted one.
      const match = /^((?:[^":]|"[^"]*")+):(.*)$/.exec(property);
      if (!match) invalid("The contact contains a malformed vCard property.");
      const [name, ...parameters] = match![1].split(";"), value = match![2];
      const key = name.split(".").at(-1)!.toUpperCase(), params = parameters.join(";").toLowerCase();
      if (key === "PHOTO") {
        if (/^data:image\/(?:png|webp);base64,[A-Za-z0-9+/]+=*$/.test(value)) details.photo = value;
        continue;
      }
      if (key === "X-OWS-STARRED") { details.starred = value === "1"; continue; }
      if (key === "X-OWS-FIELD") {
        const [label, field] = parts(value, ";").map(text);
        if (label && field) (details.extraFields ??= []).push({ label, value: field });
        continue;
      }
      if (!["VERSION", "UID", "FN", "N", "EMAIL", "TEL", "ADR", "BDAY", "ORG", "TITLE", "NOTE", "CATEGORIES"].includes(key)) continue;
      if (/encoding=(quoted-printable|b|base64)/i.test(params)) invalid("Export your contacts as UTF-8 vCard text.");
      const values = parts(value, ";").map(component);
      if (key === "VERSION") version = value;
      if (key === "UID") uid = text(value).trim();
      if (key === "FN" && !details.name.full) {
        details.name.full = text(value);
        const language = /(?:^|;)language="?([a-z0-9-]+)"?(?:;|$)/i.exec(parameters.join(";"))?.[1];
        if (language) {
          try { details.name.language = Intl.getCanonicalLocales(language)[0]; }
          catch { invalid("The language of the contact name is not a valid language tag."); }
        }
      }
      if (key === "N") [details.name.family, details.name.given, details.name.middle, details.name.prefix, details.name.suffix] = values;
      if (key === "EMAIL") details.emails!.push(text(value).replace(/^mailto:/i, ""));
      if (key === "TEL") {
        const type: PhoneNumber["kind"] = /cell|mobile/.test(params) ? "mobile" : /home/.test(params) ? "home" : /work/.test(params) ? "work" : /fax/.test(params) ? "fax" : "other";
        details.phones!.push({ value: text(value).replace(/^tel:/i, "").replace(/;ext=(\d+)$/i, " ext $1"), kind: type });
      }
      if (key === "ADR") {
        const [box, extended, street, locality, region, postalCode, country] = values;
        const code = /(?:^|;)cc="?([a-z]{2})"?(?:;|$)/i.exec(params)?.[1] ?? country;
        if (!code || !/^[a-z]{2}$/i.test(code)) invalid("A vCard address needs an ISO two-letter country or CC parameter.");
        const address: PostalAddress = { country: code, lines: [box, extended, ...(street ?? "").split("\n")].filter(Boolean), locality, region, postalCode };
        details.addresses!.push(address);
      }
      if (key === "BDAY") {
        const date = /^(?:(\d{4})-?|--)(\d\d)-?(\d\d)$/.exec(value);
        if (!date) invalid("Use a birthday with a month, a day and an optional year.");
        details.birthday = { month: Number(date![2]), day: Number(date![3]), ...(date![1] && { year: Number(date![1]) }) };
      }
      if (key === "ORG" && !details.company) {
        const org = values[0]?.trim();
        if (org) details.company = org;
      }
      if (key === "TITLE" && !details.title) {
        const titleVal = text(value).trim();
        if (titleVal) details.title = titleVal;
      }
      if (key === "NOTE" && !details.notes) {
        const noteVal = text(value).trim();
        if (noteVal) details.notes = noteVal;
      }
      if (key === "CATEGORIES") {
        for (const cat of parts(value, ",").map(v => text(v).trim()).filter(Boolean)) categories.push(cat);
      }
    }
    if (version !== "2.1" && version !== "3.0" && version !== "4.0") invalid("Choose a vCard 2.1, 3.0 or 4.0 contact file.");
    if (uid && uid.length > 256) invalid("The source UID is too long.");
    entries.push({ source: uid || createHash("sha256").update(fields!.join("\n")).digest("hex"), details, categories });
    fields = undefined;
  }
  if (fields || !entries.length) invalid("The contact file is empty or incomplete.");
  return entries;
}

const escapeVCardText = (value: string) =>
  value.replace(/\\/g, "\\\\").replace(/\r\n|\r|\n/g, "\\n").replace(/;/g, "\\;").replace(/,/g, "\\,");

const foldLine = (line: string): string => {
  // RFC 6350 section 3.2: lines SHOULD be folded at 75 octets using CRLF + space.
  const bytes = Buffer.from(line, "utf8");
  if (bytes.length <= 75) return line;
  const out: string[] = [];
  let current = "";
  let currentBytes = 0;
  for (const ch of line) {
    const chBytes = Buffer.byteLength(ch, "utf8");
    const max = out.length === 0 ? 75 : 74;
    if (currentBytes + chBytes > max) {
      out.push(current);
      current = ch;
      currentBytes = chBytes;
    } else {
      current += ch;
      currentBytes += chBytes;
    }
  }
  if (current) out.push(current);
  return out.join("\r\n ");
};

const pad2 = (n: number) => String(n).padStart(2, "0");

/** Serializes one contact (personal or shared external) as RFC 6350 vCard 4.0 text. */
export function writeVCard(
  contact: Pick<Contact | SharedExternalContact, "id" | "version" | "name" | "emails" | "phones" | "addresses" | "company" | "title" | "notes"> & {
    birthday?: Contact["birthday"]; photo?: string; starred?: boolean; extraFields?: Contact["extraFields"];
    labelIds?: string[];
  },
  labelNamesById?: ReadonlyMap<string, string>,
): string {
  const lines: string[] = ["BEGIN:VCARD", "VERSION:4.0"];
  lines.push(`UID:${escapeVCardText(contact.id)}`);
  const fnParam = contact.name.language ? `;LANGUAGE=${contact.name.language}` : "";
  lines.push(`FN${fnParam}:${escapeVCardText(contact.name.full)}`);
  const nParts = [
    contact.name.family ?? "",
    contact.name.given ?? "",
    contact.name.middle ?? "",
    contact.name.prefix ?? "",
    contact.name.suffix ?? "",
  ].map(escapeVCardText);
  lines.push(`N:${nParts.join(";")}`);
  if (contact.company) lines.push(`ORG:${escapeVCardText(contact.company)}`);
  if (contact.title) lines.push(`TITLE:${escapeVCardText(contact.title)}`);
  for (const email of contact.emails) lines.push(`EMAIL:${escapeVCardText(email)}`);
  for (const phone of contact.phones) {
    const typeParam = phone.kind === "mobile" ? ";TYPE=cell" : phone.kind ? `;TYPE=${phone.kind}` : "";
    lines.push(`TEL${typeParam}:${escapeVCardText(phone.value)}`);
  }
  for (const adr of contact.addresses) {
    const street = adr.lines.join("\n");
    const kindParam = adr.kind ? `;TYPE=${adr.kind}` : "";
    const ccParam = `;CC=${adr.country.toUpperCase()}`;
    const fields = ["", "", street, adr.locality ?? "", adr.region ?? "", adr.postalCode ?? "", adr.country.toUpperCase()].map(escapeVCardText);
    lines.push(`ADR${kindParam}${ccParam}:${fields.join(";")}`);
  }
  if (contact.birthday) {
    const b = contact.birthday;
    const formatted = b.year ? `${String(b.year).padStart(4, "0")}${pad2(b.month)}${pad2(b.day)}` : `--${pad2(b.month)}${pad2(b.day)}`;
    lines.push(`BDAY:${formatted}`);
  }
  if (contact.photo) lines.push(`PHOTO:${contact.photo}`);
  if (contact.starred) lines.push("X-OWS-STARRED:1");
  for (const field of contact.extraFields ?? []) lines.push(`X-OWS-FIELD:${escapeVCardText(field.label)};${escapeVCardText(field.value)}`);
  if (contact.notes) lines.push(`NOTE:${escapeVCardText(contact.notes)}`);
  if (contact.labelIds?.length && labelNamesById) {
    const cats = contact.labelIds.map(id => labelNamesById.get(id)).filter((v): v is string => Boolean(v));
    if (cats.length) lines.push(`CATEGORIES:${cats.map(escapeVCardText).join(",")}`);
  }
  lines.push("END:VCARD");
  return lines.map(foldLine).join("\r\n") + "\r\n";
}

export function writeVCards(
  contacts: (Pick<Contact | SharedExternalContact, "id" | "version" | "name" | "emails" | "phones" | "addresses" | "company" | "title" | "notes"> & {
    birthday?: Contact["birthday"]; photo?: string; starred?: boolean; extraFields?: Contact["extraFields"];
    labelIds?: string[];
  })[],
  labelNamesById?: ReadonlyMap<string, string>,
): string {
  return contacts.map(c => writeVCard(c, labelNamesById)).join("");
}
