import { Ajv } from "ajv";

export const authorizationDetailType = "open_workspace_grant";
export const grantDurations = ["once", "P1D", "P7D", "P30D", "P90D", "until_revoked"] as const;
export type GrantDuration = typeof grantDurations[number];
type Resource = { kind: string; id?: string };
type Audience = "organization" | string[];

export interface GrantItem {
  id: string;
  grant: string;
  acts: string[];
  resource: Resource;
  audience?: Audience;
  expiresAt?: number;
  confirm: boolean;
  source: "consent" | "administrator" | "policy";
  grantedBy: string;
  createdAt: number;
  usedAt?: number;
  revokedAt?: number;
}
export interface AuthorizationDetail {
  type: typeof authorizationDetailType;
  actions: string[];
  locations?: string[];
  resource: Resource;
  audience?: Audience;
  duration?: GrantDuration;
}

const id = { type: "string", minLength: 1, pattern: "\\S" };
const names = { type: "array", minItems: 1, uniqueItems: true, items: id };
const resource = { type: "object", additionalProperties: false, required: ["kind"], properties: { kind: id, id } };
const audience = { anyOf: [{ const: "organization" }, names] };
const time = { type: "integer", minimum: 0 };
export const grantItemSchema = {
  type: "object", additionalProperties: false, required: ["id", "grant", "acts", "resource", "confirm", "source", "grantedBy", "createdAt"],
  properties: { id, grant: id, acts: names, resource, audience, expiresAt: time, confirm: { type: "boolean" },
    source: { enum: ["consent", "administrator", "policy"] }, grantedBy: id, createdAt: time, usedAt: time, revokedAt: time },
};
export const authorizationDetailsSchema = {
  type: "array", minItems: 1, uniqueItems: true, items: {
    type: "object", additionalProperties: false, required: ["type", "actions", "resource"],
    properties: { type: { const: authorizationDetailType }, actions: names, locations: names, resource, audience, duration: { enum: grantDurations } },
  },
};
const validate = new Ajv().compile<AuthorizationDetail[]>(authorizationDetailsSchema);
export function validAuthorizationDetails(value: unknown): value is AuthorizationDetail[] {
  return validate(value);
}

export function grantEnd(duration: GrantDuration, now: () => number): number | undefined {
  if (duration === "once" || duration === "until_revoked") return undefined;
  return now() + Number(duration.slice(1, -1)) * 86_400_000;
}

export function approvedGrantItem(detail: AuthorizationDetail, duration: GrantDuration,
  identity: Pick<GrantItem, "id" | "grant" | "grantedBy">, now: () => number): GrantItem {
  const createdAt = now();
  const expiresAt = grantEnd(duration, () => createdAt);
  return { ...identity, acts: [...detail.actions], resource: { ...detail.resource }, ...(detail.audience ? { audience: detail.audience } : {}),
    ...(expiresAt === undefined ? {} : { expiresAt }), confirm: false, source: "consent", createdAt };
}
