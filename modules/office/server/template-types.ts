import { randomUUID } from "node:crypto";
import { administrationLeftOut, type JsonSchema } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { officeTemplateEvents, ORG_TEMPLATE_KINDS, TEMPLATE_SCOPES, type LibraryType } from "@open-workspace/core/document-management";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { Events } from "@open-workspace/server-core/events";
import type { Capability } from "@open-workspace/server-core/capabilities";
import { libraryAccess, publicType, templateConflict, type LibraryServices } from "./template-access.ts";

const base = {
  module: "office", version: 1, execution: "inline", openWorld: false, administrative: true,
  channels: ["http", "cli"], leftOut: administrationLeftOut,
} as const;
const write = { ...base, kind: "command", effect: "write", audited: true, requires: { scopes: ["write"] } } as const;
const name = { type: "string", minLength: 1, maxLength: 60, description: "Name displayed in this scope's gallery." };
const position = { type: "integer", minimum: 0, maximum: 9999, description: "Lower positions appear first." };
const typeSchema: JsonSchema = {
  type: "object", required: ["id", "name", "kind", "scope", "archived", "position", "version"],
  properties: {
    id: { type: "string" }, name, kind: { enum: [...ORG_TEMPLATE_KINDS] }, scope: { enum: [...TEMPLATE_SCOPES] },
    departmentId: { type: "string" }, position, archived: { type: "boolean" }, version: { type: "integer" },
  },
};

function title(raw: string) {
  if (!raw.trim()) throw new WorkspaceError("invalid_input", "Enter a template type name.");
  return raw.trim();
}

export function typeCapabilities(services: LibraryServices & { events?: Events }): Capability[] {
  function changed(context: ExecutionContext, type: LibraryType, action: "created" | "updated" | "retired" | "restored") {
    const { id, kind, version, scope, departmentId } = type;
    return services.events?.publish(context, officeTemplateEvents.typeChanged.type, {
      id, kind, version, scope, action, ...(departmentId ? { departmentId } : {}),
    }, { subject: id });
  }

  return [{
    definition: {
      ...base, id: "office.template.type.list", kind: "query", effect: "none", idempotent: true,
      requires: { scopes: ["read"] }, acts: [{ act: "read", resource: "office.template" }],
      description: "Lists editable types, including retired ones, and the audiences this administrator can manage.",
      input: { type: "object", properties: {}, additionalProperties: false },
      output: {
        type: "object", required: ["organization", "deployment", "departments", "types"],
        properties: {
          organization: { type: "boolean" }, deployment: { type: "boolean" },
          departments: { type: "array", items: { type: "object", required: ["id", "name"], properties: { id: { type: "string" }, name: { type: "string" } } } },
          types: { type: "array", items: typeSchema },
        },
      },
    },
    run: async (_: unknown, context: ExecutionContext) => (await libraryAccess(services, context, true)).settings(),
  } as Capability, {
    definition: {
      ...write, id: "office.template.type.create", idempotent: false, acts: [{ act: "create", resource: "office.template" }],
      description: "Creates a template type for one editor and one audience. The audience and editor are permanent.",
      input: {
        type: "object", required: ["name", "kind", "scope"], additionalProperties: false,
        properties: {
          name, position, kind: { enum: [...ORG_TEMPLATE_KINDS], description: "Target editor." },
          scope: { enum: [...TEMPLATE_SCOPES], description: "Who can see published templates." },
          departmentId: { type: "string", minLength: 1, description: "Required only for a department type." },
        },
      },
      output: typeSchema,
    },
    run: async (input: Pick<LibraryType, "name" | "kind" | "scope" | "departmentId" | "position">, context: ExecutionContext) => {
      if ((input.scope === "department") !== !!input.departmentId) throw new WorkspaceError("invalid_input", "Only department types need a department.");
      const access = await libraryAccess(services, context, true);
      if (!access.manages(input)) throw new WorkspaceError("forbidden", "You cannot manage templates for that audience.");
      const record = {
        id: randomUUID(), workspace: context.workspace, name: title(input.name), kind: input.kind, scope: input.scope,
        ...(input.departmentId ? { departmentId: input.departmentId } : {}), archived: false, position: input.position ?? 100, version: 1,
      };
      await services.repository.createTemplateType(record);
      await changed(context, record, "created");
      return publicType(record);
    },
  } as Capability, {
    definition: {
      ...write, id: "office.template.type.update", idempotent: true, acts: [{ act: "edit", resource: "office.template", target: "id" }],
      description: "Renames, orders, retires or restores a template type. Retiring hides all its templates without deleting their versions or changing existing copies.",
      input: {
        type: "object", required: ["id", "expectedVersion"], additionalProperties: false,
        properties: {
          name, position, id: { type: "string", minLength: 1, description: "Type id." },
          expectedVersion: { type: "integer", minimum: 1, description: "Last version read." },
          archived: { type: "boolean", description: "Hide or restore the type and its published templates." },
        },
      },
      output: typeSchema,
    },
    run: async (input: { id: string; expectedVersion: number; name?: string; position?: number; archived?: boolean }, context: ExecutionContext) => {
      const access = await libraryAccess(services, context, true);
      const current = access.writable(input.id)!;
      if (current.version !== input.expectedVersion) return templateConflict();
      const next = {
        ...current, name: title(input.name ?? current.name), position: input.position ?? current.position,
        archived: input.archived ?? current.archived, version: current.version + 1,
      };
      if (!await services.repository.updateTemplateType(next, current.version)) return templateConflict();
      await changed(context, next, current.archived === next.archived ? "updated" : next.archived ? "retired" : "restored");
      return publicType(next);
    },
  } as Capability];
}
