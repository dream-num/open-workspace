import type { ExecutionContext } from "@open-workspace/core/context";
import type {
  ResolvedCard,
  ResolvedCardReader,
  ResourceLinkDeclaration,
} from "@open-workspace/core/resource-links";
import type {
  ResourceLinkModuleResolver,
  ResourceLinkResolveItem,
} from "@open-workspace/server-core/resource-links";
import { hidesDetails, type CalendarAccess } from "./access.ts";
import type { CalendarRepository } from "./repository.ts";

/*
 * Calendar workspace resource links and per-reader card resolver (LK2; CHAT-129).
 *
 * Resolves `calendar.event` references strictly through Calendar's access rules (`access.event` and `hidesDetails`).
 * Unauthorized, missing, private-hidden, or cross-organization events return `{ ref, state: "restricted" }` with no
 * private metadata.
 */

export const calendarResourceLinks: ResourceLinkDeclaration = {
  module: "calendar",
  patterns: [
    "#/calendar/event/:event",
    "#/calendar/events/:event",
    "#/calendar/:view/:date?event=:event",
    "#/calendar?event=:event",
  ],
  types: ["calendar.event"],
  idParam: "event",
};

function restrictedOf(item: ResourceLinkResolveItem): ResolvedCard {
  return {
    ref: item.ref,
    ...(item.target ? { target: item.target } : {}),
    ...(item.url ? { url: item.url } : {}),
    state: "restricted",
  };
}

function readerFor(level: "freeBusy" | "read" | "write" | "manage"): ResolvedCardReader {
  if (level === "manage") return { role: "manager", canShare: true, canManage: true };
  if (level === "write") return { role: "editor", canShare: false, canManage: false };
  return { role: "viewer", canShare: false, canManage: false };
}

export function calendarResourceLinkResolver(options: {
  repository: CalendarRepository;
  access: CalendarAccess;
  nameOf: (workspace: string, person: string) => Promise<string | undefined>;
}): ResourceLinkModuleResolver {
  const { repository, access, nameOf } = options;

  return {
    declaration: calendarResourceLinks,
    async resolve(context: ExecutionContext, items: readonly ResourceLinkResolveItem[]): Promise<readonly ResolvedCard[]> {
      const results: ResolvedCard[] = [];
      for (const item of items) {
        if (item.ref.type !== "calendar.event") {
          results.push(restrictedOf(item));
          continue;
        }
        if (item.ref.workspace && item.ref.workspace !== context.workspace) {
          results.push(restrictedOf(item));
          continue;
        }
        const event = await repository.event(context.workspace, item.ref.id);
        if (!event || event.workspace !== context.workspace) {
          results.push(restrictedOf(item));
          continue;
        }
        const reach = await access.event(context, event);
        if (!reach.level || reach.level === "freeBusy" || hidesDetails(event, reach, context.actor.id)) {
          results.push(restrictedOf(item));
          continue;
        }
        const cal = await access.calendar(context.workspace, event.calendar);
        const ownerId = cal?.owner || event.createdBy || "unknown";
        const ownerName = (await nameOf(context.workspace, ownerId).catch(() => undefined)) ?? ownerId;
        const time = event.series.time;
        const details: Record<string, unknown> = {
          calendarId: event.calendar,
          meetingId: event.attachments.find(item => item.type === "meet.meeting")?.id,
          start: time.start,
          end: time.end,
          allDay: time.kind === "allDay",
          ...(time.kind === "zoned" ? { timeZone: time.timeZone } : {}),
          ...(event.location ? { location: event.location } : {}),
          firstAt: event.firstAt,
          attendeeCount: event.attendees.length,
        };
        results.push({
          ref: item.ref,
          ...(item.target ? { target: item.target } : {}),
          ...(item.url ? { url: item.url } : {}),
          state: "ok",
          kind: "event",
          name: event.title,
          owner: {
            id: ownerId,
            name: ownerName,
            isCaller: ownerId === context.actor.id,
          },
          activity: {
            savedAt: Math.max(0, Math.floor(event.updatedAt || event.createdAt || 0)),
          },
          reader: readerFor(reach.level),
          summarize: false,
          details,
        });
      }
      return results;
    },
  };
}
