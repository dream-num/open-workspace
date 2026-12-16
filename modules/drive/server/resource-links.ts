import { coverTargetFor } from "@open-workspace/core/api";
import type { ExecutionContext } from "@open-workspace/core/context";
import { attachmentReadCapability, DRIVE_AI_USE, ocrImageType } from "@open-workspace/core/drive-ai";
import { contentRevision, isTrashed } from "@open-workspace/core/files";
import type {
  ResolvedCard,
  ResolvedCardCover,
  ResolvedCardKind,
  ResourceLinkDeclaration,
} from "@open-workspace/core/resource-links";
import { callerOf } from "@open-workspace/server-core/documents";
import type { UploadPassages } from "@open-workspace/server-core/knowledge";
import type { Memberships, Person } from "@open-workspace/server-core/memberships";
import type { ModelService } from "@open-workspace/server-core/models";
import type { ResourceLinkModuleResolver, ResourceLinkResolveItem } from "@open-workspace/server-core/resource-links";
import { driveIdOf, type FilesAccess } from "./access.ts";
import type { FilesRepository, OwnedFile } from "./repository.ts";

/*
 * Drive resource link declaration and per-reader card resolver (LK1; CHAT-129, CHAT-135).
 *
 * Resolves `drive.file` and `drive.folder` references in one batch per caller through Drive's authorization service.
 * Readers without read access — and references to missing or cross-organization resources — receive strictly
 * `state: "restricted"` with no private metadata leaked. Covers are omitted for folders, unsupported kinds,
 * EN2-protected files, and files carrying a sensitivity label that forbids downloads/previews.
 */

export const driveResourceLinks: ResourceLinkDeclaration = {
  module: "drive",
  patterns: [
    "/d/:file",
    "#/file/:file",
    "#/open/:file",
    "#/drive/folder/:folder",
    "#/folder/:folder",
  ],
  types: ["drive.file", "drive.folder"],
  patternTypes: {
    "/d/:file": "drive.file",
    "#/file/:file": "drive.file",
    "#/open/:file": "drive.file",
    "#/drive/folder/:folder": "drive.folder",
    "#/folder/:folder": "drive.folder",
  },
};

const DRIVE_CARD_KINDS: Readonly<Record<string, ResolvedCardKind>> = {
  doc: "doc",
  smartdoc: "smartdoc",
  sheet: "sheet",
  slide: "slide",
  pdf: "pdf",
  board: "board",
  base: "base",
  form: "form",
  upload: "upload",
  folder: "folder",
  project: "folder",
};

export interface DriveResourceLinkResolverOptions {
  repository: FilesRepository;
  access: FilesAccess;
  memberships?: Memberships;
  models?: ModelService;
  uploadReader?: UploadPassages;
  /** True when Drive's access request workflow (`REQUESTS` + `AUTHORIZATION`) is installed. */
  allowAccessRequests?: boolean;
}

function cardKindOf(kind: string): ResolvedCardKind {
  return DRIVE_CARD_KINDS[kind] ?? "upload";
}

function coverFor(file: OwnedFile): ResolvedCardCover | undefined {
  const spec = coverTargetFor(file);
  if (!spec) return undefined;
  return {
    unit: spec.unit,
    savedAt: Math.max(0, Math.trunc(contentRevision(file))),
    ...(spec.whole ? { whole: true } : {}),
    ...(spec.ownBackground ? { ownBackground: true } : {}),
  };
}

function baseOf(item: ResourceLinkResolveItem) {
  return {
    ref: item.ref,
    ...(item.target ? { target: item.target } : {}),
    ...(item.url ? { url: item.url } : {}),
  };
}

async function canSummarize(models: ModelService | undefined, context: ExecutionContext): Promise<boolean> {
  if (!models) return false;
  if (models.configured) {
    return models.configured(context.workspace).catch(() => false);
  }
  const availability = await models.available(DRIVE_AI_USE, context).catch(() => ({ state: "unavailable" as const }));
  return availability.state === "ready";
}

async function editorIds(repository: FilesRepository, workspace: string, fileIds: string[]) {
  try {
    return await repository.latestFileEditors(workspace, fileIds);
  } catch {
    // Keep editor lookup best-effort per file without flooding the pool on a failed batch.
    const editors = new Map<string, string>();
    for (const id of fileIds) {
      const version = await repository.latestFileVersion(workspace, id).catch(() => undefined);
      if (version?.createdBy) editors.set(id, version.createdBy);
    }
    return editors;
  }
}

export function driveResourceLinkResolver(options: DriveResourceLinkResolverOptions): ResourceLinkModuleResolver {
  const { repository, access, memberships, models, allowAccessRequests = false } = options;

  return {
    declaration: driveResourceLinks,
    async resolve(context, items): Promise<readonly ResolvedCard[]> {
      if (!items.length) return [];

      const sameOrgItems = items.filter((item) => !item.ref.workspace || item.ref.workspace === context.workspace);
      const ids = [...new Set(sameOrgItems.map((item) => item.ref.id))];
      const caller = callerOf(context);
      const catalog = ids.length ? await repository.catalog(context.workspace, ids) : [];
      const byId = new Map(catalog.map((file) => [file.id, file]));
      const reached = catalog.length ? await access.reach(caller, catalog) : new Map();

      // Determine accessible, non-trashed files before batch-fetching marks, protections, labels, versions, and people.
      const accessibleFiles: OwnedFile[] = [];
      const accessibleIds = new Set<string>();
      for (const item of sameOrgItems) {
        const file = byId.get(item.ref.id);
        const granted = reached.get(item.ref.id);
        if (!file || !granted || !granted.capabilities.canRead || isTrashed(catalog, file)) continue;
        if (!accessibleIds.has(file.id)) {
          accessibleIds.add(file.id);
          accessibleFiles.push(file);
        }
      }

      const fileIds = [...accessibleIds];
      const [marks, shielded, labels, editors, modelReady] = fileIds.length
        ? await Promise.all([
          repository.marks(context.workspace, context.actor.id, fileIds).catch((): Record<string, { openedAt?: number }> => ({})),
          access.protectedIds(context.workspace, catalog),
          repository.fileLabelRules(context.workspace, fileIds),
          editorIds(repository, context.workspace, fileIds),
          canSummarize(models, context),
        ])
        : [{} as Record<string, { openedAt?: number }>, new Set<string>(), [], new Map<string, string>(), false] as const;

      const recognizes = modelReady && accessibleFiles.some(file => ocrImageType(file.mediaType))
        ? await options.uploadReader?.ocrPolicy?.(context.workspace).catch(() => undefined) : undefined;
      const labelInfo = new Set<string>();
      for (const { fileId, rules } of labels) {
        if (rules?.noDownload || (rules as { noPreview?: boolean } | undefined)?.noPreview) labelInfo.add(fileId);
      }

      // Batch-resolve owner and latest-editor directory profiles in a single query.
      const personIds = new Set<string>();
      for (const file of accessibleFiles) {
        const driveId = file.source ? undefined : driveIdOf(catalog, file.id);
        if (!driveId && file.owner) personIds.add(file.owner);
        const editor = editors.get(file.id);
        if (editor) personIds.add(editor);
      }
      const peopleList: Person[] = personIds.size && memberships
        ? await memberships.people(context.workspace, [...personIds]).catch(() => [])
        : [];
      const peopleById = new Map(peopleList.map((person) => [person.id, person]));

      // Same-workspace restricted cards offer access requests only when Drive's request workflow is enabled,
      // independent of whether the target id exists so unauthorized readers never learn existence (CHAT-129).
      const canAsk = Boolean(allowAccessRequests && context.actor.kind !== "system");

      return items.map((item): ResolvedCard => {
        const base = baseOf(item);
        if (item.ref.workspace && item.ref.workspace !== context.workspace) {
          return { ...base, state: "restricted" };
        }
        const file = byId.get(item.ref.id);
        const granted = reached.get(item.ref.id);
        if (!file || !granted || !granted.capabilities.canRead) {
          return { ...base, state: "restricted", ...(canAsk ? { canRequestAccess: true } : {}) };
        }
        if (isTrashed(catalog, file)) {
          return { ...base, state: "trashed", name: file.name };
        }

        const driveId = file.source ? undefined : driveIdOf(catalog, file.id);
        const driveVisible = Boolean(driveId && reached.has(driveId));
        const ownerPerson = !driveId ? peopleById.get(file.owner) : undefined;
        const owner = driveId
          ? {
            id: driveId,
            name: driveVisible ? (byId.get(driveId)?.name ?? "") : "",
            isCaller: false,
          }
          : {
            id: file.owner,
            name: ownerPerson?.name || file.ownerName || (file.owner === context.actor.id ? context.actor.name : file.owner),
            ...(ownerPerson?.picture ? { avatar: ownerPerson.picture } : {}),
            isCaller: file.owner === context.actor.id,
          };

        const editor = editors.get(file.id);
        const editorPerson = editor ? peopleById.get(editor) : undefined;
        const lastEditorName = editor
          ? (editorPerson?.name
            || (editor === context.actor.id ? context.actor.name : undefined)
            || (!memberships ? editor : undefined))
          : undefined;
        const rawOpenedAt = marks[file.id]?.openedAt;
        const openedAt = typeof rawOpenedAt === "number" && Number.isFinite(rawOpenedAt) && rawOpenedAt >= 0
          ? Math.trunc(rawOpenedAt)
          : undefined;
        const savedAt = Math.max(0, Math.trunc(file.savedAt ?? file.modifiedAt ?? file.createdAt));

        const isProtected = shielded.has(file.id) || Boolean(file.protected);
        const previewForbidden = labelInfo.has(file.id);
        const cover = !isProtected && !previewForbidden ? coverFor(file) : undefined;
        const reader = attachmentReadCapability(file);
        const imageType = ocrImageType(file.mediaType);
        const summarize = Boolean(modelReady && !isProtected && !previewForbidden && reader &&
          (file.kind !== "upload" || granted.capabilities.canDownload) &&
          (reader !== "drive.image.read" || imageType && recognizes?.(imageType, file.size ?? 0)));

        return {
          ...base,
          state: "ok",
          kind: cardKindOf(file.kind),
          name: file.name,
          ...(cover ? { cover } : {}),
          owner,
          activity: {
            savedAt,
            ...(lastEditorName ? { lastEditorName } : {}),
            ...(openedAt !== undefined ? { openedAt } : {}),
          },
          reader: {
            role: granted.role,
            canShare: Boolean(granted.capabilities.canShare),
            canManage: Boolean(granted.capabilities.canManageAccess),
          },
          summarize,
        };
      });
    },
  };
}
