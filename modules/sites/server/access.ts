import type { FileCapabilities, Role } from "@open-workspace/core/access";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { ResourceRef } from "@open-workspace/core/resource";
import { PUBLISHED_SITE, SITE_KIND, type SiteAccess, type SiteNavigationItem } from "@open-workspace/sites-contracts";
import type { Authorization, Placement } from "@open-workspace/server-core/authorization";
import { callerOf, type Documents } from "@open-workspace/server-core/documents";
import type { SitesRepository } from "./repository.ts";

/*
 * Who may do what to a Site (docs/design/sites.md, section 6). A Site has three kinds of access, as Google Sites' Share
 * dialog shows them: who edits the draft, who publishes, who sees the published site.
 *
 * - The draft is the Site's Drive file: its editors are the file's editors, shared as any file is (drive.access.*).
 * - The published site is a resource of its own, `sites.site`, by the Site's id: a viewer sees it, an editor publishes
 *   and restores, a manager decides who does both (sites.access.*). Whoever has a role on the draft has one here too,
 *   as from a container: a manager of the draft manages, an editor of the draft sees the published site and publishes
 *   only where the Site lets its editors publish, a viewer of the draft sees it. Grants here add publishers and
 *   viewers who have nothing to do with the draft, and give nothing on it.
 */

export const siteRef = (workspace: string, id: string): ResourceRef => ({ workspace, type: PUBLISHED_SITE, id });

const notFound = () => new WorkspaceError("not_found", "There is no such Site, or it has not been shared with you.");

/** The role a person's access to the draft gives them on the published site. */
function fromDraft(capabilities: Awaited<ReturnType<Documents["capabilities"]>>, editorsPublish: boolean): Role | undefined {
  if (!capabilities?.canRead) return undefined;
  if (capabilities.canManageAccess) return "manager";
  if (capabilities.canEdit) return editorsPublish ? "editor" : "viewer";
  return "viewer";
}

function placement(id: string, owner: string | undefined, role: Role | undefined): Placement {
  return { owner: owner ?? "", parents: [], boundary: { id, ...(role ? { role } : {}), actions: { delete: false, trash: false, move: false } } };
}

function rights(canEdit: boolean, published: FileCapabilities | undefined): SiteAccess | undefined {
  if (!published?.canRead && !canEdit) return undefined;
  return {
    canEdit, canView: Boolean(published?.canRead), canPublish: Boolean(published?.canRead && published.canEdit),
    canShare: Boolean(published?.canRead && published.canShare), canManage: Boolean(published?.canRead && published.canManageAccess),
  };
}

export function siteAccess(documents: Documents, authorization: Authorization, repository: SitesRepository) {
  /** The Site's Drive file, whoever may see it, when it is a Site that is not in Trash. */
  async function entryOf(workspace: string, id: string) {
    const entry = await documents.entry(workspace, id);
    return entry && entry.kind === SITE_KIND && !entry.trashedAt && !entry.inTrash ? entry : undefined;
  }

  authorization.register({
    type: PUBLISHED_SITE,
    reviewActions: ["read", "edit", "share", "manage_access"],
    async reviewCatalog(context, id, _departments, source) {
      const projects = await repository.projects(context.workspace, id ? [id] : undefined);
      const names = new Map<string, string>();
      const placements = new Map<string, Placement>();
      for (const project of projects) {
        const entry = await entryOf(context.workspace, project.id);
        if (!entry) continue;
        const draft = await source("drive.file", project.id);
        names.set(project.id, entry.name);
        placements.set(project.id, placement(project.id, entry.accessOwner, fromDraft(draft.capabilities, project.editorsPublish ?? false)));
      }
      return { names, placements };
    },
    async resolve(workspace, ids, context) {
      const projects = new Map((await repository.projects(workspace, ids)).map((project) => [project.id, project]));
      const placed = new Map<string, Placement>();
      for (const id of ids) {
        const entry = await entryOf(workspace, id);
        if (!entry) continue;
        const project = projects.get(id);
        // The system's own work, such as delivering an event, has no draft to stand on.
        const draft = context.actor.kind === "system" ? undefined : await authorization.check(context, { workspace, type: "drive.file", id }, "read")
          .then((reach) => reach.capabilities, () => undefined);
        const role = fromDraft(draft, project?.editorsPublish ?? false);
        placed.set(id, placement(id, entry.accessOwner, role));
      }
      return placed;
    },
  });

  /** Whether the context may do an action, without saying why not. */
  const may = (context: ExecutionContext, id: string, action: "read" | "edit" | "share" | "manage_access") =>
    authorization.check(context, siteRef(context.workspace, id), action).then(() => true, () => false);

  /** A single catalog read supplies the entry, draft rights and inherited publication role. */
  async function describe(context: ExecutionContext, id: string) {
    const { workspace } = context;
    if (!documents.inspectAccess) {
      const entry = await entryOf(workspace, id);
      if (!entry) return undefined;
      const [draft, published] = await Promise.all([
        documents.capabilities(callerOf(context), id).catch(() => undefined),
        authorization.check(context, siteRef(workspace, id), "read").then(reach => reach.capabilities, () => undefined),
      ]);
      return { entry, rights: rights(Boolean(draft?.canEdit), published), project: undefined };
    }
    const [file, project] = await Promise.all([
      documents.inspectAccess(callerOf(context), id), repository.project(workspace, id),
    ]);
    if (!file || file.entry.kind !== SITE_KIND || file.entry.trashedAt || file.entry.inTrash) return undefined;
    const role = context.actor.kind === "system" ? undefined : fromDraft(file.inherited, project?.editorsPublish ?? false);
    const placed = placement(id, file.entry.accessOwner, role);
    const published = await authorization.reach(context, PUBLISHED_SITE, new Map([[id, placed]]));
    return { entry: file.entry, rights: rights(file.canEdit, published.get(id)?.capabilities), project };
  }

  return {
    entryOf,
    describe,
    async navigation(context: ExecutionContext, items: SiteNavigationItem[]): Promise<SiteNavigationItem[]> {
      const visible: SiteNavigationItem[] = [];
      for (const item of items) {
        if (!("resource" in item.target)) {
          visible.push(item);
          continue;
        }
        const resource = item.target.resource;
        if (resource.workspace && resource.workspace !== context.workspace) continue;
        const ref = { ...resource, workspace: context.workspace };
        if (await authorization.check(context, ref, "read").then(() => true, () => false)) {
          visible.push({ label: item.label, target: { resource: ref } });
        }
      }
      return visible;
    },
    /** What the caller may do with a Site, or `undefined` when they have no access at all. */
    async of(context: ExecutionContext, id: string): Promise<SiteAccess | undefined> {
      return (await describe(context, id))?.rights;
    },
    /** Refuses unless the caller may change the draft. */
    async edit(context: ExecutionContext, id: string) {
      if (!await entryOf(context.workspace, id)) throw notFound();
      if (await documents.allowed(callerOf(context), id, "edit")) return;
      if (await documents.allowed(callerOf(context), id, "read") || await may(context, id, "read")) {
        throw new WorkspaceError("forbidden", "Changing this Site's draft needs an editor's access. Ask its owner to add you as an editor.");
      }
      throw notFound();
    },
    /** Refuses unless the caller may see the draft's previews: its editors and its publishers. */
    async preview(context: ExecutionContext, id: string) {
      if (!await entryOf(context.workspace, id)) throw notFound();
      if (await documents.allowed(callerOf(context), id, "edit") || await may(context, id, "edit")) return;
      if (await may(context, id, "read")) throw new WorkspaceError("forbidden", "Previews of the draft are for the Site's editors and publishers. You can see the published site.");
      throw notFound();
    },
    /** Refuses unless the caller may publish and restore. */
    async publish(context: ExecutionContext, id: string) {
      if (!await entryOf(context.workspace, id)) throw notFound();
      await authorization.check(context, siteRef(context.workspace, id), "edit").catch((error: unknown) => {
        if (error instanceof WorkspaceError && error.code === "forbidden") {
          throw new WorkspaceError("forbidden", "Publishing this Site needs its owner's permission: its editors publish only where the Site lets them, and publishers are added in its Share dialog.");
        }
        throw error;
      });
    },
    /** Refuses unless the caller may see the published site. */
    async view(context: ExecutionContext, id: string) {
      if (!await entryOf(context.workspace, id)) throw notFound();
      await authorization.check(context, siteRef(context.workspace, id), "read");
    },
    /** Refuses unless the caller manages who sees and publishes, and the Site's settings. */
    async manage(context: ExecutionContext, id: string) {
      if (!await entryOf(context.workspace, id)) throw notFound();
      await authorization.check(context, siteRef(context.workspace, id), "manage_access").catch((error: unknown) => {
        if (error instanceof WorkspaceError && error.code === "forbidden") throw new WorkspaceError("forbidden", "Only the Site's owners change its settings.");
        throw error;
      });
    },
  };
}
export type SiteAccessService = ReturnType<typeof siteAccess>;
