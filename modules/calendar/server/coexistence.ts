import type { Notifications } from "@open-workspace/server-core/notifications";
import { mirrorId, occurrenceConflict, resolveOccurrenceTime, syncGoogleMeetings } from "./google-meeting-sync.ts";
import { googleOAuth, googleRedirect, rejectedGoogleGrant, supportsGoogleLogin, type GoogleAuthorization, type GoogleGrant } from "./google-oauth.ts";
import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { EXTERNAL_CALENDAR_FETCH_TIMEOUT_MS } from "./providers/types.ts";
import { appointmentMeetingType } from "@open-workspace/calendar-contracts/booking";
import {
  calendarProviderKinds,
  externalAccountStatuses,
  externalCalendarProviderKinds,
  type CalendarExternalAccountView,
  type OccurrenceTimeChoice,
  type CalendarProviderAbilities,
  type CalendarProviderConnectionView,
  type ExternalCalendarProviderKind,
  type ExternalWriteOutcome,
} from "@open-workspace/calendar-contracts/coexistence";
import { administrationLeftOut, type CapabilityDefinition, type JsonSchema } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { EventDefinition } from "@open-workspace/core/event";
import { instantSchema, timeZoneSchema, type Instant, type TimeZoneId } from "@open-workspace/core/localization";
import { administers } from "@open-workspace/core/organization";
import { expandSeries } from "@open-workspace/intl/recurrence";
import { epochMilliseconds, instant, type ITimeService } from "@open-workspace/intl/time";
import type { AdminPrivilegeService } from "@open-workspace/server-core/admin-roles";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { SecretStore } from "@open-workspace/server-core/config/secrets";
import type { MeetAttendeeSync } from "@open-workspace/server-core/calls";
import type { Tasks } from "@open-workspace/server-core/tasks";
import type { Events } from "@open-workspace/server-core/events";
import { hidesDetails, primaryId, type CalendarAccess } from "./access.ts";
import type {
  CalendarCoexistenceRepository,
  CalendarExternalAccountRecord,
  CalendarExternalBusySpanRecord,
  CalendarProviderConnectionRecord,
} from "./coexistence-repository.ts";
import {
  calendarProviderCatalog,
  checkProviderEndpoint,
  createCalendarProviders,
  DEFAULT_ADDRESS_RULES,
  defaultCalendarProviderAbilities,
  normalizeProviderEndpoint,
  type AddressRules,
  type CalendarProviderCredential,
  type CalendarWriteEventInput,
} from "./providers/index.ts";
import type { CalendarRepository, EventRecord } from "./repository.ts";

/*
 * Calendar coexistence service (BP81; Part CL — CL.1, CL.2; COX-BP-001 to COX-BP-004, AC 17).
 *
 * - Organization administrators connect external calendar providers (Google Calendar, Microsoft 365,
 *   CalDAV) with sealed client secrets and an explicit organization write-back policy (`orgWriteAllowed`).
 * - Members connect their own external calendar accounts with sealed credentials and a personal write-back
 *   opt-in toggle (`userWriteEnabled`, off by default).
 * - CL.1 no-full-copy rule: ONLY minimal busy spans (`startAt`, `endAt`, `busyKind`) and freshness
 *   timestamps (`fetchedAt`, `expiresAt`) are stored in `calendar_external_busy_cache`.
 * - CL.2 boundary: zero ingestion of outside meeting transcripts, outside chat histories, or outside file
 *   permissions.
 * - P.3 no-model compliance: 100% deterministic; zero AI model dependency.
 */

const DAY = 86_400_000;
const DEFAULT_CACHE_TTL_MS = 5 * 60_000;
const DEFAULT_FAILURE_BACKOFF_MS = 60_000;
const MAX_SYNC_RANGE_MS = 400 * DAY;

export const CALENDAR_PROVIDERS_PRIVILEGE = "calendar.providers.manage";

const idSchema: JsonSchema = { type: "string", minLength: 1, maxLength: 200 };
const externalKindSchema: JsonSchema = {
  type: "string",
  enum: [...externalCalendarProviderKinds],
  description: "External calendar provider family: google, microsoft, or caldav.",
};
const providerKindSchema: JsonSchema = {
  type: "string",
  enum: [...calendarProviderKinds],
  description: "Calendar provider family: workspace, google, microsoft, or caldav.",
};
const abilitiesSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["readEvents", "writeEvents", "freeBusy", "invitations", "rooms", "changeNotifications"],
  properties: {
    readEvents: { type: "boolean", description: "Whether the provider can read event windows for busy classification." },
    writeEvents: { type: "boolean", description: "Whether the provider supports writing workspace events back." },
    freeBusy: { type: "boolean", description: "Whether the provider supports free/busy queries." },
    invitations: { type: "boolean", description: "Whether the provider supports meeting invitations." },
    rooms: { type: "boolean", description: "Whether the provider supports bookable rooms." },
    changeNotifications: { type: "boolean", description: "Whether the provider supports change notifications." },
  },
};
const partialAbilitiesSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  properties: abilitiesSchema.properties,
  description: "Optional overrides for the provider's declared abilities.",
};
const providerCatalogEntrySchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["kind", "name", "builtIn", "abilities"],
  properties: {
    kind: providerKindSchema,
    name: { type: "string" },
    builtIn: { type: "boolean" },
    abilities: abilitiesSchema,
  },
};
const connectionViewSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["id", "kind", "displayName", "abilities", "orgWriteAllowed", "enabled", "createdAt", "updatedAt"],
  properties: {
    id: idSchema,
    kind: externalKindSchema,
    displayName: { type: "string" },
    endpointUrl: { type: "string", description: "Provider base URL (shown to administrators only)." },
    clientId: { type: "string", description: "OAuth client ID or service identifier (shown to administrators only)." },
    googleOAuth: { type: "boolean" }, redirectUri: { type: "string" },
    hasSecret: { type: "boolean", description: "Whether a sealed client secret is stored (never reveals the secret)." },
    abilities: abilitiesSchema,
    orgWriteAllowed: { type: "boolean", description: "Whether the organization allows members to opt into writing workspace events back to this provider." },
    enabled: { type: "boolean", description: "Whether this provider connection is enabled for workspace members." },
    createdBy: { type: "string" },
    createdAt: instantSchema,
    updatedAt: instantSchema,
  },
};
const externalAccountViewSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "id", "userId", "connectionId", "providerKind", "connectionName",
    "externalAccountLabel", "userWriteEnabled", "orgWriteAllowed", "canWrite",
    "status", "createdAt", "updatedAt",
  ],
  properties: {
    id: idSchema,
    userId: { type: "string" },
    connectionId: idSchema,
    providerKind: externalKindSchema,
    connectionName: { type: "string" },
    externalAccountLabel: { type: "string" },
    userWriteEnabled: { type: "boolean", description: "Member's personal opt-in for writing workspace events to this outside calendar." },
    orgWriteAllowed: { type: "boolean", description: "Whether the organization connection permits external write-back." },
    autoRefresh: { type: "boolean" }, renewedAt: instantSchema,
    pendingMeetings: { type: "integer", minimum: 0 },
    meetingSyncEnabled: { type: "boolean" }, meetingCalendarId: { type: "string" }, meetingCalendarName: { type: "string" },
    canWrite: { type: "boolean", description: "True only when organization write, user write, provider writeEvents ability, and connection status are all enabled." },
    status: { type: "string", enum: [...externalAccountStatuses] },
    lastSyncedAt: instantSchema,
    cachedBusyCount: { type: "integer", minimum: 0 },
    createdAt: instantSchema,
    updatedAt: instantSchema,
  },
};

export const externalSyncSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["written"],
  description: "Outcome of optional write-back to the caller's connected outside calendar (BP81; CL.1).",
  properties: {
    written: { type: "boolean" },
    accountId: { type: "string" },
    connectionId: { type: "string" },
    provider: externalKindSchema,
    externalEventId: { type: "string" },
    uid: { type: "string" },
    reason: {
      type: "string",
      enum: ["org_write_disabled", "user_write_disabled", "provider_unsupported", "no_connected_account", "account_inactive", "provider_error"],
    },
  },
};

const base = { version: 1, module: "calendar", execution: "inline" } as const;
const everywhere = { ...base, channels: ["http", "mcp", "cli", "automation"] } as const;
const adminCommand = {
  ...base,
  kind: "command",
  effect: "write",
  idempotent: false,
  openWorld: false,
  requires: { scopes: ["write"] },
  channels: ["http", "cli"],
  leftOut: administrationLeftOut,
  administrative: true,
} as const;

const browserOnly = "Google sends the one-time authorization code to the authenticated browser callback.";
export const coexistenceOperations = {
  googleAuthorize: {
    ...base, id: "calendar.google.authorize", kind: "command", effect: "write", idempotent: false, openWorld: false,
    channels: ["http", "cli", "mcp"], leftOut: { automation: "A person must sign in to Google in their browser." },
    requires: { scopes: ["write"] }, acts: [{ act: "edit", resource: "calendar.calendar" }],
    description: "Starts Google sign-in for the current member. Open the returned URL to connect or reconnect their calendar.",
    input: { type: "object", additionalProperties: false, required: ["connectionId", "write"],
      properties: { connectionId: idSchema, accountId: idSchema, write: { type: "boolean" } } },
    output: { type: "object", additionalProperties: false, required: ["url"], properties: { url: { type: "string" } } },
  },
  googleFinish: {
    ...base, id: "calendar.google.finish", kind: "command", effect: "external", idempotent: false, openWorld: true,
    channels: ["http"], leftOut: { mcp: browserOnly, cli: browserOnly, automation: browserOnly },
    requires: { scopes: ["write"] }, acts: [{ act: "edit", resource: "calendar.calendar", reaches: ["outside"] }],
    description: "Exchanges the browser's Google authorization code and saves an offline grant for the signed-in member.",
    input: { type: "object", additionalProperties: false, required: ["state", "code"],
      properties: { state: { type: "string", maxLength: 2048 }, code: { type: "string", maxLength: 4096 } } },
    output: { type: "object", additionalProperties: false, required: ["accountId"], properties: { accountId: idSchema } },
  },
  listProviders: {
    ...everywhere,
    id: "calendar.provider.list",
    kind: "query",
    effect: "none",
    idempotent: true,
    openWorld: false,
    requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: "calendar.calendar" }],
    description: "Lists the four built-in calendar provider families with their declared abilities (workspace, google, microsoft, caldav) and the organization's configured external provider connections. Members see enabled providers; administrators see full non-secret connection details.",
    input: {
      type: "object",
      additionalProperties: false,
      properties: {
        kind: externalKindSchema,
        includeDisabled: { type: "boolean", description: "Administrators may pass true to include disabled provider connections." },
      },
    },
    output: {
      type: "object",
      additionalProperties: false,
      required: ["providers", "connections"],
      properties: {
        googleRedirectUri: { type: "string" },
        providers: { type: "array", items: providerCatalogEntrySchema },
        connections: { type: "array", items: connectionViewSchema },
      },
    },
  },
  createProvider: {
    ...adminCommand,
    id: "calendar.provider.create",
    acts: [{ act: "create", resource: "calendar.calendar", reaches: ["people"] }],
    description: "Creates an organization external calendar provider connection (Google Calendar, Microsoft 365, or CalDAV) with optional sealed client secret, endpoint URL, declared abilities, and organization-level write-back policy. Requires calendar.providers.manage administrator privilege.",
    input: {
      type: "object",
      additionalProperties: false,
      required: ["kind", "displayName"],
      properties: {
        kind: externalKindSchema,
        displayName: { type: "string", minLength: 1, maxLength: 200, description: "Human-readable name shown in Admin and member Calendar settings." },
        endpointUrl: { type: "string", maxLength: 2000, description: "Optional custom provider API or CalDAV collection URL (http or https)." },
        clientId: { type: "string", maxLength: 500, description: "Optional OAuth client ID or service identifier." },
        clientSecret: { type: "string", maxLength: 4000, description: "Optional client secret, sealed at rest and never returned in responses or events." },
        abilities: partialAbilitiesSchema,
        orgWriteAllowed: { type: "boolean", description: "Whether members may opt into writing workspace events back to this provider (default false)." },
        enabled: { type: "boolean", description: "Whether this provider connection is enabled for members (default true)." },
      },
    },
    output: connectionViewSchema,
  },
  updateProvider: {
    ...adminCommand,
    id: "calendar.provider.update",
    acts: [{ act: "edit", resource: "calendar.calendar", reaches: ["people"] }],
    description: "Updates an organization external calendar provider connection's display name, endpoint URL, client ID, sealed secret, declared abilities, enabled state, or organization write-back policy. Requires calendar.providers.manage administrator privilege.",
    input: {
      type: "object",
      additionalProperties: false,
      required: ["id"],
      properties: {
        id: idSchema,
        displayName: { type: "string", minLength: 1, maxLength: 200 },
        endpointUrl: { type: ["string", "null"], maxLength: 2000, description: "New provider endpoint URL, or null to reset to default." },
        clientId: { type: ["string", "null"], maxLength: 500 },
        clientSecret: { type: ["string", "null"], maxLength: 4000, description: "New secret to seal, or null/empty string to clear." },
        abilities: partialAbilitiesSchema,
        orgWriteAllowed: { type: "boolean" },
        enabled: { type: "boolean" },
      },
    },
    output: connectionViewSchema,
  },
  deleteProvider: {
    ...adminCommand,
    id: "calendar.provider.delete",
    effect: "destructive",
    acts: [{ act: "delete", resource: "calendar.calendar", reaches: ["people"] }],
    description: "Deletes an organization external calendar provider connection, forgets its sealed secret and any linked member credentials, and removes associated cached busy spans. Requires calendar.providers.manage administrator privilege.",
    input: {
      type: "object",
      additionalProperties: false,
      required: ["id"],
      properties: { id: idSchema },
    },
    output: {
      type: "object",
      additionalProperties: false,
      required: ["id", "deleted"],
      properties: { id: idSchema, deleted: { type: "boolean" } },
    },
  },
  listExternalAccounts: {
    ...everywhere,
    id: "calendar.externalAccount.list",
    kind: "query",
    effect: "none",
    idempotent: true,
    openWorld: false,
    requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: "calendar.calendar" }],
    description: "Lists the signed-in member's own connected external calendar accounts (Google Calendar, Microsoft 365, or CalDAV) with sync status, cached busy-span count, and effective write-back permission. Never exposes credentials or outside event contents.",
    input: { type: "object", additionalProperties: false, properties: {} },
    output: {
      type: "object",
      additionalProperties: false,
      required: ["accounts"],
      properties: { accounts: { type: "array", items: externalAccountViewSchema } },
    },
  },
  connectExternalAccount: {
    ...everywhere,
    id: "calendar.externalAccount.connect",
    kind: "command",
    effect: "write",
    idempotent: false,
    openWorld: true,
    requires: { scopes: ["write"] },
    acts: [{ act: "create", resource: "calendar.calendar", reaches: ["outside"] }],
    description: "Connects the signed-in member's personal external calendar account under an enabled organization provider connection, sealing its credential at rest and syncing only minimal busy time spans (never full event copies) for attention pacing and free/busy.",
    input: {
      type: "object",
      additionalProperties: false,
      required: ["connectionId", "externalAccountLabel"],
      properties: {
        connectionId: idSchema,
        externalAccountLabel: { type: "string", minLength: 1, maxLength: 320, description: "Account email or calendar identifier at the outside provider." },
        accessToken: { type: "string", maxLength: 8000, description: "OAuth bearer token, sealed at rest and never returned." },
        username: { type: "string", maxLength: 500, description: "Optional CalDAV username, sealed at rest with password." },
        password: { type: "string", maxLength: 4000, description: "Optional CalDAV application password, sealed at rest and never returned." },
        userWriteEnabled: { type: "boolean", description: "Personal opt-in to allow writing workspace events to this outside calendar (default false)." },
        verify: { type: "boolean", description: "When true, verifies connectivity with the provider before saving the account." },
        syncNow: { type: "boolean", description: "When not false and credentials are supplied, performs an initial minimal busy-span sync." },
      },
    },
    output: externalAccountViewSchema,
  },
  updateExternalAccount: {
    ...everywhere,
    id: "calendar.externalAccount.update",
    kind: "command",
    effect: "write",
    idempotent: true,
    openWorld: false,
    requires: { scopes: ["write"] },
    acts: [{ act: "edit", resource: "calendar.calendar" }],
    description: "Updates the signed-in member's connected external calendar account label, personal write-back opt-in toggle (userWriteEnabled), active/disabled state, or rotated sealed credential.",
    input: {
      type: "object",
      additionalProperties: false,
      required: ["id"],
      properties: {
        id: idSchema,
        externalAccountLabel: { type: "string", minLength: 1, maxLength: 320 },
        accessToken: { type: "string", maxLength: 8000 },
        username: { type: "string", maxLength: 500 },
        password: { type: "string", maxLength: 4000 },
        userWriteEnabled: { type: "boolean", description: "Personal opt-in for writing workspace events back to this outside calendar." },
        status: { type: "string", enum: ["connected", "disabled"] },
      },
    },
    output: externalAccountViewSchema,
  },
  disconnectExternalAccount: {
    ...everywhere,
    id: "calendar.externalAccount.disconnect",
    kind: "command",
    effect: "destructive",
    idempotent: false,
    openWorld: false,
    requires: { scopes: ["write"] },
    acts: [{ act: "delete", resource: "calendar.calendar" }],
    description: "Disconnects the signed-in member's external calendar account, forgets its sealed credential, and immediately purges all cached external busy spans for that account.",
    input: {
      type: "object",
      additionalProperties: false,
      required: ["id"],
      properties: { id: idSchema },
    },
    output: {
      type: "object",
      additionalProperties: false,
      required: ["id", "disconnected"],
      properties: { id: idSchema, disconnected: { type: "boolean" } },
    },
  },
  googleCalendars: {
    ...everywhere, id: "calendar.google.list", acts: [{ act: "read", resource: "calendar.calendar", reaches: ["outside"] }], kind: "query", effect: "none", idempotent: true, openWorld: false,
    requires: { scopes: ["read"] }, description: "Lists writable Google calendars for the connected account of the signed-in member.",
    input: { type: "object", additionalProperties: false, required: ["accountId"], properties: { accountId: idSchema } },
    output: { type: "array", items: { type: "object", additionalProperties: false, required: ["id", "name"], properties: { id: { type: "string" }, name: { type: "string" } } } },
  },
  occurrenceConflict: {
    ...everywhere, id: "calendar.conflict.get", kind: "query", effect: "none", idempotent: true, openWorld: false,
    requires: { scopes: ["read"] }, acts: [{ act: "read", resource: "calendar.event" }],
    description: "Returns the competing Google occurrence time to the owner of a private mirror, with a revision for choosing which time to keep.",
    input: { type: "object", additionalProperties: false, required: ["event", "recurrenceId"], properties: { event: idSchema, recurrenceId: idSchema } },
    output: { type: "object", additionalProperties: false, properties: { pending: { type: "boolean" }, accountId: idSchema, revision: idSchema, owsStart: { type: "string" }, owsEnd: { type: "string" }, googleStart: { type: "string" }, googleEnd: { type: "string" } } },
  },
  resolveOccurrence: {
    ...everywhere, id: "calendar.conflict.resolve", kind: "command", effect: "write", idempotent: false, openWorld: true,
    requires: { scopes: ["write"] }, acts: [{ act: "edit", resource: "calendar.calendar", reaches: ["outside"] }],
    description: "Keeps the owner's chosen OWS or Google time for one conflicted occurrence. Both the native revision and Google's instance ETag must still match the offered choice.",
    input: { type: "object", additionalProperties: false, required: ["accountId", "event", "recurrenceId", "revision", "keep"], properties: {
      accountId: idSchema, event: idSchema, recurrenceId: idSchema, revision: idSchema, keep: { type: "string", enum: ["ows", "google"] },
    } },
    output: { type: "object", additionalProperties: false, required: ["changed"], properties: { changed: { type: "integer" } } },
  },
  syncMeetings: {
    ...everywhere, id: "calendar.google.sync", kind: "command", effect: "write", idempotent: true, openWorld: true,
    requires: { scopes: ["write"] },
    acts: [{ act: "edit", resource: "calendar.calendar", reaches: ["outside"] }],
    description: "Synchronizes the signed-in person's explicitly connected Google meetings with their private workspace calendar. Enabling consents to storing meeting details and guests and sending changes including invitations and cancellations to Google. Disabling stops synchronization.",
    input: { type: "object", additionalProperties: false, required: ["accountId"], properties: { accountId: idSchema, enabled: { type: "boolean" }, calendarId: { type: "string", minLength: 1, maxLength: 1024 } } },
    output: { type: "object", additionalProperties: false, required: ["changed"], properties: { changed: { type: "integer" } } },
  },
  syncExternalAccount: {
    ...everywhere,
    id: "calendar.externalAccount.sync",
    kind: "command",
    effect: "write",
    idempotent: true,
    openWorld: true,
    requires: { scopes: ["write"] },
    acts: [{ act: "read_freebusy", resource: "calendar.calendar", reaches: ["outside"] }],
    description: "Refreshes the signed-in member's minimal external busy-span cache from one or all connected outside calendars for a time window. Stores only start, end, busy_kind, and expiry timestamps with zero outside event titles or details.",
    input: {
      type: "object",
      additionalProperties: false,
      properties: {
        accountId: { ...idSchema, description: "Optional specific external account id; left out syncs all connected accounts." },
        from: { ...instantSchema, description: "Start of sync window (defaults to 24 hours before now)." },
        to: { ...instantSchema, description: "End of sync window (defaults to 7 days after now)." },
      },
    },
    output: {
      type: "object",
      additionalProperties: false,
      required: ["synced"],
      properties: {
        synced: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["accountId", "connectionId", "provider", "spanCount", "syncedAt", "expiresAt"],
            properties: {
              accountId: idSchema,
              connectionId: idSchema,
              provider: externalKindSchema,
              spanCount: { type: "integer", minimum: 0 },
              syncedAt: instantSchema,
              expiresAt: instantSchema,
            },
          },
        },
      },
    },
  },
  writeExternalEvent: {
    ...everywhere,
    id: "calendar.external.write",
    kind: "command",
    effect: "external",
    idempotent: false,
    openWorld: true,
    requires: { scopes: ["write"] },
    acts: [{ act: "create", resource: "calendar.event", reaches: ["outside"] }],
    description: "Writes a workspace meeting or explicit event payload to the signed-in member's connected outside calendar. Succeeds only when organization write-back, personal write-back opt-in, and the provider's writeEvents ability are all enabled.",
    input: {
      type: "object",
      additionalProperties: false,
      properties: {
        accountId: { ...idSchema, description: "Optional connected external account id; defaults to the caller's first connected account." },
        eventId: { ...idSchema, description: "Optional existing workspace event id to mirror to the outside calendar." },
        title: { type: "string", minLength: 1, maxLength: 1024, description: "Event title when not referencing an existing workspace eventId." },
        start: { ...instantSchema, description: "Event start instant when not referencing an existing eventId." },
        end: { ...instantSchema, description: "Event end instant when not referencing an existing eventId." },
        timeZone: timeZoneSchema,
        description: { type: "string", maxLength: 8000 },
        location: { type: "string", maxLength: 1024 },
        attendees: { type: "array", maxItems: 200, items: { type: "string", maxLength: 320 } },
      },
    },
    output: {
      type: "object",
      additionalProperties: false,
      required: ["written", "accountId", "connectionId", "provider", "externalEventId"],
      properties: {
        written: { type: "boolean" },
        accountId: idSchema,
        connectionId: idSchema,
        provider: externalKindSchema,
        externalEventId: { type: "string" },
        uid: { type: "string" },
      },
    },
  },
} satisfies Record<string, CapabilityDefinition>;

export const coexistenceEvents = {
  googleAuthorized: {
    type: "calendar.google.authorized", version: 1, resource: "calendar.calendar", audience: "actor", flowSubjectRead: true,
    description: "The member authorized or reauthorized Google Calendar.",
    data: { type: "object", additionalProperties: false, required: ["accountId"], properties: { accountId: idSchema } },
  },
  providerChanged: {
    type: "calendar.provider.changed",
    version: 1,
    resource: "calendar.calendar",
    description: "An organization external calendar provider connection (Google Calendar, Microsoft 365, or CalDAV) was created, updated, or deleted.",
    data: {
      type: "object",
      additionalProperties: false,
      required: ["connectionId", "kind", "action"],
      properties: {
        connectionId: idSchema,
        kind: externalKindSchema,
        action: { type: "string", enum: ["created", "updated", "deleted"] },
        enabled: { type: "boolean" },
        orgWriteAllowed: { type: "boolean" },
      },
    },
  },
  meetingsSynced: {
    type: "calendar.google.synced", version: 1, resource: "calendar.calendar", audience: "actor", flowSubjectRead: true,
    description: "The owner changed meeting synchronization consent or reconciled private meetings on a selected Google calendar.",
    data: { type: "object", additionalProperties: false, required: ["enabled", "changed"],
      properties: { enabled: { type: "boolean" }, changed: { type: "integer", minimum: 0 } } },
  },
  externalAccountSynced: {
    type: "calendar.externalAccount.synced",
    version: 1,
    resource: "calendar.calendar",
    audience: "actor",
    flowSubjectRead: true,
    description: "A member's connected external calendar refreshed its minimal busy-span cache for attention pacing and free/busy without storing event details.",
    data: {
      type: "object",
      additionalProperties: false,
      required: ["accountId", "connectionId", "provider", "spanCount", "syncedAt"],
      properties: {
        accountId: idSchema,
        connectionId: idSchema,
        provider: externalKindSchema,
        spanCount: { type: "integer", minimum: 0 },
        syncedAt: instantSchema,
      },
    },
  },
} satisfies Record<string, EventDefinition>;

export interface CalendarCoexistenceDeps {
  repository: CalendarCoexistenceRepository;
  calendarRepository: CalendarRepository;
  access: CalendarAccess;
  events: Events;
  time: ITimeService;
  secrets?: () => SecretStore | undefined;
  adminPrivileges?: () => AdminPrivilegeService | undefined;
  addressRules?: () => AddressRules | Promise<AddressRules>;
  fetch?: typeof fetch;
  origin?: string;
  meetingLink?: (context: ExecutionContext, meetingId: string) => Promise<string>;
  people?: (workspace: string, ids: string[]) => Promise<{ id: string; email?: string }[]>;
  tasks?: Tasks;
  notifications?: () => Notifications | undefined;
  meetAttendeeSync?: () => MeetAttendeeSync | undefined;
  canRunFor?: (workspace: string, person: string) => Promise<boolean>;
  cacheTtlMs?: number;
  failureBackoffMs?: number;
}

export function createCalendarCoexistence(deps: CalendarCoexistenceDeps) {
  const { repository, calendarRepository, access, events, time } = deps;
  const cacheTtlMs = deps.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
  const failureBackoffMs = deps.failureBackoffMs ?? DEFAULT_FAILURE_BACKOFF_MS;
  const providers = createCalendarProviders({ repository: calendarRepository, time, fetch: deps.fetch });
  const now = () => epochMilliseconds(time.now());

  async function resolveAddressRules(): Promise<AddressRules> {
    return deps.addressRules ? await deps.addressRules() : DEFAULT_ADDRESS_RULES;
  }

  async function validateEndpointUrl(raw: string, kind: ExternalCalendarProviderKind): Promise<string> {
    const rules = await resolveAddressRules();
    return deps.fetch
      ? normalizeProviderEndpoint(raw, kind, rules)
      : await checkProviderEndpoint(raw, kind, rules);
  }

  /** Tracks the last fetched range per `(workspace, accountId)` so out-of-window queries trigger a live refresh. */
  const syncedWindows = new Map<string, { from: number; to: number; at: number }>();
  /** Short per-account cooldown after an upstream failure so attention/free-busy checks never stall repeatedly. */
  const failedBackoffUntil = new Map<string, number>();
  const winKey = (workspace: string, accountId: string) => `${workspace}\n${accountId}`;

  async function isProviderAdmin(context: ExecutionContext): Promise<boolean> {
    if (context.delegation && !context.delegation.administer) return false;
    if (administers(context.role) || context.scopes.includes("admin")) return true;
    const privs = deps.adminPrivileges?.();
    if (!privs) return false;
    const decision = await privs.scopeForPrivileges(context, [CALENDAR_PROVIDERS_PRIVILEGE]).catch(() => undefined);
    return decision?.mode === "organization";
  }

  async function requireProviderAdmin(context: ExecutionContext): Promise<void> {
    if (!await isProviderAdmin(context)) {
      throw new WorkspaceError("forbidden", "Only an organization administrator with calendar provider privileges can manage external calendar providers.");
    }
  }

  function requireSecrets(): SecretStore {
    const store = deps.secrets?.();
    if (!store) {
      throw new WorkspaceError("not_configured", "This server has no sealed secret store configured for external calendar credentials.");
    }
    return store;
  }

  async function sealText(value: string, existingRef?: string): Promise<string> {
    return requireSecrets().write(value, existingRef);
  }

  async function forgetSecret(ref: string | undefined): Promise<void> {
    if (!ref) return;
    const store = deps.secrets?.();
    if (!store) return;
    await store.write("", ref).catch(() => undefined);
  }

  type StoredCredential = CalendarProviderCredential & { google?: GoogleGrant };
  async function readCredential(ref: string | undefined): Promise<StoredCredential | undefined> {
    if (!ref) return undefined;
    const store = deps.secrets?.();
    if (!store) return undefined;
    const raw = await store.read(ref);
    if (!raw) return undefined;
    try {
      return JSON.parse(raw) as CalendarProviderCredential;
    } catch {
      return undefined;
    }
  }

  function connectionView(record: CalendarProviderConnectionRecord, forAdmin: boolean): CalendarProviderConnectionView {
    return {
      id: record.id,
      kind: record.kind,
      displayName: record.displayName,
      ...(forAdmin && record.endpointUrl ? { endpointUrl: record.endpointUrl } : {}),
      ...(supportsGoogleLogin(record) && googleRedirect(deps.origin) && { googleOAuth: true }),
      ...(forAdmin && record.kind === "google" && googleRedirect(deps.origin) && { redirectUri: googleRedirect(deps.origin) }),
      ...(forAdmin && record.clientId ? { clientId: record.clientId } : {}),
      ...(forAdmin ? { hasSecret: Boolean(record.secretSealed) } : {}),
      abilities: { ...record.abilities },
      orgWriteAllowed: record.orgWriteAllowed,
      enabled: record.enabled,
      ...(forAdmin ? { createdBy: record.createdBy } : {}),
      createdAt: instant(record.createdAt),
      updatedAt: instant(record.updatedAt),
    };
  }

  async function accountView(
    record: CalendarExternalAccountRecord,
    conn?: CalendarProviderConnectionRecord,
  ): Promise<CalendarExternalAccountView> {
    const connection = conn ?? await repository.providerConnection(record.workspace, record.connectionId);
    const orgWriteAllowed = Boolean(connection?.enabled && connection.orgWriteAllowed);
    const providerSupportsWrite = Boolean(connection?.abilities.writeEvents && providers[connection.kind].abilities().writeEvents);
    const canWrite = orgWriteAllowed && record.userWriteEnabled && record.status === "connected" && providerSupportsWrite;
    const mirror = connection?.kind === "google" ? await calendarRepository.calendar(record.workspace, mirrorId(record.id)) : undefined;
    const grant = connection?.kind === "google" ? (await readCredential(record.credentialSealed))?.google : undefined;
    const cachedBusyCount = await repository.externalBusyCountForAccount(record.workspace, record.id, now());
    return {
      id: record.id,
      userId: record.userId,
      connectionId: record.connectionId,
      providerKind: connection?.kind ?? "microsoft",
      connectionName: connection?.displayName ?? record.connectionId,
      externalAccountLabel: record.externalAccountLabel,
      userWriteEnabled: record.userWriteEnabled,
      orgWriteAllowed,
      canWrite,
      ...(grant && { autoRefresh: true }),
      ...(grant?.renewedAt && { renewedAt: instant(grant.renewedAt) }),
      ...(record.userWriteEnabled && mirror?.googleSync?.enabled && { pendingMeetings: mirror.googleSync.conflicts?.length ?? 0 }),
      meetingSyncEnabled: record.userWriteEnabled && Boolean(mirror?.googleSync?.enabled), ...(mirror?.googleSync && { meetingCalendarId: mirror.googleSync.label, meetingCalendarName: mirror.name }),
      status: record.status,
      ...(record.lastSyncedAt !== undefined ? { lastSyncedAt: instant(record.lastSyncedAt) } : {}),
      cachedBusyCount,
      createdAt: instant(record.createdAt),
      updatedAt: instant(record.updatedAt),
    };
  }

  const oauth = googleOAuth({ origin: deps.origin, now, fetch: deps.fetch,
    connection: (workspace, id) => repository.providerConnection(workspace, id),
    account: (workspace, id) => repository.externalAccount(workspace, id),
    grant: async ref => (await readCredential(ref))?.google,
    secret: ref => requireSecrets().read(ref) });
  const renewals = new Map<string, Promise<GoogleGrant>>();
  const reconnectKey = (account: CalendarExternalAccountRecord) =>
    "calendar:reconnect:" + account.id + ":" + createHash("sha256").update(account.credentialSealed ?? "").digest("hex");
  async function withdrawReconnect(context: ExecutionContext, account: CalendarExternalAccountRecord) {
    if (account.status === "reconnect_required") await deps.notifications?.()?.withdraw(context, reconnectKey(account));
  }

  async function markRejectedCredential(account: CalendarExternalAccountRecord, error: unknown, rejected?: GoogleGrant) {
    if (!(error instanceof WorkspaceError) || error.code !== "precondition_failed") return;
    const detail = error.toBody().detail;
    if (!detail || typeof detail !== "object" || detail.reconnect !== true) return;
    await repository.atomically(async store => {
      const current = await store.externalAccount(account.workspace, account.id);
      if (current?.status === "connected" && current.credentialSealed === account.credentialSealed) {
        const grant = (await readCredential(current.credentialSealed))?.google;
        if (grant?.accessToken !== rejected?.accessToken || grant?.refreshToken !== rejected?.refreshToken || grant?.expiresAt !== rejected?.expiresAt ||
            grant?.refreshing?.id !== rejected?.refreshing?.id) return;
        const paused = { ...current, status: "reconnect_required" as const, updatedAt: now() };
        await store.putExternalAccount(paused);
        if (detail.provider === "google") {
          const provider = await store.providerConnection(account.workspace, account.connectionId);
          const caller: ExecutionContext = { workspace: account.workspace, actor: { kind: "person", id: account.userId, name: account.userId },
            channel: "automation", scopes: ["read"], requestId: randomUUID() };
          await deps.notifications?.()?.notify(caller, {
            app: "calendar", category: "reconnect", recipients: [account.userId], includeActor: true, key: reconnectKey(paused),
            title: { id: "calendar.reconnect.title", params: { calendar: provider?.displayName ?? "Google Calendar" } }, body: { id: "calendar.reconnect.body", params: { account: account.externalAccountLabel } },
            link: "/#/calendar?reconnect=" + encodeURIComponent(account.id),
          });
        }
      }
    });
  }

  // Keep the lease in the sealed grant so API and worker processes share it.
  // No database transaction spans a network request. A crashed worker's lease
  // expires after the provider timeout and a short margin for storing the result.
  async function renewAcrossWorkers(account: CalendarExternalAccountRecord, connection: CalendarProviderConnectionRecord, rejectedToken: string) {
    const ref = account.credentialSealed!;
    const id = randomUUID();
    const leaseMs = EXTERNAL_CALENDAR_FETCH_TIMEOUT_MS + 5_000;
    const changed = () => new WorkspaceError("conflict", "The Google account changed.");
    async function locked(store: CalendarCoexistenceRepository) {
      const current = await store.externalAccount(account.workspace, account.id);
      if (current?.credentialSealed !== ref || current.status !== "connected") throw changed();
      const grant = (await readCredential(ref))?.google;
      if (!grant) throw changed();
      return grant;
    }
    let grant: GoogleGrant | undefined;
    for (let waited = 0; waited <= leaseMs; waited += 250) {
      grant = await repository.atomically(async store => {
        const latest = await locked(store);
        if (latest.accessToken !== rejectedToken && latest.expiresAt > now()) return latest;
        if (latest.refreshing && latest.refreshing.until > now()) return;
        latest.refreshing = { id, until: now() + leaseMs };
        await sealText(JSON.stringify({ google: latest }), ref);
        return latest;
      });
      if (grant) break;
      await delay(250);
    }
    if (!grant) throw new WorkspaceError("unavailable", "Google Calendar is renewing access.", { retryable: true });
    if (grant.refreshing?.id !== id) return grant;
    let updated: GoogleGrant;
    try { updated = await oauth.refresh(connection, grant); }
    catch (error) {
      await markRejectedCredential(account, error, grant);
      await repository.atomically(async store => {
        const current = await store.externalAccount(account.workspace, account.id);
        if (current?.credentialSealed !== ref) return;
        const latest = (await readCredential(ref))?.google;
        if (latest?.refreshing?.id === id) {
          delete latest.refreshing;
          await sealText(JSON.stringify({ google: latest }), ref);
        }
      });
      throw error;
    }
    return repository.atomically(async store => {
      const latest = await locked(store);
      if (latest.refreshing?.id !== id) throw changed();
      // The member may have changed write consent during the exchange.
      updated.consentId = latest.consentId;
      delete updated.refreshing;
      await sealText(JSON.stringify({ google: updated }), ref);
      return updated;
    });
  }

  // The sealed reference changes on a new consent. Never overwrite a replacement
  // grant, disconnect or disabled account when an older network request completes.
  async function credentialFor(account: CalendarExternalAccountRecord, connection: CalendarProviderConnectionRecord): Promise<CalendarProviderCredential | undefined> {
    const stored = await readCredential(account.credentialSealed);
    if (!stored?.google) return stored;
    const prior = stored.google;
    const ref = account.credentialSealed!;
    let active = prior;
    const rejected = () => markRejectedCredential(account, rejectedGoogleGrant(), active);
    const renew = async (rejectedToken: string) => {
      const existing = renewals.get(ref);
      if (existing) return existing;
      const request = renewAcrossWorkers(account, connection, rejectedToken);
      renewals.set(ref, request);
      try { return await request; } finally { renewals.delete(ref); }
    };
    if (!supportsGoogleLogin(connection) || prior.clientId !== connection.clientId) {
      await rejected();
      throw rejectedGoogleGrant();
    }
    if (prior.expiresAt <= now() + 60_000) active = await renew(prior.accessToken);
    return { accessToken: active.accessToken, rejected, async renew(token) {
      active = await renew(token);
      return active.accessToken;
    } };
  }

  async function syncOneAccount(
    workspace: string,
    account: CalendarExternalAccountRecord,
    connection: CalendarProviderConnectionRecord,
    range: { from: number; to: number },
    context?: ExecutionContext,
  ): Promise<{ spanCount: number; syncedAt: number; expiresAt: number }> {
    const provider = providers[connection.kind];
    const credential = await credentialFor(account, connection);
    const rules = await resolveAddressRules();
    const key = winKey(workspace, account.id);
    const syncedAt = now();
    const expiresAt = syncedAt + cacheTtlMs;
    try {
      const spans = await provider.listWindowBusy(
        {
          workspace,
          userId: account.userId,
          accountLabel: account.externalAccountLabel,
          endpointUrl: connection.endpointUrl,
          credential,
          addressRules: rules,
          fetch: deps.fetch,
        },
        range,
      );
      await repository.atomically(async (store) => {
        const current = await store.externalAccount(workspace, account.id);
        if (!current || current.status !== "connected" || current.credentialSealed !== account.credentialSealed) {
          throw new WorkspaceError("conflict", "The calendar account changed during refresh.");
        }
        await store.replaceExternalBusySpans(
          workspace,
          account.id,
          account.userId,
          range,
          spans.map((s) => ({
            startAt: s.startAt,
            endAt: s.endAt,
            busyKind: s.busyKind,
            fetchedAt: syncedAt,
            expiresAt,
          })),
        );
        await store.putExternalAccount({
          ...current,
          status: "connected",
          lastSyncedAt: syncedAt,
          updatedAt: syncedAt,
        });
      });
      syncedWindows.set(key, { from: range.from, to: range.to, at: syncedAt });
      failedBackoffUntil.delete(key);
      if (context) {
        await events.publish(
          context,
          coexistenceEvents.externalAccountSynced.type,
          {
            accountId: account.id,
            connectionId: connection.id,
            provider: connection.kind,
            spanCount: spans.length,
            syncedAt: instant(syncedAt),
          },
          { subject: primaryId(account.userId) },
        );
      }
      return { spanCount: spans.length, syncedAt, expiresAt };
    } catch (error) {
      failedBackoffUntil.set(key, now() + failureBackoffMs);
      await markRejectedCredential(account, error);
      throw error;
    }
  }

  /**
   * Returns minimal external busy spans overlapping `[from, to]` for `userId` in `workspace`.
   * Refreshes on-demand when an account's cache is stale, missing, or does not cover `[from, to]`.
   * Never throws on transient external provider errors so workspace availability remains resilient.
   */
  async function externalBusySpansForUser(
    workspace: string,
    userId: string,
    from: number,
    to: number,
  ): Promise<CalendarExternalBusySpanRecord[]> {
    const accounts = (await repository.externalAccounts(workspace, userId)).filter((a) => a.status === "connected");
    if (accounts.length === 0) return [];
    const connections = new Map((await repository.providerConnections(workspace)).map((c) => [c.id, c]));
    const activeAccounts = accounts.filter((a) => connections.get(a.connectionId)?.enabled === true);
    if (activeAccounts.length === 0) return [];
    const activeIds = new Set(activeAccounts.map((a) => a.id));
    const currentNow = now();

    for (const account of activeAccounts) {
      const conn = connections.get(account.connectionId)!;
      if (!account.credentialSealed) continue;
      const key = winKey(workspace, account.id);
      const backoffUntil = failedBackoffUntil.get(key);
      if (backoffUntil !== undefined && currentNow < backoffUntil) continue;
      const win = syncedWindows.get(key);
      const stale = account.lastSyncedAt === undefined || currentNow - account.lastSyncedAt >= cacheTtlMs;
      const outOfWindow = !win || from < win.from || to > win.to;
      if (stale || outOfWindow) {
        const syncRange = {
          from: Math.min(from, currentNow - DAY),
          to: Math.max(to, currentNow + 7 * DAY),
        };
        await syncOneAccount(workspace, account, conn, syncRange).catch(() => undefined);
      }
    }

    const spans = await repository.externalBusySpans(workspace, userId, from, to, currentNow);
    return spans.filter((s) => activeIds.has(s.accountId));
  }

  function eventInterval(record: EventRecord, fallbackZone: TimeZoneId): { startAt: number; endAt: number; timeZone: TimeZoneId } {
    const windowFrom = Number.isFinite(record.firstAt) ? record.firstAt - DAY : now() - DAY;
    const windowTo = record.lastAt !== null && Number.isFinite(record.lastAt) ? record.lastAt + DAY : windowFrom + 365 * DAY;
    const timeZone = (record.series.time.kind === "zoned" ? record.series.time.timeZone : fallbackZone) as TimeZoneId;
    try {
      const occ = expandSeries(time, record.series, { from: instant(windowFrom), to: instant(windowTo), viewerZone: timeZone, limit: 1 })[0];
      if (occ) {
        return { startAt: epochMilliseconds(occ.start), endAt: epochMilliseconds(occ.end), timeZone };
      }
    } catch {
      // Fall through to raw parse
    }
    const rawStart = Date.parse(record.series.time.start);
    const rawEnd = Date.parse(record.series.time.end);
    return {
      startAt: Number.isFinite(rawStart) ? rawStart : record.firstAt,
      endAt: Number.isFinite(rawEnd) ? rawEnd : (record.lastAt ?? record.firstAt + 3_600_000),
      timeZone,
    };
  }

  async function resolveWriteTarget(
    context: ExecutionContext,
    accountId: string | undefined,
  ): Promise<
    | { ok: true; account: CalendarExternalAccountRecord; connection: CalendarProviderConnectionRecord }
    | { ok: false; reason: NonNullable<ExternalWriteOutcome["reason"]>; message: string; account?: CalendarExternalAccountRecord; connection?: CalendarProviderConnectionRecord }
  > {
    const accounts = await repository.externalAccounts(context.workspace, context.actor.id);
    const account = accountId ? accounts.find((a) => a.id === accountId) : accounts.find((a) => a.status === "connected") ?? accounts[0];
    if (!account) {
      return {
        ok: false,
        reason: "no_connected_account",
        message: "You have no connected external calendar account. Connect one with calendar.externalAccount.connect.",
      };
    }
    const connection = await repository.providerConnection(context.workspace, account.connectionId);
    if (!connection || !connection.enabled) {
      return {
        ok: false,
        reason: "org_write_disabled",
        message: "The organization's external calendar provider connection is disabled.",
        account,
        connection,
      };
    }
    if (!connection.orgWriteAllowed) {
      return {
        ok: false,
        reason: "org_write_disabled",
        message: "Your organization administrator has not enabled writing events to this external calendar provider.",
        account,
        connection,
      };
    }
    if (account.status !== "connected") {
      return {
        ok: false,
        reason: "account_inactive",
        message: "Your external calendar account is not active; reconnect it before writing events.",
        account,
        connection,
      };
    }
    if (!account.userWriteEnabled) {
      return {
        ok: false,
        reason: "user_write_disabled",
        message: "External calendar write-back is turned off in your personal Calendar settings.",
        account,
        connection,
      };
    }
    const provider = providers[connection.kind];
    if (!connection.abilities.writeEvents || !provider.abilities().writeEvents) {
      return {
        ok: false,
        reason: "provider_unsupported",
        message: `Provider ${connection.kind} does not declare writeEvents support.`,
        account,
        connection,
      };
    }
    return { ok: true, account, connection };
  }

  /**
   * Optional write-back hook called by `calendar.event.create` when `writeToExternal: true`.
   * Writes ONLY when BOTH org and user write-back are enabled AND provider declares `writeEvents: true`.
   * Stays cleanly workspace-only otherwise (making ZERO external HTTP requests).
   */
  async function tryWriteCreatedEvent(
    context: ExecutionContext,
    record: EventRecord,
    externalAccountId?: string,
  ): Promise<ExternalWriteOutcome> {
    const resolved = await resolveWriteTarget(context, externalAccountId);
    if (!resolved.ok) {
      return {
        written: false,
        reason: resolved.reason,
        ...(resolved.account ? { accountId: resolved.account.id } : {}),
        ...(resolved.connection ? { connectionId: resolved.connection.id, provider: resolved.connection.kind } : {}),
      };
    }
    const { account, connection } = resolved;
    const provider = providers[connection.kind];
    const zone = (context.localization?.timeZone ?? "UTC") as TimeZoneId;
    const interval = eventInterval(record, zone);
    const writeInput: CalendarWriteEventInput = {
      title: record.title || "Untitled event",
      startAt: interval.startAt,
      endAt: interval.endAt,
      timeZone: interval.timeZone,
      ...(record.description ? { description: record.description } : {}),
      ...(record.location ? { location: record.location } : {}),
      uid: record.series.uid,
      ...(record.series.recurrence ? { recurrence: record.series.recurrence } : {}),
      ...(record.series.time.kind === "allDay" ? { allDay: { start: record.series.time.start, end: record.series.time.end } } : {}),
    };
    try {
      const meeting = record.attachments.find((item) => item.type === appointmentMeetingType);
      if (connection.kind === "google" && meeting && deps.meetingLink) {
        const link = await deps.meetingLink(context, meeting.id);
        writeInput.description = [record.description, link].filter(Boolean).join("\n\n");
      }
      const rules = await resolveAddressRules();
      const credential = await credentialFor(account, connection);
      const result = await provider.writeEvent(
        {
          workspace: context.workspace,
          userId: context.actor.id,
          accountLabel: account.externalAccountLabel,
          endpointUrl: connection.endpointUrl,
          credential,
          addressRules: rules,
          fetch: deps.fetch,
        },
        writeInput,
      );
      return {
        written: true,
        accountId: account.id,
        connectionId: connection.id,
        provider: connection.kind,
        externalEventId: result.externalEventId,
        ...(result.uid ? { uid: result.uid } : {}),
      };
    } catch {
      return {
        written: false,
        accountId: account.id,
        connectionId: connection.id,
        provider: connection.kind,
        reason: "provider_error",
      };
    }
  }

  const capability = <Input,>(definition: CapabilityDefinition, run: (input: Input, context: ExecutionContext) => unknown): Capability =>
    ({ definition, run: run as Capability["run"] });

  const runningMeetings = new Map<string, { request: Promise<{ changed: number }>; resolving: boolean }>();
  // The account's write opt-out is the durable stop. The mirror belongs to a
  // different store. If pausing it fails, finish that step before any later
  // write opt-in so granting access alone can never resume private sync.
  async function beforeWriteOptIn(account: CalendarExternalAccountRecord, write: boolean) {
    if (write && !account.userWriteEnabled) await pausePrivateCalendar(account.workspace, account.id);
  }
  async function pausePrivateCalendar(workspace: string, accountId: string) {
    await calendarRepository.atomically(async store => {
      const mirror = await store.calendar(workspace, mirrorId(accountId));
      if (mirror?.googleSync?.enabled) await store.putCalendar({ ...mirror, googleSync: { ...mirror.googleSync, enabled: false } });
    });
  }
  async function syncMeetings(context: ExecutionContext, accountId: string, enabled?: boolean, selectedCalendar?: string, choice?: OccurrenceTimeChoice) {
    const { workspace, actor } = context;
    const account = await repository.externalAccount(workspace, accountId);
    if (!account || actor.kind !== "person" || account.userId !== actor.id) throw new WorkspaceError("not_found", "Google account not found.");
    const id = mirrorId(account.id);
    let mirror = await calendarRepository.calendar(workspace, id);
    if (mirror && (mirror.owner !== actor.id || mirror.googleSync?.accountId !== account.id)) throw new WorkspaceError("forbidden", "This calendar cannot be connected.");
    if (enabled === false) {
      if (mirror?.googleSync?.enabled) {
        await pausePrivateCalendar(workspace, accountId);
        await events.publish(context, coexistenceEvents.meetingsSynced.type, { enabled: false, changed: 0 }, { subject: id });
      }
      return { changed: 0 };
    }
    const consentId = (await readCredential(account.credentialSealed))?.google?.consentId;
    const target = await resolveWriteTarget(context, accountId);
    if (!target.ok) throw new WorkspaceError("precondition_failed", target.message, { detail: { reason: target.reason } });
    if (target.connection.kind !== "google" || !target.connection.abilities.readEvents) throw new WorkspaceError("precondition_failed", "Select a Google connection with event access.");
    const provider = { workspace, userId: actor.id, accountLabel: mirror?.googleSync?.label ?? selectedCalendar ?? account.externalAccountLabel,
      endpointUrl: target.connection.endpointUrl, credential: await credentialFor(account, target.connection), addressRules: await resolveAddressRules(), fetch: deps.fetch };
    if (selectedCalendar && mirror?.googleSync && selectedCalendar !== mirror.googleSync.label) throw new WorkspaceError("conflict", "Connect a new account to change the selected Google calendar.");
    const checkConsent = async () => {
      const fresh = await resolveWriteTarget(context, accountId);
      if (!fresh.ok || fresh.connection.kind !== "google" || !fresh.connection.abilities.readEvents ||
          fresh.connection.updatedAt !== target.connection.updatedAt || fresh.account.credentialSealed !== account.credentialSealed ||
          fresh.account.externalAccountLabel !== account.externalAccountLabel ||
          (await readCredential(account.credentialSealed))?.google?.consentId !== consentId) {
        throw new WorkspaceError("forbidden", "The Google meeting synchronization permission changed.");
      }
    };
    if (enabled === true && !mirror?.googleSync?.enabled) {
      const previous = mirror?.googleSync;
      const at = now();
      let name = provider.accountLabel;
      if (!mirror?.googleSync && !selectedCalendar) throw new WorkspaceError("invalid_input", "Select a writable Google calendar before enabling meeting synchronization.");
      if (selectedCalendar) {
        const choice = (await providers.google.googleMeetings!.calendars(provider)).find(c => c.id === selectedCalendar);
        if (!choice) throw new WorkspaceError("forbidden", "Select a writable Google calendar.");
        name = choice.name;
      }
      mirror = { ...(mirror ?? { id, workspace, owner: actor.id, primary: false, name: "Google · " + name, color: "#1a73e8", version: 1, createdAt: at }),
        updatedAt: at, organization: "none", googleSync: { accountId, ...mirror?.googleSync, label: provider.accountLabel, enabled: true } };
      await calendarRepository.atomically(async store => {
        const current = await store.calendar(workspace, id);
        if (JSON.stringify(current?.googleSync) !== JSON.stringify(previous)) {
          throw new WorkspaceError("conflict", "The calendar synchronization changed during setup.");
        }
        await store.putCalendar(mirror!);
        // The calendar picker fetched the list outside this transaction. Roll back
        // even a delayed write if the member replaced the grant in the meantime.
        await checkConsent();
        await scheduleRefresh(context, accountId);
        await events.publish(context, coexistenceEvents.meetingsSynced.type, { enabled: true, changed: 0 }, { subject: id });
      });
    }
    if (!mirror?.googleSync?.enabled) throw new WorkspaceError("forbidden", "Enable private meeting synchronization for this calendar first.");
    const permitted = async (store = calendarRepository) => {
      await checkConsent();
      const current = await store.calendar(workspace, id);
      if (!current?.googleSync?.enabled || current.googleSync.label !== provider.accountLabel || current.owner !== actor.id)
        throw new WorkspaceError("forbidden", "The Google meeting synchronization permission changed.");
    };
    let changed: number;
    try {
      const options: Parameters<typeof syncGoogleMeetings>[0] = { calendar: mirror, caller: context, calendars: calendarRepository, links: repository, time, provider,
        notifications: deps.notifications?.(), transport: providers.google.googleMeetings!, meetAttendeeSync: deps.meetAttendeeSync?.(), meetingLink: deps.meetingLink, people: ids => deps.people?.(workspace, ids) ?? Promise.resolve([]), permitted };
      changed = choice ? await resolveOccurrenceTime(options, choice) : await syncGoogleMeetings(options);
    } catch (error) {
      await markRejectedCredential(account, error);
      throw error;
    }
    if (changed) await events.publish(context, coexistenceEvents.meetingsSynced.type, { enabled: true, changed }, { subject: id });
    return { changed };
  }
  const jobKind = "calendar.google.refresh";
  function scheduleRefresh(context: ExecutionContext, accountId: string) {
    const interval = 5 * 60_000;
    const runAfter = (Math.floor(now() / interval) + 1) * interval;
    return deps.tasks?.enqueue(jobKind, { accountId }, { ...context, channel: "automation" }, {
      priority: "batch", runAfter, idempotencyKey: JSON.stringify([jobKind, context.workspace, accountId, runAfter]),
    });
  }
  async function refreshOnce(context: ExecutionContext, accountId: string, enable?: true, selectedCalendar?: string, choice?: OccurrenceTimeChoice) {
    const key = JSON.stringify([context.workspace, context.actor.id, accountId]);
    const running = runningMeetings.get(key);
    if (running && !running.resolving && !enable && !choice) return running.request;
    const request = running
      ? running.request.catch(() => undefined).then(() => syncMeetings(context, accountId, enable, selectedCalendar, choice))
      : syncMeetings(context, accountId, enable, selectedCalendar, choice);
    runningMeetings.set(key, { request, resolving: Boolean(choice) });
    try { return await request; } finally { if (runningMeetings.get(key)?.request === request) runningMeetings.delete(key); }
  }
  if (deps.tasks) {
    deps.tasks.defineQueue({ name: "calendar.google", concurrency: 1, timeoutMs: 120_000, maxWaiting: 100_000, maxWaitingPerOrganization: 10_000, organizationShare: 1 });
    deps.tasks.define({ kind: jobKind, queue: "calendar.google", description: "Refresh the member's selected private Google calendar.",
      async run(input: { accountId: string }, { context }) {
        const calendar = await calendarRepository.calendar(context.workspace, mirrorId(input.accountId));
        const account = await repository.externalAccount(context.workspace, input.accountId);
        if (!account || account.userId !== context.actor.id || account.status !== "connected") return;
        const meetings = calendar?.googleSync?.enabled && calendar.owner === context.actor.id;
        if (!meetings && !(await readCredential(account.credentialSealed))?.google) return;
        if (deps.canRunFor && !await deps.canRunFor(context.workspace, context.actor.id)) return;
        // A temporarily expired credential or provider outage must not stop future refreshes.
        await scheduleRefresh(context, input.accountId);
        const connection = await repository.providerConnection(context.workspace, account.connectionId);
        if (!connection?.enabled) return;
        if (meetings && account.userWriteEnabled && connection.orgWriteAllowed && connection.abilities.writeEvents) {
          await refreshOnce(context, input.accountId);
        } else await credentialFor(account, connection);
      },
    });
  }
  const ops = coexistenceOperations;
  const capabilities: Capability[] = [
    capability<GoogleAuthorization>(ops.googleAuthorize, (input, context) => oauth.start(context, input)),
    capability<{ state: string; code: string }>(ops.googleFinish, async (input, context) => {
      const { account, connection, grant } = await oauth.finish(context, input.state, input.code);
      if (account) await beforeWriteOptIn(account, grant.write);
      const at = now();
      const ref = await sealText(JSON.stringify({ google: grant }));
      const record: CalendarExternalAccountRecord = { id: account?.id ?? randomUUID(), workspace: context.workspace,
        connectionId: connection.id, userId: context.actor.id, createdAt: at, ...account,
        externalAccountLabel: account?.externalAccountLabel ?? grant.primary, userWriteEnabled: grant.write, status: "connected", credentialSealed: ref, updatedAt: at };
      try {
        await repository.atomically(async store => {
          const provider = await store.providerConnection(context.workspace, connection.id);
          if (!provider?.enabled || provider.updatedAt !== connection.updatedAt) throw new WorkspaceError("conflict", "Google configuration changed.");
          if (account) {
            const current = await store.externalAccount(context.workspace, account.id);
            if (!current || current.updatedAt !== account.updatedAt || current.userWriteEnabled !== account.userWriteEnabled || current.credentialSealed !== account.credentialSealed) throw new WorkspaceError("conflict", "The Google account changed.");
          }
          await store.putExternalAccount(record);
          await scheduleRefresh(context, record.id);
          await events.publish(context, coexistenceEvents.googleAuthorized.type, { accountId: record.id }, { subject: primaryId(record.userId) });
          if (account) await withdrawReconnect(context, account);
        });
      } catch (error) { await forgetSecret(ref); throw error; }
      await forgetSecret(account?.credentialSealed);
      if (account && !grant.write) await pausePrivateCalendar(context.workspace, account.id);
      failedBackoffUntil.delete(winKey(record.workspace, record.id));
      return { accountId: record.id };
    }),
    capability<{ event: string; recurrenceId: string }>(ops.occurrenceConflict, async (input, context) => {
      if (context.actor.kind !== "person" || context.delegation) return {};
      const record = await calendarRepository.event(context.workspace, input.event);
      if (!record?.googleMeeting) return {};
      const mirror = await calendarRepository.calendar(context.workspace, record.calendar);
      if (mirror?.owner !== context.actor.id || !mirror.googleSync?.enabled) return {};
      const accountId = mirror.googleSync.accountId;
      const link = (await repository.googleEventLinks(context.workspace, accountId)).find(row => row.eventId === record.id);
      const decision = mirror.googleSync.conflicts?.find(entry => entry.googleId === link?.googleId)?.decision;
      if (decision?.recurrenceId === input.recurrenceId) return { pending: true };
      const conflict = link && occurrenceConflict(time, mirror, record, link.googleId, input.recurrenceId);
      if (!conflict) return {};
      const { start, end } = conflict.remote;
      return { accountId, revision: conflict.revision, owsStart: conflict.dates.start.dateTime ?? conflict.dates.start.date,
        owsEnd: conflict.dates.end.dateTime ?? conflict.dates.end.date, googleStart: start!.dateTime ?? start!.date, googleEnd: end!.dateTime ?? end!.date };
    }),
    capability<OccurrenceTimeChoice & { accountId: string }>(ops.resolveOccurrence, (input, context) => {
      if (context.actor.kind !== "person" || context.delegation) throw new WorkspaceError("forbidden", "Choose a time on your own private calendar.");
      return refreshOnce(context, input.accountId, undefined, undefined, input);
    }),
    capability<{ accountId: string }>(ops.googleCalendars, async (input, context) => {
      const target = await resolveWriteTarget(context, input.accountId);
      if (context.actor.kind !== "person" || context.delegation || !target.ok || target.connection.kind !== "google") throw new WorkspaceError("forbidden", "Connect a writable Google account first.");
      return providers.google.googleMeetings!.calendars({ workspace: context.workspace, userId: context.actor.id, accountLabel: target.account.externalAccountLabel,
        endpointUrl: target.connection.endpointUrl, credential: await credentialFor(target.account, target.connection), addressRules: await resolveAddressRules(), fetch: deps.fetch });
    }),
    capability<{ accountId: string; enabled?: boolean; calendarId?: string }>(ops.syncMeetings, async (input, context) => {
      if (context.actor.kind !== "person" || context.delegation) throw new WorkspaceError("forbidden", "Connect and synchronize your own private calendar.");
      if (input.enabled === false) return syncMeetings(context, input.accountId, false);
      return refreshOnce(context, input.accountId, input.enabled, input.calendarId);
    }),
    capability<{ kind?: ExternalCalendarProviderKind; includeDisabled?: boolean }>(ops.listProviders, async (input, context) => {
      const admin = await isProviderAdmin(context);
      const all = await repository.providerConnections(context.workspace);
      const filtered = all.filter((conn) => {
        if (input.kind && conn.kind !== input.kind) return false;
        if (!admin) return conn.enabled;
        return input.includeDisabled === false ? conn.enabled : true;
      });
      return {
        ...(admin && googleRedirect(deps.origin) && { googleRedirectUri: googleRedirect(deps.origin) }),
        providers: calendarProviderCatalog(),
        connections: filtered.map((conn) => connectionView(conn, admin)),
      };
    }),

    capability<{
      kind: ExternalCalendarProviderKind;
      displayName: string;
      endpointUrl?: string;
      clientId?: string;
      clientSecret?: string;
      abilities?: Partial<CalendarProviderAbilities>;
      orgWriteAllowed?: boolean;
      enabled?: boolean;
    }>(ops.createProvider, async (input, context) => {
      await requireProviderAdmin(context);
      const displayName = input.displayName.trim();
      if (!displayName) throw new WorkspaceError("invalid_input", "Provider displayName is required.");
      const endpointUrl = input.endpointUrl?.trim()
        ? await validateEndpointUrl(input.endpointUrl, input.kind)
        : undefined;
      if (input.kind === "caldav" && !endpointUrl) {
        throw new WorkspaceError("invalid_input", "CalDAV provider connections require an endpointUrl.");
      }
      const secretSealed = input.clientSecret?.trim()
        ? await sealText(input.clientSecret.trim())
        : undefined;
      const at = now();
      const record: CalendarProviderConnectionRecord = {
        id: randomUUID(),
        workspace: context.workspace,
        kind: input.kind,
        displayName,
        ...(endpointUrl ? { endpointUrl } : {}),
        ...(input.clientId?.trim() ? { clientId: input.clientId.trim() } : {}),
        ...(secretSealed ? { secretSealed } : {}),
        abilities: { ...defaultCalendarProviderAbilities[input.kind], ...(input.abilities ?? {}) },
        orgWriteAllowed: input.orgWriteAllowed === true,
        enabled: input.enabled !== false,
        createdBy: context.actor.id,
        createdAt: at,
        updatedAt: at,
      };
      await repository.putProviderConnection(record);
      await events.publish(
        context,
        coexistenceEvents.providerChanged.type,
        {
          connectionId: record.id,
          kind: record.kind,
          action: "created",
          enabled: record.enabled,
          orgWriteAllowed: record.orgWriteAllowed,
        },
        { subject: record.id },
      );
      return connectionView(record, true);
    }),

    capability<{
      id: string;
      displayName?: string;
      endpointUrl?: string | null;
      clientId?: string | null;
      clientSecret?: string | null;
      abilities?: Partial<CalendarProviderAbilities>;
      orgWriteAllowed?: boolean;
      enabled?: boolean;
    }>(ops.updateProvider, async (input, context) => {
      await requireProviderAdmin(context);
      const existing = await repository.providerConnection(context.workspace, input.id);
      if (!existing) throw new WorkspaceError("not_found", `Calendar provider connection ${input.id} was not found.`);
      const displayName = input.displayName !== undefined ? input.displayName.trim() : existing.displayName;
      if (!displayName) throw new WorkspaceError("invalid_input", "Provider displayName cannot be empty.");
      let endpointUrl = existing.endpointUrl;
      if (input.endpointUrl === null || input.endpointUrl === "") {
        if (existing.kind === "caldav") throw new WorkspaceError("invalid_input", "CalDAV provider connections require an endpointUrl.");
        endpointUrl = undefined;
      } else if (input.endpointUrl !== undefined) {
        endpointUrl = await validateEndpointUrl(input.endpointUrl, existing.kind);
      }
      const clientId = input.clientId === null ? undefined : (input.clientId !== undefined ? (input.clientId.trim() || undefined) : existing.clientId);
      let secretSealed = existing.secretSealed;
      if (input.clientSecret === null || input.clientSecret === "") {
        await forgetSecret(existing.secretSealed);
        secretSealed = undefined;
      } else if (input.clientSecret !== undefined) {
        secretSealed = await sealText(input.clientSecret.trim(), existing.secretSealed);
      }
      const updated: CalendarProviderConnectionRecord = {
        ...existing,
        displayName,
        ...(endpointUrl !== undefined ? { endpointUrl } : {}),
        ...(clientId !== undefined ? { clientId } : {}),
        ...(secretSealed !== undefined ? { secretSealed } : {}),
        abilities: input.abilities ? { ...existing.abilities, ...input.abilities } : existing.abilities,
        orgWriteAllowed: input.orgWriteAllowed !== undefined ? input.orgWriteAllowed : existing.orgWriteAllowed,
        enabled: input.enabled !== undefined ? input.enabled : existing.enabled,
        updatedAt: now(),
      };
      if (endpointUrl === undefined) delete updated.endpointUrl;
      if (clientId === undefined) delete updated.clientId;
      if (secretSealed === undefined) delete updated.secretSealed;
      await repository.putProviderConnection(updated);
      if (input.endpointUrl !== undefined || input.enabled !== undefined) {
        const linked = await repository.externalAccountsByConnection(context.workspace, updated.id);
        for (const acct of linked) {
          failedBackoffUntil.delete(winKey(context.workspace, acct.id));
        }
      }
      await events.publish(
        context,
        coexistenceEvents.providerChanged.type,
        {
          connectionId: updated.id,
          kind: updated.kind,
          action: "updated",
          enabled: updated.enabled,
          orgWriteAllowed: updated.orgWriteAllowed,
        },
        { subject: updated.id },
      );
      return connectionView(updated, true);
    }),

    capability<{ id: string }>(ops.deleteProvider, async (input, context) => {
      await requireProviderAdmin(context);
      const existing = await repository.providerConnection(context.workspace, input.id);
      if (!existing) throw new WorkspaceError("not_found", `Calendar provider connection ${input.id} was not found.`);
      const linked = await repository.externalAccountsByConnection(context.workspace, input.id);
      for (const acct of linked) {
        if (existing.kind === "google") await pausePrivateCalendar(context.workspace, acct.id);
        await withdrawReconnect(context, acct);
        await forgetSecret(acct.credentialSealed);
        const key = winKey(context.workspace, acct.id);
        syncedWindows.delete(key);
        failedBackoffUntil.delete(key);
      }
      await forgetSecret(existing.secretSealed);
      const deleted = await repository.removeProviderConnection(context.workspace, input.id);
      await events.publish(
        context,
        coexistenceEvents.providerChanged.type,
        { connectionId: existing.id, kind: existing.kind, action: "deleted" },
        { subject: existing.id },
      );
      return { id: input.id, deleted };
    }),

    capability<Record<string, never>>(ops.listExternalAccounts, async (_input, context) => {
      const accounts = await repository.externalAccounts(context.workspace, context.actor.id);
      const connections = new Map((await repository.providerConnections(context.workspace)).map((c) => [c.id, c]));
      const views = await Promise.all(accounts.map((a) => accountView(a, connections.get(a.connectionId))));
      return { accounts: views };
    }),

    capability<{
      connectionId: string;
      externalAccountLabel: string;
      accessToken?: string;
      username?: string;
      password?: string;
      userWriteEnabled?: boolean;
      verify?: boolean;
      syncNow?: boolean;
    }>(ops.connectExternalAccount, async (input, context) => {
      if (context.actor.kind !== "person") {
        throw new WorkspaceError("forbidden", "Only a workspace member can connect a personal external calendar account.");
      }
      const connection = await repository.providerConnection(context.workspace, input.connectionId);
      if (!connection || !connection.enabled) {
        throw new WorkspaceError("not_found", "The chosen calendar provider connection does not exist or is disabled.");
      }
      const label = input.externalAccountLabel.trim();
      if (!label) throw new WorkspaceError("invalid_input", "externalAccountLabel is required.");
      const cred: CalendarProviderCredential = {
        ...(input.accessToken?.trim() ? { accessToken: input.accessToken.trim() } : {}),
        ...(input.username?.trim() ? { username: input.username.trim() } : {}),
        ...(input.password !== undefined && input.password !== "" ? { password: input.password } : {}),
      };
      const hasCred = Boolean(cred.accessToken || cred.username || cred.password);
      if (input.verify) {
        const rules = await resolveAddressRules();
        const probe = await providers[connection.kind].testConnection({
          workspace: context.workspace,
          userId: context.actor.id,
          accountLabel: label,
          endpointUrl: connection.endpointUrl,
          credential: hasCred ? cred : undefined,
          addressRules: rules,
          fetch: deps.fetch,
        });
        if (!probe.ok) {
          throw new WorkspaceError("precondition_failed", `Could not connect to ${connection.displayName}: ${probe.message ?? "verification failed"}.`);
        }
      }
      const credentialSealed = hasCred ? await sealText(JSON.stringify(cred)) : undefined;
      const at = now();
      const record: CalendarExternalAccountRecord = {
        id: randomUUID(),
        workspace: context.workspace,
        userId: context.actor.id,
        connectionId: connection.id,
        externalAccountLabel: label,
        ...(credentialSealed ? { credentialSealed } : {}),
        userWriteEnabled: input.userWriteEnabled === true,
        status: "connected",
        createdAt: at,
        updatedAt: at,
      };
      await repository.putExternalAccount(record);

      let latest = record;
      if (input.syncNow !== false && hasCred) {
        const range = { from: at - DAY, to: at + 7 * DAY };
        try {
          await syncOneAccount(context.workspace, record, connection, range, context);
          latest = (await repository.externalAccount(context.workspace, record.id)) ?? record;
        } catch (error) {
          if (input.verify) throw error;
          // Non-fatal on initial connect unless verify=true; user can retry with sync.
        }
      }
      return accountView(latest, connection);
    }),

    capability<{
      id: string;
      externalAccountLabel?: string;
      accessToken?: string;
      username?: string;
      password?: string;
      userWriteEnabled?: boolean;
      status?: "connected" | "disabled";
    }>(ops.updateExternalAccount, async (input, context) => {
      const existing = await repository.externalAccount(context.workspace, input.id);
      if (!existing || existing.userId !== context.actor.id) {
        throw new WorkspaceError("not_found", `External calendar account ${input.id} was not found.`);
      }
      const previousGrant = (await readCredential(existing.credentialSealed))?.google;
      if (previousGrant && (input.accessToken !== undefined || input.password !== undefined || input.username !== undefined ||
          (input.externalAccountLabel !== undefined && input.externalAccountLabel !== previousGrant.primary) ||
          (input.userWriteEnabled && !previousGrant.write) || (existing.status === "reconnect_required" && input.status === "connected"))) {
        throw new WorkspaceError("precondition_failed", "Reauthorize Google Calendar to change this grant.");
      }
      const label = input.externalAccountLabel !== undefined ? input.externalAccountLabel.trim() : existing.externalAccountLabel;
      if (!label) throw new WorkspaceError("invalid_input", "externalAccountLabel cannot be empty.");
      if (label !== existing.externalAccountLabel && (await calendarRepository.calendar(context.workspace, mirrorId(existing.id)))?.googleSync) {
        throw new WorkspaceError("conflict", "Connect a different Google calendar as a new account.");
      }
      let replacement: StoredCredential | undefined;
      if (input.accessToken !== undefined || input.username !== undefined || input.password !== undefined) {
        const prior = (await readCredential(existing.credentialSealed)) ?? {};
        replacement = {
          ...prior,
          ...(input.accessToken !== undefined ? { accessToken: input.accessToken.trim() || undefined } : {}),
          ...(input.username !== undefined ? { username: input.username.trim() || undefined } : {}),
          ...(input.password !== undefined ? { password: input.password || undefined } : {}),
        };
      }
      const updated: CalendarExternalAccountRecord = {
        ...existing,
        externalAccountLabel: label,
        userWriteEnabled: input.userWriteEnabled !== undefined ? input.userWriteEnabled : existing.userWriteEnabled,
        status: input.status ?? existing.status,
        updatedAt: now(),
      };
      await beforeWriteOptIn(existing, updated.userWriteEnabled);
      await repository.atomically(async store => {
        const current = await store.externalAccount(context.workspace, existing.id);
        if (!current || current.credentialSealed !== existing.credentialSealed || current.status !== existing.status || current.userWriteEnabled !== existing.userWriteEnabled) {
          throw new WorkspaceError("conflict", "The calendar account changed.");
        }
        // Personal consent and token rotation are independent. Preserve the
        // refresh lease and its reference while invalidating old selections.
        if (!replacement && current.status === "connected" && current.credentialSealed &&
            (current.userWriteEnabled !== updated.userWriteEnabled || updated.status === "disabled")) {
          const credential = await readCredential(current.credentialSealed);
          if (credential?.google) {
            credential.google.consentId = randomUUID();
            await sealText(JSON.stringify(credential), current.credentialSealed);
          } else replacement = credential;
        }
        if (replacement) updated.credentialSealed = await sealText(JSON.stringify(replacement));
        if (updated.status !== "reconnect_required" || replacement) await withdrawReconnect(context, existing);
        await store.putExternalAccount(updated);
        if (previousGrant && updated.status === "connected") await scheduleRefresh(context, updated.id);
      });
      if (replacement) await forgetSecret(existing.credentialSealed);
      if (input.userWriteEnabled === false) await pausePrivateCalendar(context.workspace, existing.id);
      const acctKey = winKey(context.workspace, updated.id);
      if (input.accessToken !== undefined || input.username !== undefined || input.password !== undefined || input.status !== undefined) {
        failedBackoffUntil.delete(acctKey);
      }
      if (updated.status === "disabled") {
        await repository.clearExternalBusyForAccount(context.workspace, updated.id);
        syncedWindows.delete(acctKey);
      }
      return accountView(updated);
    }),

    capability<{ id: string }>(ops.disconnectExternalAccount, async (input, context) => {
      const existing = await repository.externalAccount(context.workspace, input.id);
      if (!existing || (existing.userId !== context.actor.id && !await isProviderAdmin(context))) {
        throw new WorkspaceError("not_found", `External calendar account ${input.id} was not found.`);
      }
      await withdrawReconnect(context, existing);
      await forgetSecret(existing.credentialSealed);
      await repository.clearExternalBusyForAccount(context.workspace, existing.id);
      const acctKey = winKey(context.workspace, existing.id);
      syncedWindows.delete(acctKey);
      failedBackoffUntil.delete(acctKey);
      await pausePrivateCalendar(context.workspace, existing.id);
      const disconnected = await repository.removeExternalAccount(context.workspace, existing.id);
      return { id: existing.id, disconnected };
    }),

    capability<{ accountId?: string; from?: Instant; to?: Instant }>(ops.syncExternalAccount, async (input, context) => {
      const currentNow = now();
      const from = input.from ? epochMilliseconds(input.from) : currentNow - DAY;
      const to = input.to ? epochMilliseconds(input.to) : currentNow + 7 * DAY;
      if (to <= from) throw new WorkspaceError("invalid_input", "Sync range 'to' must be after 'from'.");
      if (to - from > MAX_SYNC_RANGE_MS) throw new WorkspaceError("invalid_input", "Sync range cannot exceed 400 days.");

      const mine = await repository.externalAccounts(context.workspace, context.actor.id);
      const targets = input.accountId
        ? mine.filter((a) => a.id === input.accountId)
        : mine.filter((a) => a.status === "connected");
      if (input.accountId && targets.length === 0) {
        throw new WorkspaceError("not_found", `External calendar account ${input.accountId} was not found.`);
      }
      const connections = new Map((await repository.providerConnections(context.workspace)).map((c) => [c.id, c]));
      const synced: { accountId: string; connectionId: string; provider: ExternalCalendarProviderKind; spanCount: number; syncedAt: Instant; expiresAt: Instant }[] = [];
      for (const account of targets) {
        const conn = connections.get(account.connectionId);
        if (!conn || !conn.enabled) continue;
        if (account.status !== "connected") throw new WorkspaceError("precondition_failed", "Reconnect this calendar before syncing.");
        // Explicit member sync always clears any prior failure cooldown.
        failedBackoffUntil.delete(winKey(context.workspace, account.id));
        const result = await syncOneAccount(context.workspace, account, conn, { from, to }, context);
        synced.push({
          accountId: account.id,
          connectionId: conn.id,
          provider: conn.kind,
          spanCount: result.spanCount,
          syncedAt: instant(result.syncedAt),
          expiresAt: instant(result.expiresAt),
        });
      }
      return { synced };
    }),

    capability<{
      accountId?: string;
      eventId?: string;
      title?: string;
      start?: Instant;
      end?: Instant;
      timeZone?: TimeZoneId;
      description?: string;
      location?: string;
      attendees?: string[];
    }>(ops.writeExternalEvent, async (input, context) => {
      const resolved = await resolveWriteTarget(context, input.accountId);
      if (!resolved.ok) {
        const code = resolved.reason === "no_connected_account" ? "not_found"
          : resolved.reason === "account_inactive" ? "precondition_failed"
          : resolved.reason === "provider_unsupported" ? "unsupported"
          : "forbidden";
        throw new WorkspaceError(code, resolved.message, { detail: { reason: resolved.reason } });
      }
      const { account, connection } = resolved;

      let payload: CalendarWriteEventInput;
      if (input.eventId) {
        const record = await calendarRepository.event(context.workspace, input.eventId);
        if (!record) throw new WorkspaceError("not_found", `Workspace event ${input.eventId} was not found.`);
        const reach = await access.event(context, record);
        if (!reach.level || reach.level === "freeBusy" || hidesDetails(record, reach, context.actor.id)) {
          throw new WorkspaceError("not_found", `Workspace event ${input.eventId} was not found.`);
        }
        const zone = (input.timeZone ?? context.localization?.timeZone ?? "UTC") as TimeZoneId;
        const interval = eventInterval(record, zone);
        payload = {
          title: input.title?.trim() || record.title || "Untitled event",
          startAt: interval.startAt,
          endAt: interval.endAt,
          timeZone: input.timeZone ?? interval.timeZone,
          ...(input.description ?? record.description ? { description: input.description ?? record.description } : {}),
          ...(input.location ?? record.location ? { location: input.location ?? record.location } : {}),
          ...(input.attendees?.length ? { attendees: input.attendees } : {}),
          uid: record.series.uid,
        };
      } else {
        const title = input.title?.trim();
        if (!title || !input.start || !input.end) {
          throw new WorkspaceError("invalid_input", "Provide either eventId, or title with start and end instants.");
        }
        const startAt = epochMilliseconds(input.start);
        const endAt = epochMilliseconds(input.end);
        if (endAt <= startAt) throw new WorkspaceError("invalid_input", "Event end must be after start.");
        payload = {
          title,
          startAt,
          endAt,
          timeZone: input.timeZone ?? context.localization?.timeZone ?? "UTC",
          ...(input.description?.trim() ? { description: input.description.trim() } : {}),
          ...(input.location?.trim() ? { location: input.location.trim() } : {}),
          ...(input.attendees?.length ? { attendees: input.attendees } : {}),
        };
      }

      const credential = await credentialFor(account, connection);
      const rules = await resolveAddressRules();
      const written = await providers[connection.kind].writeEvent(
        {
          workspace: context.workspace,
          userId: context.actor.id,
          accountLabel: account.externalAccountLabel,
          endpointUrl: connection.endpointUrl,
          credential,
          addressRules: rules,
          fetch: deps.fetch,
        },
        payload,
      );
      return {
        written: true,
        accountId: account.id,
        connectionId: connection.id,
        provider: connection.kind,
        externalEventId: written.externalEventId,
        ...(written.uid ? { uid: written.uid } : {}),
      };
    }),
  ];

  return {
    capabilities,
    externalBusySpansForUser,
    tryWriteCreatedEvent,
    async queueGoogleCancellation(context: ExecutionContext, record: EventRecord, store: CalendarRepository) {
      const mirror = await store.calendar(context.workspace, record.calendar);
      if (!mirror?.googleSync?.enabled || mirror.owner !== context.actor.id) return;
      const link = (await repository.googleEventLinks(context.workspace, mirror.googleSync.accountId)).find(row => row.eventId === record.id);
      if (link) await repository.putGoogleEventLink({ ...link, cancelRequested: true });
    },
  };
}
