import {
  applyComplementarySuppression,
  DEFAULT_MINIMUM_GROUP_SIZE,
  HARD_FLOOR_MINIMUM_GROUP_SIZE,
  MINIMUM_GROUP_SIZE_SETTING_KEY,
  smallGroupMessage,
  suppressSmallGroup,
  validateMinimumGroupSize,
  type MinimumGroupSizeResult,
} from "@open-workspace/core/privacy";
import { token } from "./module.ts";

/*
 * Part S.1 — Shared minimum group size port (`MINIMUM_GROUP_SIZE`) for every people dashboard and report.
 * Provided by `modules/organization/server` and consumed optionally (`lookup: "on-use"`) by `modules/admin`,
 * `modules/models` (learning stats), and any future module showing aggregate figures about people.
 */

export interface MinimumGroupSizeService {
  /** Returns the workspace's configured minimum group size (always >= 5, default 10). */
  getMinimumGroupSize(workspace: string): Promise<number>;
}

export const MINIMUM_GROUP_SIZE = token<MinimumGroupSizeService>(
  "workspace.minimum-group-size",
  "organization privacy minimum group size for people dashboards and reports",
  "on-use",
);

/** Resolves the workspace's effective minimum group size, safely defaulting to 10 with hard floor 5. */
export async function getMinimumGroupSize(
  service: MinimumGroupSizeService | undefined,
  workspace: string,
): Promise<number> {
  if (!service) return DEFAULT_MINIMUM_GROUP_SIZE;
  const configured = await service.getMinimumGroupSize(workspace);
  const checked = validateMinimumGroupSize(configured);
  return checked.ok ? checked.value : Math.max(HARD_FLOOR_MINIMUM_GROUP_SIZE, DEFAULT_MINIMUM_GROUP_SIZE);
}

export {
  applyComplementarySuppression,
  DEFAULT_MINIMUM_GROUP_SIZE,
  HARD_FLOOR_MINIMUM_GROUP_SIZE,
  MINIMUM_GROUP_SIZE_SETTING_KEY,
  smallGroupMessage,
  suppressSmallGroup,
  validateMinimumGroupSize,
  type MinimumGroupSizeResult,
};
