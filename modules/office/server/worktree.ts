import { API } from "@open-workspace/core/api";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { ServerConfigDefinition } from "@open-workspace/server-core/config/values";
import type { ServerModule } from "@open-workspace/server-core/module";

const reason = "Worktree is off in this release. Edit the current document or use version history.";
const setting: ServerConfigDefinition = {
  key: "features.worktree.enabled", type: "boolean", version: 1, default: false,
  label: "Document branches", description: "Worktree is off in this release. Version history, comments and saving remain available.",
  scopes: ["organization"], effect: "live", narrows: true, retainResetVersion: true,
  normalize(value) {
    if (value === true) throw new WorkspaceError("invalid_input", reason);
    return value;
  },
};

/** W12 registers the feature setting and explicit refusals. It publishes no document-branch capability. */
export const documentFeatures: ServerModule = {
  manifest: { id: "features", version: "0.1.0", platform: 1, essential: true, configuration: [setting] },
  async start({ app, allow }) {
    for (const prefix of [`${API}/worktrees`, `${API}/files/:id/worktrees`]) {
      for (const url of [prefix, `${prefix}/*`]) {
        app.route({
          method: ["GET", "POST", "PUT", "PATCH", "DELETE"], url, preHandler: allow("read"), schema: { hide: true },
          handler: async (_request, reply) => reply.code(503).send({ code: "not_enabled", message: reason }),
        });
      }
    }
    return {};
  },
};
