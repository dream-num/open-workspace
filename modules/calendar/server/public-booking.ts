import { createHash, randomBytes, randomUUID } from "node:crypto";
import { API } from "@open-workspace/core/api";
import { SYSTEM_ACTOR, type ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { Instant, PlainDate, TimeZoneId } from "@open-workspace/core/localization";
import { appointmentIdSchema, appointmentMeetingType, appointmentSchemas, type GuestBookingInput, type GuestBookingReceipt, type ManagedBooking, type PublicAppointmentPage } from "@open-workspace/calendar-contracts/booking";
import { expandSeries } from "@open-workspace/intl/recurrence";
import { dateOf, epochMilliseconds, instant, isInstant, isPlainDate, type ITimeService } from "@open-workspace/intl/time";
import type { AppointmentMeetings } from "@open-workspace/server-core/calls";
import type { Events } from "@open-workspace/server-core/events";
import type { OutboundMail } from "@open-workspace/server-core/outbound-mail";
import type { FastifyReply } from "fastify";
import type { BusySource } from "@open-workspace/server-core/busy";
import type { AccountAddresses, Memberships } from "@open-workspace/server-core/memberships";
import type { ServerContext } from "@open-workspace/server-core/module";
import { primaryOwner } from "./access.ts";
import { appointmentSlots, type BusyAppointment } from "./booking-slots.ts";
import type { AppointmentScheduleRecord, CalendarRepository, GuestAppointmentRecord } from "./repository.ts";

const day = 86_400_000;
const missing = () => new WorkspaceError("not_found", "This booking page is unavailable.");
const unavailable = () => new WorkspaceError("unavailable", "The calendar's availability could not be checked. Try again later.");

interface PublicBookingOptions {
  repository: CalendarRepository;
  time: ITimeService;
  memberships?: Memberships;
  addresses(): AccountAddresses | undefined;
  busySources: readonly BusySource[];
  isOn: ServerContext["isOn"];
  origin?: string;
  meetings(): AppointmentMeetings | undefined;
  mail(): OutboundMail | undefined;
  events: Events;
}

export function publicBookings({ repository, time, memberships, addresses, busySources, isOn, origin, meetings, mail, events }: PublicBookingOptions) {
  async function active(store: CalendarRepository, publicId: string, workspace?: string) {
    const schedule = await store.publishedSchedule(publicId);
    if (!schedule || workspace !== undefined && schedule.workspace !== workspace) throw missing();
    const calendar = await store.calendar(schedule.workspace, schedule.calendar);
    const organization = (await memberships?.of(schedule.owner))?.find(row => row.id === schedule.workspace);
    if (!calendar || calendar.owner !== schedule.owner || !organization || organization.role === "guest") throw missing();
    return { schedule, role: organization.role };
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

  const receipt = (b: GuestAppointmentRecord): GuestBookingReceipt => ({ title: b.title, timeZone: b.timeZone, start: b.start, end: b.end });
  const digest = (token: string) => createHash("sha256").update(token).digest("hex");
  function replay(b: GuestAppointmentRecord, input: GuestBookingInput) {
    if (b.scheduleVersion !== input.expectedVersion || b.start !== input.start || b.email !== input.email || b.name !== input.name || b.cancelled) {
      throw new WorkspaceError("conflict", "This request already belongs to a different or cancelled appointment.");
    }
    return receipt(b);
  }

  async function book(publicId: string, raw: GuestBookingInput, requestId: string, workspace?: string) {
    if (!isInstant(raw.start) || !raw.name.trim() || /[\r\n]/.test(raw.name)) throw new WorkspaceError("invalid_input", "Choose an appointment time and provide a name.");
    const input = { ...raw, start: instant(epochMilliseconds(raw.start)), name: raw.name.trim() };
    const earlier = await repository.guestRequest(publicId, input.requestId);
    if (earlier && workspace !== undefined && earlier.workspace !== workspace) throw missing();
    if (earlier && await isOn(earlier.workspace)) return replay(earlier, input);
    const first = (await active(repository, publicId, workspace)).schedule;
    if (!await isOn(first.workspace)) throw missing();
    const meet = meetings(), sender = mail();
    if (!meet || !sender?.prepare || !origin) throw unavailable();
    // Route discovery can contact the organization's mail service. It must finish before Calendar takes its write lock.
    const send = await sender.prepare(first.workspace).catch(() => { throw unavailable(); });
    return repository.atomically(async store => {
      const commit = async () => {
        if (!await isOn(first.workspace, { fresh: true })) throw missing();
        const previous = await store.guestRequest(publicId, input.requestId);
        if (previous && workspace !== undefined && previous.workspace !== workspace) throw missing();
        if (previous) return replay(previous, input);
        const { schedule, role } = await active(store, publicId, workspace);
        if (schedule.version !== input.expectedVersion) throw new WorkspaceError("conflict", "This booking page changed. Review the current appointment before booking.");
        const date = dateOf(time.toLocal(input.start, schedule.timeZone));
        const slots = await available(store, schedule, date, schedule.timeZone, requestId);
        const slot = slots.find(candidate => candidate.start === input.start);
        if (!slot) throw new WorkspaceError("conflict", "This appointment time is no longer available. Select another time.");
        const context: ExecutionContext = { workspace: schedule.workspace, actor: { id: schedule.owner, name: schedule.owner, kind: "person" }, role,
          scopes: ["write"], channel: "http", requestId };
        const firstAt = epochMilliseconds(slot.start), lastAt = epochMilliseconds(slot.end), now = epochMilliseconds(time.now());
        const meeting = await meet.reserve(context, { title: schedule.title, start: firstAt, end: lastAt, timeZone: schedule.timeZone });
        const event = randomUUID(), secret = randomBytes(32).toString("base64url");
        const booking: GuestAppointmentRecord = { ...slot, publicId, id: randomUUID(), event, meeting: meeting.id, meetingCode: meeting.code, cancelled: false,
          manageHash: digest(secret), workspace: schedule.workspace, calendar: schedule.calendar, schedule: schedule.id, scheduleVersion: schedule.version, timeZone: schedule.timeZone,
          bufferMinutes: schedule.bufferMinutes, title: schedule.title, requestId: input.requestId, name: input.name, email: input.email };
        const join = new URL(`/#/meet/${meeting.code}`, origin).href;
        await store.putEvent({ id: event, workspace: schedule.workspace, calendar: schedule.calendar, series: { uid: event, time: { kind: "instant", ...slot } },
          title: schedule.title, description: `${input.name} <${input.email}>`, location: join, busy: true, visibility: "private", attendees: [],
          attachments: [{ type: appointmentMeetingType, id: meeting.id }], firstAt, lastAt, version: 1, createdBy: schedule.owner, createdAt: now, updatedAt: now });
        await store.putBooking(booking);
        await events.publish(context, "calendar.event.created", { calendar: schedule.calendar, event, version: 1 }, { subject: schedule.calendar });
        const manage = new URL(`/#/bookings/manage/${secret}`, origin).href;
        const signedIn = new URL(`/#/calendar/booking/${booking.id}`, origin).href;
        await send({ to: input.email, subject: `${schedule.title} — booking confirmation`,
          text: [schedule.title, `${time.toLocal(slot.start, schedule.timeZone)} – ${time.toLocal(slot.end, schedule.timeZone)} (${schedule.timeZone})`, join,
            "Manage with your private guest link:", manage, "Manage with your verified workspace account:", signedIn].join("\n") });
        return receipt(booking);
      };
      return memberships?.withTransactionReads ? memberships.withTransactionReads(commit) : commit();
    });
  }

  async function cancelIn(store: CalendarRepository, current: GuestAppointmentRecord, context: ExecutionContext): Promise<ManagedBooking> {
    if (!current.cancelled) {
      const event = await store.event(current.workspace, current.event);
      if (event?.calendar === current.calendar) {
        await store.removeEvent(current.workspace, current.event);
        await events.publish(context, "calendar.event.deleted", { calendar: current.calendar, event: current.event, scope: "all" }, { subject: current.calendar });
      }
      await store.putBooking({ ...current, cancelled: true });
    }
    return { ...receipt(current), cancelled: true };
  }

  async function recipient(booking: string, cancel: boolean, context: ExecutionContext): Promise<ManagedBooking> {
    if (context.actor.kind !== "person" || context.setup || !memberships || !addresses()) throw missing();
    const authorized = async (store: CalendarRepository, fresh: boolean) => {
      const current = await store.booking(context.workspace, booking);
      if (!current || !await isOn(context.workspace, fresh ? { fresh: true } : undefined)) throw missing();
      const member = (await memberships.of(context.actor.id)).some(entry => entry.id === context.workspace);
      const address = current.email.trim().toLowerCase();
      const verified = member && (await addresses()?.accountsOf([address]))?.get(address)?.includes(context.actor.id);
      if (!verified) throw missing();
      return current;
    };
    if (!cancel) {
      const current = await authorized(repository, false);
      return { ...receipt(current), cancelled: current.cancelled };
    }
    return repository.atomically(store => {
      const apply = async () => cancelIn(store, await authorized(store, true), context);
      return memberships.withTransactionReads ? memberships.withTransactionReads(apply) : apply();
    });
  }

  async function manage(token: string, cancel: boolean, requestId: string): Promise<ManagedBooking> {
    const hash = digest(token);
    const known = await repository.managedBooking(hash);
    if (!known || !await isOn(known.workspace)) throw missing();
    if (!cancel || known.cancelled) return { ...receipt(known), cancelled: known.cancelled };
    return repository.atomically(async store => {
      const current = await store.managedBooking(hash);
      if (!current || !await isOn(current.workspace, { fresh: true })) throw missing();
      return cancelIn(store, current, { workspace: current.workspace, actor: SYSTEM_ACTOR, scopes: [], channel: "http", requestId });
    });
  }

  return {
    book, manage, recipient,
    async page(publicId: string, date: PlainDate, viewerZone: TimeZoneId, requestId: string, workspace?: string): Promise<PublicAppointmentPage> {
      const { schedule } = await active(repository, publicId, workspace);
      if (!await isOn(schedule.workspace)) throw missing();
      const slots = await available(repository, schedule, date, viewerZone, requestId);
      return { version: schedule.version, title: schedule.title, ...(schedule.description && { description: schedule.description }), timeZone: schedule.timeZone,
        durationMinutes: schedule.durationMinutes, viewerTimeZone: viewerZone, date, slots };
    },
  };
}

function refusal(reply: FastifyReply, error: unknown) {
  if (error instanceof WorkspaceError) {
    if (error.code === "not_found") return reply.code(404).send(missing().toBody());
    if (error.code === "invalid_input") return reply.code(400).send(error.toBody());
    if (error.code === "conflict") return reply.code(409).send(error.toBody());
  }
  return reply.code(503).send(unavailable().toBody());
}

export function publicBookingRoutes(context: ServerContext, bookings: ReturnType<typeof publicBookings>) {
  const path = `${API}/bookings/:publicId`, params = { type: "object", required: ["publicId"], properties: { publicId: appointmentIdSchema } };
  context.app.get<{ Params: { publicId: string }; Querystring: { date: string; timeZone: string } }>(path, {
    schema: { params, querystring: appointmentSchemas.date, response: { 200: appointmentSchemas.page } },
  }, async (request, reply) => {
    reply.header("Cache-Control", "no-store").header("Referrer-Policy", "no-referrer");
    try { return await bookings.page(request.params.publicId, request.query.date, request.query.timeZone, request.id); }
    catch (error) { return refusal(reply, error); }
  });
  context.app.post<{ Params: { publicId: string }; Body: GuestBookingInput }>(path, {
    schema: { params, body: appointmentSchemas.book, response: { 200: appointmentSchemas.receipt } },
  }, async (request, reply) => {
    reply.header("Cache-Control", "no-store").header("Referrer-Policy", "no-referrer");
    try { return await bookings.book(request.params.publicId, request.body, request.id); }
    catch (error) { return refusal(reply, error); }
  });
  for (const operation of ["get", "cancel"] as const) {
    context.app.post<{ Body: { token: string } }>(`${API}/bookings/manage/${operation}`, {
      schema: { body: appointmentSchemas.manage, response: { 200: appointmentSchemas.managed } },
    }, async (request, reply) => {
      reply.header("Cache-Control", "no-store").header("Referrer-Policy", "no-referrer");
      try { return await bookings.manage(request.body.token, operation === "cancel", request.id); }
      catch (error) { return refusal(reply, error); }
    });
  }
}
