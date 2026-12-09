import type { ExecutionContext } from "@open-workspace/core/context";
import type {
  ResolvedCard,
  ResolvedCardReader,
  ResourceLinkDeclaration,
} from "@open-workspace/core/resource-links";
import { FORM_RESOURCE_TYPE } from "@open-workspace/forms-contracts";
import { callerOf, type Documents } from "@open-workspace/server-core/documents";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type {
  ResourceLinkModuleResolver,
  ResourceLinkResolveItem,
} from "@open-workspace/server-core/resource-links";
import type { FormsRepository } from "./repository.ts";
import type { FormsService } from "./service.ts";

/*
 * Forms workspace resource links and per-reader card resolver (LK2; CHAT-129).
 *
 * Matches Forms' editor, responder, responses, and settings routes (`#/forms/:form`, `#/forms/:form/edit`,
 * `#/forms/:form/respond`, `#/forms/:form/responses`, `#/forms/:form/settings`) and resolves each item through
 * `service.getForm`, honoring smart-table permissions and published respondent audiences. Unauthorized, draft
 * non-editor, missing, or cross-organization links resolve strictly to `{ ref, state: "restricted" }`.
 */

export const formsResourceLinks: ResourceLinkDeclaration = {
  module: "forms",
  patterns: [
    "#/forms/:form/edit",
    "#/forms/:form/respond",
    "#/forms/:form/responses",
    "#/forms/:form/settings",
    "#/forms/:form",
  ],
  types: [FORM_RESOURCE_TYPE],
  idParam: "form",
};

function restrictedOf(item: ResourceLinkResolveItem): ResolvedCard {
  return {
    ref: item.ref,
    ...(item.target ? { target: item.target } : {}),
    ...(item.url ? { url: item.url } : {}),
    state: "restricted",
  };
}

export function formsResourceLinkResolver(options: {
  repository: FormsRepository;
  documents: Documents;
  service: FormsService;
  memberships?: Memberships;
}): ResourceLinkModuleResolver {
  const { repository, documents, service, memberships } = options;

  return {
    declaration: formsResourceLinks,
    async resolve(context: ExecutionContext, items: readonly ResourceLinkResolveItem[]): Promise<readonly ResolvedCard[]> {
      const results: ResolvedCard[] = [];
      for (const item of items) {
        if (item.ref.type !== FORM_RESOURCE_TYPE) {
          results.push(restrictedOf(item));
          continue;
        }
        if (item.ref.workspace && item.ref.workspace !== context.workspace) {
          results.push(restrictedOf(item));
          continue;
        }

        const view = await service.getForm(context, item.ref.id).catch(() => undefined);
        if (!view) {
          results.push(restrictedOf(item));
          continue;
        }

        const stored = (await repository.getForm(context.workspace, item.ref.id))
          ?? (await repository.getFormByFileId(context.workspace, item.ref.id));
        if (!stored || stored.workspaceId !== context.workspace) {
          results.push(restrictedOf(item));
          continue;
        }

        const baseEntry = await documents.entry(context.workspace, stored.baseFileId).catch(() => undefined);
        const ownerId = baseEntry?.accessOwner ?? baseEntry?.owner ?? stored.createdBy ?? "unknown";
        const ownerPerson = (await memberships?.people(context.workspace, [ownerId]).catch(() => []))?.[0];
        const ownerName = ownerPerson?.name ?? ownerId;

        let reader: ResolvedCardReader;
        if (view.mode === "respondent") {
          reader = { role: "commenter", canShare: false, canManage: false };
        } else {
          const baseCaps = await documents.capabilities(callerOf(context), stored.baseFileId).catch(() => undefined);
          const canManage = Boolean(baseCaps?.canManageAccess);
          const canShare = Boolean(baseCaps?.canShare || canManage);
          reader = {
            role: canManage ? "manager" : view.mode === "editor" ? "editor" : "viewer",
            canShare,
            canManage,
          };
        }

        const title = view.form?.title ?? view.respondentForm?.title ?? stored.title;
        results.push({
          ref: item.ref,
          ...(item.target ? { target: item.target } : {}),
          ...(item.url ? { url: item.url } : {}),
          state: "ok",
          kind: "form",
          name: title,
          owner: {
            id: ownerId,
            name: ownerName,
            isCaller: ownerId === context.actor.id,
          },
          activity: {
            savedAt: Math.max(0, Math.floor(stored.updatedAt || stored.createdAt || 0)),
          },
          reader,
          summarize: false,
          details: {
            formId: stored.id,
            status: stored.status,
            acceptingResponses: stored.publishing.acceptingResponses,
            questionCount: stored.questions.length,
            mode: view.mode,
            ...(view.mode !== "respondent" ? { audienceKind: stored.publishing.audience.kind } : {}),
          },
        });
      }
      return results;
    },
  };
}
