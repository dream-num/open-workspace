import { FILE_RESOURCE_TYPE, isTrashed } from "@open-workspace/core/files";
import type { ResourceRef } from "@open-workspace/core/resource";
import type { AudienceReader } from "@open-workspace/server-core/audiences";
import { callerOf } from "@open-workspace/server-core/documents";
import type { FilesAccess } from "./access.ts";
import type { FilesRepository } from "./repository.ts";

/*
 * Whether one person present in a shared place may read a file, for the audience service (AX2;
 * requirements-agent-host, AGH-010; docs/design/agent-host.md, section 9). It is the rule a search result is checked
 * with: what the person reaches through the authorization service, by their own grants, their groups, a conversation
 * the file was posted to and a shared drive's membership, of a file that is not in the trash. A trashed file is no
 * source for anyone. A file mounted from another system is not answered for here.
 *
 * Whether a file is under a protected place is not asked here, person by person: the audience service reads it once
 * from the file's placement, before anyone present is asked, and a protected file is then no source for the room, which
 * is no approved browser. Drive's files are placed by the authorization service, so that check always comes first.
 */
export function fileReader(store: Pick<FilesRepository, "catalog">, access: Pick<FilesAccess, "reach">): AudienceReader {
  return {
    type: FILE_RESOURCE_TYPE,
    async reads(context, resources) {
      const mine = (resource: ResourceRef) => resource.type === FILE_RESOURCE_TYPE && resource.workspace === context.workspace && resource.source === undefined;
      const ids = [...new Set(resources.filter(mine).map((resource) => resource.id))];
      if (!ids.length) return resources.map(() => false);
      // Every file's real ancestors come with it, so that inherited rights and a trashed folder above it are seen.
      const catalog = await store.catalog(context.workspace, ids);
      const reached = await access.reach(callerOf(context), catalog);
      const entries = new Map(catalog.map((file) => [file.id, file]));
      return resources.map((resource) => {
        const file = mine(resource) ? entries.get(resource.id) : undefined;
        return Boolean(file && reached.has(file.id) && !isTrashed(catalog, file));
      });
    },
  };
}
