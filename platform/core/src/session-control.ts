import { administrationLeftOut, type CapabilityDefinition, type JsonSchema } from "./capability.ts";
import type { EventDefinition } from "./event.ts";

/*
 * Session control (BP18; ADP-001 to ADP-003): where a member is signed in, as an organization's administrators see
 * it, and ending one session or all of them. Shared by the server, which answers the capabilities, and the page,
 * whose Admin › Security › Session control draws them.
 *
 * A session is named here by an id made from the id it is kept under, which is itself the SHA-256 of its token: the
 * name signs nobody in and cannot be turned back into what does.
 */

/** The type of the resource a session is, in events and the audit. */
export const SESSION_RESOURCE = "identity.session";

/** The settings Session control draws itself: the web session's length, and how often connected apps sign in again. */
export const sessionSettingKeys = {
  web: "identity.sessionMaxHours",
  apps: "identity.appSessionMaxHours",
  appScope: "identity.appSessionScope",
  trustedExempt: "identity.appSessionTrustedExempt",
} as const;

/** The lengths the page offers, in hours, as Google's console offers them; a value set elsewhere is shown as it is. */
export const webSessionChoices: readonly number[] = [1, 4, 8, 12, 16, 24, 168, 336, 720];
export const appSessionChoices: readonly number[] = [1, 4, 8, 12, 16, 24, 168, 336, 720];

/**
 * Which connected apps `identity.appSessionMaxHours` holds for: those that hold administration, as Google's control
 * holds for its cloud console and tools, or all of them. An app it does not hold for follows the web session's length.
 */
export const appSessionScopes = ["administration", "all"] as const;
export type AppSessionScope = typeof appSessionScopes[number];

/** A session of a member, as an administrator of their organization sees it. */
export interface MemberSession {
  /** Names the session for `identity.session.end`. It is not the session's token and signs nobody in. */
  id: string;
  /** The browser and system that signed in, as the browser named them: "Chrome on macOS". Absent when it named none. */
  device?: string;
  /** The two parts of `device` where both were recognised, for a page that says it in its own language. */
  browser?: string;
  system?: string;
  signedInAt: number;
  /** When it was last used, to within a few minutes. */
  lastUsedAt?: number;
  /** When it ends by itself, whichever comes first of its own end and the organization's longest. */
  endsAt: number;
  /** Whether it works in the organization of the administrator who asks. Another organization is never named. */
  here: boolean;
}

const user = { type: "string", minLength: 1, maxLength: 200, description: "The member's user id, as organization.member.list gives it." } as const;
const session: JsonSchema = {
  type: "object", additionalProperties: false, required: ["id", "signedInAt", "endsAt", "here"],
  properties: {
    id: { type: "string", description: "Names the session for identity.session.end. It signs nobody in." },
    device: { type: "string", description: "The browser and system, such as \"Chrome on macOS\"." },
    browser: { type: "string", description: "The browser's name, where it was recognised." }, system: { type: "string", description: "The system's name, where it was recognised." },
    signedInAt: { type: "number" }, lastUsedAt: { type: "number" }, endsAt: { type: "number" },
    here: { type: "boolean", description: "Whether the session works in the caller's organization." },
  },
};

const common = { version: 1, module: "identity", execution: "inline", openWorld: false, administrative: true, channels: ["http", "cli"], leftOut: administrationLeftOut } as const;

export const sessionCapabilities = {
  list: {
    ...common, id: "identity.session.list", kind: "query", effect: "none", idempotent: true, audited: true, requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: SESSION_RESOURCE }],
    description: "Lists where a member of the caller's organization is signed in, for the organization's administrators: each browser session with its browser and system, when it began, when it was last used, when it ends and whether it works in this organization, and how many apps the member connected here. Never a token or a cookie. Use identity.session.end to sign the member out of one session or of all.",
    input: { type: "object", required: ["user"], additionalProperties: false, properties: { user } },
    output: {
      type: "object", required: ["user", "sessions", "apps"], additionalProperties: false,
      properties: {
        user: { type: "string" }, sessions: { type: "array", items: session },
        apps: { type: "integer", description: "How many apps the member connected in this organization, whose tokens identity.session.end with all: true ends." },
      },
    },
  },
  end: {
    ...common, id: "identity.session.end", kind: "command", effect: "destructive", idempotent: true, requires: { scopes: ["write"] },
    acts: [{ act: "revoke", resource: SESSION_RESOURCE }],
    description: "Signs a member of the caller's organization out, for the organization's administrators. With session, ends that one browser session: the browser is asked to sign in again at its next call. With all: true, ends every session of the member, in whichever of their organizations it works since a session may switch among them, and the tokens their apps hold in this organization, so that nothing of theirs goes on; what they allowed each app stands, and an app works again once the member signs it in. Give exactly one of session and all. The member is not removed and may sign in again at once: suspend or remove them with organization.member.update or organization.member.remove to keep them out. Answers how many sessions and apps were ended.",
    input: {
      type: "object", required: ["user"], additionalProperties: false,
      properties: {
        user, session: { type: "string", minLength: 1, maxLength: 100, description: "The session's id, as identity.session.list gives it." },
        all: { type: "boolean", description: "End every session of the member and the tokens their apps hold in this organization." },
      },
    },
    output: {
      type: "object", required: ["sessions", "apps"], additionalProperties: false,
      properties: { sessions: { type: "integer", description: "How many browser sessions ended." }, apps: { type: "integer", description: "How many apps' tokens ended." } },
    },
  },
} satisfies Record<string, CapabilityDefinition>;

/** What happens to sessions by an administrator's hand. It names the member, never a session's token. */
export const sessionEvents = {
  ended: {
    type: "identity.session.ended", version: 1, resource: SESSION_RESOURCE,
    description: "An administrator signed a member of the organization out of one session or of all of them.",
    data: {
      type: "object", additionalProperties: false, required: ["user", "sessions", "apps", "all"],
      properties: {
        user: { type: "string", description: "The member's user id." },
        sessions: { type: "integer", description: "How many browser sessions ended." },
        apps: { type: "integer", description: "How many apps' tokens ended." },
        all: { type: "boolean", description: "Whether everything of the member was ended, or one session." },
      },
    },
  },
} satisfies Record<string, EventDefinition>;

/** The browser and the system a User-Agent header names, each only where it is one this knows. */
export function deviceParts(userAgent: string | undefined): { browser?: string; system?: string } {
  const agent = userAgent?.trim() ?? "";
  const browser = /\bEdg(?:e|A|iOS)?\//.test(agent) ? "Edge" : /\bOPR\//.test(agent) ? "Opera" : /\bFirefox\//.test(agent) ? "Firefox"
    : /\b(?:Chrome|CriOS)\//.test(agent) ? "Chrome" : /\bSafari\//.test(agent) ? "Safari" : undefined;
  const system = /\bAndroid\b/.test(agent) ? "Android" : /\b(?:iPhone|iPad|iPod)\b/.test(agent) ? "iOS" : /\bWindows\b/.test(agent) ? "Windows"
    : /\bMac OS X\b|\bMacintosh\b/.test(agent) ? "macOS" : /\bCrOS\b/.test(agent) ? "ChromeOS" : /\bLinux\b/.test(agent) ? "Linux" : undefined;
  return { ...(browser ? { browser } : {}), ...(system ? { system } : {}) };
}

/**
 * The browser and system a User-Agent header names, in a few words. It is for a person choosing which session to
 * end, so it prefers saying less to guessing: an agent it does not know is given back shortened.
 */
export function deviceLabel(userAgent: string | undefined): string | undefined {
  const agent = userAgent?.trim();
  if (!agent) return undefined;
  const { browser, system } = deviceParts(agent);
  if (browser && system) return `${browser} on ${system}`;
  return browser ?? system ?? agent.slice(0, 60);
}
