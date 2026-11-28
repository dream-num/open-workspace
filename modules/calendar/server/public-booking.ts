import { API } from "@open-workspace/core/api";
import { SYSTEM_ACTOR, type ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { Instant, PlainDate, TimeZoneId } from "@open-workspace/core/localization";
import { appointmentIdSchema, appointmentSchemas, type PublicAppointmentPage } from "@open-workspace/calendar-contracts/booking";
import { expandSeries } from "@open-workspace/intl/recurrence";
import { dateOf, epochMilliseconds, instant, isPlainDate, type ITimeService } from "@open-workspace/intl/time";
import type { BusySource } from "@open-workspace/server-core/busy";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type { ServerContext } from "@open-workspace/server-core/module";
import { primaryOwner } from "./access.ts";
import { appointmentSlots, type BusyAppointment } from "./booking-slots.ts";
import type { AppointmentScheduleRecord, CalendarRepository } from "./repository.ts";

const day = 86_400_000;
const missing = () => new WorkspaceError("not_found", "This booking page is unavailable.");
const unavailable = () => new WorkspaceError("unavailable", "The calendar's availability could not be checked. Try again later.");

interface PublicBookingOptions {
  repository: CalendarRepository;
  time: ITimeService;
  memberships?: Memberships;
  busySources: readonly BusySource[];
  isOn(workspace: string): Promise<boolean>;
}

export function publicBookings({ repository, time, memberships, busySources, isOn }: PublicBookingOptions) {
  async function active(store: CalendarRepository, publicId: string) {
    const schedule = await store.publishedSchedule(publicId);
    if (!schedule) throw missing();
    const calendar = await store.calendar(schedule.workspace, schedule.calendar);
    const organization = (await memberships?.of(schedule.owner))?.find(row => row.id === schedule.workspace);
    if (!calendar || calendar.owner !== schedule.owner || !organization || organization.role === "guest") throw missing();
    return schedule;
  }

  async function available(store: CalendarRepository, schedule: AppointmentScheduleRecord, date: PlainDate, viewerZone: TimeZoneId, requestId: string) {
    if (!isPlainDate(date) || !time.isZone(viewerZone)) throw new WorkspaceError("invalid_input", "Choose a valid date and IANA time zone.");
    if (!appointmentSlots(time, schedule, date, viewerZone, [], new Map()).length) return [];
    const visit = time.dayBounds(date, viewerZone);
    const localDate = (at: Instant) => dateOf(time.toLocal(at, schedule.timeZone));
    const first = time.dayBounds(localDate(visit.start), schedule.timeZone), last = time.dayBounds(localDate(instant(epochMilliseconds(visit.end) - 1)), schedule.timeZone);
    // Read complete organizer days for the daily limit. A booking can run 24h and either neighbor can promise a 24h buffer.
    const from = epochMilliseconds(first.start) - day, to = epochMilliseconds(last.end) + 2 * day;
    const window = { from: instant(from), to: instant(to), viewerZone: schedule.timeZone, limit: 1000 };
    const busy: BusyAppointment[] = [];
    for (const event of await store.events(schedule.workspace, [schedule.calendar], from, to)) {
      if (!event.busy) continue;
      try {
        const occurrences = expandSeries(time, event.series, window);
        if (occurrences.length >= window.limit) throw unavailable();
        for (const occurrence of occurrences) busy.push({ start: occurrence.start, end: occurrence.end });
      } catch { throw unavailable(); }
    }
    const person = primaryOwner(schedule.calendar);
    if (person) {
      const context: ExecutionContext = { workspace: schedule.workspace, actor: SYSTEM_ACTOR, scopes: ["read"], channel: "http", requestId };
      for (const source of busySources) {
        try { busy.push(...(await source.busy(context, [person], window)).get(person) ?? []); } catch { throw unavailable(); }
      }
    }
    const counts = new Map<PlainDate, number>();
    for (const booking of await store.bookingsIn(schedule.workspace, schedule.calendar, from, to)) {
      busy.push({ start: booking.start, end: booking.end, bufferMinutes: booking.bufferMinutes });
      if (booking.schedule !== schedule.id) continue;
      const date = localDate(booking.start);
      counts.set(date, (counts.get(date) ?? 0) + 1);
    }
    return appointmentSlots(time, schedule, date, viewerZone, busy, counts);
  }

  return {
    async page(publicId: string, date: PlainDate, viewerZone: TimeZoneId, requestId: string): Promise<PublicAppointmentPage> {
      const schedule = await active(repository, publicId);
      if (!await isOn(schedule.workspace)) throw missing();
      const slots = await available(repository, schedule, date, viewerZone, requestId);
      return { title: schedule.title, ...(schedule.description && { description: schedule.description }), timeZone: schedule.timeZone,
        durationMinutes: schedule.durationMinutes, viewerTimeZone: viewerZone, date, slots };
    },
  };
}

export function publicBookingRoutes(context: ServerContext, bookings: ReturnType<typeof publicBookings>) {
  context.app.get<{ Params: { publicId: string }; Querystring: { date: string; timeZone: string } }>(`${API}/bookings/:publicId`, {
    schema: { params: { type: "object", required: ["publicId"], properties: { publicId: appointmentIdSchema } }, querystring: appointmentSchemas.date,
      response: { 200: appointmentSchemas.page } },
  }, async (request, reply) => {
    reply.header("Cache-Control", "no-store").header("Referrer-Policy", "no-referrer");
    try { return await bookings.page(request.params.publicId, request.query.date, request.query.timeZone, request.id); }
    catch (error) {
      if (error instanceof WorkspaceError && error.code === "not_found") return reply.code(404).send(error.toBody());
      if (error instanceof WorkspaceError && error.code === "invalid_input") return reply.code(400).send(error.toBody());
      return reply.code(503).send(unavailable().toBody());
    }
  });
}
