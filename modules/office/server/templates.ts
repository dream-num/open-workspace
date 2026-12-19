import { randomUUID } from "node:crypto";
import { DocumentFlavor, getDocsEmptySnapshot, LocaleType, type IDocumentData, type IWorkbookData } from "@univerjs/core";
import { getSlidesEmptySnapshot, type ISlideData } from "@univerjs-pro/slides";
import { administrationLeftOut, type CapabilityDefinition, type JsonSchema } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import {
  isOrgTemplateKind, officeTemplateEvents, ORG_TEMPLATE_KINDS, TEMPLATE_SCOPES,
  type HiddenStarter, type OrgTemplateKind, type OrgTemplateStatus, type OrgTemplateSummary,
} from "@open-workspace/core/document-management";
import { WorkspaceError } from "@open-workspace/core/errors";
import { fileEntrySchema } from "@open-workspace/core/files";
import { libraryAccess, missingTemplate, templateConflict, type LibraryServices } from "./template-access.ts";
import { bindTemplateImages, requireSelfContained, templateUpload } from "./template-upload.ts";
import type { CoverStore } from "./covers/store.ts";
import type { templateCovers } from "./covers/templates.ts";
import { typeCapabilities } from "./template-types.ts";
import { rebindSnapshotUnitId } from "./snapshot-unit.ts";
import type { Capability } from "@open-workspace/server-core/capabilities";
import { placesOf, type ConfigurationService } from "@open-workspace/server-core/config/service";
import { callerOf, type Documents, type SiteTemplateProvider } from "@open-workspace/server-core/documents";
import type { ServerConfigDefinition } from "@open-workspace/server-core/config/values";
import type { FileLabelsPort } from "@open-workspace/server-core/data-sync";
import type { Events } from "@open-workspace/server-core/events";
import type { BlobStorage } from "@open-workspace/server-core/storage";
import type { Collaboration } from "./collaboration.ts";
import { inlineBytes, partsToInline } from "./pictures.ts";
import type { OrgTemplateRecord } from "./locale/repository.ts";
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

type SiteFiles = { path: string; content: string }[];
const uploadSchema: JsonSchema = { type: "string", minLength: 1, description: "An Office file in portable Univer snapshot JSON." };
const siteFiles: JsonSchema = {
  type: "array", minItems: 1, maxItems: 500, description: "Self-contained Site source files, including index.html.",
  items: {
    type: "object", required: ["path", "content"], additionalProperties: false,
    properties: { path: { type: "string", maxLength: 200 }, content: { type: "string" } },
  },
};

const templateSummarySchema: JsonSchema = {
  type: "object",
  required: ["id", "kind", "title", "description", "category", "preview", "status", "version", "createdAt", "createdBy", "updatedAt", "updatedBy"],
  properties: {
    id: { type: "string" },
    kind: { enum: [...ORG_TEMPLATE_KINDS] },
    title: { type: "string" },
    description: { type: "string" },
    category: { type: "string" },
    typeId: { type: "string" },
    scope: { enum: [...TEMPLATE_SCOPES] },
    departmentId: { type: "string" },
    departmentName: { type: "string" },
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
  if (kind === "slide") return getSlidesEmptySnapshot(id, LocaleType.EN_US, title);
  throw new WorkspaceError("invalid_input", "Choose a source file for this editor.");
}

/** Rewrites a template snapshot with a fresh unit id and file title for a newly instantiated file. */
function cloneSnapshotForFile(kind: OrgTemplateKind, snapshot: unknown, fileId: string, name: string): unknown {
  const cloned = structuredClone(snapshot && typeof snapshot === "object" ? snapshot : defaultBlankSnapshot(kind, fileId, name)) as Record<string, unknown>;
  const rebound = rebindSnapshotUnitId(cloned, fileId);
  rebound.id = fileId;
  rebound.rev = 0;
  if (kind === "doc" || kind === "smartdoc") {
    (rebound as unknown as IDocumentData).title = name;
  } else if (kind === "sheet") {
    (rebound as unknown as IWorkbookData).name = name;
  } else if (kind === "slide") {
    (rebound as unknown as ISlideData).name = name;
  }
  if (kind === "base" || kind === "board" || kind === "pdf") rebound.name = name;
  if (kind === "pdf") {
    const { document, editState } = rebound;
    if (document && typeof document === "object") Object.assign(document, { id: fileId, title: name });
    if (editState && typeof editState === "object") Object.assign(editState, { documentId: fileId });
  }
  return rebound;
}

export function orgTemplateCapabilities(options: LibraryServices & {
  documents: Documents;
  covers?: ReturnType<typeof templateCovers>;
  coverStore?: CoverStore;
  sites: () => SiteTemplateProvider | undefined;
  labels?: FileLabelsPort;
  collaboration?: Collaboration;
  license: string;
  events?: Events;
  /** Drive's area of the store of bytes, where a part's bytes are (`blobs`). */
  blobs?: Pick<BlobStorage, "read">;
  configuration?: Pick<ConfigurationService, "value" | "definition">;
}): Capability[] {
  const { repository, documents, collaboration, license, events, blobs, configuration } = options;

  function siteProvider() {
    const provider = options.sites();
    if (!provider) throw new WorkspaceError("not_configured", "Sites is unavailable.");
    return provider;
  }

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
    description: "Lists visible templates for the current workspace, optionally filtered by editor, type or category. Administrators may also pass includeArchived to see archived templates.",
    input: {
      type: "object",
      additionalProperties: false,
      properties: {
        kind: { enum: [...ORG_TEMPLATE_KINDS], description: "Optional file kind filter." },
        category: { type: "string", maxLength: MAX_CATEGORY, description: "Optional category name filter." },
        managedOnly: { type: "boolean", description: "List only templates under the caller's management, including those outside the caller's own department." },
        typeId: { type: "string", minLength: 1, description: "Optional template type id." },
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
    description: "Publishes a new organization template to the template gallery from a readable unprotected file, text, rows, slides or Site source files. A type sets the target editor and audience. Publishes office.template.org.changed.",
    input: {
      type: "object",
      required: ["title"],
      additionalProperties: false,
      properties: {
        title: { type: "string", minLength: 1, maxLength: MAX_TITLE, description: "Template title shown in the gallery." },
        description: { type: "string", maxLength: MAX_DESCRIPTION, description: "Optional description of when to use the template." },
        category: { type: "string", maxLength: MAX_CATEGORY, description: "Category grouping in the gallery. Defaults to General." },
        typeId: { type: "string", minLength: 1, description: "Type to publish under. Its audience and editor apply to this template." },
        kind: { enum: [...ORG_TEMPLATE_KINDS], description: "Document kind when creating from initial content instead of sourceFileId." },
        upload: uploadSchema, files: siteFiles,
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
    description: "Updates an organization template's title, description, category or status (published or archived) using optimistic concurrency (expectedVersion). A replacement file must match the editor. Publishes office.template.org.changed.",
    input: {
      type: "object",
      required: ["id", "expectedVersion"],
      additionalProperties: false,
      properties: {
        id: { type: "string", minLength: 1, description: "Organization template id." },
        expectedVersion: { type: "integer", minimum: 1, description: "Current template version." },
        title: { type: "string", minLength: 1, maxLength: MAX_TITLE, description: "Updated title." },
        description: { type: "string", maxLength: MAX_DESCRIPTION, description: "Updated description." },
        category: { type: "string", minLength: 1, maxLength: MAX_CATEGORY, description: "Updated category for an untyped template." },
        upload: uploadSchema, files: siteFiles,
        text: { type: "string", minLength: 1, description: "Replacement document text." },
        sourceFileId: { type: "string", minLength: 1, description: "Freeze a replacement file of the same kind for future copies." },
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
    description: "Permanently removes an organization template from the template gallery. Files previously created from the template remain untouched. Requires control of its type. Publishes office.template.org.changed.",
    input: {
      type: "object",
      required: ["id"],
      additionalProperties: false,
      properties: {
        id: { type: "string", minLength: 1, description: "Organization template id to delete." },
        expectedVersion: { type: "integer", minimum: 1, description: "The version to remove. Required for typed templates." },
      },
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

  /** Both publication and replacement must pass the same Drive and protected-part checks. */
  async function capture(context: ExecutionContext, file: string, title: string, type?: { scope: string }) {
    const caller = callerOf(context);
    const source = await documents.find(caller, file);
    if (!source || source.trashedAt) throw new WorkspaceError("not_found", "The source file is unavailable.");
    if (source.protected) throw new WorkspaceError("forbidden", "Protected files cannot be published as organization templates.");
    if (!await documents.allowed(caller, source.id, "duplicate") || !await documents.allowed(caller, source.id, "export")) {
      await documents.protect?.(caller, source.id, "export");
      throw new WorkspaceError("forbidden", "You do not have permission to copy this file as a template.");
    }
    await documents.protect?.(caller, source.id, "export");
    if (type?.scope === "deployment") {
      const labels = await options.labels?.fileLabels?.(context.workspace, source.id);
      if (!labels || labels.some(label => label.rules?.noExternalSharing)) {
        throw new WorkspaceError("forbidden", "The source file must allow sharing outside this organization.");
      }
    }
    const kind = source.kind;
    if (!isOrgTemplateKind(kind)) throw new WorkspaceError("invalid_input", "This editor cannot publish a template.");
    if (kind === "site") {
      return { kind, snapshot: await siteProvider().capture(context, file), sourceFileId: source.id, preview: title };
    }
    const loaded = await (collaboration ?? documents).read(caller, source.id);
    const snapshot = loaded.snapshot ?? defaultBlankSnapshot(kind, randomUUID(), title);
    if (kind === "pdf") bindTemplateImages(snapshot);
    // Freeze the source's pictures, so every new copy owns its own Drive parts.
    if (blobs && documents.part) {
      await assertPictures(context.workspace, snapshot, async name => (await documents.part!(caller, source.id, name, "export"))?.size);
      await partsToInline(snapshot, async name => {
        const part = await documents.part!(caller, source.id, name, "export");
        if (!part) return undefined;
        const chunks: Buffer[] = [];
        for await (const chunk of await blobs.read(part.key)) chunks.push(Buffer.from(chunk as Uint8Array));
        return { bytes: Buffer.concat(chunks), mediaType: part.mediaType };
      });
    }
    await assertPictures(context.workspace, snapshot, async () => undefined);
    if (type) await requireSelfContained(snapshot);
    return { kind, snapshot, sourceFileId: source.id, preview: source.preview || title };
  }

  return [
    ...typeCapabilities(options),
    {
      definition: {
        ...base, id: "office.template.org.cover", kind: "query", effect: "none", idempotent: true,
        channels: [...memberChannels], requires: { scopes: ["read"] }, acts: [{ act: "read", resource: "office.template", target: "id" }],
        description: "Returns one permitted template's rendered first page, or the status while the cover worker prepares it.",
        input: {
          type: "object", required: ["id", "version"], additionalProperties: false,
          properties: {
            id: { type: "string", minLength: 1, description: "The template id." },
            version: { type: "integer", minimum: 1, description: "The template version shown in the gallery." },
            managedOnly: { type: "boolean", description: "Require management rights, including for archived templates." },
          },
        },
        output: {
          type: "object", required: ["state"], properties: {
            state: { enum: ["queued", "ready", "unavailable", "failed"] }, image: { type: "string" }, crop: { type: "string" },
          },
        },
      },
      async run({ id, version, managedOnly }: { id: string; version: number; managedOnly?: boolean }, context: ExecutionContext) {
        const access = await libraryAccess(options, context, managedOnly);
        const [entry] = await repository.orgTemplates(context.workspace, { id, includeArchived: managedOnly, includeDeployment: true });
        if (!entry || entry.version !== version || !access.visible(entry, managedOnly)
          || (entry.kind === "site" && !managedOnly && !await options.sites()?.enabled(context.workspace))) {
          return missingTemplate();
        }
        return options.covers?.read(entry) ?? { state: "unavailable" };
      },
    } as Capability,
    {
      definition: {
        ...base, id: "office.template.builtin.hidden", kind: "query", effect: "none", idempotent: true,
        channels: [...memberChannels], requires: { scopes: ["read"] }, acts: [{ act: "read", resource: "office.template" }],
        description: "Lists built-in gallery entries hidden for the caller, or removals an administrator can restore.",
        input: {
          type: "object", additionalProperties: false, properties: {
            managedOnly: { type: "boolean", description: "Return only removals the caller can administer, including their audience." },
            kind: { enum: [...ORG_TEMPLATE_KINDS], description: "Filter by editor." },
          },
        },
        output: { type: "array", items: {
          type: "object", required: ["id", "kind"], properties: {
            id: { type: "string" }, kind: { enum: [...ORG_TEMPLATE_KINDS] },
            scope: { enum: [...TEMPLATE_SCOPES] }, departmentId: { type: "string" },
          },
        } },
      },
      async run(input: { managedOnly?: boolean; kind?: OrgTemplateKind }, context: ExecutionContext) {
        const entries = (await repository.hiddenStarters(context.workspace)).filter(row => !input.kind || row.kind === input.kind);
        if (!entries.length) return [];
        const access = await libraryAccess(options, context, !!input.managedOnly, true);
        if (input.managedOnly) return entries.filter(access.manages);
        const unique = new Map<string, Pick<HiddenStarter, "id" | "kind">>();
        for (const row of entries) {
          if (access.receives(row)) unique.set(`${row.kind}:${row.id}`, { id: row.id, kind: row.kind });
        }
        return [...unique.values()];
      },
    } as Capability,
    {
      definition: {
        ...adminCommand, id: "office.template.builtin.visibility", idempotent: true, acts: [{ act: "edit", resource: "office.template" }],
        description: "Remove or restore a built-in template on product home pages for one audience. Existing files are unaffected.",
        input: {
          type: "object", required: ["id", "kind", "scope", "hidden"], additionalProperties: false,
          properties: {
            id: { type: "string", minLength: 1, maxLength: 128, pattern: "^[A-Za-z0-9._-]+$", description: "Built-in template id." },
            kind: { enum: [...ORG_TEMPLATE_KINDS], description: "Target editor." },
            scope: { enum: [...TEMPLATE_SCOPES], description: "Audience affected by this change." },
            departmentId: { type: "string", minLength: 1, description: "Required only for a department." },
            hidden: { type: "boolean", description: "True removes the gallery entry. False restores it in this scope." },
          },
        },
        output: { type: "object", required: ["hidden"], properties: { hidden: { type: "boolean" } } },
      },
      async run(input: HiddenStarter & { hidden: boolean }, context: ExecutionContext) {
        const { hidden, ...starter } = input;
        if ((starter.scope === "department") !== !!starter.departmentId) throw new WorkspaceError("invalid_input", "Only department entries need a department.");
        const access = await libraryAccess(options, context, true);
        if (!access.manages(starter)) throw new WorkspaceError("forbidden", "You cannot manage templates for that audience.");
        if (await repository.setStarterHidden(context.workspace, starter, hidden)) {
          await events?.publish(context, officeTemplateEvents.visibility.type, input, { subject: starter.id });
        }
        return { hidden };
      },
    } as Capability,
    {
      definition: listDef,
      run: async (input: {
        kind?: OrgTemplateKind; category?: string; typeId?: string; includeArchived?: boolean; managedOnly?: boolean;
      }, context: ExecutionContext) => {
        const manage = !!input.managedOnly;
        const access = await libraryAccess(options, context, manage || !!input.includeArchived);
        const listed = await repository.orgTemplates(context.workspace, {
          kind: input.kind, includeArchived: input.includeArchived, includeDeployment: true,
        });
        const cat = input.category?.trim().toLowerCase();
        const showSites = manage || !listed.some(entry => entry.kind === "site") || await options.sites()?.enabled(context.workspace);
        return listed
          .filter(entry => entry.kind !== "site" || showSites)
          .filter(entry => !input.typeId || entry.typeId === input.typeId)
          .filter(entry => access.visible(entry, manage) || (!!input.includeArchived && access.visible(entry, true)))
          .sort((a, b) => access.position(a) - access.position(b))
          .map(access.summary)
          .filter(entry => !cat || entry.category.toLowerCase() === cat);
      },
    } as Capability,

    {
      definition: publishDef,
      run: async (input: {
        title: string; description?: string; category?: string; typeId?: string; kind?: OrgTemplateKind;
        sourceFileId?: string; upload?: string; files?: SiteFiles; text?: string; rows?: unknown[][]; slides?: NewSlide[];
      }, context: ExecutionContext) => {
        const access = await libraryAccess(options, context, true);
        const type = access.writable(input.typeId);
        if (type?.archived) throw new WorkspaceError("invalid_input", "Restore the type before publishing a template.");
        const title = checkedText(input.title, "title", MAX_TITLE, true);
        const description = checkedText(input.description, "description", MAX_DESCRIPTION, false);
        const category = type?.name || checkedText(input.category, "category", MAX_CATEGORY, false) || "General";
        const id = randomUUID();
        let kind: OrgTemplateKind;
        let snapshot: unknown;
        let preview = title;
        let sourceFileId: string | undefined;
        const sources = [input.sourceFileId, input.upload, input.files, input.rows, input.text, input.slides].filter(value => value !== undefined);
        if (sources.length > 1) throw new WorkspaceError("invalid_input", "Choose only one template source.");
        if (input.upload) {
          ({ kind, snapshot, preview } = await templateUpload(input.upload, title));
        } else if (input.files) {
          kind = "site";
          snapshot = await siteProvider().prepare(context, input.files);
        } else if (input.sourceFileId) {
          ({ kind, snapshot, preview, sourceFileId } = await capture(context, input.sourceFileId, title, type));
        } else {
          const selected = input.kind ?? type?.kind;
          if (!selected || !isOrgTemplateKind(selected)) throw new WorkspaceError("invalid_input", "Choose a file or editor.");
          if (selected === "pdf" || selected === "site") throw new WorkspaceError("invalid_input", "Choose a source file for this editor.");
          kind = selected;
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

        if ((input.kind && input.kind !== kind) || (type && kind !== type.kind)) throw new WorkspaceError("invalid_input", "The file must match the type's editor.");
        if (!sourceFileId && kind !== "site") await assertPictures(context.workspace, snapshot, async () => undefined);
        const now = Date.now();
        const record: OrgTemplateRecord = {
          workspace: type?.workspace ?? context.workspace, id, kind, title, description, category,
          ...(type ? { typeId: type.id } : {}),
          ...(sourceFileId ? { sourceFileId } : {}),
          snapshot, preview, status: "published", version: 1,
          createdAt: now, createdBy: context.actor.id, updatedAt: now, updatedBy: context.actor.id,
        };
        await repository.createOrgTemplate(record);
        await options.covers?.request(record);
        await events?.publish(context, officeTemplateEvents.changed.type, { id: record.id, kind: record.kind, action: "published", version: 1 }, { subject: record.id });
        return access.summary(record);
      },
    } as Capability,

    {
      definition: updateDef,
      run: async (input: {
        id: string; expectedVersion: number; title?: string; description?: string; category?: string; status?: OrgTemplateStatus; sourceFileId?: string; text?: string; upload?: string; files?: SiteFiles;
      }, context: ExecutionContext) => {
        const access = await libraryAccess(options, context, true);
        const current = await access.find(input.id, true);
        if (current.version !== input.expectedVersion) return templateConflict();
        if (current.typeId && input.category !== undefined) throw new WorkspaceError("invalid_input", "Rename the type to change its category.");
        const title = input.title !== undefined ? checkedText(input.title, "title", MAX_TITLE, true) : current.title;
        const description = input.description !== undefined ? checkedText(input.description, "description", MAX_DESCRIPTION, false) : current.description;
        const category = input.category !== undefined ? checkedText(input.category, "category", MAX_CATEGORY, true) : current.category;
        const status = input.status ?? current.status;
        if ([input.files, input.upload, input.sourceFileId, input.text].filter(Boolean).length > 1) throw new WorkspaceError("invalid_input", "Choose only one template source.");
        const replacement = input.sourceFileId ? await capture(context, input.sourceFileId, title, access.writable(current.typeId)) : undefined;
        if (replacement && replacement.kind !== current.kind) throw new WorkspaceError("invalid_input", "Choose a file of the same kind.");
        const next: OrgTemplateRecord = {
          ...current, ...replacement, title, description, category, status,
          version: current.version + 1, updatedAt: Date.now(), updatedBy: context.actor.id,
        };
        if (input.text) {
          if (next.kind !== "doc" && next.kind !== "smartdoc") throw new WorkspaceError("invalid_input", "Only documents use text.");
          const built = await initialContent(license, { id: next.id, kind: next.kind, name: title }, { text: input.text });
          next.snapshot = built.snapshot;
          next.preview = built.preview || title;
          delete next.sourceFileId;
        }
        if (input.upload) {
          const uploaded = await templateUpload(input.upload, title);
          if (uploaded.kind !== next.kind) throw new WorkspaceError("invalid_input", "Choose a file of the same kind.");
          await assertPictures(context.workspace, uploaded.snapshot, async () => undefined);
          next.snapshot = uploaded.snapshot;
          next.preview = uploaded.preview;
          delete next.sourceFileId;
        }
        if (input.files) {
          if (next.kind !== "site") throw new WorkspaceError("invalid_input", "Only a Site uses source files.");
          next.snapshot = await siteProvider().prepare(context, input.files);
          next.preview = title;
          delete next.sourceFileId;
        }
        const ok = await repository.updateOrgTemplate(next, input.expectedVersion);
        if (!ok) throw new WorkspaceError("conflict", "This template was changed by someone else. Read it again and retry.");
        await options.covers?.request(next);
        await events?.publish(context, officeTemplateEvents.changed.type, { id: next.id, kind: next.kind, action: "updated", version: next.version }, { subject: next.id });
        return access.summary(next);
      },
    } as Capability,

    {
      definition: deleteDef,
      run: async ({ id, expectedVersion }: { id: string; expectedVersion?: number }, context: ExecutionContext) => {
        const access = await libraryAccess(options, context, true);
        const current = await repository.orgTemplate(context.workspace, id, true);
        if (!current || !access.visible(current, true)) return { id, deleted: false };
        if ((current.typeId || expectedVersion !== undefined) && expectedVersion !== current.version) return templateConflict();
        const deleted = await repository.deleteOrgTemplate(current.workspace, id, current.version);
        if (!deleted) return templateConflict();
        await options.coverStore?.remove(current.workspace, current.id).catch(() => undefined);
        await events?.publish(context, officeTemplateEvents.changed.type, { id, kind: current.kind, action: "deleted", version: current.version }, { subject: id });
        return { id, deleted };
      },
    } as Capability,

    {
      definition: useDef,
      run: async ({ id, name, folder }: { id: string; name?: string; folder?: string | null }, context: ExecutionContext) => {
        const access = await libraryAccess(options, context);
        const template = await access.find(id);
        const fileName = name !== undefined ? checkedText(name, "name", MAX_TITLE, true) : template.title;
        if (template.kind === "site") return siteProvider().create(context, template.snapshot, fileName, folder ?? null);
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
