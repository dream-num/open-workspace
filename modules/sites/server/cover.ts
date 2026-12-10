import type { ExecutionContext } from "@open-workspace/core/context";
import { HOME_PAGE } from "@open-workspace/sites-contracts";
import type { SiteCoverPages } from "@open-workspace/server-core/documents";
import type { SiteAccessService } from "./access.ts";
import type { SitesRepository } from "./repository.ts";

/** Select the immutable home page independently for each caller, including release-only viewers. */
export function siteCoverPages(repository: SitesRepository, access: SiteAccessService, enabled: (workspace: string) => Promise<boolean>): SiteCoverPages {
  async function versionFor(who: ExecutionContext, id: string) {
    if (!await enabled(who.workspace) || !await access.entryOf(who.workspace, id)) return;
    const rights = await access.of(who, id);
    if (!rights) return;
    const project = await repository.project(who.workspace, id);
    if (!project) return;
    if (rights.canEdit || rights.canPublish) return project.version;
    if (rights.canView && project.release) return (await repository.release(who.workspace, project.release))?.version;
  }
  async function snapshot(workspace: string, id: string, version: number) {
    const saved = await repository.version(workspace, id, version);
    if (!saved) return;
    const home = saved.files.find(file => file.path === HOME_PAGE && !file.driveFile);
    if (!home || home.size > 8 * 1024 * 1024) return;
    const assets = [home];
    let size = home.size;
    for (const file of saved.files) {
      if (file.driveFile || !/^(text\/css|image\/|font\/)/.test(file.type)) continue;
      if (assets.length >= 512 || size + file.size > 16 * 1024 * 1024) continue;
      assets.push(file);
      size += file.size;
    }
    const blobs = await repository.blobs(workspace, assets.map(file => file.hash));
    if (!blobs.has(home.hash)) return;
    const files = assets.flatMap(({ path, type, hash }) => {
      const content = blobs.get(hash);
      return content === undefined ? [] : [{ path, type: type.split(";")[0], content }];
    });
    return { files };
  }
  async function draftVersion(workspace: string, id: string) {
    if (await enabled(workspace)) return (await repository.project(workspace, id))?.version;
  }
  return { versionFor, draftVersion, snapshot };
}
