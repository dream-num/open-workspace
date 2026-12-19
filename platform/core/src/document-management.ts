import { WorkspaceError } from "./errors.ts";
import type { EventDefinition } from "./event.ts";

/*
 * Shared contracts for BP30 Document management (DOCM-001 to DOCM-004):
 * - Administrator control over document creation (`files.allowFileCreation`, `files.allowedCreationKinds`)
 * - Organization-defined classification labels and typed fields on files (`drive.label.*`, `drive.file.label.*`)
 * - Default branded documents and themes (`office.branding.*`)
 * - Organization template gallery (`office.template.org.*`)
 */

/* ---- DOCM-001: Document creation controls ---- */

export const CREATION_KINDS = ["doc", "smartdoc", "sheet", "slide", "base", "board", "pdf", "folder", "upload"] as const;
export type CreationKind = (typeof CREATION_KINDS)[number];

export const isCreationKind = (value: string): value is CreationKind =>
  (CREATION_KINDS as readonly string[]).includes(value);

export const CREATION_KIND_LABELS: Record<CreationKind, string> = {
  doc: "Docs",
  smartdoc: "Smart Docs",
  sheet: "Sheets",
  slide: "Slides",
  base: "Bases",
  board: "Boards",
  pdf: "PDF",
  folder: "Folder",
  upload: "File upload",
};

export interface CreationPolicy {
  allowFileCreation: boolean;
  allowedKinds: CreationKind[];
  allowSharedDriveCreation: boolean;
  reason?: string;
  disabledKinds: Record<string, string>;
}

export function normalizeCreationKinds(list: readonly string[]): CreationKind[] {
  const result: CreationKind[] = [];
  for (const item of list) {
    const trimmed = item.trim();
    if (!isCreationKind(trimmed)) {
      throw new WorkspaceError("invalid_input", `Unknown creation kind "${trimmed}". Allowed kinds are: ${CREATION_KINDS.join(", ")}.`);
    }
    if (!result.includes(trimmed)) result.push(trimmed);
  }
  return result;
}

/* ---- DOCM-002: Organization-defined classification labels and fields ---- */

export const LABEL_FIELD_TYPES = ["selection", "text", "integer", "date", "boolean"] as const;
export type LabelFieldType = (typeof LABEL_FIELD_TYPES)[number];

export const LABEL_COLOR_TOKENS = ["gray", "blue", "green", "yellow", "orange", "red", "purple"] as const;
export type LabelColorToken = (typeof LABEL_COLOR_TOKENS)[number];

export const MAX_LABEL_FIELDS = 20;
export const MAX_SELECTION_OPTIONS = 50;
export const MAX_LABEL_NAME = 80;
export const MAX_LABEL_DESCRIPTION = 400;
export const MAX_FIELD_NAME = 60;
export const MAX_TEXT_FIELD_VALUE = 500;

export interface LabelFieldOption {
  id: string;
  label: string;
  color?: LabelColorToken;
}

export interface LabelFieldDefinition {
  id: string;
  name: string;
  type: LabelFieldType;
  required?: boolean;
  options?: LabelFieldOption[];
}

export type LabelState = "active" | "archived";

/** Policy safeguards carried by a classification/sensitivity label (BP30 + BP52 section 4.2). */
export interface LabelPolicyRules {
  /** Refuses sharing files carrying this label with guests or users outside the organization. */
  noExternalSharing?: boolean;
  /** Refuses downloading, exporting, or printing files carrying this label. */
  noDownload?: boolean;
}

export interface LabelDefinition {
  id: string;
  name: string;
  description: string;
  color?: LabelColorToken;
  fields: LabelFieldDefinition[];
  rules?: LabelPolicyRules;
  state: LabelState;
  version: number;
  createdAt: number;
  createdBy: string;
  updatedAt: number;
  updatedBy: string;
}

export type LabelFieldValue = string | number | boolean;

export interface FileLabelSummary {
  labelId: string;
  labelName: string;
  color?: LabelColorToken;
  rules?: LabelPolicyRules;
  state: LabelState;
  values: Record<string, LabelFieldValue>;
  updatedAt: number;
  updatedBy: string;
}

export const FIELD_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,48}$/;
const ISO_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

export function isValidIsoDate(value: string): boolean {
  const match = ISO_DATE_PATTERN.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

export function slugifyLabelKey(raw: string, fallbackPrefix: string, index: number): string {
  const slug = raw.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 40);
  if (slug && FIELD_ID_PATTERN.test(slug)) return slug;
  return `${fallbackPrefix}_${index + 1}`;
}

export function validateLabelColor(color: unknown): LabelColorToken | undefined {
  if (color === undefined || color === null || color === "") return undefined;
  if (typeof color !== "string" || !(LABEL_COLOR_TOKENS as readonly string[]).includes(color)) {
    throw new WorkspaceError("invalid_input", `Label color must be one of: ${LABEL_COLOR_TOKENS.join(", ")}.`);
  }
  return color as LabelColorToken;
}

export function validateLabelRules(raw: unknown): LabelPolicyRules | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new WorkspaceError("invalid_input", "Label rules must be an object with boolean flags.");
  }
  const input = raw as Record<string, unknown>;
  const rules: LabelPolicyRules = {};
  if (input.noExternalSharing !== undefined) {
    if (typeof input.noExternalSharing !== "boolean") throw new WorkspaceError("invalid_input", "rules.noExternalSharing must be true or false.");
    if (input.noExternalSharing) rules.noExternalSharing = true;
  }
  if (input.noDownload !== undefined) {
    if (typeof input.noDownload !== "boolean") throw new WorkspaceError("invalid_input", "rules.noDownload must be true or false.");
    if (input.noDownload) rules.noDownload = true;
  }
  return Object.keys(rules).length ? rules : undefined;
}

export function validateLabelFields(rawFields: unknown): LabelFieldDefinition[] {
  if (rawFields === undefined) return [];
  if (!Array.isArray(rawFields)) throw new WorkspaceError("invalid_input", "fields must be an array.");
  if (rawFields.length > MAX_LABEL_FIELDS) {
    throw new WorkspaceError("invalid_input", `A label may have at most ${MAX_LABEL_FIELDS} fields.`);
  }
  const seenIds = new Set<string>();
  const fields: LabelFieldDefinition[] = [];
  for (let index = 0; index < rawFields.length; index++) {
    const entry = rawFields[index] as Partial<LabelFieldDefinition> | null | undefined;
    if (!entry || typeof entry !== "object") throw new WorkspaceError("invalid_input", `Field #${index + 1} must be an object.`);
    const name = typeof entry.name === "string" ? entry.name.trim() : "";
    if (!name || name.length > MAX_FIELD_NAME) {
      throw new WorkspaceError("invalid_input", `Field #${index + 1} needs a name between 1 and ${MAX_FIELD_NAME} characters.`);
    }
    const id = typeof entry.id === "string" && entry.id.trim() ? entry.id.trim() : slugifyLabelKey(name, "field", index);
    if (!FIELD_ID_PATTERN.test(id)) {
      throw new WorkspaceError("invalid_input", `Field id "${id}" must match lowercase letters, digits, underscores or hyphens.`);
    }
    if (seenIds.has(id)) throw new WorkspaceError("invalid_input", `Duplicate field id "${id}".`);
    seenIds.add(id);
    if (typeof entry.type !== "string" || !(LABEL_FIELD_TYPES as readonly string[]).includes(entry.type)) {
      throw new WorkspaceError("invalid_input", `Field "${name}" has invalid type. Allowed types: ${LABEL_FIELD_TYPES.join(", ")}.`);
    }
    const type = entry.type as LabelFieldType;
    const required = Boolean(entry.required);
    if (type === "selection") {
      if (!Array.isArray(entry.options) || entry.options.length === 0) {
        throw new WorkspaceError("invalid_input", `Selection field "${name}" needs at least one option.`);
      }
      if (entry.options.length > MAX_SELECTION_OPTIONS) {
        throw new WorkspaceError("invalid_input", `Selection field "${name}" may have at most ${MAX_SELECTION_OPTIONS} options.`);
      }
      const seenOptions = new Set<string>();
      const options: LabelFieldOption[] = [];
      for (let optIdx = 0; optIdx < entry.options.length; optIdx++) {
        const opt = entry.options[optIdx] as Partial<LabelFieldOption> | null | undefined;
        if (!opt || typeof opt !== "object") throw new WorkspaceError("invalid_input", `Option #${optIdx + 1} of "${name}" must be an object.`);
        const optLabel = typeof opt.label === "string" ? opt.label.trim() : "";
        if (!optLabel || optLabel.length > MAX_FIELD_NAME) {
          throw new WorkspaceError("invalid_input", `Option #${optIdx + 1} of "${name}" needs a label between 1 and ${MAX_FIELD_NAME} characters.`);
        }
        const optId = typeof opt.id === "string" && opt.id.trim() ? opt.id.trim() : slugifyLabelKey(optLabel, "option", optIdx);
        if (!FIELD_ID_PATTERN.test(optId)) {
          throw new WorkspaceError("invalid_input", `Option id "${optId}" in "${name}" must match lowercase letters, digits, underscores or hyphens.`);
        }
        if (seenOptions.has(optId)) throw new WorkspaceError("invalid_input", `Duplicate option id "${optId}" in "${name}".`);
        seenOptions.add(optId);
        const color = validateLabelColor(opt.color);
        options.push({ id: optId, label: optLabel, ...(color ? { color } : {}) });
      }
      fields.push({ id, name, type, ...(required ? { required: true } : {}), options });
    } else {
      if (entry.options !== undefined && Array.isArray(entry.options) && entry.options.length > 0) {
        throw new WorkspaceError("invalid_input", `Field "${name}" of type "${type}" does not accept options.`);
      }
      fields.push({ id, name, type, ...(required ? { required: true } : {}) });
    }
  }
  return fields;
}

export function validateLabelFieldValues(
  definition: Pick<LabelDefinition, "name" | "fields">,
  rawValues: unknown,
): Record<string, LabelFieldValue> {
  const input = rawValues === undefined ? {} : rawValues;
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new WorkspaceError("invalid_input", "values must be an object mapping field ids to values.");
  }
  const fieldsById = new Map(definition.fields.map((field) => [field.id, field]));
  const result: Record<string, LabelFieldValue> = {};
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    const field = fieldsById.get(key);
    if (!field) {
      throw new WorkspaceError("invalid_input", `Unknown field "${key}" on label "${definition.name}".`);
    }
    if (value === undefined || value === null || value === "") continue;
    switch (field.type) {
      case "selection": {
        if (typeof value !== "string" || !field.options?.some((option) => option.id === value)) {
          const allowed = field.options?.map((option) => option.id).join(", ") ?? "";
          throw new WorkspaceError("invalid_input", `Field "${field.name}" must be one of: ${allowed}.`);
        }
        result[key] = value;
        break;
      }
      case "text": {
        if (typeof value !== "string") throw new WorkspaceError("invalid_input", `Field "${field.name}" must be text.`);
        const trimmed = value.trim();
        if (trimmed.length > MAX_TEXT_FIELD_VALUE) {
          throw new WorkspaceError("invalid_input", `Field "${field.name}" is at most ${MAX_TEXT_FIELD_VALUE} characters.`);
        }
        if (trimmed) result[key] = trimmed;
        break;
      }
      case "integer": {
        if (typeof value !== "number" || !Number.isSafeInteger(value)) {
          throw new WorkspaceError("invalid_input", `Field "${field.name}" must be an integer.`);
        }
        result[key] = value;
        break;
      }
      case "date": {
        if (typeof value !== "string" || !isValidIsoDate(value)) {
          throw new WorkspaceError("invalid_input", `Field "${field.name}" must be an ISO date (YYYY-MM-DD).`);
        }
        result[key] = value;
        break;
      }
      case "boolean": {
        if (typeof value !== "boolean") {
          throw new WorkspaceError("invalid_input", `Field "${field.name}" must be true or false.`);
        }
        result[key] = value;
        break;
      }
    }
  }
  for (const field of definition.fields) {
    if (field.required && result[field.id] === undefined) {
      throw new WorkspaceError("invalid_input", `Required field "${field.name}" is missing for label "${definition.name}".`);
    }
  }
  return result;
}

export const driveLabelEvents = {
  definitionChanged: {
    type: "drive.label.definition.changed",
    version: 1,
    resource: "drive.label",
    description: "An organization classification label definition was created, updated or archived.",
    data: {
      type: "object",
      required: ["id", "action", "version"],
      properties: {
        id: { type: "string", description: "The label definition id." },
        action: { enum: ["created", "updated", "archived"], description: "What happened to the label definition." },
        version: { type: "integer", description: "The label definition version afterwards." },
      },
    },
  },
  fileLabelChanged: {
    type: "drive.file.label.changed",
    version: 1,
    resource: "drive.file",
    description: "A classification label was attached, updated or removed on a Drive file or folder.",
    data: {
      type: "object",
      required: ["fileId", "labelId", "action"],
      properties: {
        fileId: { type: "string", description: "The Drive file or folder id." },
        labelId: { type: "string", description: "The classification label definition id." },
        action: { enum: ["set", "removed"], description: "Whether the label was set or removed on the file." },
      },
    },
  },
} as const satisfies Record<string, EventDefinition>;

/* ---- DOCM-003: Default branded documents and themes ---- */

export const BRANDING_FONTS = [
  "inherit", "Arial", "Roboto", "DM Sans", "Google Sans", "Georgia", "Times New Roman", "Courier New", "Noto Sans SC",
] as const;
export type BrandingFontChoice = (typeof BRANDING_FONTS)[number];

export const SLIDE_THEMES = ["light", "tinted", "dark"] as const;
export type SlideThemeChoice = (typeof SLIDE_THEMES)[number];

export const HEX_COLOR_PATTERN = /^#[0-9a-fA-F]{6}$/;

export interface EffectiveBrandingDefaults {
  enabled: boolean;
  fontFamily: string;
  accentColor: string;
  headerText: string | null;
  slideTheme: SlideThemeChoice;
  sheetHeaderStyle: boolean;
}

export interface BrandingDefaultsSettings {
  enabled: boolean;
  useOrgBrand: boolean;
  fontFamily: BrandingFontChoice;
  accentColor: string;
  headerText: string;
  slideTheme: SlideThemeChoice;
  sheetHeaderStyle: boolean;
  effective: EffectiveBrandingDefaults;
  versions: Record<string, number>;
}

export const officeBrandingEvents = {
  changed: {
    type: "office.branding.defaults.changed",
    version: 1,
    resource: "office.branding",
    description: "The organization's default branded document settings and themes changed.",
    data: {
      type: "object",
      required: ["enabled", "fields"],
      properties: {
        enabled: { type: "boolean", description: "Whether automatic document branding is enabled." },
        fields: { type: "array", items: { type: "string" }, description: "Which branding default settings changed." },
      },
    },
  },
} as const satisfies Record<string, EventDefinition>;

/* ---- DOCM-004: Organization template gallery ---- */

export const ORG_TEMPLATE_KINDS = ["doc", "smartdoc", "sheet", "slide", "base", "board", "pdf", "site"] as const;
export type OrgTemplateKind = (typeof ORG_TEMPLATE_KINDS)[number];

export const isOrgTemplateKind = (value: string): value is OrgTemplateKind =>
  (ORG_TEMPLATE_KINDS as readonly string[]).includes(value);

export type OrgTemplateStatus = "published" | "archived";

export const TEMPLATE_SCOPES = ["deployment", "organization", "department"] as const;
export type TemplateScope = (typeof TEMPLATE_SCOPES)[number];

/** The owner and editor are fixed. Renaming a type leaves the ids of all its templates intact. */
export interface LibraryType {
  id: string;
  kind: OrgTemplateKind;
  name: string;
  scope: TemplateScope;
  departmentId?: string;
  position: number;
  archived: boolean;
  version: number;
}

/** The management page only sees targets where the caller can maintain templates. */
export interface LibraryManagement {
  deployment: boolean;
  organization: boolean;
  departments: { id: string; name: string }[];
  types: LibraryType[];
}

/** Removing a built-in only hides its gallery entry for this audience. */
export type HiddenStarter = Pick<LibraryType, "kind" | "id" | "scope" | "departmentId">;

export interface TemplateCover {
  state: "queued" | "ready" | "unavailable" | "failed";
  image?: string;
  crop?: string;
}

export interface OrgTemplateSummary {
  id: string;
  kind: OrgTemplateKind;
  title: string;
  description: string;
  category: string;
  /** Existing organization entries retain their free-form category. Typed entries resolve the current name. */
  typeId?: string;
  scope?: TemplateScope;
  departmentId?: string;
  departmentName?: string;
  sourceFileId?: string;
  preview: string;
  status: OrgTemplateStatus;
  version: number;
  createdAt: number;
  createdBy: string;
  updatedAt: number;
  updatedBy: string;
}

export const officeTemplateEvents = {
  visibility: {
    type: "office.template.visibility.changed",
    version: 1,
    resource: "office.template",
    description: "An administrator removed or restored a built-in gallery entry for an audience.",
    data: {
      type: "object", required: ["id", "kind", "scope", "hidden"],
      properties: {
        id: { type: "string", description: "The starter id." },
        kind: { enum: [...ORG_TEMPLATE_KINDS], description: "The starter editor." },
        scope: { enum: [...TEMPLATE_SCOPES], description: "The affected audience." },
        departmentId: { type: "string", description: "The affected department, when applicable." },
        hidden: { type: "boolean", description: "Whether the entry is removed for this audience." },
      },
    },
  },
  typeChanged: {
    type: "office.template.type.changed",
    version: 1,
    resource: "office.template",
    description: "A template type was created, renamed, reordered, retired or restored.",
    data: {
      type: "object",
      required: ["id", "scope", "kind", "action", "version"],
      properties: {
        id: { type: "string", description: "The template type id." },
        scope: { enum: [...TEMPLATE_SCOPES], description: "The publication scope." },
        departmentId: { type: "string", description: "The target department when scoped to one." },
        kind: { enum: [...ORG_TEMPLATE_KINDS], description: "The editor of entries of this type." },
        action: { enum: ["created", "updated", "retired", "restored"], description: "What happened to the template type." },
        version: { type: "integer", description: "The template type version." },
      },
    },
  },
  changed: {
    type: "office.template.org.changed",
    version: 1,
    resource: "office.template",
    description: "An organization template in the template gallery was published, updated or deleted.",
    data: {
      type: "object",
      required: ["id", "kind", "action", "version"],
      properties: {
        id: { type: "string", description: "The organization template id." },
        kind: { enum: [...ORG_TEMPLATE_KINDS], description: "The document kind of the template." },
        action: { enum: ["published", "updated", "deleted"], description: "What happened to the template." },
        version: { type: "integer", description: "The template version." },
      },
    },
  },
} as const satisfies Record<string, EventDefinition>;
