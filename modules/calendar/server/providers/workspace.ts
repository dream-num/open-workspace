import { randomUUID } from "node:crypto";
import type { CalendarProviderAbilities, ExternalBusyKind } from "@open-workspace/calendar-contracts/coexistence";
import type { TimeZoneId } from "@open-workspace/core/localization";
import { expandSeries, type EventSeries } from "@open-workspace/intl/recurrence";
import { createTimeService, epochMilliseconds, instant, type ITimeService } from "@open-workspace/intl/time";
import { DEFAULT_COLOR, primaryId } from "../access.ts";
import type { CalendarRepository, EventRecord } from "../repository.ts";
import {
  normalizeBusySpans,
  type CalendarBusySpan,
  type CalendarProvider,
  type CalendarProviderContext,
  type CalendarWriteEventInput,
  type CalendarWriteEventResult,
} from "./types.ts";

/*
 * Native workspace calendar provider (BP81; Part CL — CL.1).
 * Implements the shared `CalendarProvider` contract over `CalendarRepository` for two-way
 * free/busy and uniform provider introspection.
 */

export const workspaceCalendarAbilities: CalendarProviderAbilities = {
  readEvents: true,
  writeEvents: true,
  freeBusy: true,
  invitations: true,
  rooms: true,
  changeNotifications: true,
};

function busyKindOf(event: EventRecord): ExternalBusyKind | undefined {
  if (event.eventKind === "outOfOffice") return "out_of_office";
  if (event.eventKind === "focusTime") return "focus_time";
  if (event.busy === false) return undefined;
  return "meeting";
}

export function workspaceCalendarProvider(
  deps: { repository?: CalendarRepository; time?: ITimeService } = {},
): CalendarProvider {
  const time = deps.time ?? createTimeService();

  async function projectSpans(ctx: CalendarProviderContext, range: { from: number; to: number }, classify: boolean): Promise<CalendarBusySpan[]> {
    const repo = deps.repository;
    if (!repo) return [];
    const cals = await repo.calendars(ctx.workspace, ctx.userId);
    const calIds = cals.map((c) => c.id);
    const [owned, invited] = await Promise.all([
      calIds.length ? repo.events(ctx.workspace, calIds, range.from, range.to) : Promise.resolve([]),
      repo.invitations(ctx.workspace, ctx.userId, range.from, range.to).catch(() => []),
    ]);
    const seen = new Set<string>();
    const all = [...owned, ...invited].filter((ev) => {
      if (seen.has(ev.id)) return false;
      seen.add(ev.id);
      return true;
    });
    const viewerZone = (cals.find((c) => c.primary)?.timeZone ?? "UTC") as TimeZoneId;
    const window = { from: instant(range.from), to: instant(range.to), viewerZone };
    const spans: CalendarBusySpan[] = [];
    for (const ev of all) {
      if (ev.responses?.some((r) => r.person === ctx.userId && (r.response === "declined" || r.response === "agent"))) continue;
      const kind = busyKindOf(ev);
      if (!kind) continue;
      let occs: { startAt: number; endAt: number }[] = [];
      try {
        occs = expandSeries(time, ev.series, window).map((o) => ({
          startAt: epochMilliseconds(o.start),
          endAt: epochMilliseconds(o.end),
        }));
      } catch {
        const s = Date.parse(ev.series.time.start);
        const e = Date.parse(ev.series.time.end);
        if (Number.isFinite(s) && Number.isFinite(e)) occs = [{ startAt: s, endAt: e }];
      }
      for (const occ of occs) {
        spans.push({ startAt: occ.startAt, endAt: occ.endAt, busyKind: classify ? kind : "busy" });
      }
    }
    return normalizeBusySpans(spans, range);
  }

  return {
    kind: "workspace",
    abilities: () => ({ ...workspaceCalendarAbilities }),
    async testConnection() {
      return { ok: true, status: 200, message: "Workspace calendar is built in and ready." };
    },
    fetchFreeBusy: (ctx, range) => projectSpans(ctx, range, false),
    listWindowBusy: (ctx, range) => projectSpans(ctx, range, true),
    async writeEvent(ctx: CalendarProviderContext, event: CalendarWriteEventInput): Promise<CalendarWriteEventResult> {
      const repo = deps.repository;
      if (!repo) return { externalEventId: randomUUID(), ...(event.uid ? { uid: event.uid } : {}) };
      const calId = primaryId(ctx.userId);
      const id = randomUUID();
      const uid = event.uid ?? `${id}@open-workspace`;
      const now = epochMilliseconds(time.now());
      const series: EventSeries = {
        uid,
        time: { kind: "instant", start: instant(event.startAt), end: instant(event.endAt) },
      };
      await repo.atomically(async (store) => {
        const existing = await store.calendar(ctx.workspace, calId);
        if (!existing) {
          await store.putCalendar({
            id: calId,
            workspace: ctx.workspace,
            owner: ctx.userId,
            name: ctx.accountLabel || ctx.userId,
            color: DEFAULT_COLOR,
            primary: true,
            organization: "freeBusy",
            version: 1,
            createdAt: now,
            updatedAt: now,
          });
        }
        await store.putEvent({
          id,
          workspace: ctx.workspace,
          calendar: calId,
          series,
          title: event.title,
          ...(event.description ? { description: event.description } : {}),
          ...(event.location ? { location: event.location } : {}),
          attendees: event.attendees ?? [],
          attachments: [],
          busy: true,
          visibility: "default",
          firstAt: event.startAt,
          lastAt: event.endAt,
          version: 1,
          createdBy: ctx.userId,
          createdAt: now,
          updatedAt: now,
        });
      });
      return { externalEventId: id, uid };
    },
  };
}
