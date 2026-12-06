import { translateSettings } from "@open-workspace/core/configuration";
import { WORKTREES_OFFERED } from "@open-workspace/core/office-review";
import type { ServerConfigDefinition } from "@open-workspace/server-core/config/values";
import { CONFIGURATION } from "@open-workspace/server-core/config/service";
import { DOCUMENT_REVIEW } from "@open-workspace/server-core/document-review";
import { DOCUMENTS } from "@open-workspace/server-core/documents";
import type { ServerModule } from "@open-workspace/server-core/module";
import { TASKS } from "@open-workspace/server-core/tasks";
import { OFFICE_REPOSITORY } from "./locale/repository.ts";
import { reviewHolds, worktreesOffered } from "./review/holds.ts";
import settingsZhCN from "./settings.zh-CN.ts";

/*
 * Whether the organization offers worktrees (AGP-050, control 1; WT-01, WT-02): off by default, turned on by an
 * administrator, in a deployment of one person by its owner. Where it is on, the owner of a document may ask that
 * agent changes to it be reviewed (review/service.ts). Turning it off again stops new worktrees and merges and keeps
 * what exists; nothing merges by that.
 */
const setting: ServerConfigDefinition = {
  key: WORKTREES_OFFERED, type: "boolean", version: 1, default: false,
  label: "Offer worktrees",
  description: "Lets the owner of a document ask that agent changes to it be reviewed: every change an agent, an app or a service account makes to its content then goes into a worktree, which a person reviews and merges. Off, no document has the setting, and existing worktrees are kept and not merged.",
  scopes: ["organization"], effect: "live", retainResetVersion: true,
};

/** The organization's switch, and the answer other modules ask before they keep an agent's content (AGP-053). */
export const documentFeatures: ServerModule = {
  manifest: { id: "features", version: "0.2.0", platform: 1, essential: true, configuration: translateSettings([setting], { "zh-CN": settingsZhCN }), optional: [OFFICE_REPOSITORY, TASKS, CONFIGURATION, { ...DOCUMENTS, lookup: "on-use" }], provides: [DOCUMENT_REVIEW] },
  start(_context, services) {
    const repository = services.find(OFFICE_REPOSITORY);
    const configuration = services.find(CONFIGURATION);
    services.provide(DOCUMENT_REVIEW, {
      holds: repository
        ? reviewHolds(repository, services.find(TASKS), worktreesOffered(configuration), configuration, () => services.find(DOCUMENTS))
        : async () => false,
    });
    return {};
  },
};
