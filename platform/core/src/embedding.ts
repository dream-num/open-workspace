import type { CapabilityDefinition } from "./capability.ts";
import type { ResourceRef } from "./resource.ts";

export const EMBED_PROTOCOL = "open-workspace.embed.v1";
export const EMBED_LIMITS = { resources: 100, lifetimeSeconds: 600 } as const;
export type EmbedEntry = "picker" | "editor";

/** The authenticated caller supplies the audience, entry and permitted resources. Identity and organization come from its session. */
export type EmbedRequest = {
  /** An exact HTTPS origin, or HTTP on a loopback host for development. */
  audience: string;
  /** The server may shorten this lifetime. */
  lifetimeSeconds?: number;
} & (
  | { entry: "picker"; access: "read"; resourceIds: string[] }
  | { entry: "editor"; access: "read" | "edit"; resourceIds: [string] }
);

export interface EmbedGrant {
  /** A short-lived credential for the dedicated embedded endpoints. Never put it in an iframe URL. */
  token: string;
  /** Milliseconds since the Unix epoch. */
  expiresAt: number;
  entry: EmbedEntry;
  audience: string;
}

/** A resource the session holder still has permission to see. */
export interface EmbedResource { id: string; name: string; kind: string }
export interface EmbedSessionView { entry: EmbedEntry; access: "read" | "edit"; workspace: string; resources: EmbedResource[] }
export interface EmbedContent { snapshot: unknown; revision: number; writeMode: "snapshot" | "mutations" }
export interface EmbedMutation { id: string; params: { unitId: string; [key: string]: unknown } }
/** The content response selects the write path. A changed base is never silently overwritten. */
export type EmbedWrite = {
  /** Generated once per batch. Retry the same ID with exactly the original base and input until acknowledged. */
  changeId: string;
  base: number;
} & ({ snapshot: unknown; preview?: string } | { mutations: EmbedMutation[] });

export const embedRoutes = {
  page: (entry: EmbedEntry) => `/embed/${entry}`,
  session: "/workspace-api/embed/session",
  content: "/workspace-api/embed/content",
} as const;

/** Accept canonical origins only so the host, the workspace and postMessage all compare the same string. */
export function isEmbedOrigin(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    const url = new URL(value);
    if (url.origin !== value) return false;
    return url.protocol === "https:" || (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname));
  } catch { return false; }
}

const id = { type: "string", minLength: 1, maxLength: 256 };
export const issueEmbedSession = {
  id: "workspace.embed.issue", version: 1, oneTimeResult: true, module: "workspace", kind: "command", effect: "write", execution: "inline",
  idempotent: false, openWorld: false, requires: { scopes: ["read"] }, channels: ["http", "cli"],
  leftOut: {
    mcp: "The result is a credential to pass from a portal to its embedded frame. It must stay out of tool transcripts.",
    automation: "A short-lived frame credential belongs to a person using a portal and must stay out of flow history.",
  },
  description: "Issues a short-lived picker or editor session for the caller, restricted to one portal origin and the named resources. An editor in edit mode also requires write scope and current edit permission. Pass the credential to the workspace frame over its origin-checked channel.",
  input: {
    type: "object", additionalProperties: false, required: ["audience", "entry", "access", "resourceIds"],
    properties: {
      audience: { type: "string", minLength: 1, maxLength: 2048, examples: ["https://portal.example"] }, entry: { enum: ["picker", "editor"] },
      access: { enum: ["read", "edit"] },
      resourceIds: { type: "array", maxItems: EMBED_LIMITS.resources, uniqueItems: true, items: id },
      lifetimeSeconds: { type: "integer", minimum: 1, maximum: EMBED_LIMITS.lifetimeSeconds },
    },
    examples: [{ audience: "https://portal.example", entry: "picker", access: "read", resourceIds: ["report"] }],
    oneOf: [
      { type: "object", properties: { entry: { type: "string", enum: ["picker"] }, access: { type: "string", enum: ["read"] } } },
      { type: "object", properties: { entry: { type: "string", enum: ["editor"] }, resourceIds: { type: "array", items: id, minItems: 1, maxItems: 1 } } },
    ],
  },
  output: {
    type: "object", required: ["token", "expiresAt", "entry", "audience"],
    properties: {
      token: { type: "string", minLength: 1 }, expiresAt: { type: "integer" }, entry: { enum: ["picker", "editor"] },
      audience: { type: "string" },
    },
  },
} as const satisfies CapabilityDefinition;

/** A receiver checks both the expected window and the exact origin before handling these messages. */
export type EmbedFrameMessage =
  | { protocol: typeof EMBED_PROTOCOL; type: "ready"; entry: EmbedEntry }
  | { protocol: typeof EMBED_PROTOCOL; type: "picked"; resource: ResourceRef }
  | { protocol: typeof EMBED_PROTOCOL; type: "cancelled" }
  | { protocol: typeof EMBED_PROTOCOL; type: "saved"; resource: ResourceRef; revision: number };
export type EmbedHostMessage = { protocol: typeof EMBED_PROTOCOL; type: "open"; token: string };
