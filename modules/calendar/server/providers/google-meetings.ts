import type { CalendarProviderContext } from "./types.ts";

export interface GoogleDate { dateTime?: string; date?: string; timeZone?: string }
export interface GoogleGuest { email: string; displayName?: string; responseStatus?: string; self?: boolean; organizer?: boolean }
export interface GoogleChange {
  id: string; etag?: string; status?: string; eventType?: string; iCalUID?: string;
  summary?: string; description?: string; location?: string;
  start?: GoogleDate; end?: GoogleDate; recurrence?: string[];
  recurringEventId?: string; originalStartTime?: GoogleDate;
  organizer?: { email?: string; self?: boolean }; attendees?: GoogleGuest[];
  hangoutLink?: string; conferenceData?: { entryPoints?: { entryPointType?: string; uri?: string }[] };
  transparency?: string; attendeesOmitted?: boolean;
}
export interface GoogleMeeting extends GoogleChange { etag: string }
export type GoogleChanges = { items?: GoogleChange[]; nextPageToken?: string; nextSyncToken?: string; timeZone?: string };
export type GoogleMutation = Partial<GoogleMeeting>;

export interface GoogleMeetingTransport {
  calendars(ctx: CalendarProviderContext): Promise<{ id: string; name: string }[]>;
  changes(ctx: CalendarProviderContext, cursor?: string, page?: string): Promise<GoogleChanges>;
  get(ctx: CalendarProviderContext, id: string): Promise<GoogleMeeting>;
  instance(ctx: CalendarProviderContext, id: string, originalStart: string): Promise<GoogleChanges>;
  create(ctx: CalendarProviderContext, event: GoogleMutation): Promise<GoogleMeeting>;
  patch(ctx: CalendarProviderContext, id: string, etag: string, fields: GoogleMutation): Promise<GoogleMeeting>;
  cancel(ctx: CalendarProviderContext, id: string, etag: string): Promise<void>;
}

export function googleMeetingTransport(
  path: (ctx: CalendarProviderContext) => string,
  request: <T>(ctx: CalendarProviderContext, path: string, init?: RequestInit) => Promise<T>,
): GoogleMeetingTransport {
  const eventPath = (ctx: CalendarProviderContext, id: string) => path(ctx) + "/" + encodeURIComponent(id);
  return {
    async calendars(ctx) {
      const result: { id: string; name: string }[] = [];
      const params = new URLSearchParams({ minAccessRole: "writer", fields: "nextPageToken,items(id,summary)" });
      let page: string | undefined;
      do {
        if (page) params.set("pageToken", page);
        const reply: { items?: { id: string; summary?: string }[]; nextPageToken?: string } = await request(ctx, "/calendar/v3/users/me/calendarList?" + params);
        result.push(...(reply.items ?? []).map(item => ({ id: item.id, name: item.summary || item.id })));
        page = reply.nextPageToken;
      } while (page);
      return result;
    },
    changes(ctx, cursor, page) {
      const query = new URLSearchParams({ singleEvents: "false", showDeleted: "true", maxResults: "250", eventTypes: "default",
        fields: "nextPageToken,nextSyncToken,timeZone,items(id,etag,status,eventType,iCalUID,summary,description,location,start,end,recurrence,recurringEventId,originalStartTime,organizer(email,self),attendees(email,displayName,responseStatus,self,organizer),hangoutLink,conferenceData(entryPoints),transparency,attendeesOmitted)" });
      if (cursor) query.set("syncToken", cursor);
      if (page) query.set("pageToken", page);
      return request(ctx, path(ctx) + "?" + query);
    },
    get: (ctx, id) => request(ctx, eventPath(ctx, id)),
    instance(ctx, id, originalStart) {
      const query = new URLSearchParams({ originalStart, showDeleted: "true" });
      return request(ctx, eventPath(ctx, id) + "/instances?" + query);
    },
    create: (ctx, event) => request(ctx, path(ctx) + "?sendUpdates=all", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(event),
    }),
    patch: (ctx, id, etag, fields) => request(ctx, eventPath(ctx, id) + "?sendUpdates=all", {
      method: "PATCH", headers: { "content-type": "application/json", "if-match": etag }, body: JSON.stringify(fields),
    }),
    cancel: (ctx, id, etag) => request(ctx, eventPath(ctx, id) + "?sendUpdates=all", { method: "DELETE", headers: { "if-match": etag } }),
  };
}
