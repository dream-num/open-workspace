import { createHash } from "node:crypto";
import type { Contact, ContactChanges, ContactExportFormat, ContactImportCsvFormat, PhoneNumber, SharedExternalContact } from "@open-workspace/contacts-contracts";
import { WorkspaceError } from "@open-workspace/core/errors";

/*
 * Google CSV and Outlook CSV contact import/export (BP50; CNT-010):
 * - RFC 4180 CSV parser with quoted fields, escaped quotes, embedded newlines, BOM stripping
 * - Auto-detection of Google Contacts CSV vs Outlook CSV headers
 * - Bounded size (512 KiB max) and row count (500 rows max)
 * - Formula-injection neutralization on export (`=`, `+`, `-`, `@`, `\t`, `\r` prefixed with `'`)
 */

export const MAX_CSV_BYTES = 512 * 1024;
export const MAX_CSV_ROWS = 500;

const invalid = (reason: string): never => { throw new WorkspaceError("invalid_input", reason); };

const FORMULA_TRIGGER = /^[ \t\r\n\u0000-\u001F]*[=+\-@]|^[\t\r]/;

/** Neutralizes spreadsheet formula injection (OWASP CSV injection, including leading whitespace) and quotes per RFC 4180. */
export function safeCsvCell(value: string | undefined | null): string {
  let text = value === undefined || value === null ? "" : String(value);
  if (FORMULA_TRIGGER.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

/** Parses RFC 4180 CSV into rows of string cells. */
export function parseCsv(input: string): string[][] {
  if (Buffer.byteLength(input, "utf8") > MAX_CSV_BYTES) {
    invalid(`Choose a CSV file of ${MAX_CSV_BYTES / 1024} KiB or less.`);
  }
  const source = input.replace(/^\uFEFF/, "");
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  let i = 0;

  while (i < source.length) {
    const ch = source[i];
    if (quoted) {
      if (ch === '"') {
        if (source[i + 1] === '"') {
          cell += '"';
          i += 2;
        } else {
          quoted = false;
          i += 1;
        }
      } else {
        cell += ch;
        i += 1;
      }
      continue;
    }
    if (ch === '"' && cell.length === 0) {
      quoted = true;
      i += 1;
    } else if (ch === ",") {
      row.push(cell);
      cell = "";
      i += 1;
    } else if (ch === "\r" || ch === "\n") {
      row.push(cell);
      cell = "";
      if (row.some(col => col.trim().length > 0)) rows.push(row);
      row = [];
      i += ch === "\r" && source[i + 1] === "\n" ? 2 : 1;
    } else {
      cell += ch;
      i += 1;
    }
  }
  if (quoted) invalid("The CSV file contains an unterminated quoted field.");
  row.push(cell);
  if (row.some(col => col.trim().length > 0)) rows.push(row);
  return rows;
}

export interface ParsedCsvContact {
  source: string;
  details: ContactChanges;
  labels: string[];
}

function parseBirthday(raw: string): ContactChanges["birthday"] {
  const cleaned = raw.trim();
  if (!cleaned) return undefined;
  const iso = /^(?:(\d{4})-|--)(\d{1,2})-(\d{1,2})$/.exec(cleaned);
  if (iso) {
    return { month: Number(iso[2]), day: Number(iso[3]), ...(iso[1] ? { year: Number(iso[1]) } : {}) };
  }
  const slash = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(cleaned);
  if (slash) {
    return { month: Number(slash[1]), day: Number(slash[2]), year: Number(slash[3]) };
  }
  return undefined;
}

function unquoteNeutralized(value: string): string {
  // Strip single leading apostrophe only if it was neutralizing a formula character on a previous export.
  if (value.startsWith("'") && value.length > 1 && FORMULA_TRIGGER.test(value.slice(1))) {
    return value.slice(1);
  }
  return value;
}

export function readCsvContacts(input: string, format: ContactImportCsvFormat = "auto"): {
  detected: "google_csv" | "outlook_csv";
  entries: ParsedCsvContact[];
} {
  const rows = parseCsv(input);
  if (rows.length < 2) invalid("The CSV file must contain a header row and at least one contact.");
  if (rows.length - 1 > MAX_CSV_ROWS) invalid(`Import at most ${MAX_CSV_ROWS} contacts per CSV file.`);

  const headers = rows[0].map(h => h.trim());
  const index = new Map<string, number>();
  headers.forEach((h, idx) => { const key = h.toLowerCase(); if (!index.has(key)) index.set(key, idx); });

  const hasGoogle = index.has("e-mail 1 - value") || index.has("phone 1 - value") || index.has("organization name") || index.has("group membership");
  const hasOutlook = index.has("e-mail address") || index.has("business phone") || index.has("company") || index.has("job title");
  const detected: "google_csv" | "outlook_csv" = format === "google_csv" ? "google_csv"
    : format === "outlook_csv" ? "outlook_csv"
    : hasGoogle ? "google_csv"
    : hasOutlook ? "outlook_csv"
    : "google_csv";

  const field = (row: string[], ...names: string[]): string => {
    for (const name of names) {
      const idx = index.get(name.toLowerCase());
      if (idx !== undefined && row[idx] !== undefined) {
        const val = unquoteNeutralized(row[idx].trim()).trim();
        if (val) return val;
      }
    }
    return "";
  };

  const entries: ParsedCsvContact[] = [];
  for (let r = 1; r < rows.length; r++) {
    const row = rows[r];
    const given = field(row, "First Name", "Given Name");
    const middle = field(row, "Middle Name", "Additional Name");
    const family = field(row, "Last Name", "Family Name");
    const prefix = field(row, "Name Prefix", "Title");
    const suffix = field(row, "Name Suffix", "Suffix");
    const explicitFull = field(row, "Name", "Full Name", "Display Name");
    const full = explicitFull || [prefix, given, middle, family, suffix].filter(Boolean).join(" ");

    const emails: string[] = [];
    for (const col of [
      "E-mail 1 - Value", "E-mail 2 - Value", "E-mail 3 - Value",
      "E-mail Address", "E-mail 2 Address", "E-mail 3 Address",
      "Email", "Email Address",
    ]) {
      const val = field(row, col);
      if (val) {
        for (const piece of val.split(/\s*:::\s*/).map(s => s.trim()).filter(Boolean)) emails.push(piece);
      }
    }

    const phones: PhoneNumber[] = [];
    const pushPhone = (val: string, kind: PhoneNumber["kind"]) => {
      if (!val) return;
      for (const piece of val.split(/\s*:::\s*/).map(s => s.trim()).filter(Boolean)) phones.push({ value: piece, kind });
    };
    const gPhone1Type = field(row, "Phone 1 - Type").toLowerCase();
    pushPhone(field(row, "Phone 1 - Value"), gPhone1Type.includes("mobile") || gPhone1Type.includes("cell") ? "mobile" : gPhone1Type.includes("work") ? "work" : gPhone1Type.includes("home") ? "home" : "other");
    const gPhone2Type = field(row, "Phone 2 - Type").toLowerCase();
    pushPhone(field(row, "Phone 2 - Value"), gPhone2Type.includes("mobile") || gPhone2Type.includes("cell") ? "mobile" : gPhone2Type.includes("work") ? "work" : gPhone2Type.includes("home") ? "home" : "other");
    pushPhone(field(row, "Mobile Phone"), "mobile");
    pushPhone(field(row, "Business Phone"), "work");
    pushPhone(field(row, "Home Phone"), "home");
    pushPhone(field(row, "Business Fax", "Home Fax"), "fax");
    pushPhone(field(row, "Phone", "Primary Phone", "Other Phone"), "other");

    const company = field(row, "Organization Name", "Organization 1 - Name", "Company");
    const title = field(row, "Organization Title", "Organization 1 - Title", "Job Title");
    const notes = field(row, "Notes");
    const birthday = parseBirthday(field(row, "Birthday"));

    const labels: string[] = [];
    const rawGroups = field(row, "Group Membership", "Labels", "Categories");
    if (rawGroups) {
      for (const piece of rawGroups.split(/\s*:::\s*|[;,]/).map(s => s.trim()).filter(Boolean)) {
        if (piece.toLowerCase() === "* mycontacts" || piece.toLowerCase() === "*mycontacts") continue;
        labels.push(piece);
      }
    }

    const displayName = full || emails[0] || "";
    if (!displayName) invalid(`Row ${r + 1} is missing a contact name or email address.`);

    const extraFields = [];
    for (let n = 1; n <= 32; n++) {
      const label = field(row, `Custom Field ${n} - Type`), value = field(row, `Custom Field ${n} - Value`);
      if (label && value) extraFields.push({ label, value });
    }
    const details: ContactChanges = {
      ...(extraFields.length && { extraFields }),
      name: {
        full: displayName,
        ...(given ? { given } : {}),
        ...(middle ? { middle } : {}),
        ...(family ? { family } : {}),
        ...(prefix ? { prefix } : {}),
        ...(suffix ? { suffix } : {}),
      },
      emails,
      phones,
      addresses: [],
      ...(company ? { company } : {}),
      ...(title ? { title } : {}),
      ...(notes ? { notes } : {}),
      ...(birthday ? { birthday } : {}),
    };

    const source = createHash("sha256").update(JSON.stringify([displayName.toLowerCase(), emails.map(e => e.toLowerCase()).sort(), phones.map(p => p.value)])).digest("hex");
    entries.push({ source, details, labels });
  }

  return { detected, entries };
}

type ExportableContact = Pick<Contact | SharedExternalContact, "id" | "name" | "emails" | "phones" | "addresses" | "company" | "title" | "notes"> & {
  birthday?: Contact["birthday"];
  extraFields?: Contact["extraFields"];
  labelIds?: string[];
};

const pad2 = (n: number) => String(n).padStart(2, "0");

function formatBirthdayCsv(b: Contact["birthday"]): string {
  if (!b) return "";
  return b.year ? `${String(b.year).padStart(4, "0")}-${pad2(b.month)}-${pad2(b.day)}` : `--${pad2(b.month)}-${pad2(b.day)}`;
}

export function writeGoogleCsv(contacts: ExportableContact[], labelNamesById?: ReadonlyMap<string, string>): string {
  const header = [
    "Name", "Given Name", "Additional Name", "Family Name", "Name Prefix", "Name Suffix",
    "Organization Name", "Organization Title", "Birthday", "Notes", "Group Membership",
    "E-mail 1 - Type", "E-mail 1 - Value", "E-mail 2 - Type", "E-mail 2 - Value",
    "Phone 1 - Type", "Phone 1 - Value", "Phone 2 - Type", "Phone 2 - Value",
  ];
  const customCount = contacts.reduce((max, row) => Math.max(max, row.extraFields?.length ?? 0), 0);
  for (let i = 1; i <= customCount; i++) header.push(`Custom Field ${i} - Type`, `Custom Field ${i} - Value`);
  const lines = [header.map(safeCsvCell).join(",")];
  for (const c of contacts) {
    const labels = (c.labelIds ?? []).map(id => labelNamesById?.get(id)).filter((v): v is string => Boolean(v));
    const groups = ["* myContacts", ...labels].join(" ::: ");
    const row = [
      c.name.full,
      c.name.given ?? "",
      c.name.middle ?? "",
      c.name.family ?? "",
      c.name.prefix ?? "",
      c.name.suffix ?? "",
      c.company ?? "",
      c.title ?? "",
      formatBirthdayCsv(c.birthday),
      c.notes ?? "",
      groups,
      c.emails[0] ? "Work" : "",
      c.emails[0] ?? "",
      c.emails[1] ? "Other" : "",
      c.emails[1] ?? "",
      c.phones[0]?.kind ?? (c.phones[0] ? "Mobile" : ""),
      c.phones[0]?.value ?? "",
      c.phones[1]?.kind ?? (c.phones[1] ? "Other" : ""),
      c.phones[1]?.value ?? "",
    ];
    for (let i = 0; i < customCount; i++) row.push(c.extraFields?.[i]?.label ?? "", c.extraFields?.[i]?.value ?? "");
    lines.push(row.map(safeCsvCell).join(","));
  }
  return lines.join("\r\n") + "\r\n";
}

export function writeOutlookCsv(contacts: ExportableContact[], labelNamesById?: ReadonlyMap<string, string>): string {
  const header = [
    "First Name", "Middle Name", "Last Name", "Title", "Suffix",
    "Company", "Job Title", "Birthday", "Notes", "Categories",
    "E-mail Address", "E-mail 2 Address", "E-mail 3 Address",
    "Mobile Phone", "Business Phone", "Home Phone", "Other Phone",
  ];
  const lines = [header.map(safeCsvCell).join(",")];
  for (const c of contacts) {
    const labels = (c.labelIds ?? []).map(id => labelNamesById?.get(id)).filter((v): v is string => Boolean(v));
    const mobile = c.phones.find(p => p.kind === "mobile")?.value ?? "";
    const work = c.phones.find(p => p.kind === "work")?.value ?? "";
    const home = c.phones.find(p => p.kind === "home")?.value ?? "";
    const other = c.phones.find(p => !p.kind || (p.kind !== "mobile" && p.kind !== "work" && p.kind !== "home"))?.value ?? "";
    const first = c.name.given ?? (c.name.family ? "" : c.name.full);
    const row = [
      first,
      c.name.middle ?? "",
      c.name.family ?? "",
      c.name.prefix ?? "",
      c.name.suffix ?? "",
      c.company ?? "",
      c.title ?? "",
      formatBirthdayCsv(c.birthday),
      c.notes ?? "",
      labels.join(";"),
      c.emails[0] ?? "",
      c.emails[1] ?? "",
      c.emails[2] ?? "",
      mobile,
      work,
      home,
      other,
    ];
    lines.push(row.map(safeCsvCell).join(","));
  }
  return lines.join("\r\n") + "\r\n";
}

export function exportMimeType(format: ContactExportFormat): { mimeType: string; extension: string } {
  if (format === "vcard") return { mimeType: "text/vcard; charset=utf-8", extension: "vcf" };
  return { mimeType: "text/csv; charset=utf-8", extension: "csv" };
}
