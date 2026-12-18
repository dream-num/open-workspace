import { randomUUID } from "node:crypto";
import { DocumentFlavor, getDocsEmptySnapshot, LocaleType, type IDocumentData, type IWorkbookData } from "@univerjs/core";
import { getSlidesEmptySnapshot, type ISlideData } from "@univerjs-pro/slides";
import { administrationLeftOut, type CapabilityDefinition, type JsonSchema } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import {
  isOrgTemplateKind, officeTemplateEvents, ORG_TEMPLATE_KINDS,
  type OrgTemplateKind, type OrgTemplateStatus, type OrgTemplateSummary,
} from "@open-workspace/core/document-management";
import { WorkspaceError } from "@open-workspace/core/errors";
import { fileEntrySchema } from "@open-workspace/core/files";
import { administers } from "@open-workspace/core/organization";
import type { Capability } from "@open-workspace/server-core/capabilities";
import { placesOf, type ConfigurationService } from "@open-workspace/server-core/config/service";
import { callerOf, type Documents } from "@open-workspace/server-core/documents";
import type { ServerConfigDefinition } from "@open-workspace/server-core/config/values";
import type { Events } from "@open-workspace/server-core/events";
import type { BlobStorage } from "@open-workspace/server-core/storage";
import type { Collaboration } from "./collaboration.ts";
import { inlineBytes, partsToInline } from "./pictures.ts";
import type { OfficeRepository, OrgTemplateEntry, OrgTemplateRecord } from "./locale/repository.ts";
import { initialContent } from "./tools/initial-content.ts";
import { newSlides } from "./tools/slide.tools.ts";
import type { NewSlide } from "./tools/slides.ts";

/*
 * Organization template gallery (BP30; DOCM-004).
 * Administrators publish, update, archive and delete organization templates (`office.template.org.*`)
 * from an existing readable non-protected Drive file or initial content. Members list and instantiate
 * published templates (`office.template.org.use`), respecting document creation controls and folder access.
 */

/**
 * How much of one template may be pictures, in megabytes. A template carries its pictures inside its content, which is
 * read whole when a document is made from it, so it is held to what one part of a file is by default (Drive's
 * `files.maxPartMegabytes`, 50: the largest image Google Sheets takes).
 */
export const TEMPLATE_PICTURES_SETTING = "office.template.maxPictureMegabytes";
const DEFAULT_TEMPLATE_PICTURE_MEGABYTES = 50;
export const templateSettings: ServerConfigDefinition[] = [{
  key: TEMPLATE_PICTURES_SETTING, version: 1, type: "integer", default: DEFAULT_TEMPLATE_PICTURE_MEGABYTES, minimum: 1, maximum: 200,
  scopes: ["organization"], effect: "live", label: "Most pictures in one template (MB)",
  description: "How many megabytes of pictures one organization template may hold. A template carries its pictures inside its content, and a document keeps each of its pictures twice, so a picture counts each time the content holds it. A larger one is refused when it is published. 50 by default, the size of the largest part of a file.",
}];

const MAX_TITLE = 120;
const MAX_DESCRIPTION = 400;
const MAX_CATEGORY = 60;

const base = { version: 1, module: "office", execution: "inline", openWorld: false } as const;
const memberChannels = ["http", "mcp", "cli", "automation"] as const;
const adminCommand = {
  ...base, kind: "command", effect: "write", channels: ["http", "cli"], leftOut: administrationLeftOut,
  administrative: true, audited: true, requires: { scopes: ["write"] },
} as const;

const templateSummarySchema: JsonSchema = {
  type: "object",
  required: ["id", "kind", "title", "description", "category", "preview", "status", "version", "createdAt", "createdBy", "updatedAt", "updatedBy"],
  properties: {
    id: { type: "string" },
    kind: { enum: [...ORG_TEMPLATE_KINDS] },
    title: { type: "string" },
    description: { type: "string" },
    category: { type: "string" },
    sourceFileId: { type: "string" },
    preview: { type: "string" },
    status: { enum: ["published", "archived"] },
    version: { type: "integer" },
    createdAt: { type: "number" },
    createdBy: { type: "string" },
    updatedAt: { type: "number" },
    updatedBy: { type: "string" },
  },
};

function summaryOf(record: OrgTemplateEntry & { snapshot?: unknown }): OrgTemplateSummary {
  const { workspace: _w, snapshot: _s, ...summary } = record;
  return summary;
}

function checkedText(raw: unknown, field: string, max: number, required: boolean): string {
  if (raw === undefined || raw === null) {
    if (required) throw new WorkspaceError("invalid_input", `${field} is required.`);
    return "";
  }
  if (typeof raw !== "string") throw new WorkspaceError("invalid_input", `${field} must be text.`);
  const trimmed = raw.trim();
  if (required && !trimmed) throw new WorkspaceError("invalid_input", `${field} is required.`);
  if (trimmed.length > max) throw new WorkspaceError("invalid_input", `${field} is at most ${max} characters.`);
  return trimmed;
}

function defaultBlankSnapshot(kind: OrgTemplateKind, id: string, title: string): unknown {
  if (kind === "doc" || kind === "smartdoc") {
    return { ...getDocsEmptySnapshot(id, LocaleType.EN_US, title, kind === "smartdoc" ? DocumentFlavor.MODERN : DocumentFlavor.TRADITIONAL), id, title };
  }
  if (kind === "sheet") {
    return {
      id, rev: 1, name: title, appVersion: "", locale: LocaleType.EN_US, sheetOrder: ["sheet-1"], styles: {}, resources: [],
      sheets: { "sheet-1": { id: "sheet-1", name: "Sheet1", rowCount: 1000, columnCount: 26, cellData: {} } },
    } satisfies IWorkbookData;
  }
  return getSlidesEmptySnapshot(id, LocaleType.EN_US, title);
}

/** Rewrites a template snapshot with a fresh unit id and file title for a newly instantiated file. */
function cloneSnapshotForFile(kind: OrgTemplateKind, snapshot: unknown, fileId: string, name: string): unknown {
  const cloned = structuredClone(snapshot && typeof snapshot === "object" ? snapshot : defaultBlankSnapshot(kind, fileId, name)) as Record<string, unknown>;
  cloned.id = fileId;
  cloned.rev = 0;
  if (kind === "doc" || kind === "smartdoc") {
    (cloned as unknown as IDocumentData).title = name;
  } else if (kind === "sheet") {
    (cloned as unknown as IWorkbookData).name = name;
  } else if (kind === "slide") {
    (cloned as unknown as ISlideData).name = name;
  }
  return cloned;
}

export function orgTemplateCapabilities(options: {
  repository: OfficeRepository;
  documents: Documents;
  collaboration?: Collaboration;
  license: string;
  events?: Events;
  /** Drive's area of the store of bytes, where a part's bytes are (`blobs`). */
  blobs?: Pick<BlobStorage, "read">;
  configuration?: Pick<ConfigurationService, "value" | "definition">;
}): Capability[] {
  const { repository, documents, collaboration, license, events, blobs, configuration } = options;

  /** Refuses a content whose pictures are more than one template may hold, before any of their bytes are read. */
  async function assertPictures(workspace: string, snapshot: unknown, sizeOf: (name: string) => Promise<number | undefined>) {
    const megabytes = configuration?.definition(TEMPLATE_PICTURES_SETTING)
      ? await configuration.value<number>(TEMPLATE_PICTURES_SETTING, placesOf(workspace)) : undefined;
    const limit = (megabytes ?? DEFAULT_TEMPLATE_PICTURE_MEGABYTES) * 1024 * 1024;
    const bytes = await inlineBytes(snapshot, sizeOf);
    if (bytes <= limit) return;
    const shown = (size: number) => (size / 1024 / 1024).toFixed(1).replace(/\.0$/, "");
    throw new WorkspaceError("invalid_input",
      `The pictures take ${shown(bytes)} MB in a template, and one template may hold ${shown(limit)} MB of them. Use smaller or fewer pictures, or ask an administrator to raise the limit.`,
      { detail: { reason: "template_pictures_too_large", limit, bytes } });
  }

  const listDef: CapabilityDefinition = {
    ...base,
    id: "office.template.org.list",
    kind: "query",
    effect: "none",
    idempotent: true,
    channels: [...memberChannels],
    requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: "office.template" }],
    description: "Lists templates in the organization template gallery, optionally filtered by document kind (doc, smartdoc, sheet, slide) or category. Administrators may also pass includeArchived to see archived templates.",
    input: {
      type: "object",
      additionalProperties: false,
      properties: {
        kind: { enum: [...ORG_TEMPLATE_KINDS], description: "Optional file kind filter." },
        category: { type: "string", maxLength: MAX_CATEGORY, description: "Optional category name filter." },
        includeArchived: { type: "boolean", description: "Include archived templates (administrators only). Defaults to false." },
      },
    },
    output: { type: "array", items: templateSummarySchema },
  };

  const publishDef: CapabilityDefinition = {
    ...adminCommand,
    id: "office.template.org.publish",
    idempotent: false,
    acts: [{ act: "publish", resource: "office.template" }],
    description: "Publishes a new organization template to the template gallery from an existing readable non-protected Drive file (sourceFileId) or from initial content (text, rows, slides) for Docs, Smart Docs, Sheets or Slides. For organization owners and administrators. Publishes office.template.org.changed.",
    input: {
      type: "object",
      required: ["title"],
      additionalProperties: false,
      properties: {
        title: { type: "string", minLength: 1, maxLength: MAX_TITLE, description: "Template title shown in the gallery." },
        description: { type: "string", maxLength: MAX_DESCRIPTION, description: "Optional description of when to use the template." },
        category: { type: "string", maxLength: MAX_CATEGORY, description: "Category grouping in the gallery. Defaults to General." },
        kind: { enum: [...ORG_TEMPLATE_KINDS], description: "Document kind when creating from initial content instead of sourceFileId." },
        sourceFileId: { type: "string", minLength: 1, description: "Existing Drive file id to capture as a frozen organization template." },
        text: { type: "string", description: "Initial paragraphs or Markdown for a doc/smartdoc template." },
        rows: { type: "array", items: { type: "array" }, description: "Initial spreadsheet rows for a sheet template." },
        slides: newSlides,
      },
    },
    output: templateSummarySchema,
  };

  const updateDef: CapabilityDefinition = {
    ...adminCommand,
    id: "office.template.org.update",
    idempotent: true,
    acts: [{ act: "edit", resource: "office.template", target: "id" }],
    description: "Updates an organization template's title, description, category or status (published or archived) using optimistic concurrency (expectedVersion). For organization owners and administrators. Publishes office.template.org.changed.",
    input: {
      type: "object",
      required: ["id", "expectedVersion"],
      additionalProperties: false,
      properties: {
        id: { type: "string", minLength: 1, description: "Organization template id." },
        expectedVersion: { type: "integer", minimum: 1, description: "Current template version." },
        title: { type: "string", minLength: 1, maxLength: MAX_TITLE, description: "Updated title." },
        description: { type: "string", maxLength: MAX_DESCRIPTION, description: "Updated description." },
        category: { type: "string", minLength: 1, maxLength: MAX_CATEGORY, description: "Updated category." },
        status: { enum: ["published", "archived"], description: "Published templates appear to members; archived ones are hidden." },
      },
    },
    output: templateSummarySchema,
  };

  const deleteDef: CapabilityDefinition = {
    ...adminCommand,
    id: "office.template.org.delete",
    idempotent: true,
    acts: [{ act: "delete", resource: "office.template", target: "id" }],
    description: "Permanently removes an organization template from the template gallery. Files previously created from the template remain untouched. For organization owners and administrators. Publishes office.template.org.changed.",
    input: {
      type: "object",
      required: ["id"],
      additionalProperties: false,
      properties: { id: { type: "string", minLength: 1, description: "Organization template id to delete." } },
    },
    output: {
      type: "object",
      required: ["id", "deleted"],
      properties: { id: { type: "string" }, deleted: { type: "boolean" } },
    },
  };

  const useDef: CapabilityDefinition = {
    ...base,
    id: "office.template.org.use",
    kind: "command",
    effect: "write",
    idempotent: false,
    channels: [...memberChannels],
    requires: { scopes: ["write"] },
    acts: [{ act: "create", resource: "drive.file", undo: "drive.file.trash" }],
    description: "Creates a new Drive file initialized from a published organization template in the caller's organization, respecting document creation policies and destination folder permissions. Answers with the created file entry.",
    input: {
      type: "object",
      required: ["id"],
      additionalProperties: false,
      properties: {
        id: { type: "string", minLength: 1, description: "Published organization template id." },
        name: { type: "string", minLength: 1, maxLength: MAX_TITLE, description: "Optional name for the new file; defaults to the template title." },
        folder: { type: ["string", "null"], description: "Optional destination folder or shared drive id." },
      },
    },
    output: fileEntrySchema,
  };

  return [
    {
      definition: listDef,
      run: async (input: { kind?: OrgTemplateKind; category?: string; includeArchived?: boolean }, context: ExecutionContext) => {
        const showArchived = Boolean(input?.includeArchived) && administers(context.role);
        const listed = await repository.orgTemplates(context.workspace, { kind: input?.kind, includeArchived: showArchived });
        const cat = input?.category?.trim().toLowerCase();
        return listed
          .filter((entry) => !cat || entry.category.toLowerCase() === cat)
          .map(summaryOf);
      },
    } as Capability,

    {
      definition: publishDef,
      run: async (input: {
        title: string; description?: string; category?: string; kind?: OrgTemplateKind;
        sourceFileId?: string; text?: string; rows?: unknown[][]; slides?: NewSlide[];
      }, context: ExecutionContext) => {
        if (!administers(context.role)) {
          throw new WorkspaceError("forbidden", "Only organization administrators can publish organization templates.");
        }
        const title = checkedText(input.title, "title", MAX_TITLE, true);
        const description = checkedText(input.description, "description", MAX_DESCRIPTION, false);
        const category = checkedText(input.category, "category", MAX_CATEGORY, false) || "General";
        const caller = callerOf(context);
        const id = randomUUID();
        let kind: OrgTemplateKind;
        let snapshot: unknown;
        let preview = title;
        let sourceFileId: string | undefined;

        if (input.sourceFileId) {
          const source = await documents.find(caller, input.sourceFileId);
          if (!source) throw new WorkspaceError("not_found", "The source file is unavailable.");
          if (source.protected) {
            throw new WorkspaceError("forbidden", "Protected files cannot be published as organization templates.");
          }
          if (!await documents.allowed(caller, source.id, "duplicate")) {
            // Protected parts the caller does not pass are told by name, with how to ask for them (PP1).
            await documents.protect?.(caller, source.id, "export");
            throw new WorkspaceError("forbidden", "You do not have permission to copy this file as a template.");
          }
          if (!isOrgTemplateKind(source.kind)) {
            throw new WorkspaceError("invalid_input", `Files of kind "${source.kind}" cannot be published as organization templates. Supported kinds: ${ORG_TEMPLATE_KINDS.join(", ")}.`);
          }
          kind = source.kind;
          sourceFileId = source.id;
          const loaded = await (collaboration ?? documents).read(caller, source.id);
          snapshot = loaded.snapshot ?? defaultBlankSnapshot(kind, id, title);
          // The source's pictures are its parts: the template carries them inline, read as the publisher takes a copy
          // out, so that each document made from it owns its own, made parts when its unit is made (OD2).
          if (blobs && documents.part) {
            await assertPictures(context.workspace, snapshot, async (name) => (await documents.part!(caller, source.id, name, "export"))?.size);
            await partsToInline(snapshot, async (name) => {
              const part = await documents.part!(caller, source.id, name, "export");
              if (!part) return undefined;
              const chunks: Buffer[] = [];
              for await (const chunk of await blobs.read(part.key)) chunks.push(Buffer.from(chunk as Uint8Array));
              return { bytes: Buffer.concat(chunks), mediaType: part.mediaType };
            });
          }
          preview = source.preview || title;
        } else {
          if (!input.kind || !isOrgTemplateKind(input.kind)) {
            throw new WorkspaceError("invalid_input", `Specify sourceFileId or a supported kind (${ORG_TEMPLATE_KINDS.join(", ")}).`);
          }
          kind = input.kind;
          if (input.rows !== undefined && kind !== "sheet") throw new WorkspaceError("invalid_input", "Only a sheet template starts with rows.");
          if (input.text !== undefined && kind !== "doc" && kind !== "smartdoc") throw new WorkspaceError("invalid_input", "Only a doc or smartdoc template starts with text.");
          if (input.slides !== undefined && kind !== "slide") throw new WorkspaceError("invalid_input", "Only a slide template starts with slides.");
          if (input.rows !== undefined || (typeof input.text === "string" && input.text.trim()) || input.slides !== undefined) {
            const built = await initialContent(license, { id, name: title, kind }, { rows: input.rows, text: input.text, slides: input.slides });
            snapshot = built.snapshot;
            preview = built.preview || title;
          } else {
            snapshot = defaultBlankSnapshot(kind, id, title);
          }
        }

        // Pictures that are in the content already, as in a file no editor opened yet.
        await assertPictures(context.workspace, snapshot, async () => undefined);
        const now = Date.now();
        const record: OrgTemplateRecord = {
          workspace: context.workspace, id, kind, title, description, category,
          ...(sourceFileId ? { sourceFileId } : {}),
          snapshot, preview, status: "published", version: 1,
          createdAt: now, createdBy: context.actor.id, updatedAt: now, updatedBy: context.actor.id,
        };
        await repository.createOrgTemplate(record);
        await events?.publish(context, officeTemplateEvents.changed.type, { id: record.id, kind: record.kind, action: "published", version: 1 }, { subject: record.id });
        return summaryOf(record);
      },
    } as Capability,

    {
      definition: updateDef,
      run: async (input: { id: string; expectedVersion: number; title?: string; description?: string; category?: string; status?: OrgTemplateStatus }, context: ExecutionContext) => {
        if (!administers(context.role)) {
          throw new WorkspaceError("forbidden", "Only organization administrators can update organization templates.");
        }
        const current = await repository.orgTemplate(context.workspace, input.id);
        if (!current) throw new WorkspaceError("not_found", "There is no such organization template.");
        if (current.version !== input.expectedVersion) {
          throw new WorkspaceError("conflict", "This template was changed by someone else. Read it again and retry.");
        }
        const title = input.title !== undefined ? checkedText(input.title, "title", MAX_TITLE, true) : current.title;
        const description = input.description !== undefined ? checkedText(input.description, "description", MAX_DESCRIPTION, false) : current.description;
        const category = input.category !== undefined ? checkedText(input.category, "category", MAX_CATEGORY, true) : current.category;
        const status = input.status ?? current.status;
        const next: OrgTemplateRecord = {
          ...current, title, description, category, status,
          version: current.version + 1, updatedAt: Date.now(), updatedBy: context.actor.id,
        };
        const ok = await repository.updateOrgTemplate(next, input.expectedVersion);
        if (!ok) throw new WorkspaceError("conflict", "This template was changed by someone else. Read it again and retry.");
        await events?.publish(context, officeTemplateEvents.changed.type, { id: next.id, kind: next.kind, action: "updated", version: next.version }, { subject: next.id });
        return summaryOf(next);
      },
    } as Capability,

    {
      definition: deleteDef,
      run: async ({ id }: { id: string }, context: ExecutionContext) => {
        if (!administers(context.role)) {
          throw new WorkspaceError("forbidden", "Only organization administrators can delete organization templates.");
        }
        const current = await repository.orgTemplate(context.workspace, id);
        if (!current) return { id, deleted: false };
        const deleted = await repository.deleteOrgTemplate(context.workspace, id, current.version);
        if (deleted) {
          await events?.publish(context, officeTemplateEvents.changed.type, { id, kind: current.kind, action: "deleted", version: current.version }, { subject: id });
        }
        return { id, deleted };
      },
    } as Capability,

    {
      definition: useDef,
      run: async ({ id, name, folder }: { id: string; name?: string; folder?: string | null }, context: ExecutionContext) => {
        const template = await repository.orgTemplate(context.workspace, id);
        if (!template || template.status !== "published") {
          throw new WorkspaceError("not_found", "There is no such published organization template.");
        }
        const fileName = name !== undefined ? checkedText(name, "name", MAX_TITLE, true) : template.title;
        const newFileId = randomUUID();
        const snapshot = cloneSnapshotForFile(template.kind, template.snapshot, newFileId, fileName);
        const caller = callerOf(context);
        return documents.create(
          caller,
          { id: newFileId, kind: template.kind, name: fileName, parentId: folder ?? null },
          { snapshot, preview: template.preview },
        );
      },
      authorizeResult: async (_input: { id: string }, context: ExecutionContext, output: unknown) => {
        const result = output as { id: string };
        if (!await documents.find(callerOf(context), result.id)) throw new WorkspaceError("not_found", "There is no such file.");
      },
    } as Capability,
  ];
}
