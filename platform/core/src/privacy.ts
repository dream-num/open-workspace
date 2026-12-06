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
