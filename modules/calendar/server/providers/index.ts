import type {
  CalendarProviderAbilities,
  CalendarProviderCatalogEntry,
  CalendarProviderKind,
} from "@open-workspace/calendar-contracts/coexistence";
import type { ITimeService } from "@open-workspace/intl/time";
import type { CalendarRepository } from "../repository.ts";
import { caldavCalendarAbilities, caldavCalendarProvider } from "./caldav.ts";
import { googleCalendarAbilities, googleCalendarProvider } from "./google.ts";
import { microsoftCalendarAbilities, microsoftCalendarProvider } from "./microsoft.ts";
import type { AddressRules, CalendarProvider } from "./types.ts";
import { workspaceCalendarAbilities, workspaceCalendarProvider } from "./workspace.ts";

export {
  caldavCalendarAbilities,
  caldavCalendarProvider,
  extractCalendarDataBlocks,
  formatIcalUtc,
  parseCaldavBusyPayload,
  parseIcalTimestamp,
} from "./caldav.ts";
export { DEFAULT_GOOGLE_CALENDAR_BASE_URL, googleCalendarAbilities, googleCalendarProvider } from "./google.ts";
export { DEFAULT_MICROSOFT_GRAPH_BASE_URL, microsoftCalendarAbilities, microsoftCalendarProvider } from "./microsoft.ts";
export {
  checkProviderEndpoint,
  DEFAULT_ADDRESS_RULES,
  EXTERNAL_CALENDAR_FETCH_TIMEOUT_MS,
  EXTERNAL_CALENDAR_MAX_RESPONSE_BYTES,
  guardedProviderFetch,
  normalizeBusySpans,
  normalizeProviderEndpoint,
  parseExternalDateTime,
  readBoundedResponseBytes,
  readBoundedResponseJson,
  readBoundedResponseText,
  type AddressRules,
  type CalendarBusySpan,
  type CalendarProvider,
  type CalendarProviderContext,
  type CalendarProviderCredential,
  type CalendarProviderTestResult,
  type CalendarWriteEventInput,
  type CalendarWriteEventResult,
} from "./types.ts";
export { workspaceCalendarAbilities, workspaceCalendarProvider } from "./workspace.ts";

export const defaultCalendarProviderAbilities: Record<CalendarProviderKind, CalendarProviderAbilities> = {
  workspace: workspaceCalendarAbilities,
  google: googleCalendarAbilities,
  microsoft: microsoftCalendarAbilities,
  caldav: caldavCalendarAbilities,
};

export function calendarProviderCatalog(): CalendarProviderCatalogEntry[] {
  return [
    { kind: "workspace", name: "Workspace Calendar", builtIn: true, abilities: { ...workspaceCalendarAbilities } },
    { kind: "google", name: "Google Calendar", builtIn: false, abilities: { ...googleCalendarAbilities } },
    { kind: "microsoft", name: "Microsoft 365", builtIn: false, abilities: { ...microsoftCalendarAbilities } },
    { kind: "caldav", name: "CalDAV", builtIn: false, abilities: { ...caldavCalendarAbilities } },
  ];
}

export function createCalendarProviders(options: {
  repository?: CalendarRepository;
  time?: ITimeService;
  fetch?: typeof fetch;
  addressRules?: AddressRules;
} = {}): Record<CalendarProviderKind, CalendarProvider> {
  return {
    workspace: workspaceCalendarProvider({ repository: options.repository, time: options.time }),
    google: googleCalendarProvider({ fetch: options.fetch, addressRules: options.addressRules }),
    microsoft: microsoftCalendarProvider({ fetch: options.fetch, addressRules: options.addressRules }),
    caldav: caldavCalendarProvider({ fetch: options.fetch, addressRules: options.addressRules }),
  };
}
