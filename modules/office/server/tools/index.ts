import { MEETING_MINUTES_SOURCE } from "@open-workspace/server-core/call-permissions";
import { minutesDocumentTool } from "./minutes-document.ts";
import { randomUUID } from "node:crypto";
import { summarySource, writeSummary } from "./doc-summary.ts";
import { ImageSourceType, type IDocumentData, type IWorkbookData } from "@univerjs/core";
import type { ISlideData } from "@univerjs-pro/slides";
import { translateSettings } from "@open-workspace/core/configuration";
import { officeBrandingEvents, officeTemplateEvents } from "@open-workspace/core/document-management";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { selectCapabilityActs } from "@open-workspace/core/capability";
import { contentRevision, fileEntrySchema, type WorkspaceFile } from "@open-workspace/core/files";
import { CAPABILITIES, type Capability } from "@open-workspace/server-core/capabilities";
import { contentDigest } from "@open-workspace/server-core/requests";
import { fileLockRefusalMessage } from "@open-workspace/core/drive-approvals";
import { FILE_LABELS } from "@open-workspace/server-core/data-sync";
import { callerOf, DOCUMENTS, EDITOR_SNAPSHOTS, FIRST_DAY_FILES, MINUTES_DOCUMENTS, SITE_TEMPLATES } from "@open-workspace/server-core/documents";
import { ADMIN_PRIVILEGES } from "@open-workspace/server-core/admin-roles";
import { MEMBERSHIPS } from "@open-workspace/server-core/memberships";
import { DRIVE_APPROVALS_PORT } from "@open-workspace/server-core/drive-approvals";
import { APPROVAL_BASE_RECORD_LOCKS, BASE_RECORD_LOCKS, mergeBaseRecordLocks, OFFICE_FORMS_PORT } from "@open-workspace/server-core/office-tables";
import { TEXT_TRANSLATOR } from "@open-workspace/server-core/translation";
import { TASKS } from "@open-workspace/server-core/tasks";
import { savedResult, submitToolChange } from "./recovery.ts";
import { IDENTITY } from "@open-workspace/server-core/identity";
import { SETUP } from "@open-workspace/server-core/setup";
import { liveChecklists } from "./checklist-refresh.ts";
import { firstDayTools } from "./first-day.ts";
import { initialContent } from "./initial-content.ts";
import { queuedTools } from "./queue.ts";
import { EVENTS } from "@open-workspace/server-core/events";
import { MODELS, translateFeatures } from "@open-workspace/server-core/models";
import { AI_DISCLOSURE_PORT, inspectAiProvenance } from "@open-workspace/server-core/ai-disclosure";
import { AI_FEEDBACK_PORT } from "@open-workspace/server-core/ai-feedback";
import { agentCall } from "@open-workspace/server-core/agents";
import { BLOB_STORAGE } from "@open-workspace/server-core/storage";
import { REGION_POLICY } from "@open-workspace/server-core/region";
import { RESOURCE_LINKS } from "@open-workspace/server-core/resource-links";
import type { ServerModule } from "@open-workspace/server-core/module";
import { officeResourceLinkResolver, officeResourceLinks } from "../resource-links.ts";
import { checkedDocBlocks, docBlockSchema, MAX_BLOCKS, type DocBlock } from "../generate/doc-draft.ts";
import { allowedImageTypes, decodeImageInput, MAX_IMAGE_ALT, safeImageFilename, sanitizeAlt, type AllowedImageType } from "../generate/illustration.ts";
import { generationFeatures, generationSettings, generationTools, generationUses } from "../generate/tools.ts";
import {
  applyBrandingToDocSnapshot, applyBrandingToSlideSnapshot, applyBrandingToWorkbookSnapshot,
  brandedBlankSnapshot, brandingCapabilities, brandingSettings, readBrandingDefaults,
} from "../branding.ts";
import { coverClient } from "../covers/client.ts";
import { createCoverStore } from "../covers/store.ts";
import { templateCovers } from "../covers/templates.ts";
import { orgTemplateCapabilities, templateSettings } from "../templates.ts";
import settingsZhCN from "../settings.zh-CN.ts";
import featuresZhCN from "../features.zh-CN.ts";
import { DOCUMENT_EXPORT } from "../conversions.ts";
import { OFFICE_COMMENTS } from "../comments.ts";
import { COLLABORATION } from "../collaboration.ts";
import { EMBEDDED_FILES } from "../embedded-files.ts";
import { baseTools } from "./base.tools.ts";
import { createOfficeFormsPort } from "./forms-port.ts";
import { openBase, previewOf as basePreview, syncReportingRecords, type Base } from "./bases.ts";
import { BASE_REPORTING_PORT } from "@open-workspace/server-core/approvals";
import { boardTools } from "./board.tools.ts";
import { officeEvents } from "./events.ts";
import { documentMentions, findable, namesFor, officeMentionEvents, withCurrentNames } from "../mentions.ts";
import { exportTools } from "./export.tools.ts";
import { capability, command, id, kinds, present, query, ToolInputError, type OfficeKind } from "./define.ts";
import { appendText, emptySmartDocument, isModern, newDocument, newSmartDocument, openDocument, placeDocBlocks, placeDocImage, previewOf as docPreview, replaceContent, requireRangeRevision, revisePassage, selectedText, textOf, type DocumentRange } from "./docs.ts";
import { keepResources, withUniver } from "./headless.ts";
import type { ToolKit } from "./kit.ts";
import { ofUnit, onLatest, recorded, unitSessions, type UnitKind } from "./session.ts";
import { commentTranslation } from "./comment-translation.ts";
import { commentTools } from "./comment.tools.ts";
import type { MentionableOptions } from "./mentionable.ts";
import { mentionPreferences, quietMentions } from "./mention-preferences.ts";
import { mentionTools } from "./mention.tools.ts";
import { rangeTools } from "./range.tools.ts";
import { partRequests, partTools } from "./parts.tools.ts";
import { REQUESTS } from "@open-workspace/server-core/requests";
import { newSlides, slideTools } from "./slide.tools.ts";
import type { NewSlide } from "./slides.ts";
import { LOCALIZATION } from "@open-workspace/server-core/localization";
import { OFFICE_REPOSITORY } from "../locale/repository.ts";
import { AUTHORIZATION } from "@open-workspace/server-core/authorization";
import { AUDIT_LOG } from "@open-workspace/server-core/audit";
import { CONFIGURATION } from "@open-workspace/server-core/config/service";
import { NOTIFICATIONS } from "@open-workspace/server-core/notifications";
import {
  DEFAULT_WORKTREE_STALE_DISCARD_DAYS,
  DEFAULT_WORKTREE_STALE_RESYNC_DAYS,
  WORKTREE_STALE_DISCARD_DAYS_SETTING,
  WORKTREE_STALE_RESYNC_DAYS_SETTING,
} from "@open-workspace/core/pending-changes";
import { PENDING_CHANGES_PORT, PENDING_CHANGE_WORKTREE_PORT, type PendingChangeWorktreePort } from "@open-workspace/server-core/pending-changes";
import { STORAGE_QUOTA_PORT } from "@open-workspace/server-core/storage-quota";
import { WORKTREE_ENGINE } from "../review/engine.ts";
import { isOwnSecretaryConversationCall, reviewHolds, worktreesOffered } from "../review/holds.ts";
import { officeReviewNotificationTexts } from "../review/notification-texts.ts";
import { documentReviews, worktreeStalenessSettings } from "../review/service.ts";
import { reviewEventDefinitions, reviewTools } from "../review/tools.ts";
import { restoreSnapshotToMain } from "./restore.ts";
import { versionSnapshotTools } from "./version-snapshot.ts";
import { documentLocales } from "../locale/settings.ts";
import { localeEvents, localeTools } from "../locale/tools.ts";
import { changes, openWorkbook, previewOf as sheetPreview, readInputCell, readSheet, reshape, setInputCell, writeRows, type Cell, type Change, type Workbook } from "./sheets.ts";

/*
 * The capabilities that make documents and change what is in them, for the editors built on Univer. A program
 * does here what a person does in an editor: the change is made to the saved file by a Univer that runs
 * without a page (headless.ts), through the Facade the editors themselves use, and saved the way an
 * editor saves.
 *
 * Their inputs are named, such as rows for a sheet and Markdown for a smart doc. The server does not run code
 * a program sends, which is how univer-workspace gives agents the whole Facade: that needs a place to run the
 * code where it can reach nothing else, and this server has none yet (decision 0002).
 *
 * With collaboration (W8) a program is a participant like a person in an editor: it reads the document's newest
 * revision, its change is recorded as the mutations the Facade ran, and those go to the collaboration service as
 * one changeset under the caller's name, which the service checks, orders and transforms over what others did
 * meanwhile. People who have the document open see the change as it is confirmed (AT-08). Without collaboration the
 * change is saved to Drive conditionally, as before.
 */

const nativeDocs: UnitKind<ReturnType<typeof openDocument>> = {
  type: kinds.doc,
  open: (api, file, snapshot) => snapshot === undefined
    ? (file.kind === "smartdoc" ? emptySmartDocument(api, file.id, file.name) : newDocument(api, file.id, file.name, undefined))
    : openDocument(api, file.id, file.name, snapshot),
  save: document => document.save(), preview: document => docPreview(document.save()),
};
const summaryRevision = { type: "integer", minimum: 0, description: "The acknowledged native document revision for the inline summary." };

/** A spreadsheet, as the tools open and keep it. */
const workbooks: UnitKind<Workbook> = {
  type: kinds.sheet,
  // The file's id and name are the catalog's, whatever a snapshot that was copied or imported says.
  open: (api, file, snapshot) => openWorkbook(api, file.id, file.name, snapshot),
  save: (workbook) => workbook.save(),
  preview: sheetPreview,
};

const sheet = { type: "string", description: "The sheet's name. Left out, it is the first sheet." };
const rowsOfCells = { type: "array", items: { type: "array" } };
const sheetView = {
  type: "object",
  properties: {
    sheets: { type: "array", items: { type: "object", properties: { name: { type: "string" }, rows: { type: "number" }, columns: { type: "number" } }, required: ["name", "rows", "columns"] } },
    sheet: { type: "string" },
    range: { type: ["string", "null"], description: "The block the values are of, or null for a sheet with nothing in it." },
    values: { type: "array", items: { type: "array" }, description: "Row by row, formulas already worked out." },
    formulas: { type: "object", description: "The formulas among the cells, by cell." },
    mentions: { type: "object", description: "The people mentioned in a cell's text, by cell: each with their id and their name now." },
    note: { type: "string" },
  },
  required: ["sheets", "sheet", "range", "values"],
};

const documentRange = {
  type: "object", required: ["start", "end", "revision"], additionalProperties: false,
  description: "The editor's selection in UTF-16 offsets, start inclusive and end exclusive, in its saved revision.",
  properties: { start: { type: "integer", minimum: 0 }, end: { type: "integer", minimum: 1 }, revision: { type: "integer", minimum: 0 }, segment: { type: "string", description: "A header or footer id. Omit for the main body." } },
};

export const office: ServerModule = {
  manifest: { id: "office", version: "0.1.0", platform: 1, requires: [DOCUMENTS], provides: [PENDING_CHANGE_WORKTREE_PORT, OFFICE_FORMS_PORT, BASE_REPORTING_PORT], optional: [FILE_LABELS, { ...EDITOR_SNAPSHOTS, lookup: "on-use" }, { ...SITE_TEMPLATES, lookup: "on-use" }, { ...ADMIN_PRIVILEGES, lookup: "on-use" }, { ...MEMBERSHIPS, lookup: "on-use" }, { ...AUTHORIZATION, lookup: "on-use" }, MINUTES_DOCUMENTS, { ...MEETING_MINUTES_SOURCE, lookup: "on-use" }, { ...BASE_RECORD_LOCKS, lookup: "on-use" }, { ...APPROVAL_BASE_RECORD_LOCKS, lookup: "on-use" }, { ...DRIVE_APPROVALS_PORT, lookup: "on-use" }, FIRST_DAY_FILES, SETUP, { ...IDENTITY, lookup: "on-use" }, COLLABORATION, EMBEDDED_FILES, DOCUMENT_EXPORT, EVENTS, CAPABILITIES, TASKS, OFFICE_COMMENTS, TEXT_TRANSLATOR, OFFICE_REPOSITORY, LOCALIZATION, WORKTREE_ENGINE, AUDIT_LOG, CONFIGURATION, MODELS, BLOB_STORAGE, REGION_POLICY, RESOURCE_LINKS, NOTIFICATIONS, STORAGE_QUOTA_PORT, { ...PENDING_CHANGES_PORT, lookup: "on-use" }, { ...AI_DISCLOSURE_PORT, lookup: "on-use" }, { ...AI_FEEDBACK_PORT, lookup: "on-use" }, AUTHORIZATION, REQUESTS], resourceLinks: [officeResourceLinks], configuration: translateSettings([...generationSettings, ...brandingSettings, ...worktreeStalenessSettings, ...templateSettings, quietMentions], { "zh-CN": settingsZhCN }), models: generationUses, aiFeatures: translateFeatures(generationFeatures, { "zh-CN": featuresZhCN }), events: [...Object.values(officeEvents), ...Object.values(officeMentionEvents), ...Object.values(localeEvents), ...reviewEventDefinitions, ...Object.values(officeBrandingEvents), ...Object.values(officeTemplateEvents)], privileges: [{
    id: "office.templates.manage",
    name: "Office templates & branding",
    description: "Publishes, edits, and removes organization Office templates and sets Office branding defaults.",
    capabilities: ["office.template.type.list", "office.template.type.create"],
    acts: ["edit", "publish", "delete"],
    resourceKinds: ["office.template", "office.branding"],
    settingPrefixes: ["office."],
    departmentScopable: false,
  }, {
    id: "office.library.manage",
    name: "Template library",
    description: "Maintains template types and the templates in assigned departments or across the organization.",
    acts: ["read", "create", "edit", "publish", "delete"],
    resourceKinds: ["office.template"],
    departmentScopable: true,
    capabilities: ["office.template.type.list", "office.template.type.create", "office.template.type.update", "office.template.builtin.visibility",
      "office.template.org.publish", "office.template.org.update", "office.template.org.delete"],
  }, {
    id: "office.worktrees.manage",
    name: "Office worktree operations",
    description: "Runs worktree staleness sweeps and inspects organization worktree storage totals.",
    acts: ["read", "edit"],
    resourceKinds: ["office.worktree"],
    departmentScopable: false,
  }], resourceRoles: [
    {
      resourceKind: "office.worktree",
      label: "Office document worktree",
      roles: [
        { role: "viewer", coreRole: "viewer", description: "Inspects proposed worktree changes." },
        { role: "editor", coreRole: "editor", description: "Writes changes to an Office worktree and merges reviewed branches." },
        { role: "manager", coreRole: "manager", description: "Manages document worktrees and review settings." },
      ],
      notes: "Smart-table record and field permissions restrict editing only; read access is governed by the file grant.",
    },
    {
      resourceKind: "office.part", label: "Protected part of a document",
      roles: [
        { role: "editor", coreRole: "editor", description: "Changes the protected range, sheet, section, slide or element, within what the file allows." },
        { role: "manager", coreRole: "manager", description: "Also changes the protection and whom it names." },
      ],
      notes: "A narrowing under its Drive file (decision 0095): it never gives more than the file does, and only the file's owner passes every part.",
    },
    { resourceKind: "office.input", label: "Caller-supplied Office input", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "editor", coreRole: "editor" }] },
    { resourceKind: "office.export", label: "Office file export", roles: [{ role: "viewer", coreRole: "viewer" }] },
    { resourceKind: "office.branding", label: "Office document branding", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "manager", coreRole: "manager" }] },
    { resourceKind: "office.preference", label: "Office preference", roles: [{ role: "owner", coreRole: "manager" }] },
    { resourceKind: "office.template", label: "Office template", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "editor", coreRole: "editor" }, { role: "manager", coreRole: "manager" }] },
  ],
  attentionKinds: [
    {
      id: "office.worktree.stale",
      defaultLevel: "P2",
      decision: true,
      defaultActions: ["office.worktree.merge", "office.worktree.discard"],
      p0Criteria: "Never P0; staleness reminder before an unmerged Office worktree expires.",
      description: "An unmerged Office document worktree was re-synced and awaits review or discard.",
    },
    {
      id: "office.worktree.discarded",
      defaultLevel: "P3",
      decision: false,
      p0Criteria: "Never P0; informational confirmation that an expired worktree was cleaned up.",
      description: "Notice that an expired Office document worktree was automatically discarded.",
    },
  ] },
  start({ config }, services) {
    const region = services.find(REGION_POLICY);
    region?.declareProviders("office", async () => [{
      id: "office.documents",
      name: "Office collaboration snapshots and headless engine",
      kind: "database",
      region: region.homeRegion?.() ?? "local-primary",
      stores: true,
      processes: true,
      private: true,
    }]);
    // The files, through the port the files module provides: this module knows neither it nor the database.
    const documents = services.get(DOCUMENTS);
    // Deep-link patterns carrying sheet ranges, slides, and headings (LK1; CHAT-129).
    const resourceLinks = services.find(RESOURCE_LINKS);
    if (resourceLinks) {
      resourceLinks.register(officeResourceLinkResolver({ resourceLinks }));
    }
    const main = services.find(COLLABORATION);
    const embedded = services.find(EMBEDDED_FILES);
    const license = config.browserLicense;
    const events = services.find(EVENTS);
    // "Agent changes need review" (AP5): the setting, the worktrees, and where a held change goes. Every tool below
    // reads and submits through `collaboration`, which is the main document for a person and, for an agent's change
    // to a document under review, that agent's worktree.
    const store = services.find(OFFICE_REPOSITORY);
    const configuration = services.find(CONFIGURATION);
    const offered = worktreesOffered(configuration);
    const engine = services.find(WORKTREE_ENGINE);
    const holds = store ? reviewHolds(store, services.find(TASKS), offered, configuration, documents) : undefined;
    const notifications = services.find(NOTIFICATIONS);
    notifications?.catalog("office", officeReviewNotificationTexts);
    configuration?.onChange("office", async (_scope, at, changed, reader) => {
      const touchesStaleness = changed.some((entry) =>
        entry.key === WORKTREE_STALE_RESYNC_DAYS_SETTING || entry.key === WORKTREE_STALE_DISCARD_DAYS_SETTING,
      );
      if (!touchesStaleness) return;
      const resyncDays = Number((await reader.resolve(WORKTREE_STALE_RESYNC_DAYS_SETTING, at)).value ?? DEFAULT_WORKTREE_STALE_RESYNC_DAYS);
      const discardDays = Number((await reader.resolve(WORKTREE_STALE_DISCARD_DAYS_SETTING, at)).value ?? DEFAULT_WORKTREE_STALE_DISCARD_DAYS);
      if (resyncDays >= discardDays) {
        throw new WorkspaceError("invalid_input", `Worktree re-sync days (${resyncDays}) must be less than worktree discard days (${discardDays}).`);
      }
    });
    const reviews = store && holds ? documentReviews({
      repository: store, documents, collaboration: main, engine, offered, holds, events, audit: services.find(AUDIT_LOG),
      configuration, notifications,
      pendingChanges: () => services.find(PENDING_CHANGES_PORT),
      license,
      unattributed: config.auth === "local",
    }) : undefined;
    const fallbackWorktreePort: PendingChangeWorktreePort = {
      async mergeWorktree() { throw new WorkspaceError("unsupported", "Office worktrees are not configured on this server."); },
      async requestChangesWorktree() { throw new WorkspaceError("unsupported", "Office worktrees are not configured on this server."); },
      async discardWorktree() { throw new WorkspaceError("unsupported", "Office worktrees are not configured on this server."); },
      async previewWorktree() { throw new WorkspaceError("unsupported", "Office worktrees are not configured on this server."); },
      async applyDraftEdit() { throw new WorkspaceError("unsupported", "Office worktrees are not configured on this server."); },
      restoreFileSnapshot: (context, fileId, snapshot, reason, opts) => restoreSnapshotToMain({
        documents,
        collaboration: main,
        license,
        context,
        fileId,
        snapshot,
        reason,
        ...(opts?.expectedCurrentRevision !== undefined ? { expectedCurrentRevision: opts.expectedCurrentRevision } : {}),
      }),
      async worktreeStorageSummary() { return { totalBytes: 0, activeCount: 0, staleCount: 0, byOwner: [], byDrive: [] }; },
      async siblingWorktreeInfo() { return { count: 0, hasConflict: false }; },
    };
    services.provide(PENDING_CHANGE_WORKTREE_PORT, reviews ? reviews.pendingChangePort() : fallbackWorktreePort);
    // Register active worktree byte accounting into BP26 pooled storage (personal owners in byUser, Shared Drives in byDrive).
    const storageQuota = services.find(STORAGE_QUOTA_PORT);
    if (reviews && storageQuota) {
      storageQuota.registerContributor({
        app: "drive",
        async measure(workspace) {
          const summary = await reviews.worktreeStorageSummary(workspace);
          const byUser: Record<string, number> = {};
          for (const row of summary.byOwner) byUser[row.userId] = row.bytes;
          const byDrive: Record<string, { name: string; bytes: number; fileCount: number; trashedBytes: number }> = {};
          for (const row of summary.byDrive ?? []) {
            byDrive[row.driveId] = { name: row.name ?? "", bytes: row.bytes, fileCount: 0, trashedBytes: 0 };
          }
          return {
            totalBytes: summary.totalBytes,
            byUser,
            ...(Object.keys(byDrive).length ? { byDrive } : {}),
            cleanup: {
              trashedBytes: 0,
              trashedCount: 0,
              draftsBytes: 0,
              draftsCount: 0,
              worktreesBytes: summary.totalBytes,
              worktreesCount: summary.activeCount,
              largestFiles: [],
            },
          };
        },
      });
    }
    const recordDirectSecretaryEdit = async (capture: { context: ExecutionContext; file: WorkspaceFile; capability: string; beforeRevision: number; afterRevision: number; beforeSnapshot: unknown }) => {
      if (!isOwnSecretaryConversationCall(capture.context)) return;
      const held = holds ? await holds(capture.context, capture.file.id).catch(() => false) : false;
      if (held) return;
      if (main) {
        await documents.onExternalEdit?.(callerOf(capture.context), capture.file.id, capture.afterRevision).catch(() => undefined);
      }
      await services.find(PENDING_CHANGES_PORT)?.recordDirectSecretaryEdit({
        workspaceId: capture.context.workspace,
        fileId: capture.file.id,
        fileKind: capture.file.kind,
        fileName: capture.file.name,
        userId: capture.context.actor.id,
        agentId: capture.context.actor.agent?.id,
        agentName: capture.context.actor.agent?.name,
        capability: capture.capability,
        beforeRevision: capture.beforeRevision,
        afterRevision: capture.afterRevision,
        beforeSnapshotJson: JSON.stringify(capture.beforeSnapshot ?? null),
      }).catch(() => undefined);
    };
    const collaboration = main && reviews ? reviews.routed(main) : main;
    const getBaseRecordLocks = () =>
      mergeBaseRecordLocks(() => services.find(BASE_RECORD_LOCKS), () => services.find(APPROVAL_BASE_RECORD_LOCKS));
    services.provide(OFFICE_FORMS_PORT, createOfficeFormsPort({ documents, collaboration, events, license, baseRecordLocks: getBaseRecordLocks }));
    const { fileOf, onUnit } = unitSessions({ documents, collaboration, license, onDirectEdit: recordDirectSecretaryEdit });
    // A document's own locale and the context of its exports (G6), where the database keeps them.
    const repository = services.find(OFFICE_REPOSITORY);
    const locales = repository && documentLocales({ repository, documents, snapshots: collaboration ?? documents, localization: services.find(LOCALIZATION), events });
    /** Tells the workspace that a tool changed a document, once the change is kept. */
    const changed = async (context: ExecutionContext, capability: string, file: WorkspaceFile, revision: number | undefined) => {
      if (revision !== undefined) await events?.publish(context, officeEvents.changed.type, { id: file.id, kind: file.kind, capability, revision }, { subject: file.id });
    };
    const kit: ToolKit = {
      fileOf,
      read: async (context, file, kind, work, expectedRevision) => (await onUnit(context, file, kind, undefined, work, undefined, expectedRevision)).result,
      async change(context, capability, file, kind, work, expectedRevision) {
        const { result } = await onUnit(context, file, kind, capability, work, (entry) => changed(context, capability, entry, contentRevision(entry)), expectedRevision);
        return result;
      },
    };

    /** Opens a spreadsheet without a page and lets `work` read it, or change it as the capability named. */
    async function inWorkbook<T>(context: ExecutionContext, given: string, changing: string | undefined, work: (api: Parameters<typeof openWorkbook>[0], workbook: Workbook) => T | Promise<T>) {
      const file = await fileOf(context, given, "sheet");
      return changing ? kit.change(context, changing, file, workbooks, work) : kit.read(context, file, workbooks, work);
    }

    /**
     * The names the directory has now for the people mentioned, as the caller may find them (MN2, PAT-05, BP51); someone
     * the caller may not find, or a former member, keeps the name written.
     */
    const currentNames = (context: ExecutionContext, people: string[]) => namesFor(services.find(CAPABILITIES), services.find(MEMBERSHIPS), context, people);
    /** A document's body with each mention showing its person's name now, for a program reading its text. */
    async function namedDocument(context: ExecutionContext, id: string, snapshot: unknown) {
      const data = snapshot as IDocumentData;
      const names = await currentNames(context, documentMentions(id, data).filter((mention) => mention.segment === "body").map((mention) => mention.person));
      return names.size ? { ...data, body: withCurrentNames(data.body, names) } : data;
    }

    const capabilities: Capability[] = [
      capability<{ kind: OfficeKind; name: string; folder?: string; rows?: unknown[][]; text?: string; slides?: NewSlide[] }>({
        ...command, id: "office.document.create", idempotent: false,
        acts: [{ act: "create", resource: "drive.file", undo: "drive.file.trash" }],
        description: "Makes a new file for one of the editors: a spreadsheet (sheet), a paged document (doc), a pageless smart doc (smartdoc), a presentation (slide), a smart table (base) or a whiteboard (board). A sheet can start with rows of cells. A smart doc can start with Markdown: headings, lists, tables, links, quotes and code. A doc can start with text, a paragraph per line, where a line that starts with # is a heading. A presentation can start with titled slides, body text and speaker notes. Answers with the new file's entry.",
        input: {
          type: "object", required: ["kind", "name"],
          properties: {
            kind: { type: "string", enum: Object.keys(kinds) },
            name: { type: "string", description: "The file's name." },
            folder: { type: "string", description: "The id of the folder or shared drive to make it in. Left out, it is made at the top." },
            rows: { ...rowsOfCells, description: "For a sheet: its first rows, top to bottom, each a list of cells from column A. A cell is text, a number, true or false, or null for empty. Text that starts with = is a formula." },
            text: { type: "string", description: "For a smart doc: Markdown. For a doc: paragraphs, one per line." },
            slides: newSlides,
          },
        },
        output: fileEntrySchema,
      }, async ({ kind, name, folder, rows, text, slides }, context) => {
        const title = present(name)?.trim();
        if (!title) throw new WorkspaceError("invalid_input", "A name is needed.");
        if (rows !== undefined && kind !== "sheet") throw new WorkspaceError("invalid_input", "Only a sheet starts with rows.");
        if (text !== undefined && kind !== "doc" && kind !== "smartdoc") throw new WorkspaceError("invalid_input", "Only a doc or a smart doc starts with text.");
        if (slides !== undefined && kind !== "slide") throw new WorkspaceError("invalid_input", "Only a presentation starts with slides.");
        const file = { id: randomUUID(), kind, name: title, parentId: folder ?? null };
        const owner = callerOf(context);
        const branding = (await readBrandingDefaults(configuration, context.workspace)).effective;
        // A file made without content is an entry alone unless organization branding defaults are enabled.
        if (rows === undefined && present(text) === undefined && slides === undefined) {
          const branded = brandedBlankSnapshot(kind, file.id, file.name, branding);
          if (!branded) return documents.create(owner, file, undefined, (entry) => savedResult(entry.id, entry));
          return documents.create(owner, file, { snapshot: branded, preview: branding.headerText ?? "" }, (entry) => savedResult(entry.id, entry));
        }
        const content = await initialContent(license, file, { rows, text, slides, brief: Boolean(context.actor.agent && !branding.enabled) });
        const snapshot = branding.enabled
          ? (kind === "doc" || kind === "smartdoc"
            ? applyBrandingToDocSnapshot(content.snapshot as IDocumentData, branding, kind === "smartdoc")
            : kind === "sheet"
              ? applyBrandingToWorkbookSnapshot(content.snapshot as IWorkbookData, branding)
              : kind === "slide"
                ? applyBrandingToSlideSnapshot(content.snapshot as ISlideData, branding)
                : content.snapshot)
          : content.snapshot;
        return documents.create(owner, file, { snapshot, preview: content.preview }, (entry) => savedResult(entry.id, entry));
      }),
      capability<{ id: string; sheet?: string; range?: string; sheetId?: string; includeSheets?: boolean }>({
        ...query, id: "office.sheet.read",
        acts: [{ act: "read", resource: "drive.file", target: "id" }],
        description: "Reads cells of a spreadsheet: the range asked for, or everything the sheet holds. Answers with the workbook's sheets, the range read, its values row by row with formulas already worked out, and the formulas themselves by cell. Set includeSheets to false to omit the workbook inventory.",
        input: { type: "object", required: ["id"], properties: { id, sheet, range: { type: "string", description: "The cells to read, such as A1:D20 or B2. Left out, it is all the sheet's content." }, sheetId: { type: "string", minLength: 1, description: "Stable native worksheet id. If a name is given, it must still belong to this id." }, includeSheets: { type: "boolean", description: "Include worksheet names and dimensions. Defaults to true." } } },
        output: sheetView,
      }, ({ id: given, sheet: name, range, sheetId, includeSheets }, context) => inWorkbook(context, given, undefined, async (_api, workbook) => {
        const read = (names?: ReadonlyMap<string, string>) => readSheet(workbook, present(name), present(range), { sheetId, includeSheets, ...names ? { names } : {} });
        const first = read();
        // A mention's field reads with its person's name now (MN2, PAT-05).
        const names = first.mentions ? await currentNames(context, Object.values(first.mentions).flat().map((mention) => mention.id)) : undefined;
        return names?.size ? read(names) : first;
      })),
      capability<{ id: string; sheet?: string; cell?: string; rows: unknown }>({
        ...command, id: "office.sheet.write", acts: [{ act: "edit", resource: "drive.file", target: "id" }], idempotent: true,
        description: "Writes rows of cells into a spreadsheet, starting at one cell and going right and down. A cell is text, a number, true or false, or null to empty it; text that starts with = is a formula. A sheet that is named and does not exist is added. Answers with the cells written, formulas worked out.",
        input: {
          type: "object", required: ["id", "rows"],
          properties: {
            id, sheet: { type: "string", description: "The sheet's name. Left out, it is the first sheet. A name no sheet has adds a sheet." },
            cell: { type: "string", description: "The top left cell of the rows, such as B2. Left out, it is A1." },
            rows: { ...rowsOfCells, description: "The rows, top to bottom, each a list of cells from left to right." },
          },
        },
        output: sheetView,
      }, ({ id: given, sheet: name, cell, rows }, context) => inWorkbook(context, given, "office.sheet.write",
        (api, workbook) => writeRows(api, workbook, present(name), present(cell) ?? "A1", rows))),
      capability<{ id: string; sheetId: string; cell: string }>({
        ...query, id: "office.sheet.cell.get", acts: [{ act: "read", resource: "drive.file", target: "id" }],
        description: "Read one cell by stable worksheet id. Returns its computed scalar and whether it holds ordinary input rather than a formula or rich text.",
        input: { type: "object", required: ["id", "sheetId", "cell"], additionalProperties: false, properties: { id, sheetId: { type: "string", minLength: 1 }, cell: { type: "string", pattern: "^[A-Z]{1,3}[1-9][0-9]{0,6}$" } } },
        output: { type: "object", required: ["value", "input"], properties: { value: { type: ["number", "string", "boolean", "null"] }, input: { type: "boolean" } } },
      }, ({ id, sheetId, cell }, context) => inWorkbook(context, id, undefined, (_api, workbook) => readInputCell(workbook, sheetId, cell))),
      capability<{ id: string; sheetId: string; cell: string; expected: Cell; value: Cell }>({
        ...command, id: "office.sheet.cell.set", idempotent: false,
        acts: [{ act: "edit", resource: "drive.file", target: "id" }],
        description: "Save one literal input by stable worksheet id if the cell still holds the expected value. Formulas and rich text are protected. Returns the saved scalar after calculation.",
        input: { type: "object", required: ["id", "sheetId", "cell", "expected", "value"], additionalProperties: false,
          properties: { id, sheetId: { type: "string", minLength: 1 }, cell: { type: "string", pattern: "^[A-Z]{1,3}[1-9][0-9]{0,6}$" },
            expected: { type: ["number", "string", "boolean", "null"] }, value: { type: ["number", "string", "boolean", "null"] } } },
        output: { type: "object", required: ["value"], properties: { value: { type: ["number", "string", "boolean", "null"] } } },
      }, async ({ id, sheetId, cell, expected, value }, context) => {
        const file = await fileOf(context, id, "sheet");
        return kit.change(context, "office.sheet.cell.set", file, workbooks,
          (api, workbook) => setInputCell(api, workbook, sheetId, cell, expected, value), "readRevision");
      }),
      capability<{ id: string; sheet?: string; change: Change; at?: string | number; count?: number; name?: string }>({
        ...command, id: "office.sheet.reshape", idempotent: false,
        acts: [{ act: "edit", resource: "drive.file", target: "id" }],
        description: "Changes the shape of a spreadsheet: inserts or deletes rows or columns, or adds, renames or deletes a sheet. Formulas that point at moved cells follow them. Answers with the workbook's sheets afterwards.",
        input: {
          type: "object", required: ["id", "change"],
          properties: {
            id, sheet,
            change: { type: "string", enum: [...changes] },
            at: { type: ["string", "integer"], description: "For rows, the number of the row to insert before or to delete from, counted from 1. For columns, the letter of the column." },
            count: { type: "integer", description: "How many rows or columns. Left out, it is 1." },
            name: { type: "string", description: "For add_sheet and rename_sheet, the sheet's new name." },
          },
        },
        output: { type: "object", properties: { sheets: sheetView.properties.sheets }, required: ["sheets"] },
      }, ({ id: given, sheet: name, change, at, count, name: title }, context) => inWorkbook(context, given, "office.sheet.reshape",
        (api, workbook) => reshape(api, workbook, present(name), change, { at, count, name: present(title) }))),
      capability<{ id: string; range?: DocumentRange; summaryRevision?: number; expectedDigest?: string }>({
        ...query, id: "office.doc.read",
        acts: [{ act: "read", resource: "drive.file", target: "id" }],
        description: "Reads a doc or smart doc. With an editor selection, returns only its plain text at the given revision. Without one, returns the whole document, a paragraph per line, headings starting with #, and lists and tables as lines. With summaryRevision, returns the main body at that revision, excluding the previously accepted inline summary.",
        input: { type: "object", required: ["id"], properties: { id, range: documentRange, summaryRevision,
          expectedDigest: { type: "string", description: "Require the whole document's displayed UTF-8 text to match this reviewed SHA-256 digest." } } },
        output: { type: "string" },
      }, async ({ id: given, range, summaryRevision, expectedDigest }, context) => {
        const file = await fileOf(context, given, "doc", "smartdoc");
        if (expectedDigest !== undefined && (range || summaryRevision !== undefined || !/^[a-f0-9]{64}$/.test(expectedDigest)))
          throw new ToolInputError("Use the reviewed version link for the whole report from Tasks or Share a report.");
        const { snapshot, revision } = await (collaboration ?? documents).read(callerOf(context), file.id);
        if (summaryRevision !== undefined) {
          if (range) throw new ToolInputError("Choose either a passage or a document summary.");
          if (summaryRevision !== revision) throw new WorkspaceError("precondition_failed", "The document changed. Request a new summary.");
          return summarySource((snapshot ?? {}) as IDocumentData);
        }
        if (range) {
          requireRangeRevision(range, revision);
          return selectedText(snapshot, range);
        }
        // Each mention reads with its person's name now (MN2, PAT-05).
        const text = snapshot === undefined ? "" : textOf(await namedDocument(context, file.id, snapshot));
        // A file nobody has written in yet says so, whether or not an editor has opened it on the service.
        const body = text || (file.savedAt === undefined ? `${file.name} is empty: nothing has been written in it yet.` : `${file.name} is empty.`);
        if (expectedDigest !== undefined && contentDigest(body) !== expectedDigest)
          throw new WorkspaceError("precondition_failed", "The report has changed since it was reviewed. Ask its owner to review the new text and share a new version link.");
        return body;
      }),
      capability<{ id: string; text: string; mode?: "append" | "replace" | "selection" | "summary"; range?: DocumentRange; summaryRevision?: number; beforeParagraph?: string }>({
        ...command, id: "office.doc.write", idempotent: false,
        acts: [{ act: "edit", resource: "drive.file", target: "id" }],
        description: "Writes text into a doc or a smart doc. mode \"append\" adds paragraphs at the end, one per line, where a line that starts with # is a heading. mode \"replace\" puts the text in place of everything in the document: for a smart doc the text is Markdown (headings, lists, tables, links, quotes, code), for a doc it is paragraphs as in append. With an editor range, rewrites only that passage at its saved revision and returns only the replacement. With summary mode and summaryRevision, insert or refresh one reviewed native summary paragraph. beforeParagraph selects the insertion point. Other modes answer with the whole document text.",
        input: {
          type: "object", required: ["id", "text"],
          properties: { id, text: { type: "string", description: "The text to write." }, mode: { type: "string", enum: ["append", "replace", "selection", "summary"], description: "Defaults to selection with a range, otherwise append." }, range: documentRange, summaryRevision, beforeParagraph: { type: "string", minLength: 1 } },
        },
        output: { type: "string" },
      }, async ({ id: given, text: content, range, summaryRevision, beforeParagraph, mode = range ? "selection" : "append" }, context) => {
        if (mode === "summary") {
          if (range || summaryRevision === undefined) throw new ToolInputError("A summary needs the saved document revision.");
          const file = await fileOf(context, given, "doc", "smartdoc");
          const result = await kit.change(context, "office.doc.write", file, nativeDocs, (api, doc) => writeSummary(api, doc, content, beforeParagraph), summaryRevision);
          const disclosure = services.find(AI_DISCLOSURE_PORT);
          if (disclosure) {
            await disclosure.recordTextMark(context.workspace, {
              fileId: file.id, blockKey: beforeParagraph ?? "summary", excerpt: content.slice(0, 200), modelUse: "office.doc.summary", generatedAt: new Date().toISOString(), revision: summaryRevision,
            }).catch(() => undefined);
          }
          return result;
        }
        if (summaryRevision !== undefined || beforeParagraph !== undefined) throw new ToolInputError("Summary options require summary mode.");
        if ((mode === "selection") !== Boolean(range)) throw new WorkspaceError("invalid_input", "Selection mode requires a range. Other modes do not accept a range.");
        const written = present(range ? content.replace(/\r\n?/g, "\n") : content);
        if (written === undefined) throw new WorkspaceError("invalid_input", "There is no text to write.");
        const owner = callerOf(context);
        const file = await fileOf(context, given, "doc", "smartdoc");
        const lock = await documents.lockState?.(owner.workspace, file.id);
        if (lock?.locked) {
          throw new WorkspaceError("conflict", fileLockRefusalMessage(lock), {
            detail: { reason: "file_locked", lockReason: lock.lockReason ?? "manual", ...(lock.lockedForApprovalId ? { approvalId: lock.lockedForApprovalId } : {}) },
            retryable: false,
          });
        }
        if (collaboration) return withUniver(license, { id: file.id, type: kinds.doc }, async (api) => {
          const { snapshot: before, revision } = await collaboration.read(owner, file.id);
          const document = openDocument(api, file.id, file.name, before);
          const { mutations } = await recorded(api, async () => {
            if (range) return revisePassage(document, range, written, revision);
            if (mode !== "replace") return appendText(document, written);
            // The new content is made beside the document, then put in its place as one edit.
            const scratch = `${file.id}-${randomUUID()}`;
            const made = isModern(before) ? await newSmartDocument(api, scratch, file.name, written) : newDocument(api, scratch, file.name, written);
            const next = made.save();
            await replaceContent(api, document, next);
          });
          const changes = ofUnit(mutations, file.id);
          const output = range ? written : textOf(document.save());
          if (changes.length) {
            const afterRevision = await submitToolChange(collaboration, context, file.id, changes, revision, { capability: "office.doc.write", kind: file.kind }, output);
            await recordDirectSecretaryEdit({ context, file, capability: "office.doc.write", beforeRevision: revision, afterRevision, beforeSnapshot: before });
            const disclosure = services.find(AI_DISCLOSURE_PORT);
            if (disclosure) {
              if (agentCall(context) || context.actor.kind === "service") {
                await disclosure.recordTextMark(context.workspace, {
                  fileId: file.id, blockKey: `rev:${afterRevision}`, excerpt: written.slice(0, 200), modelUse: "copilot.doc.write", generatedAt: new Date().toISOString(), revision: afterRevision,
                }).catch(() => undefined);
              } else {
                await disclosure.markTextEdited(context.workspace, file.id).catch(() => undefined);
              }
            }
          }
          return output;
        });
        return onLatest(() => withUniver(license, { id: file.id, type: kinds.doc }, async (api) => {
          const { snapshot: before, revision } = await documents.read(owner, file.id);
          // A file keeps the format it has. One with nothing in it yet takes the format of its kind.
          const modern = before === undefined ? file.kind === "smartdoc" : isModern(before);
          let document;
          if (mode === "replace") {
            document = modern ? await newSmartDocument(api, file.id, file.name, written) : newDocument(api, file.id, file.name, written);
          } else {
            document = before !== undefined ? openDocument(api, file.id, file.name, before)
              : modern ? emptySmartDocument(api, file.id, file.name) : newDocument(api, file.id, file.name, undefined);
            if (range) revisePassage(document, range, written, revision);
            else appendText(document, written);
          }
          // What is replaced is the text; what else the file carried, such as its comments, stays with it.
          const snapshot = keepResources(document.save(), before);
          const output = range ? written : textOf(snapshot);
          const saved = await documents.save(owner, file.id, { snapshot, preview: docPreview(snapshot) }, revision, async (entry) => {
            await savedResult(entry.id, output);
            await changed(context, "office.doc.write", entry, contentRevision(entry));
          });
          await recordDirectSecretaryEdit({ context, file, capability: "office.doc.write", beforeRevision: revision, afterRevision: contentRevision(saved), beforeSnapshot: before });
          const disclosure = services.find(AI_DISCLOSURE_PORT);
          if (disclosure) {
            if (agentCall(context) || context.actor.kind === "service") {
              await disclosure.recordTextMark(context.workspace, {
                fileId: file.id, blockKey: `rev:${contentRevision(saved)}`, excerpt: written.slice(0, 200), modelUse: "copilot.doc.write", generatedAt: new Date().toISOString(), revision: contentRevision(saved),
              }).catch(() => undefined);
            } else {
              await disclosure.markTextEdited(context.workspace, file.id).catch(() => undefined);
            }
          }
          return output;
        }));
      }),
      capability<{ id: string; blocks: DocBlock[]; mode: "insert" | "replace"; expectedRevision: number; beforeParagraph?: string }>({
        ...command, id: "office.doc.place", idempotent: false,
        acts: [{ act: "edit", resource: "drive.file", target: "id" }],
        description: "Puts a reviewed document draft of headings and paragraphs into a doc or smart doc as one change at expectedRevision. mode \"insert\" fills an empty document or inserts before beforeParagraph (or at the end when omitted); mode \"replace\" puts the draft in place of the whole body. Refuses when the document moved on from expectedRevision or is protected. office.doc.draft writes such a draft. Answers with the document text afterwards and how many blocks were placed.",
        input: {
          type: "object", required: ["id", "blocks", "mode", "expectedRevision"], additionalProperties: false,
          properties: {
            id,
            blocks: { type: "array", minItems: 1, maxItems: MAX_BLOCKS, items: docBlockSchema, description: "The reviewed headings and paragraphs to place, in order." },
            mode: { type: "string", enum: ["insert", "replace"], description: "insert adds the draft into the document; replace puts it in place of the whole body." },
            expectedRevision: { type: "integer", minimum: 0, description: "The exact saved revision of the document the person saw." },
            beforeParagraph: { type: "string", minLength: 1, description: "For insert mode: native paragraph ID to insert before. Omit to append at the end." },
          },
        },
        output: {
          type: "object", required: ["text", "blocks"],
          properties: {
            text: { type: "string", description: "The whole document text afterwards, headings marked with #." },
            blocks: { type: "integer", description: "How many headings and paragraphs were placed." },
          },
        },
      }, async ({ id: given, blocks, mode, expectedRevision, beforeParagraph }, context) => {
        const checked = checkedDocBlocks(blocks);
        const file = await fileOf(context, given, "doc", "smartdoc");
        const placed = await kit.change(context, "office.doc.place", file, nativeDocs, (api, doc) => placeDocBlocks(api, doc, checked, mode, beforeParagraph), expectedRevision);
        const disclosure = services.find(AI_DISCLOSURE_PORT);
        if (disclosure) {
          const excerpt = checked.map((b) => b.text).join(" ").slice(0, 200);
          await disclosure.recordTextMark(context.workspace, {
            fileId: file.id, blockKey: beforeParagraph ?? `place:${expectedRevision}`, excerpt, modelUse: "office.doc.draft", generatedAt: new Date().toISOString(), revision: expectedRevision,
          }).catch(() => undefined);
        }
        return placed;
      }),
      capability<{ id: string; expectedRevision: number; data: string; mediaType: AllowedImageType; alt?: string; width?: number; height?: number; beforeParagraph?: string }>({
        ...command, id: "office.doc.image.place", idempotent: false,
        acts: [{ act: "edit", resource: "drive.file", target: "id" }],
        description: "Inserts a reviewed PNG, JPEG or WebP image into a doc or smart doc as an inline drawing at expectedRevision, before beforeParagraph or at the end of the body. Validates image bytes, size and media type; external URLs are not accepted. Keeps the bytes as a part of the file when collaboration runs, named by their SHA-256 (drive.file.part.list lists it; fileId is its name). Refuses when the document moved on from expectedRevision or is protected. office.doc.illustrate draws such an image.",
        input: {
          type: "object", required: ["id", "expectedRevision", "data", "mediaType"], additionalProperties: false,
          properties: {
            id,
            expectedRevision: { type: "integer", minimum: 0, description: "The exact saved revision of the document the person saw." },
            data: { type: "string", minLength: 1, description: "Base64-encoded PNG, JPEG or WebP image bytes." },
            mediaType: { type: "string", enum: [...allowedImageTypes], description: "Image media type matching the bytes." },
            alt: { type: "string", maxLength: MAX_IMAGE_ALT, description: "Optional sanitized alt text / image description." },
            width: { type: "number", minimum: 24, maximum: 600, description: "Optional display width in pixels." },
            height: { type: "number", minimum: 24, maximum: 600, description: "Optional display height in pixels." },
            beforeParagraph: { type: "string", minLength: 1, description: "Optional native paragraph ID to insert before. Omit to insert at the end." },
          },
        },
        output: {
          type: "object", required: ["drawingId", "width", "height", "alt", "sourceType"],
          properties: {
            drawingId: { type: "string", description: "Native Univer drawing ID of the inserted image." },
            width: { type: "integer", description: "Display width in pixels." },
            height: { type: "integer", description: "Display height in pixels." },
            alt: { type: "string", description: "Sanitized alt text stored on the drawing." },
            sourceType: { type: "string", description: "Univer image source type (UUID or BASE64)." },
            fileId: { type: "string", description: "The name of the part of the file that holds the image, when stored on the server: drive.file.part.get reads it." },
          },
        },
      }, async ({ id: given, expectedRevision, data, mediaType, alt, width, height, beforeParagraph }, context) => {
        const valid = decodeImageInput(data, mediaType);
        const cleanAlt = sanitizeAlt(alt, "Document image");
        const file = await fileOf(context, given, "doc", "smartdoc");
        const storedFileIds: string[] = [];
        let committedFileId: string | undefined;
        try {
          const outcome = await kit.change(context, "office.doc.image.place", file, nativeDocs, async (api, doc) => {
            if (beforeParagraph !== undefined) {
              const paragraphs = doc.getBody().paragraphs ?? [];
              if (!paragraphs.some((p) => p.paragraphId === beforeParagraph)) {
                throw new WorkspaceError("precondition_failed", "The paragraph selected for insertion no longer exists.");
              }
            }
            let source: string;
            let sourceType: ImageSourceType;
            let currentFileId: string | undefined;
            if (embedded) {
              const saved = await embedded.save({
                unitId: file.id,
                context,
                name: safeImageFilename(cleanAlt, valid.mediaType, "doc-image"),
                contentType: valid.mediaType,
                bytes: valid.bytes,
              });
              storedFileIds.push(saved.fileId);
              currentFileId = saved.fileId;
              source = saved.fileId;
              sourceType = ImageSourceType.UUID;
            } else {
              source = `data:${valid.mediaType};base64,${Buffer.from(valid.bytes).toString("base64")}`;
              sourceType = ImageSourceType.BASE64;
            }
            const placed = await placeDocImage(api, doc, {
              source,
              sourceType,
              intrinsic: { width: valid.width, height: valid.height },
              alt: cleanAlt,
              ...(width !== undefined ? { width } : {}),
              ...(height !== undefined ? { height } : {}),
              ...(beforeParagraph !== undefined ? { beforeParagraph } : {}),
            });
            committedFileId = currentFileId;
            return { ...placed, ...(currentFileId ? { fileId: currentFileId } : {}) };
          }, expectedRevision);
          for (const stale of storedFileIds) {
            if (stale !== committedFileId) await embedded?.remove?.(stale, context);
          }
          const disclosure = services.find(AI_DISCLOSURE_PORT);
          if (disclosure) {
            const inspected = inspectAiProvenance(valid.bytes, valid.mediaType);
            if (inspected.containsAiGenerated) {
              await disclosure.recordDisclosure({
                workspace: context.workspace,
                resourceType: "drive.file",
                resourceId: file.id,
                contentKind: "media",
                modelUse: inspected.modelUse ?? "office.doc.illustrate",
                standards: inspected.standards,
                humanEdited: inspected.humanEdited ?? false,
                sourceOrigin: "generated",
                explicitLabel: "AI-generated",
              }).catch(() => undefined);
            }
          }
          return outcome;
        } catch (error) {
          for (const created of storedFileIds) await embedded?.remove?.(created, context);
          throw error;
        }
      }),
    ];

    const getAiDisclosure = () => services.find(AI_DISCLOSURE_PORT);
    const getAiFeedback = () => services.find(AI_FEEDBACK_PORT);
    // Protected parts (PP1): the authorization service keeps them; requests for access reach the part's author and the file's owner.
    const partOptions = { authorization: () => services.find(AUTHORIZATION), collaboration: () => main, documents, requests: () => services.find(REQUESTS) };
    services.find(REQUESTS)?.registerAccess(partRequests(partOptions));
    const mentionablePeople: MentionableOptions = {
      authorization: () => services.find(AUTHORIZATION), names: currentNames,
      findable: (context, people) => findable({ memberships: services.find(MEMBERSHIPS), capabilities: () => services.find(CAPABILITIES) }, context, people),
    };
    const comments = services.find(OFFICE_COMMENTS);
    const tools = [...capabilities, ...mentionTools({ kit, snapshots: collaboration ?? documents, published: main ?? documents, comments, ...mentionablePeople,
      async prepareShare(context, file, person, role) {
        const registry = services.find(CAPABILITIES);
        if (!registry) throw new WorkspaceError("unavailable", "Sharing is unavailable.");
        if (await reviews?.holds(context, file)) throw new WorkspaceError("precondition_failed", "A review draft cannot share the published document.");
        const input = { id: file, subject: { kind: "user", id: person }, role };
        const { refusal } = await registry.check("drive.access.grant", input, context);
        if (refusal) throw new WorkspaceError(refusal.code, refusal.message, refusal);
        return async () => { await registry.execute("drive.access.grant", input, context); };
      },
    }), ...rangeTools(kit), ...slideTools(kit, embedded, getAiDisclosure, currentNames), ...baseTools(kit, getBaseRecordLocks), ...boardTools(kit, currentNames), ...exportTools({
      documents, collaboration, convert: services.find(DOCUMENT_EXPORT)?.convert, fileOf, events, repository, locales, tasks: services.find(TASKS),
    })];
    const reportingBaseKind: UnitKind<Base> = {
      type: kinds.base,
      open: (api, file, snapshot) => openBase(api, file.id, file.name, snapshot),
      save: (base) => base.save(),
      preview: basePreview,
    };
    services.provide(BASE_REPORTING_PORT, {
      async syncApprovalRecords(context, input) {
        const file = await kit.fileOf(context, input.fileId, "base");
        const { result } = await onUnit(
          context,
          file,
          reportingBaseKind,
          "office.base.write",
          async (api, base) => syncReportingRecords(api, base, input),
          (entry) => changed(context, "office.base.write", entry, contentRevision(entry)),
          undefined,
          { trustedReportingSync: true },
        );
        return { fileId: file.id, ...result };
      },
    });
    // What a model writes (BP19), where the models module runs: not queued with the tools above, since a call of a
    // model waits on its connection's queue and would hold a place of the headless one meanwhile.
    const models = services.find(MODELS);
    const blobs = services.find(BLOB_STORAGE)?.area("blobs");
    const generated = models ? generationTools({ models, kit, documents, snapshots: collaboration ?? documents, textOf, license, configuration, repository, events, blobs, aiDisclosure: getAiDisclosure, aiFeedback: getAiFeedback }) : [];
    // A tool that changes a document's content asks `edit` of it, or `write_worktree` where the caller's change is
    // held for review and goes to its worktree (AP5, AGP-025): an app is granted the one or the other.
    if (reviews) {
      for (const tool of [...tools, ...generated]) {
        const acts = tool.definition.acts ?? [];
        const edits = acts.find((act) => act.act === "edit" && act.resource === "drive.file" && act.target === "id");
        if (tool.definition.kind !== "command" || tool.definition.execution === "task" || !edits) continue;
        const branch = { ...edits, act: "write_worktree" };
        tool.definition = { ...tool.definition, acts: [...acts, branch] };
        const [declaredEdit, declaredBranch] = [tool.definition.acts!.find((act) => act === edits)!, tool.definition.acts!.at(-1)!];
        tool.acts = async (input, context) => {
          const held = typeof input.id === "string" && await reviews.holds(context, input.id);
          return selectCapabilityActs(tool.definition.acts, input).filter((act) => act !== (held ? declaredEdit : declaredBranch));
        };
      }
    }
    for (const tool of [...tools, ...generated]) {
      if (tool.definition.kind !== "command" || tool.definition.execution === "task") continue;
      tool.authorizeResult = async (input, context, result) => {
        const created = result as { id?: string; file?: { id?: string }; applied?: boolean } | undefined;
        // Preview-only calls (`apply: false`) on generate/canvas make no file when `id` is absent.
        if ((tool.definition.id === "office.sheet.generate" || tool.definition.id === "office.sheet.canvas") && created?.applied === false && input.id === undefined) return;
        const targetId = tool.definition.id === "office.document.create" ? created?.id
          : (tool.definition.id === "office.presentation.generate" || tool.definition.id === "office.sheet.generate" || tool.definition.id === "office.sheet.canvas")
            ? (created?.file?.id ?? input.id)
            : input.id;
        if (typeof targetId !== "string" || !await documents.find(callerOf(context), targetId)) throw new WorkspaceError("not_found", "There is no such file.");
      };
    }
    const registry = services.find(CAPABILITIES);
    const tasks = services.find(TASKS);
    // Reading and changing settings, previewing and importing CSV and reading an export's record run at once: none
    // works on an open document through the headless queue.
    const own = repository && locales ? localeTools({ documents, locales, repository, events, license, fileOf }) : [];
    // Comments ask for commenting and not editing, and are kept once written: the headless queue asks for editing and may run a tool again.
    const commenting = comments ? commentTools({ kit, comments, documents, ...mentionablePeople }) : [];
    if (comments) commenting.push(commentTranslation(comments, () => services.find(TEXT_TRANSLATOR)));
    const review = reviews ? reviewTools({ reviews, offered, engine: Boolean(engine && main) }) : [];
    const queued = registry && tasks ? queuedTools(tools, registry, tasks, documents, collaboration) : tools;
    const firstDay = services.find(FIRST_DAY_FILES);
    const reopen = firstDay && tasks ? liveChecklists({ files: firstDay, documents, collaboration: main, tasks, events, license,
      setup: () => services.find(SETUP), identity: () => services.find(IDENTITY) }) : undefined;
    const samples = firstDay && registry && tasks ? firstDayTools({ files: firstDay, registry, tasks, license, setup: () => services.find(SETUP), reopen }) : [];
    const minutes = services.find(MINUTES_DOCUMENTS);
    const meetingDocuments = minutes && registry && tasks ? [minutesDocumentTool(minutes, () => services.find(MEETING_MINUTES_SOURCE), registry, tasks, license)] : [];
    const preferences = configuration ? mentionPreferences(configuration) : [];
    const branding = brandingCapabilities({ configuration, events });
    const sites = () => services.find(SITE_TEMPLATES);
    const coverStore = createCoverStore(services.find(BLOB_STORAGE)?.area("template-covers"));
    const covers = repository && tasks && config.coversUrl ? templateCovers({
      repository, tasks, sites, renderer: coverClient(config.coversUrl),
      store: coverStore,
      get serverLicense() { return services.find(EDITOR_SNAPSHOTS) ? undefined : config.serverLicense; },
    }) : undefined;
    const coverSweep = covers && config.roles.includes("worker")
      ? setInterval(() => { void coverStore.sweepStale().catch(() => undefined); }, 60 * 60_000) : undefined;
    coverSweep?.unref();
    const templates = repository ? orgTemplateCapabilities({
      repository, documents, collaboration, license, events, configuration, blobs, covers, coverStore,
      sites, labels: services.find(FILE_LABELS),
      memberships: () => services.find(MEMBERSHIPS), identity: () => services.find(IDENTITY), privileges: () => services.find(ADMIN_PRIVILEGES),
    }) : [];
    const snapshots = versionSnapshotTools({ documents, collaboration: main, blobs, configuration, driveApprovals: () => services.find(DRIVE_APPROVALS_PORT) });
    // Periodic staleness sweep (default 7d re-sync/remind, 30d discard) across all workspaces with active worktrees.
    let staleTimer: NodeJS.Timeout | undefined;
    if (reviews && config.worker !== "off") {
      staleTimer = setInterval(() => {
        void (async () => {
          const workspaces = store?.listWorktreeWorkspaces
            ? await store.listWorktreeWorkspaces(["written", "submitted"])
            : ["default"];
          for (const workspaceId of workspaces) {
            await reviews.sweepStale(workspaceId).catch(() => undefined);
          }
        })().catch(() => undefined);
      }, 6 * 60 * 60_000);
      staleTimer.unref?.();
    }
    return {
      // Protected parts need no headless editor: they read and submit through collaboration, outside the queue.
      capabilities: [...queued, ...partTools(partOptions), ...generated, ...own, ...commenting, ...review, ...samples, ...meetingDocuments, ...preferences, ...branding, ...templates, ...snapshots],
      close: async () => {
        if (staleTimer) clearInterval(staleTimer);
        if (coverSweep) clearInterval(coverSweep);
      },
    };
  },
};
