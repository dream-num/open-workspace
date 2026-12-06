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

/**
 * Complementary suppression for Part S.1 department breakdowns:
 * When an aggregate breakdown (`rows`) contains suppressed rows (or leaves unassigned people outside the
 * unsuppressed rows) such that `overallUsers \ unsuppressedUsers` has strictly between `1` and `minSize - 1`
 * people, subtracting the unsuppressed rows from the overall total would expose metrics for a small group.
 * Iteratively suppresses the smallest remaining unsuppressed row until either the hidden residual reaches
 * `>= minSize` (or `0`) or no unsuppressed rows remain.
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

  const hiddenCount = (): number => {
    const visibleUsers = new Set<string>();
    for (let i = 0; i < rows.length; i += 1) {
      if (suppressedIdx.has(i)) continue;
      for (const uid of rows[i]!.userIds) visibleUsers.add(uid);
    }
    let hidden = 0;
    for (const uid of overallUserIds) {
      if (!visibleUsers.has(uid)) hidden += 1;
    }
    return hidden;
  };

  while (true) {
    // Find remaining unsuppressed rows.
    const candidates: number[] = [];
    for (let i = 0; i < rows.length; i += 1) {
      if (!suppressedIdx.has(i)) candidates.push(i);
    }
    if (candidates.length === 0) break;
    const residual = hiddenCount();
    // Safe if 0 people are hidden AND no suppressed row has > 0 members, OR residual >= effectiveFloor.
    const hasNonEmptySuppressed = [...suppressedIdx].some((idx) => rows[idx]!.userIds.size > 0);
    if (residual >= effectiveFloor) break;
    if (residual === 0 && !hasNonEmptySuppressed) break;
    // Suppress the smallest remaining unsuppressed row (ties broken deterministically by index).
    candidates.sort((a, b) => rows[a]!.row.headcount - rows[b]!.row.headcount || a - b);
    const victim = candidates[0]!;
    suppressedIdx.add(victim);
    out[victim] = rows[victim]!.suppress();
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
