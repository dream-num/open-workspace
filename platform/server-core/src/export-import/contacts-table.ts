import { createHash } from "node:crypto";
import { WorkspaceError } from "@open-workspace/core/errors";
import { EXPORT_IMPORT_MAX_CONTACTS_PER_FILE } from "@open-workspace/core/export-import";

/*
 * Feishu, DingTalk, Google, and Outlook tabular address-book parser (CSV & XLSX rows) with OWASP
 * spreadsheet formula-injection neutralization (BP53).
 */

export const MAX_CONTACTS_CSV_BYTES = 10 * 1024 * 1024;
const FORMULA_TRIGGER = /^[ \t\r\n\u0000-\u001F]*[=+\-@]|^[\t\r]/;
const SAFE_INTERNATIONAL_PHONE = /^\+[0-9][0-9\s().-]{2,30}$/;
const EMAIL_RE = /^[^\s@=+\-][^\s@]*@[^\s@]+\.[^\s@]+$/;

export interface ParsedTableContact {
  source: string;
  name: {
    full: string;
    given?: string;
    middle?: string;
    family?: string;
    prefix?: string;
    suffix?: string;
  };
  emails: string[];
  phones: { value: string; kind: "mobile" | "work" | "home" | "fax" | "other" }[];
  company?: string;
  title?: string;
  notes?: string;
  labels: string[];
  birthday?: { year?: number; month: number; day: number };
}

/**
 * Neutralizes OWASP CSV/spreadsheet formula injection (`=`, `+`, `-`, `@`, leading `\t`/`\r`,
 * including after leading whitespace/control characters) by prefixing with a single apostrophe `'`.
 * Already-neutralized cells starting with `'=` / `'+` / `'-` / `'@` are preserved safely.
 */
export function neutralizeFormulaCell(raw: string | undefined | null, options: { allowPhonePlus?: boolean } = {}): string {
  if (raw === undefined || raw === null) return "";
  const trimmed = String(raw).replaceAll("\0", "").trim();
  if (!trimmed) return "";
  if (options.allowPhonePlus && SAFE_INTERNATIONAL_PHONE.test(trimmed)) {
    return trimmed;
  }
  if (FORMULA_TRIGGER.test(trimmed)) {
    return `'${trimmed}`;
  }
  return trimmed;
}

/** Parses RFC 4180 CSV text into rows of string cells in strictly linear time. */
export function parseCsvRows(input: string, maxRows = EXPORT_IMPORT_MAX_CONTACTS_PER_FILE + 1): string[][] {
  if (Buffer.byteLength(input, "utf8") > MAX_CONTACTS_CSV_BYTES) {
    throw new WorkspaceError("invalid_input", `CSV file exceeds maximum allowed size (${MAX_CONTACTS_CSV_BYTES / (1024 * 1024)} MiB).`);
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
      if (ch === "\"") {
        if (source[i + 1] === "\"") {
          cell += "\"";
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
    if (ch === "\"" && cell.length === 0) {
      quoted = true;
      i += 1;
    } else if (ch === ",") {
      row.push(cell);
      cell = "";
      i += 1;
    } else if (ch === "\r" || ch === "\n") {
      row.push(cell);
      cell = "";
      if (row.some((col) => col.trim().length > 0)) {
        if (rows.length >= maxRows) {
          throw new WorkspaceError("invalid_input", `CSV file exceeds maximum limit of ${maxRows - 1} rows.`);
        }
        rows.push(row);
      }
      row = [];
      i += ch === "\r" && source[i + 1] === "\n" ? 2 : 1;
    } else {
      cell += ch;
      i += 1;
    }
  }
  if (quoted) throw new WorkspaceError("invalid_input", "The CSV file contains an unterminated quoted field.");
  row.push(cell);
  if (row.some((col) => col.trim().length > 0)) {
    if (rows.length >= maxRows) {
      throw new WorkspaceError("invalid_input", `CSV file exceeds maximum limit of ${maxRows - 1} rows.`);
    }
    rows.push(row);
  }
  return rows;
}

const NAME_HEADERS = new Set([
  "name", "full name", "display name", "first name", "given name", "contact name",
  "\u59d3\u540d", "\u540d\u5b57", "\u6210\u5458\u59d3\u540d", "\u5458\u5de5\u59d3\u540d", "\u8054\u7cfb\u4eba", "\u8054\u7cfb\u4eba\u59d3\u540d",
]);

const SECONDARY_CONTACT_HEADERS = new Set([
  "email", "e-mail", "email address", "e-mail address", "work email", "e-mail 1 - value",
  "\u90ae\u7bb1", "\u5de5\u4f5c\u90ae\u7bb1", "\u4f01\u4e1a\u90ae\u7bb1", "\u7535\u5b50\u90ae\u7bb1", "\u4e2a\u4eba\u90ae\u7bb1",
  "mobile", "mobile phone", "phone", "work phone", "business phone", "phone 1 - value", "cell",
  "\u624b\u673a\u53f7", "\u624b\u673a", "\u624b\u673a\u53f7\u7801", "\u8054\u7cfb\u7535\u8bdd", "\u7535\u8bdd", "\u5de5\u4f5c\u7535\u8bdd",
  "department", "dept", "department name", "\u90e8\u95e8", "\u90e8\u95e8\u540d\u79f0", "\u6240\u5c5e\u90e8\u95e8",
  "title", "job title", "position", "organization title", "organization 1 - title", "\u804c\u4f4d", "\u5c97\u4f4d", "\u804c\u52a1",
  "organization", "company", "organization name", "organization 1 - name", "\u516c\u53f8", "\u4f01\u4e1a", "\u7ec4\u7ec7", "\u516c\u53f8\u540d\u79f0",
]);

function normalizeHeader(header: string): string {
  return header.replace(/^\uFEFF/, "").trim().toLowerCase().replace(/\s+/g, " ");
}

/**
 * Heuristic detector: returns true when a spreadsheet/CSV header row clearly represents
 * a Google, Outlook, Feishu, or DingTalk address book table (at least one name column AND
 * at least one contact attribute column such as email, mobile/phone, department, title, or organization).
 */
export function looksLikeContactsTable(headers: readonly string[]): boolean {
  const normalized = headers.map(normalizeHeader);
  const hasName = normalized.some((h) => NAME_HEADERS.has(h));
  let secondaryCount = 0;
  for (const h of normalized) {
    if (SECONDARY_CONTACT_HEADERS.has(h)) secondaryCount++;
  }
  return (hasName && secondaryCount >= 1) || secondaryCount >= 3;
}

function parseBirthday(raw: string): ParsedTableContact["birthday"] {
  const cleaned = raw.trim();
  if (!cleaned) return undefined;
  const iso = /^(?:(\d{4})-|--)(\d{1,2})-(\d{1,2})$/.exec(cleaned);
  if (iso) {
    const month = Number(iso[2]);
    const day = Number(iso[3]);
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      return { month, day, ...(iso[1] ? { year: Number(iso[1]) } : {}) };
    }
  }
  const slash = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(cleaned);
  if (slash) {
    const month = Number(slash[1]);
    const day = Number(slash[2]);
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      return { month, day, year: Number(slash[3]) };
    }
  }
  return undefined;
}

/**
 * Parses tabular rows (from CSV or XLSX) into normalized contact entries with OWASP CSV formula neutralization.
 */
export function parseContactsTable(
  rows: readonly (readonly string[])[],
  options: { maxContacts?: number } = {},
): { entries: ParsedTableContact[]; warnings: string[] } {
  const maxContacts = options.maxContacts ?? EXPORT_IMPORT_MAX_CONTACTS_PER_FILE;
  if (rows.length < 2) {
    throw new WorkspaceError("invalid_input", "The address book table must contain a header row and at least one contact row.");
  }
  if (rows.length - 1 > maxContacts) {
    throw new WorkspaceError("invalid_input", `Import at most ${maxContacts} contacts per file.`);
  }

  const headers = rows[0].map(normalizeHeader);
  const index = new Map<string, number>();
  headers.forEach((h, idx) => {
    if (h && !index.has(h)) index.set(h, idx);
  });

  const rawField = (row: readonly string[], ...names: string[]): string => {
    for (const name of names) {
      const idx = index.get(name.toLowerCase());
      if (idx !== undefined && row[idx] !== undefined) {
        const val = String(row[idx]).replaceAll("\0", "").trim();
        if (val) return val;
      }
    }
    return "";
  };

  const textField = (row: readonly string[], ...names: string[]): string =>
    neutralizeFormulaCell(rawField(row, ...names));

  const entries: ParsedTableContact[] = [];
  const warnings: string[] = [];

  for (let r = 1; r < rows.length; r++) {
    const row = rows[r];
    if (!row.some((cell) => String(cell ?? "").trim().length > 0)) continue;

    const given = textField(row, "first name", "given name", "\u540d");
    const middle = textField(row, "middle name", "additional name");
    const family = textField(row, "last name", "family name", "\u59d3");
    const prefix = textField(row, "name prefix");
    const suffix = textField(row, "name suffix", "suffix");
    const explicitFull = textField(
      row,
      "name", "full name", "display name", "contact name",
      "\u59d3\u540d", "\u540d\u5b57", "\u6210\u5458\u59d3\u540d", "\u5458\u5de5\u59d3\u540d", "\u8054\u7cfb\u4eba", "\u8054\u7cfb\u4eba\u59d3\u540d",
    );
    const full = explicitFull || [prefix, given, middle, family, suffix].filter(Boolean).join(" ");

    const emails: string[] = [];
    const seenEmails = new Set<string>();
    for (const col of [
      "e-mail 1 - value", "e-mail 2 - value", "e-mail 3 - value",
      "e-mail address", "e-mail 2 address", "e-mail 3 address",
      "email", "e-mail", "email address", "work email",
      "\u90ae\u7bb1", "\u5de5\u4f5c\u90ae\u7bb1", "\u4f01\u4e1a\u90ae\u7bb1", "\u7535\u5b50\u90ae\u7bb1", "\u4e2a\u4eba\u90ae\u7bb1",
    ]) {
      const val = rawField(row, col);
      if (!val) continue;
      for (const piece of val.split(/\s*:::\s*|[;,]/).map((s) => s.trim()).filter(Boolean)) {
        // Drop formula-injected or syntactically invalid email values safely.
        if (FORMULA_TRIGGER.test(piece) || !EMAIL_RE.test(piece)) {
          warnings.push(`Row ${r + 1}: skipped invalid email value.`);
          continue;
        }
        const lower = piece.toLowerCase();
        if (!seenEmails.has(lower)) {
          seenEmails.add(lower);
          emails.push(piece);
        }
      }
    }

    const phones: ParsedTableContact["phones"] = [];
    const seenPhones = new Set<string>();
    const pushPhone = (rawVal: string, kind: ParsedTableContact["phones"][number]["kind"]) => {
      if (!rawVal) return;
      for (const piece of rawVal.split(/\s*:::\s*|[;,]/).map((s) => s.trim()).filter(Boolean)) {
        const safe = neutralizeFormulaCell(piece, { allowPhonePlus: true });
        if (!safe || seenPhones.has(safe)) continue;
        seenPhones.add(safe);
        phones.push({ value: safe, kind });
      }
    };

    const gPhone1Type = rawField(row, "phone 1 - type").toLowerCase();
    pushPhone(
      rawField(row, "phone 1 - value"),
      gPhone1Type.includes("mobile") || gPhone1Type.includes("cell") ? "mobile"
        : gPhone1Type.includes("work") ? "work"
          : gPhone1Type.includes("home") ? "home" : "other",
    );
    const gPhone2Type = rawField(row, "phone 2 - type").toLowerCase();
    pushPhone(
      rawField(row, "phone 2 - value"),
      gPhone2Type.includes("mobile") || gPhone2Type.includes("cell") ? "mobile"
        : gPhone2Type.includes("work") ? "work"
          : gPhone2Type.includes("home") ? "home" : "other",
    );
    pushPhone(rawField(row, "mobile", "mobile phone", "cell", "\u624b\u673a\u53f7", "\u624b\u673a", "\u624b\u673a\u53f7\u7801"), "mobile");
    pushPhone(rawField(row, "business phone", "work phone", "\u5de5\u4f5c\u7535\u8bdd", "\u5ea7\u673a"), "work");
    pushPhone(rawField(row, "home phone"), "home");
    pushPhone(rawField(row, "business fax", "home fax"), "fax");
    pushPhone(rawField(row, "phone", "primary phone", "other phone", "\u8054\u7cfb\u7535\u8bdd", "\u7535\u8bdd"), "other");

    const company = textField(
      row,
      "organization name", "organization 1 - name", "organization", "company",
      "\u516c\u53f8", "\u4f01\u4e1a", "\u7ec4\u7ec7", "\u5355\u4f4d", "\u516c\u53f8\u540d\u79f0",
    );
    const title = textField(
      row,
      "organization title", "organization 1 - title", "job title", "title", "position",
      "\u804c\u4f4d", "\u5c97\u4f4d", "\u804c\u52a1", "\u5934\u8854",
    );
    const department = textField(
      row,
      "department", "dept", "department name",
      "\u90e8\u95e8", "\u90e8\u95e8\u540d\u79f0", "\u6240\u5c5e\u90e8\u95e8",
    );
    const notesRaw = textField(row, "notes", "note", "remark", "remarks", "\u5907\u6ce8", "\u8bf4\u660e");
    const birthday = parseBirthday(rawField(row, "birthday", "\u751f\u65e5"));

    const labels: string[] = [];
    const seenLabels = new Set<string>();
    const addLabel = (rawLabel: string) => {
      const safe = neutralizeFormulaCell(rawLabel).slice(0, 100);
      if (!safe) return;
      const lower = safe.toLowerCase();
      if (lower === "* mycontacts" || lower === "*mycontacts") return;
      if (!seenLabels.has(lower)) {
        seenLabels.add(lower);
        labels.push(safe);
      }
    };
    if (department) {
      for (const piece of department.split(/[;,]/).map((s) => s.trim()).filter(Boolean)) {
        addLabel(piece);
      }
    }
    const rawGroups = rawField(row, "group membership", "labels", "categories", "\u6807\u7b7e", "\u5206\u7ec4");
    if (rawGroups) {
      for (const piece of rawGroups.split(/\s*:::\s*|[;,]/).map((s) => s.trim()).filter(Boolean)) {
        addLabel(piece);
      }
    }

    const displayName = full || emails[0] || "";
    if (!displayName) {
      warnings.push(`Row ${r + 1}: skipped row missing both contact name and email address.`);
      continue;
    }

    const notes = department && !notesRaw
      ? `Department: ${department}`
      : department && notesRaw
        ? `${notesRaw}\nDepartment: ${department}`
        : notesRaw || undefined;

    const source = createHash("sha256")
      .update(JSON.stringify([displayName.toLowerCase(), emails.map((e) => e.toLowerCase()).sort(), phones.map((p) => p.value)]))
      .digest("hex");

    entries.push({
      source,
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
      ...(company ? { company } : {}),
      ...(title ? { title } : {}),
      ...(notes ? { notes } : {}),
      ...(birthday ? { birthday } : {}),
      labels,
    });
  }

  return { entries, warnings };
}
