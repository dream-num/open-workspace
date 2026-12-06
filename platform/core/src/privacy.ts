import { administrationLeftOut, type CapabilityDefinition } from "./capability.ts";
import type { EventDefinition } from "./event.ts";

/*
 * Part S.1 — Minimum group size for people dashboards and reports (`organization.privacy.minimumGroupSize`).
 * Default is 10, hard floor is 5 (after Microsoft Viva Insights). Any dashboard or report showing
 * aggregate figures about people (adoption, trends, learning stats, after ANY combination of filters)
 * suppresses all rates, counts and raw rows whenever headcount < minimumGroupSize.
 */

export const ORGANIZATION_PRIVACY_RESOURCE = "organization.privacy";
export const MINIMUM_GROUP_SIZE_SETTING_KEY = "organization.privacy.minimumGroupSize";
export const DEFAULT_MINIMUM_GROUP_SIZE = 10;
export const HARD_FLOOR_MINIMUM_GROUP_SIZE = 5;
export const MAX_MINIMUM_GROUP_SIZE = 1000;

export interface OrganizationPrivacySettings {
  workspace: string;
  minimumGroupSize: number;
  defaultMinimumGroupSize: number;
  hardFloor: number;
}

export type MinimumGroupSizeResult<T extends Record<string, unknown>> =
  | {
    suppressed: true;
    headcount: number;
    minimumGroupSize: number;
    message: string;
  }
  | ({
    suppressed: false;
    headcount: number;
    minimumGroupSize: number;
  } & T);

/** Validates a candidate `organization.privacy.minimumGroupSize` value against the hard floor of 5. */
export function validateMinimumGroupSize(value: unknown): { ok: true; value: number } | { ok: false; error: string } {
  if (typeof value !== "number" || !Number.isInteger(value)) {
    return { ok: false, error: `organization.privacy.minimumGroupSize must be a whole integer of at least ${HARD_FLOOR_MINIMUM_GROUP_SIZE}.` };
  }
  if (value < HARD_FLOOR_MINIMUM_GROUP_SIZE) {
    return { ok: false, error: `organization.privacy.minimumGroupSize cannot be set below the hard floor of ${HARD_FLOOR_MINIMUM_GROUP_SIZE}.` };
  }
  if (value > MAX_MINIMUM_GROUP_SIZE) {
    return { ok: false, error: `organization.privacy.minimumGroupSize cannot exceed ${MAX_MINIMUM_GROUP_SIZE}.` };
  }
  return { ok: true, value };
}

/** Standard human-readable message shown when a cohort is smaller than the configured minimum group size. */
export function smallGroupMessage(minimumGroupSize: number): string {
  return `Fewer than ${minimumGroupSize} people`;
}

/**
 * Shared S.1 privacy gate: when `headcount < minimumGroupSize`, returns `{ suppressed: true, headcount, minimumGroupSize, message }`
 * and strictly omits every field of `payload` so no rate, figure, or raw row leaks over HTTP, MCP, or CLI.
 */
export function suppressSmallGroup<T extends Record<string, unknown>>(
  headcount: number,
  minimumGroupSize: number,
  payload: T,
): MinimumGroupSizeResult<T> {
  const effectiveFloor = Math.max(HARD_FLOOR_MINIMUM_GROUP_SIZE, Math.floor(minimumGroupSize));
  if (headcount < effectiveFloor) {
    return {
      suppressed: true,
      headcount,
      minimumGroupSize: effectiveFloor,
      message: smallGroupMessage(effectiveFloor),
    };
  }
  return {
    suppressed: false,
    headcount,
    minimumGroupSize: effectiveFloor,
    ...payload,
  };
}

function isStrictSubset(child: ReadonlySet<string>, parent: ReadonlySet<string>): boolean {
  if (child.size === 0 || child.size >= parent.size) return false;
  for (const uid of child) {
    if (!parent.has(uid)) return false;
  }
  return true;
}

function isSubset(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size > b.size) return false;
  for (const uid of a) {
    if (!b.has(uid)) return false;
  }
  return true;
}

function setsOverlap(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  for (const uid of a) {
    if (b.has(uid)) return true;
  }
  return false;
}

/**
 * Complementary suppression for Part S.1 department breakdowns:
 * 1. Parent-child strict-subset pass (bottom-up): for every visible row `P` with visible strict-subset rows
 *    `C_i ⊂ P`, ensures subtracting `⋃ C_i` (or any single `C_i`) from `P` never leaves between `1` and `minSize - 1`
 *    people exposed, and ensures no non-empty suppressed strict subset `S ⊂ P` is exposed via overlapping visible children.
 * 2. Top-level residual pass: ensures `overallUsers \ ⋃ visibleUsers` is never strictly between `1` and `minSize - 1`
 *    people without falsely suppressing unrelated siblings when suppressed rows are absorbed inside a larger visible ancestor.
 * Repeats both passes until a fixed point is reached.
 */
export function applyComplementarySuppression<
  Row extends { suppressed: boolean; headcount: number; minimumGroupSize?: number; message?: string },
>(
  overallUserIds: ReadonlySet<string>,
  minSize: number,
  rows: readonly { row: Row; userIds: ReadonlySet<string>; suppress: () => Row }[],
): Row[] {
  const effectiveFloor = Math.max(HARD_FLOOR_MINIMUM_GROUP_SIZE, Math.floor(minSize));
  const out = rows.map((entry) => entry.row);
  const suppressedIdx = new Set<number>();
  for (let i = 0; i < out.length; i += 1) {
    if (out[i]!.suppressed) suppressedIdx.add(i);
  }
  if (suppressedIdx.size === 0 && overallUserIds.size === 0) return out;

  const suppressIndex = (idx: number) => {
    suppressedIdx.add(idx);
    out[idx] = rows[idx]!.suppress();
  };

  while (true) {
    let changed = false;

    // 1. Parent-child strict-subset pass (smallest parent first = bottom-up through department trees).
    const visibleParents: number[] = [];
    for (let i = 0; i < rows.length; i += 1) {
      if (!suppressedIdx.has(i)) visibleParents.push(i);
    }
    visibleParents.sort((a, b) => rows[a]!.userIds.size - rows[b]!.userIds.size || a - b);

    for (const pIdx of visibleParents) {
      if (suppressedIdx.has(pIdx)) continue;
      const parentSet = rows[pIdx]!.userIds;
      if (parentSet.size === 0) continue;

      while (true) {
        const visibleChildren: number[] = [];
        for (let cIdx = 0; cIdx < rows.length; cIdx += 1) {
          if (cIdx === pIdx || suppressedIdx.has(cIdx)) continue;
          if (isStrictSubset(rows[cIdx]!.userIds, parentSet)) visibleChildren.push(cIdx);
        }
        if (visibleChildren.length === 0) break;

        const covered = new Set<string>();
        for (const cIdx of visibleChildren) {
          for (const uid of rows[cIdx]!.userIds) covered.add(uid);
        }
        let parentResidual = 0;
        for (const uid of parentSet) {
          if (!covered.has(uid)) parentResidual += 1;
        }

        const maximalChildren = visibleChildren.filter(
          (cIdx) => !visibleChildren.some((other) => other !== cIdx && isStrictSubset(rows[cIdx]!.userIds, rows[other]!.userIds)),
        );
        const violatesResidual = parentResidual > 0 && parentResidual < effectiveFloor;
        const singleChildViolators = visibleChildren.filter((cIdx) => parentSet.size - rows[cIdx]!.userIds.size < effectiveFloor);

        let violatesSuppressedZeroResidual = false;
        if (!violatesResidual && singleChildViolators.length === 0 && parentResidual === 0) {
          for (const sIdx of suppressedIdx) {
            const sSet = rows[sIdx]!.userIds;
            if (!isStrictSubset(sSet, parentSet)) continue;
            const intersecting = maximalChildren.filter((cIdx) => setsOverlap(sSet, rows[cIdx]!.userIds));
            const cleanlyAbsorbed = intersecting.length === 1 && isSubset(sSet, rows[intersecting[0]!]!.userIds);
            if (!cleanlyAbsorbed) {
              violatesSuppressedZeroResidual = true;
              break;
            }
          }
        }

        if (!violatesResidual && singleChildViolators.length === 0 && !violatesSuppressedZeroResidual) break;

        const pool = !violatesResidual && singleChildViolators.length > 0
          ? singleChildViolators
          : (maximalChildren.length > 0 ? maximalChildren : visibleChildren);
        pool.sort((a, b) => rows[a]!.row.headcount - rows[b]!.row.headcount || a - b);
        suppressIndex(pool[0]!);
        changed = true;
      }
    }

    // 2. Top-level pass against overallUserIds: only suppress when 0 < residual < effectiveFloor.
    const remainingVisible: number[] = [];
    for (let i = 0; i < rows.length; i += 1) {
      if (!suppressedIdx.has(i)) remainingVisible.push(i);
    }
    if (remainingVisible.length === 0) break;

    const visibleUsers = new Set<string>();
    for (const idx of remainingVisible) {
      for (const uid of rows[idx]!.userIds) visibleUsers.add(uid);
    }
    let residual = 0;
    for (const uid of overallUserIds) {
      if (!visibleUsers.has(uid)) residual += 1;
    }
    if (residual > 0 && residual < effectiveFloor) {
      const maximalVisible = remainingVisible.filter(
        (idx) => !remainingVisible.some((other) => other !== idx && isStrictSubset(rows[idx]!.userIds, rows[other]!.userIds)),
      );
      const pool = maximalVisible.length > 0 ? maximalVisible : remainingVisible;
      pool.sort((a, b) => rows[a]!.row.headcount - rows[b]!.row.headcount || a - b);
      suppressIndex(pool[0]!);
      changed = true;
    }

    if (!changed) break;
  }
  return out;
}

const adminBase = {
  version: 1,
  module: "organization",
  execution: "inline",
  openWorld: false,
  channels: ["http", "cli"],
  leftOut: administrationLeftOut,
  administrative: true,
} as const;

const privacyOutputSchema = {
  type: "object",
  additionalProperties: false,
  required: ["workspace", "minimumGroupSize", "defaultMinimumGroupSize", "hardFloor"],
  properties: {
    workspace: { type: "string" },
    minimumGroupSize: { type: "integer", minimum: HARD_FLOOR_MINIMUM_GROUP_SIZE },
    defaultMinimumGroupSize: { type: "integer", minimum: HARD_FLOOR_MINIMUM_GROUP_SIZE },
    hardFloor: { type: "integer", const: HARD_FLOOR_MINIMUM_GROUP_SIZE },
  },
} as const;

export const privacyCapabilities = {
  get: {
    ...adminBase,
    id: "organization.privacy.get",
    kind: "query",
    effect: "none",
    idempotent: true,
    requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: ORGANIZATION_PRIVACY_RESOURCE }],
    description: "Reads the organization's minimum group size privacy threshold (organization.privacy.minimumGroupSize, default 10, hard floor 5) applied to every dashboard and report showing aggregate figures about people.",
    input: { type: "object", additionalProperties: false, properties: {} },
    output: privacyOutputSchema,
  },
  update: {
    ...adminBase,
    id: "organization.privacy.update",
    kind: "command",
    effect: "write",
    idempotent: true,
    audited: true,
    requires: { scopes: ["write"] },
    acts: [{ act: "set_policy", resource: ORGANIZATION_PRIVACY_RESOURCE }],
    description: "Updates the organization's minimum group size privacy threshold (organization.privacy.minimumGroupSize) applied to people dashboards and reports. Requires organization.privacy.manage, refuses values below the hard floor of 5 or non-integers, and writes an audit record.",
    input: {
      type: "object",
      additionalProperties: false,
      required: ["minimumGroupSize"],
      properties: {
        minimumGroupSize: {
          type: "integer",
          minimum: HARD_FLOOR_MINIMUM_GROUP_SIZE,
          maximum: MAX_MINIMUM_GROUP_SIZE,
          description: `Minimum cohort size required before displaying people metrics (default ${DEFAULT_MINIMUM_GROUP_SIZE}, hard floor ${HARD_FLOOR_MINIMUM_GROUP_SIZE}).`,
        },
      },
    },
    output: privacyOutputSchema,
  },
} as const satisfies Record<string, CapabilityDefinition>;

export const privacyEvents = {
  changed: {
    type: "organization.privacy.changed",
    version: 1,
    resource: ORGANIZATION_PRIVACY_RESOURCE,
    description: "An administrator changed the organization's minimum group size privacy setting.",
    data: {
      type: "object" as const,
      additionalProperties: false,
      required: ["minimumGroupSize", "previousMinimumGroupSize"],
      properties: {
        minimumGroupSize: { type: "integer", minimum: HARD_FLOOR_MINIMUM_GROUP_SIZE, description: "New minimum group size threshold." },
        previousMinimumGroupSize: { type: "integer", minimum: HARD_FLOOR_MINIMUM_GROUP_SIZE, description: "Previous minimum group size threshold." },
      },
    },
  },
} as const satisfies Record<string, EventDefinition>;
