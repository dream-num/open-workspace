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
  /** The editor's entry as a native app opens it in a WebView (K5): top level, talking to the app over its bridge. */
  app: "/embed/editor?host=app",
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
  acts: [{ act: "create", resource: "identity.session" }],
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

/**
 * Why the editor stopped: the session no longer opens the file (expired, revoked, access taken away), the file
 * changed under an edit, or a save failed and may be tried again.
 */
export type EmbedErrorCode = "unavailable" | "conflict" | "save_failed";
/** A receiver checks both the expected window and the exact origin before handling these messages. */
export type EmbedFrameMessage =
  | { protocol: typeof EMBED_PROTOCOL; type: "ready"; entry: EmbedEntry }
  | { protocol: typeof EMBED_PROTOCOL; type: "picked"; resource: ResourceRef }
  | { protocol: typeof EMBED_PROTOCOL; type: "cancelled" }
  | { protocol: typeof EMBED_PROTOCOL; type: "saved"; resource: ResourceRef; revision: number }
  /** The editor was closed, by the person or at the host's request, after it tried to save what was pending. `saved` is false when an edit could not be saved. */
  | { protocol: typeof EMBED_PROTOCOL; type: "closed"; resource?: ResourceRef; revision?: number; saved: boolean }
  | { protocol: typeof EMBED_PROTOCOL; type: "error"; code: EmbedErrorCode };
/**
 * What a host sends the frame. A portal's `open` needs no audience, which the frame's address names; an app's names
 * the audience its session was created for. An `open` for the same app while the editor is open renews its session
 * without reopening the file. `close` asks the editor to save what is pending and answer `closed`.
 */
export type EmbedHostMessage =
  | { protocol: typeof EMBED_PROTOCOL; type: "open"; token: string; audience?: string }
  | { protocol: typeof EMBED_PROTOCOL; type: "close" };

/*
 * A native app (K5). Univer has no native SDK, so an iOS or Android app opens a file in a WebView on the page's
 * mobile editors (decision 0013). The app holds an OAuth token for its person (K1) and creates a session for one
 * file with `identity.embed.session.create`; the session's audience names the app instead of a portal origin. The
 * WebView loads `embedRoutes.app` at the top level. The page talks to the app through the bridge the app installs,
 * `window.webkit.messageHandlers.openWorkspace.postMessage(message)` on iOS or
 * `window.OpenWorkspace.postMessage(JSON.stringify(message))` on Android, and the app answers by evaluating
 * `window.postMessage(message, location.origin)` in the page. Neither the token nor the session is ever in an address.
 */
export const APP_AUDIENCE_PREFIX = "app:";
/** The names a native app gives its bridge: a WKScriptMessageHandler on iOS, a JavaScript interface or channel on Android. */
export const EMBED_APP_BRIDGE = { ios: "openWorkspace", android: "OpenWorkspace" } as const;
export const appAudience = (client: string) => APP_AUDIENCE_PREFIX + client;
export const isAppAudience = (value: unknown): value is string =>
  typeof value === "string" && value.startsWith(APP_AUDIENCE_PREFIX) && value.length > APP_AUDIENCE_PREFIX.length && value.length <= 2048;
/** The app's OAuth client id an app audience names. */
export const appOfAudience = (audience: string) => isAppAudience(audience) ? audience.slice(APP_AUDIENCE_PREFIX.length) : undefined;

export type AppEmbedRequest = {
  fileId: string;
  /** Read narrows the session to viewing. Without it the session edits where the person may edit and the app holds write scope. */
  access?: "read" | "edit";
  /** The server may shorten this lifetime. */
  lifetimeSeconds?: number;
};
export interface AppEmbedSession extends EmbedGrant {
  entry: "editor";
  /** What the session may do with the file, from the person's role on it and the app's grant. */
  access: "read" | "edit";
  /** The page to load in the WebView, relative to the workspace's address. */
  page: string;
}

export const createAppEmbedSession = {
  id: "identity.embed.session.create", version: 1, oneTimeResult: true, module: "identity", kind: "command", effect: "write", execution: "inline",
  acts: [{ act: "create", resource: "identity.session" }],
  idempotent: false, openWorld: false, requires: { scopes: ["read"] }, channels: ["http", "cli"],
  leftOut: {
    mcp: "The result is a credential a native app hands its WebView. It must stay out of tool transcripts.",
    automation: "A short-lived editor credential belongs to a person using an app and must stay out of flow history.",
  },
  description: "Creates a short-lived session that opens one file in the page's mobile editor inside a native app's WebView, for the person the app's OAuth token acts for. The session opens nothing but that file and lists nothing; it edits only where the person may edit and the app holds write scope, and ends when the app's grant is taken away. Answers the credential, its expiry, the access it carries and the page to load; pass the credential to the page over the app bridge, never in the address.",
  input: {
    type: "object", additionalProperties: false, required: ["fileId"],
    properties: {
      fileId: { ...id, description: "The file to open: a document, spreadsheet, presentation or another kind with an Office editor." },
      access: { enum: ["read", "edit"], description: "read to open the file for viewing only. Without it the session edits where it may." },
      lifetimeSeconds: { type: "integer", minimum: 1, maximum: EMBED_LIMITS.lifetimeSeconds },
    },
    examples: [{ fileId: "report" }, { fileId: "report", access: "read", lifetimeSeconds: 300 }],
  },
  output: {
    type: "object", required: ["token", "expiresAt", "entry", "audience", "access", "page"],
    properties: {
      token: { type: "string", minLength: 1 }, expiresAt: { type: "integer" }, entry: { enum: ["editor"] },
      audience: { type: "string", description: "app: and the app's client id; the page sends it back with every request." },
      access: { enum: ["read", "edit"] }, page: { type: "string", examples: [embedRoutes.app] },
    },
  },
} as const satisfies CapabilityDefinition;
