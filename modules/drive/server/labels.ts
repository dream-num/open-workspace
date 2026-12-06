import { randomUUID } from "node:crypto";
import { administrationLeftOut, type CapabilityDefinition, type JsonSchema } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import {
  driveLabelEvents, LABEL_COLOR_TOKENS, LABEL_FIELD_TYPES, MAX_LABEL_DESCRIPTION, MAX_LABEL_NAME,
  validateLabelColor, validateLabelFields, validateLabelFieldValues, validateLabelRules,
  type FileLabelSummary, type LabelDefinition, type LabelFieldValue, type LabelPolicyRules,
} from "@open-workspace/core/document-management";
import type { FileLabelsPort } from "@open-workspace/server-core/data-sync";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { FileView } from "@open-workspace/core/files";
import { administers } from "@open-workspace/core/organization";
import type { Capability } from "@open-workspace/server-core/capabilities";
import { callerOf, type Caller } from "@open-workspace/server-core/documents";
import type { FilesAccess } from "./access.ts";
import type { Announce } from "./documents.ts";
import type { FilesRepository, StoredFileLabel } from "./repository.ts";

/*
 * Organization-defined classification labels and typed fields on Drive files (BP30; DOCM-002).
 * Administrators manage label definitions (`drive.label.definition.*`); file editors and managers attach,
 * update and remove labels and typed field values (`drive.file.label.*`); readers read attached labels
 * and filter files by label in `drive.file.list` and `drive.file.search`.
 */

const base = { version: 1, module: "drive", execution: "inline", openWorld: false } as const;
const memberChannels = ["http", "mcp", "cli", "automation"] as const;
const memberQuery = { ...base, kind: "query", effect: "none", idempotent: true, channels: [...memberChannels], requires: { scopes: ["read"] } } as const;
const memberCommand = { ...base, kind: "command", effect: "write", channels: [...memberChannels], requires: { scopes: ["write"] } } as const;
const adminCommand = {
  ...base, kind: "command", effect: "write", channels: ["http", "cli"], leftOut: administrationLeftOut,
  administrative: true, audited: true, requires: { scopes: ["write"] },
} as const;

const colorSchema: JsonSchema = { enum: [...LABEL_COLOR_TOKENS], description: "Optional badge color token." };
const fieldOptionSchema: JsonSchema = {
  type: "object", required: ["label"], additionalProperties: false,
  properties: {
    id: { type: "string", description: "Stable option identifier; generated from label if omitted." },
    label: { type: "string", minLength: 1, maxLength: 60, description: "Display label for the option." },
    color: colorSchema,
  },
};
const fieldDefinitionSchema: JsonSchema = {
  type: "object", required: ["name", "type"], additionalProperties: false,
  properties: {
    id: { type: "string", description: "Stable field identifier; generated from name if omitted." },
    name: { type: "string", minLength: 1, maxLength: 60, description: "Display name of the field." },
    type: { enum: [...LABEL_FIELD_TYPES], description: "Field value type: selection, text, integer, date or boolean." },
    required: { type: "boolean", description: "Whether a value is required when attaching this label." },
    options: { type: "array", items: fieldOptionSchema, description: "Allowed options when type is selection." },
  },
};
const labelRulesSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  description: "Optional sensitivity enforcement rules that follow files carrying this label (BP52).",
  properties: {
    noExternalSharing: { type: "boolean", description: "Refuses sharing labelled files with guests or users outside the organization." },
    noDownload: { type: "boolean", description: "Refuses downloading, exporting or printing labelled files." },
  },
};
const labelDefinitionSchema: JsonSchema = {
  type: "object",
  required: ["id", "name", "description", "fields", "state", "version", "createdAt", "createdBy", "updatedAt", "updatedBy"],
  properties: {
    id: { type: "string" },
    name: { type: "string" },
    description: { type: "string" },
    color: colorSchema,
    fields: { type: "array", items: fieldDefinitionSchema },
    rules: labelRulesSchema,
    state: { enum: ["active", "archived"] },
    version: { type: "integer" },
    createdAt: { type: "number" },
    createdBy: { type: "string" },
    updatedAt: { type: "number" },
    updatedBy: { type: "string" },
  },
};
export const fileLabelSummarySchema: JsonSchema = {
  type: "object",
  required: ["labelId", "labelName", "state", "values", "updatedAt", "updatedBy"],
  properties: {
    labelId: { type: "string", description: "Classification label definition id." },
    labelName: { type: "string", description: "Display name of the label definition." },
    color: colorSchema,
    rules: labelRulesSchema,
    state: { enum: ["active", "archived"] },
    values: { type: "object", additionalProperties: true, description: "Typed field values keyed by field id." },
    updatedAt: { type: "number" },
    updatedBy: { type: "string" },
  },
};
export const labelFieldFilterSchema: JsonSchema = {
  type: "object",
  required: ["fieldId", "value"],
  additionalProperties: false,
  description: "Optional field value predicate combined with labelId to match a specific field value.",
  properties: {
    fieldId: { type: "string", minLength: 1, description: "Field identifier declared on the label." },
    value: { type: ["string", "number", "boolean"], description: "Exact typed field value to match." },
  },
};

export interface LabelFieldFilter {
  fieldId: string;
  value: LabelFieldValue;
}

export function matchesLabelFilter(
  labels: readonly FileLabelSummary[] | undefined,
  labelId?: string,
  labelField?: LabelFieldFilter,
): boolean {
  if (labelField && !labelId) {
    throw new WorkspaceError("invalid_input", "Filtering by labelField requires labelId.");
  }
  if (!labelId) return true;
  if (!labels?.length) return false;
  const assigned = labels.find((entry) => entry.labelId === labelId);
  if (!assigned) return false;
  if (!labelField) return true;
  return Object.hasOwn(assigned.values, labelField.fieldId) && assigned.values[labelField.fieldId] === labelField.value;
}

function summarize(record: StoredFileLabel, defs: Map<string, LabelDefinition>): FileLabelSummary | undefined {
  const def = defs.get(record.labelId);
  if (!def) return undefined;
  return {
    labelId: def.id,
    labelName: def.name,
    ...(def.color ? { color: def.color } : {}),
    ...(def.rules ? { rules: def.rules } : {}),
    state: def.state,
    values: record.values,
    updatedAt: record.updatedAt,
    updatedBy: record.updatedBy,
  };
}

/** Attaches organization classification label summaries to visible Drive file views in two bulk queries. */
export async function enrichViewsWithLabels(repository: FilesRepository, workspace: string, views: FileView[]): Promise<FileView[]> {
  if (!views.length) return views;
  const [definitions, assignments] = await Promise.all([
    repository.labelDefinitions(workspace, true),
    repository.allFileLabels(workspace),
  ]);
  if (!assignments.length) return views;
  const defs = new Map(definitions.map((def) => [def.id, def]));
  const byFile = new Map<string, FileLabelSummary[]>();
  for (const assigned of assignments) {
    const summary = summarize(assigned, defs);
    if (!summary) continue;
    const list = byFile.get(assigned.fileId) ?? [];
    list.push(summary);
    byFile.set(assigned.fileId, list);
  }
  return views.map((view) => {
    const labels = byFile.get(view.id);
    return labels?.length ? { ...view, labels } : view;
  });
}

function requireAdmin(context: ExecutionContext) {
  if (!administers(context.role)) {
    throw new WorkspaceError("forbidden", "Only organization administrators can manage classification label definitions.");
  }
}

function checkedLabelName(raw: unknown): string {
  const name = typeof raw === "string" ? raw.trim() : "";
  if (!name || name.length > MAX_LABEL_NAME) {
    throw new WorkspaceError("invalid_input", `A label name between 1 and ${MAX_LABEL_NAME} characters is required.`);
  }
  return name;
}

function checkedDescription(raw: unknown): string {
  if (raw === undefined || raw === null) return "";
  if (typeof raw !== "string") throw new WorkspaceError("invalid_input", "description must be text.");
  const trimmed = raw.trim();
  if (trimmed.length > MAX_LABEL_DESCRIPTION) {
    throw new WorkspaceError("invalid_input", `description is at most ${MAX_LABEL_DESCRIPTION} characters.`);
  }
  return trimmed;
}

export function labelCapabilities(options: {
  repository: FilesRepository;
  access: FilesAccess;
  announce: Announce;
  assertUnlocked?: (workspace: string, fileId: string, store?: FilesRepository) => Promise<void>;
}): Capability[] {
  const { repository, access, announce, assertUnlocked } = options;
  const readOnly = { state: "unavailable" as const, reason: "This file catalog only reads." };
  const cap = <Input,>(definition: CapabilityDefinition, run: Capability<Input>["run"]): Capability => ({
    definition,
    run,
    availability: () => definition.kind === "command" && repository.readOnly ? readOnly : { state: "ready" },
  } as Capability);

  return [
    cap<{ includeArchived?: boolean }>({
      ...memberQuery,
      id: "drive.label.definition.list",
      acts: [{ act: "read", resource: "drive.label" }],
      description: "Lists the organization's classification label definitions and their typed fields (selection options, text, integer, date, boolean) so members can attach or filter by labels and administrators can manage them.",
      input: {
        type: "object",
        additionalProperties: false,
        properties: {
          includeArchived: { type: "boolean", description: "Include archived label definitions. Defaults to false." },
        },
      },
      output: { type: "array", items: labelDefinitionSchema },
    }, async ({ includeArchived }, context) => {
      const showArchived = Boolean(includeArchived) && administers(context.role);
      return repository.labelDefinitions(context.workspace, showArchived);
    }),

    cap<{ name: string; description?: string; color?: string; fields?: unknown[]; rules?: LabelPolicyRules }>({
      ...adminCommand,
      id: "drive.label.definition.create",
      idempotent: false,
      acts: [{ act: "create", resource: "drive.label" }],
      description: "Creates an organization-defined classification label with optional description, badge color token, policy rules (noExternalSharing, noDownload) and typed fields (selection, text, integer, date, boolean). For organization owners and administrators. Publishes drive.label.definition.changed.",
      input: {
        type: "object",
        required: ["name"],
        additionalProperties: false,
        properties: {
          name: { type: "string", minLength: 1, maxLength: MAX_LABEL_NAME, description: "Unique display name of the label." },
          description: { type: "string", maxLength: MAX_LABEL_DESCRIPTION, description: "Optional guidance explaining when to apply the label." },
          color: colorSchema,
          fields: { type: "array", items: fieldDefinitionSchema, description: "Typed fields carried by this label." },
          rules: labelRulesSchema,
        },
      },
      output: labelDefinitionSchema,
    }, async (input, context) => {
      requireAdmin(context);
      const name = checkedLabelName(input.name);
      const description = checkedDescription(input.description);
      const color = validateLabelColor(input.color);
      const fields = validateLabelFields(input.fields);
      const rules = validateLabelRules(input.rules);
      const now = Date.now();
      const caller = callerOf(context);
      return repository.atomically(async (store) => {
        const existing = await store.labelDefinitions(context.workspace, false);
        if (existing.some((entry) => entry.name.toLowerCase() === name.toLowerCase())) {
          throw new WorkspaceError("conflict", `An active label named "${name}" already exists.`);
        }
        const definition: LabelDefinition = {
          id: randomUUID(), name, description, ...(color ? { color } : {}), fields, ...(rules ? { rules } : {}),
          state: "active", version: 1, createdAt: now, createdBy: context.actor.id, updatedAt: now, updatedBy: context.actor.id,
        };
        await store.createLabelDefinition(context.workspace, definition);
        await announce(caller, driveLabelEvents.definitionChanged.type, { id: definition.id, action: "created", version: 1 }, definition.id);
        return definition;
      });
    }),

    cap<{ id: string; expectedVersion: number; name?: string; description?: string; color?: string | null; fields?: unknown[]; rules?: LabelPolicyRules | null; state?: "active" | "archived" }>({
      ...adminCommand,
      id: "drive.label.definition.update",
      idempotent: true,
      acts: [{ act: "edit", resource: "drive.label", target: "id" }],
      description: "Updates an organization classification label definition's name, description, badge color, policy rules, fields or active/archived state using optimistic concurrency (expectedVersion). For organization owners and administrators. Publishes drive.label.definition.changed.",
      input: {
        type: "object",
        required: ["id", "expectedVersion"],
        additionalProperties: false,
        properties: {
          id: { type: "string", minLength: 1, description: "The label definition id." },
          expectedVersion: { type: "integer", minimum: 1, description: "The current version read from drive.label.definition.list." },
          name: { type: "string", minLength: 1, maxLength: MAX_LABEL_NAME, description: "Updated display name." },
          description: { type: "string", maxLength: MAX_LABEL_DESCRIPTION, description: "Updated description." },
          color: { anyOf: [{ type: "null" }, colorSchema], description: "Updated badge color token, or null to clear." },
          fields: { type: "array", items: fieldDefinitionSchema, description: "Replacement list of typed fields." },
          rules: { anyOf: [{ type: "null" }, labelRulesSchema], description: "Updated policy rules, or null to clear." },
          state: { enum: ["active", "archived"], description: "Whether the label is active or archived." },
        },
      },
      output: labelDefinitionSchema,
    }, async (input, context) => {
      requireAdmin(context);
      const caller = callerOf(context);
      const now = Date.now();
      return repository.atomically(async (store) => {
        const current = await store.labelDefinition(context.workspace, input.id);
        if (!current) throw new WorkspaceError("not_found", "There is no such classification label.");
        if (current.version !== input.expectedVersion) {
          throw new WorkspaceError("conflict", "This label was changed by someone else. Read it again and retry.");
        }
        const name = input.name !== undefined ? checkedLabelName(input.name) : current.name;
        const description = input.description !== undefined ? checkedDescription(input.description) : current.description;
        const color = input.color === undefined ? current.color : input.color === null ? undefined : validateLabelColor(input.color);
        const fields = input.fields !== undefined ? validateLabelFields(input.fields) : current.fields;
        const rules = input.rules === undefined ? current.rules : input.rules === null ? undefined : validateLabelRules(input.rules);
        const state = input.state ?? current.state;
        if (state === "active") {
          const active = await store.labelDefinitions(context.workspace, false);
          if (active.some((entry) => entry.id !== current.id && entry.name.toLowerCase() === name.toLowerCase())) {
            throw new WorkspaceError("conflict", `An active label named "${name}" already exists.`);
          }
        }
        const next: LabelDefinition = {
          ...current, name, description, ...(color ? { color } : {}), fields, ...(rules ? { rules } : {}), state,
          version: current.version + 1, updatedAt: now, updatedBy: context.actor.id,
        };
        if (!color) delete next.color;
        if (!rules) delete next.rules;
        const ok = await store.updateLabelDefinition(context.workspace, next, input.expectedVersion);
        if (!ok) throw new WorkspaceError("conflict", "This label was changed by someone else. Read it again and retry.");
        await announce(caller, driveLabelEvents.definitionChanged.type, {
          id: next.id, action: state === "archived" && current.state !== "archived" ? "archived" : "updated", version: next.version,
        }, next.id);
        return next;
      });
    }),

    cap<{ id: string; expectedVersion: number }>({
      ...adminCommand,
      id: "drive.label.definition.archive",
      idempotent: true,
      acts: [{ act: "delete", resource: "drive.label", target: "id" }],
      description: "Archives an organization classification label definition so it can no longer be newly attached to files, while keeping existing attachments readable. For organization owners and administrators. Publishes drive.label.definition.changed.",
      input: {
        type: "object",
        required: ["id", "expectedVersion"],
        additionalProperties: false,
        properties: {
          id: { type: "string", minLength: 1, description: "The label definition id to archive." },
          expectedVersion: { type: "integer", minimum: 1, description: "The current version read from drive.label.definition.list." },
        },
      },
      output: labelDefinitionSchema,
    }, async ({ id, expectedVersion }, context) => {
      requireAdmin(context);
      const caller = callerOf(context);
      const now = Date.now();
      return repository.atomically(async (store) => {
        const current = await store.labelDefinition(context.workspace, id);
        if (!current) throw new WorkspaceError("not_found", "There is no such classification label.");
        if (current.version !== expectedVersion) {
          throw new WorkspaceError("conflict", "This label was changed by someone else. Read it again and retry.");
        }
        const next: LabelDefinition = { ...current, state: "archived", version: current.version + 1, updatedAt: now, updatedBy: context.actor.id };
        const ok = await store.updateLabelDefinition(context.workspace, next, expectedVersion);
        if (!ok) throw new WorkspaceError("conflict", "This label was changed by someone else. Read it again and retry.");
        await announce(caller, driveLabelEvents.definitionChanged.type, { id: next.id, action: "archived", version: next.version }, next.id);
        return next;
      });
    }),

    cap<{ id: string }>({
      ...memberQuery,
      id: "drive.file.label.list",
      acts: [{ act: "read", resource: "drive.file", target: "id" }],
      description: "Lists all organization classification labels and field values currently attached to a Drive file or folder the caller can read.",
      input: {
        type: "object",
        required: ["id"],
        additionalProperties: false,
        properties: { id: { type: "string", minLength: 1, description: "The Drive file or folder id." } },
      },
      output: { type: "array", items: fileLabelSummarySchema },
    }, async ({ id }, context) => {
      const caller = callerOf(context);
      await access.check(caller, id, "read");
      const [definitions, assigned] = await Promise.all([
        repository.labelDefinitions(context.workspace, true),
        repository.fileLabels(context.workspace, id),
      ]);
      const defs = new Map(definitions.map((def) => [def.id, def]));
      return assigned.map((entry) => summarize(entry, defs)).filter((entry): entry is FileLabelSummary => Boolean(entry));
    }),

    cap<{ id: string; labelId: string; values?: Record<string, LabelFieldValue> }>({
      ...memberCommand,
      id: "drive.file.label.set",
      idempotent: true,
      acts: [{ act: "edit", resource: "drive.file", target: "id" }],
      description: "Attaches an active organization classification label to a Drive file or folder, or updates its typed field values. Requires edit or manager permission on the file and validates required fields and value types. Publishes drive.file.label.changed.",
      input: {
        type: "object",
        required: ["id", "labelId"],
        additionalProperties: false,
        properties: {
          id: { type: "string", minLength: 1, description: "The Drive file or folder id." },
          labelId: { type: "string", minLength: 1, description: "The active classification label definition id." },
          values: { type: "object", additionalProperties: true, description: "Field values keyed by declared field id." },
        },
      },
      output: fileLabelSummarySchema,
    }, async ({ id, labelId, values }, context) => {
      const caller = callerOf(context);
      await access.check(caller, id, "edit");
      await assertUnlocked?.(context.workspace, id);
      const now = Date.now();
      return repository.atomically(async (store) => {
        await assertUnlocked?.(context.workspace, id, store);
        const definition = await store.labelDefinition(context.workspace, labelId);
        if (!definition) throw new WorkspaceError("not_found", "There is no such classification label.");
        if (definition.state !== "active") {
          throw new WorkspaceError("invalid_input", `Label "${definition.name}" is archived and cannot be attached or updated.`);
        }
        const checkedValues = validateLabelFieldValues(definition, values);
        const record: StoredFileLabel = {
          fileId: id, labelId: definition.id, values: checkedValues, updatedAt: now, updatedBy: context.actor.id,
        };
        await store.putFileLabel(context.workspace, record);
        await announce(caller, driveLabelEvents.fileLabelChanged.type, { fileId: id, labelId: definition.id, action: "set" }, id);
        return {
          labelId: definition.id, labelName: definition.name, ...(definition.color ? { color: definition.color } : {}),
          ...(definition.rules ? { rules: definition.rules } : {}),
          state: definition.state, values: checkedValues, updatedAt: now, updatedBy: context.actor.id,
        };
      });
    }),

    cap<{ id: string; labelId: string }>({
      ...memberCommand,
      id: "drive.file.label.remove",
      idempotent: true,
      acts: [{ act: "edit", resource: "drive.file", target: "id" }],
      description: "Removes an attached organization classification label from a Drive file or folder. Requires edit or manager permission on the file. Publishes drive.file.label.changed when removed.",
      input: {
        type: "object",
        required: ["id", "labelId"],
        additionalProperties: false,
        properties: {
          id: { type: "string", minLength: 1, description: "The Drive file or folder id." },
          labelId: { type: "string", minLength: 1, description: "The classification label definition id to remove." },
        },
      },
      output: {
        type: "object",
        required: ["fileId", "labelId", "removed"],
        properties: {
          fileId: { type: "string" },
          labelId: { type: "string" },
          removed: { type: "boolean" },
        },
      },
    }, async ({ id, labelId }, context) => {
      const caller = callerOf(context);
      await access.check(caller, id, "edit");
      await assertUnlocked?.(context.workspace, id);
      return repository.atomically(async (store) => {
        await assertUnlocked?.(context.workspace, id, store);
        const removed = await store.removeFileLabel(context.workspace, id, labelId);
        if (removed) {
          await announce(caller, driveLabelEvents.fileLabelChanged.type, { fileId: id, labelId, action: "removed" }, id);
        }
        return { fileId: id, labelId, removed };
      });
    }),
  ];
}

export function fileLabelsPort(options: {
  repository: FilesRepository;
  access: FilesAccess;
  announce: Announce;
  assertUnlocked?: (workspace: string, fileId: string, store?: FilesRepository) => Promise<void>;
}): FileLabelsPort {
  const { repository, access, announce, assertUnlocked } = options;
  return {
    async listDefinitions(workspace) {
      const defs = await repository.labelDefinitions(workspace, false);
      return defs.map((def) => ({
        id: def.id,
        name: def.name,
        ...(def.color ? { color: def.color } : {}),
        ...(def.rules ? { rules: def.rules } : {}),
      }));
    },
    async fileLabels(workspace, fileId) {
      const [defs, attached] = await Promise.all([
        repository.labelDefinitions(workspace, true),
        repository.fileLabels(workspace, fileId),
      ]);
      const byId = new Map(defs.map((d) => [d.id, d]));
      const out: { labelId: string; labelName: string; rules?: LabelPolicyRules }[] = [];
      for (const item of attached) {
        const def = byId.get(item.labelId);
        if (!def) continue;
        out.push({ labelId: def.id, labelName: def.name, ...(def.rules ? { rules: def.rules } : {}) });
      }
      return out;
    },
    async attachLabel(caller, fileId, labelId, values) {
      await access.check(caller, fileId, "edit");
      await assertUnlocked?.(caller.workspace, fileId);
      const now = Date.now();
      return repository.atomically(async (store) => {
        await assertUnlocked?.(caller.workspace, fileId, store);
        const definition = await store.labelDefinition(caller.workspace, labelId);
        if (!definition) throw new WorkspaceError("not_found", `Sensitivity label ${labelId} does not exist in this organization.`);
        if (definition.state !== "active") throw new WorkspaceError("invalid_input", `Sensitivity label "${definition.name}" is archived.`);
        // Validate explicitly supplied values; if a data node propagates a label without filling optional/required
        // manual fields, preserve validated values so automated label propagation never fails silently.
        const checkedValues: Record<string, LabelFieldValue> = values && Object.keys(values).length
          ? validateLabelFieldValues(definition, values)
          : {};
        await store.putFileLabel(caller.workspace, {
          fileId,
          labelId: definition.id,
          values: checkedValues,
          updatedAt: now,
          updatedBy: caller.user,
        });
        await announce(caller, driveLabelEvents.fileLabelChanged.type, { fileId, labelId: definition.id, action: "set" }, fileId);
        return { labelId: definition.id, labelName: definition.name, ...(definition.rules ? { rules: definition.rules } : {}) };
      });
    },
  };
}

export type LabelCapabilitiesCaller = Caller;
