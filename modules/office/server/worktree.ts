import { API } from "@open-workspace/core/api";
import type { ConfigDefinition } from "@open-workspace/core/configuration";
import { CONFIGURATION } from "@open-workspace/server-core/config/service";
import { SettingError, type ServerModule } from "@open-workspace/server-core/module";

/*
 * Worktree stays off (W12; WT-01, WT-02, AT-10, AT-47). Branches of documents are optional and not built: people and
 * agents edit the current document, and nothing depends on a branch. This module holds the switch that says so, the
 * requirements' `features.worktree.enabled`, which is off by default; an organization may keep it off and never
 * turn it on, and a deployment that turns it on does not start, since there is nothing to turn on. It offers no
 * capability, so neither MCP, the command line nor flows find one, and it refuses whatever asks for a branch, with
 * the reason. Version history, comments and saving do not depend on it.
 */

const settings: ConfigDefinition[] = [{
  key: "worktree.enabled", version: 1, type: "boolean", label: "Worktree",
  description: "Branches of documents, made, compared and merged apart from the current document. Off, nothing offers them and the server refuses them; version history, comments and saving are not affected. Not built in this release, so it stays off.",
  default: false, scopes: ["organization"], narrows: true, effect: "live",
}];

/** Where a branch would be asked for: the workspace's own, and a file's. */
export const worktreeRoutes = [`${API}/worktrees`, `${API}/worktrees/*`, `${API}/files/:id/worktrees`, `${API}/files/:id/worktrees/*`];
export const WORKTREE_OFF = "Worktree is off in this workspace: documents are edited directly, and branches are not offered (worktree.enabled).";

export const worktree: ServerModule = {
  manifest: { id: "worktree", version: "0.1.0", platform: 1, requires: [CONFIGURATION], configuration: settings },
  async start({ app, allow }, services) {
    const configuration = services.get(CONFIGURATION);
    if (await configuration.value<boolean>("worktree.enabled")) {
      throw new SettingError("WORKSPACE_WORKTREE_ENABLED turns Worktree on, which this release does not have. Remove it, or set it to false.");
    }
    // Creating, changing, comparing and merging branches are refused the same way, whoever asks and however.
    for (const url of worktreeRoutes) {
      app.route({
        method: ["GET", "POST", "PUT", "PATCH", "DELETE"], url, preHandler: allow("read"), schema: { hide: true },
        handler: async (_request, reply) => reply.code(503).send({ code: "not_enabled", message: WORKTREE_OFF }),
      });
    }
    return {};
  },
};
