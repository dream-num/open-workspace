import { administrationLeftOut, type CapabilityDefinition, type JsonSchema } from "./capability.ts";
import type { EventDefinition } from "./event.ts";
import { workspaceRoles } from "./organization.ts";

/*
 * Bulk CSV user onboarding and updates (BP31):
 * supports dry-run preview and transactional batch apply for creating and updating organization members,
 * titles, department paths (Google-style `/Sales/East`), groups, roles, and active/suspended states with
 * per-row validation, size/row limits, and CSV formula-injection defense.
 */

export const CSV_IMPORT_MAX_BYTES = 2 * 1024 * 1024;
export const CSV_IMPORT_MAX_ROWS = 1000;

export const csvImportRowActions = ["create", "update", "suspend", "reactivate", "unchanged", "error"] as const;
export type CsvImportRowAction = (typeof csvImportRowActions)[number];

export interface MemberCsvImportInput {
  csv: string;
  dryRun?: boolean;
  createDepartments?: boolean;
  createGroups?: boolean;
}

export interface MemberCsvImportRowResult {
  row: number;
  email: string;
  name?: string;
  action: CsvImportRowAction;
  userId?: string;
  changes: string[];
  error?: string;
}

export interface MemberCsvImportResult {
  dryRun: boolean;
  totalRows: number;
  created: number;
  updated: number;
  suspended: number;
  reactivated: number;
  unchanged: number;
  errors: number;
  departmentsCreated: string[];
  groupsCreated: string[];
  rows: MemberCsvImportRowResult[];
}

/**
 * Checks whether a CSV cell value could trigger spreadsheet formula injection (`=`, `@`, `\t`, `\r`, or
 * `+`/`-` formulas). Returns true when unsafe.
 */
export function isFormulaInjectionRisk(value: string): boolean {
  if (!value) return false;
  const first = value[0];
  if (first === "=" || first === "@" || first === "\t" || first === "\r") return true;
  if ((first === "+" || first === "-") && value.length > 1) return true;
  return false;
}

/**
 * Parses RFC 4180 CSV text (including UTF-8 BOM, CRLF/LF newlines, and quoted fields with escaped `""`).
 * Returns header names (normalized lowercase, trimmed) and rows of cell strings, or an error string.
 */
export function parseCsvTable(input: string): { headers: string[]; rows: string[][] } | { error: string } {
  const text = input.startsWith("\uFEFF") ? input.slice(1) : input;
  const records: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === "\"") {
        if (text[i + 1] === "\"") {
          cell += "\"";
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }
    if (ch === "\"") {
      if (cell.length > 0) return { error: "Unexpected quote inside unquoted CSV field." };
      inQuotes = true;
    } else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(cell);
      cell = "";
      if (row.some((entry) => entry.trim().length > 0)) records.push(row);
      row = [];
    } else {
      cell += ch;
    }
  }
  if (inQuotes) return { error: "Unterminated quoted field in CSV." };
  row.push(cell);
  if (row.some((entry) => entry.trim().length > 0)) records.push(row);
  if (records.length === 0) return { error: "CSV must include a header row and at least one data row." };
  const headers = records[0].map((header) => header.trim().toLowerCase().replace(/[\s-]+/g, "_"));
  return { headers, rows: records.slice(1) };
}

const rowResultSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["row", "email", "action", "changes"],
  properties: {
    row: { type: "integer", minimum: 1 },
    email: { type: "string" },
    name: { type: "string" },
    action: { type: "string", enum: [...csvImportRowActions] },
    userId: { type: "string" },
    changes: { type: "array", items: { type: "string" } },
    error: { type: "string" },
  },
};

export const memberCsvImportCapability: CapabilityDefinition = {
  id: "organization.member.import.csv",
  version: 1,
  module: "organization",
  kind: "command",
  effect: "write",
  idempotent: true,
  openWorld: false,
  administrative: true,
  audited: true,
  execution: "inline",
  channels: ["http", "cli"],
  leftOut: administrationLeftOut,
  requires: { scopes: ["write"] },
  acts: [{ act: "import", resource: "organization.member", reaches: ["people"] }],
  description: `Bulk onboard and update organization members from CSV (columns: email, name, role [${workspaceRoles.join(", ")}], status [active/suspended], title, department, groups, employee_id, cost_center, manager_email). Use dryRun: true to preview exact creates, updates, suspensions, and per-row errors without mutating the database. Enforces row/size caps, CSV formula-injection safety, and last-owner protection.`,
  input: {
    type: "object",
    additionalProperties: false,
    required: ["csv"],
    properties: {
      csv: { type: "string", minLength: 1, maxLength: CSV_IMPORT_MAX_BYTES, description: "RFC 4180 CSV content with header row." },
      dryRun: { type: "boolean", description: "When true, validates and previews changes without modifying the database (default true)." },
      createDepartments: { type: "boolean", description: "When true, creates missing department paths referenced in the CSV (default true)." },
      createGroups: { type: "boolean", description: "When true, creates missing groups referenced in the CSV (default true)." },
    },
  },
  output: {
    type: "object",
    additionalProperties: false,
    required: ["dryRun", "totalRows", "created", "updated", "suspended", "reactivated", "unchanged", "errors", "departmentsCreated", "groupsCreated", "rows"],
    properties: {
      dryRun: { type: "boolean" },
      totalRows: { type: "integer" },
      created: { type: "integer" },
      updated: { type: "integer" },
      suspended: { type: "integer" },
      reactivated: { type: "integer" },
      unchanged: { type: "integer" },
      errors: { type: "integer" },
      departmentsCreated: { type: "array", items: { type: "string" } },
      groupsCreated: { type: "array", items: { type: "string" } },
      rows: { type: "array", items: rowResultSchema },
    },
  },
};

export const memberCsvImportedEvent: EventDefinition = {
  type: "organization.member.imported",
  version: 1,
  resource: "organization.member",
  description: "An organization administrator applied a bulk CSV member import.",
  data: {
    type: "object",
    additionalProperties: false,
    required: ["totalRows", "created", "updated", "suspended", "reactivated", "errors"],
    properties: {
      totalRows: { type: "integer" },
      created: { type: "integer" },
      updated: { type: "integer" },
      suspended: { type: "integer" },
      reactivated: { type: "integer" },
      errors: { type: "integer" },
    },
  },
};
