import { createHash, createHmac, randomBytes, randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import { join } from "node:path";
import { API } from "@open-workspace/core/api";
import { SYSTEM_ACTOR, type ExecutionContext } from "@open-workspace/core/context";
import { isWorkspaceError, WorkspaceError } from "@open-workspace/core/errors";
import type { Instant, PlainDate, TimeZoneId } from "@open-workspace/core/localization";
import { appointmentIdSchema, appointmentMeetingType, appointmentSchemas, type AppointmentSlot, type BookingChallengePayload, type BookingChallengeSubmission, type GuestBookingInput, type GuestBookingReceipt, type ManagedBooking, type PrivateBooking, type PublicAppointmentPage } from "@open-workspace/calendar-contracts/booking";
import { writeItip } from "@open-workspace/intl/icalendar";
import { expandSeries } from "@open-workspace/intl/recurrence";
import { addDays, dateOf, daysBetween, epochMilliseconds, instant, isInstant, isPlainDate, type ITimeService } from "@open-workspace/intl/time";
import type { AppointmentMeetings, MeetAttendeeSync } from "@open-workspace/server-core/calls";
import { secretKey } from "@open-workspace/server-core/config/secrets";
import type { Events } from "@open-workspace/server-core/events";
import type { Tasks } from "@open-workspace/server-core/tasks";
import type { OutboundMail } from "@open-workspace/server-core/outbound-mail";
import type { FastifyReply } from "fastify";
import type { BusySource } from "@open-workspace/server-core/busy";
import type { AccountAddresses, Memberships } from "@open-workspace/server-core/memberships";
import type { ServerContext } from "@open-workspace/server-core/module";
import { BoundedRateLimiter, clientIpAddress, parseTrustedProxies } from "@open-workspace/server-core/transport";
import { syncAttachedMeetings } from "./attachments.ts";
import { primaryOwner } from "./access.ts";
import { appointmentBlocks, appointmentSlots, type BusyAppointment } from "./booking-slots.ts";
import type { AppointmentScheduleRecord, CalendarRepository, EventRecord, GuestAppointmentRecord } from "./repository.ts";

const day = 86_400_000;
const missing = () => new WorkspaceError("not_found", "This booking page is unavailable.");
const unavailable = () => new WorkspaceError("unavailable", "The calendar's availability could not be checked. Try again later.");

interface PublicBookingOptions {
  repository: CalendarRepository;
  time: ITimeService;
  memberships?: Memberships;
  addresses(): AccountAddresses | undefined;
  tasks?: Tasks;
  busySources: readonly BusySource[];
  isOn: ServerContext["isOn"];
  origin?: string;
  meetings(): AppointmentMeetings | undefined;
  meetingSync(): MeetAttendeeSync | undefined;
  mail(): OutboundMail | undefined;
  events: Events;
}

export function publicBookings({ repository, time, tasks, memberships, addresses, busySources, isOn, origin, meetings, meetingSync, mail, events }: PublicBookingOptions) {
  async function active(store: CalendarRepository, publicId: string, workspace?: string) {
    const schedule = await store.publishedSchedule(publicId);
    if (!schedule || workspace !== undefined && schedule.workspace !== workspace) throw missing();
    const calendar = await store.calendar(schedule.workspace, schedule.calendar);
    const organization = (await memberships?.of(schedule.owner))?.find(row => row.id === schedule.workspace);
    if (!calendar || calendar.owner !== schedule.owner || !organization || organization.role === "guest") throw missing();
    return { schedule, role: organization.role };
  }

  async function available(store: CalendarRepository, schedule: AppointmentScheduleRecord, date: PlainDate, viewerZone: TimeZoneId, requestId: string, gridStart?: PlainDate) {
    if (!isPlainDate(date) || !time.isZone(viewerZone)) throw new WorkspaceError("invalid_input", "Choose a valid date and IANA time zone.");
    if (gridStart !== undefined && (!isPlainDate(gridStart) || gridStart > date || daysBetween(gridStart, date) > 36)) {
      throw new WorkspaceError("invalid_input", "The calendar grid must contain the requested week.");
    }
    // One busy read for the picker and all seven columns. Only materialize full lists for the visible week.
    const dates = gridStart ? Array.from({ length: Math.max(42, daysBetween(gridStart, date) + 7) }, (_, index) => addDays(gridStart, index)) : [date];
    const result = new Map<PlainDate, AppointmentSlot[]>();
    const counts = new Map<PlainDate, number>();
    const candidates = dates.filter(day => appointmentSlots(time, schedule, day, viewerZone, [], counts, true).length);
    if (!candidates.length) return result;
    const start = time.dayBounds(candidates[0], viewerZone).start;
    const end = time.dayBounds(candidates.at(-1)!, viewerZone).end;
    const localDate = (at: Instant) => dateOf(time.toLocal(at, schedule.timeZone));
    const first = time.dayBounds(localDate(start), schedule.timeZone), last = time.dayBounds(localDate(instant(epochMilliseconds(end) - 1)), schedule.timeZone);
    // Read complete organizer days for the daily limit. A booking can run 24h and either neighbor can promise a 24h buffer.
    const from = epochMilliseconds(first.start) - day, to = epochMilliseconds(last.end) + 2 * day;
    // Keep the original expansion budget per four-day window, including for dense hourly series.
    const limit = gridStart ? Math.ceil((to - from) / (4 * day)) * 1000 : 1000;
    const window = { from: instant(from), to: instant(to), viewerZone: schedule.timeZone, limit };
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
    for (const booking of await store.bookingsIn(schedule.workspace, schedule.calendar, from, to)) {
      busy.push({ start: booking.start, end: booking.end, bufferMinutes: booking.bufferMinutes });
      if (booking.schedule !== schedule.id) continue;
      const date = localDate(booking.start);
      counts.set(date, (counts.get(date) ?? 0) + 1);
    }
    const blocks = appointmentBlocks(schedule, busy);
    const weekEnd = addDays(date, 6);
    for (const day of candidates) {
      const slots = appointmentSlots(time, schedule, day, viewerZone, blocks, counts, day < date || day > weekEnd);
      if (slots.length) result.set(day, slots);
    }
    return result;
  }

  const receipt = (b: GuestAppointmentRecord): GuestBookingReceipt => ({ title: b.title, timeZone: b.timeZone, start: b.start, end: b.end });
  const digest = (token: string) => createHash("sha256").update(token).digest("hex");
  const answers = (input: Pick<GuestBookingInput, "answers">) => (input.answers ?? [])
    .map(({ id, value }) => ({ id, value: value.trim() })).sort((a, b) => a.id.localeCompare(b.id));
  function replay(b: GuestAppointmentRecord, input: GuestBookingInput) {
    if (b.scheduleVersion !== input.expectedVersion || b.start !== input.start || b.email !== input.email || b.name !== input.name || b.cancelled ||
        JSON.stringify(answers(b)) !== JSON.stringify(answers(input))) {
      throw new WorkspaceError("conflict", "This request already belongs to a different or cancelled appointment.");
    }
    return receipt(b);
  }

  function invitation(booking: GuestAppointmentRecord, method: "REQUEST" | "CANCEL", location?: string) {
    if (!booking.organizerEmail) return;
    const { event, title, start, end, email, name, organizerEmail } = booking;
    return { method, content: writeItip({
      method, productId: "-//Open Workspace//Calendar//EN", stamp: time.now(), sequence: method === "REQUEST" ? 0 : 1,
      series: { uid: event, time: { kind: "instant", start, end } }, summary: title, location, description: booking.description,
      organizer: { address: organizerEmail }, attendees: [{ address: email, name }],
    }) };
  }

  function details(booking: GuestAppointmentRecord) {
    const { title, start, end, timeZone, name, email } = booking;
    return [title, `${time.toLocal(start, timeZone)} – ${time.toLocal(end, timeZone)} (${timeZone})`, "Booked by", name, email];
  }

  // A delivery is part of the original reservation, even if the public page is later withdrawn.
  // Queue only identifiers. Resolve the address and meeting again under the calendar write lock.
  const reminder = "calendar.booking.remind";
  function due(booking: GuestAppointmentRecord, lead: number) {
    const start = epochMilliseconds(booking.start), now = epochMilliseconds(time.now());
    if (booking.cancelled || !booking.reminderMinutes?.includes(lead) || now < start - lead * 60_000) return false;
    if (!lead) return now < epochMilliseconds(booking.end) && now <= start + 60_000;
    // After an outage only the latest due reminder is useful. Never send the pre-start mail after start.
    return now < start && !booking.reminderMinutes.some(other => other < lead && now >= start - other * 60_000);
  }
  tasks?.defineQueue({ name: reminder, concurrency: 2, timeoutMs: 30_000, maxWaiting: 100_000, maxWaitingPerOrganization: 20_000, organizationShare: 2 });
  tasks?.define({ kind: reminder, queue: reminder, description: "Email one scheduled reminder for an active appointment.",
    async run({ id, lead }: { id: string; lead: number }, { context }) {
      const { workspace } = context;
      const known = await repository.booking(workspace, id);
      if (!known || !due(known, lead) || !await isOn(workspace)) return;
      const send = await mail()?.prepare?.(workspace);
      if (!send || !origin) throw unavailable();
      const deliver = async (store: CalendarRepository) => {
        const event = await store.event(workspace, known.event, "update");
        const current = await store.booking(workspace, id);
        if (!current || !due(current, lead) ||
          !event || event.calendar !== current.calendar || event.firstAt !== epochMilliseconds(current.start) ||
          event.lastAt !== epochMilliseconds(current.end) ||
          !await isOn(workspace, { fresh: true })) return;
        const calendar = await store.calendar(workspace, current.calendar);
        if (!calendar || calendar.owner !== context.actor.id ||
          !(await memberships?.of(calendar.owner))?.some(row => row.id === workspace && row.role !== "guest")) return;
        const join = current.meetingCode && event.attachments?.some(item => item.id === current.meeting && item.type === appointmentMeetingType)
          ? new URL(`/#/meet/${current.meetingCode}`, origin).href : undefined;
        await send({ to: current.email, subject: `${current.title} — appointment reminder`,
          text: ["Appointment reminder", ...details(current), current.description, join, "To change this appointment, use your original confirmation email."].filter(Boolean).join("\n") });
        // Retire earlier leads too. Other workers can claim those stale jobs after this transaction.
        await store.putBooking({ ...current, reminderMinutes: current.reminderMinutes?.filter(value => value < lead) });
      };
      await repository.atomically(store => memberships?.withTransactionReads
        ? memberships.withTransactionReads(() => deliver(store)) : deliver(store));
    },
  });

  async function book(
    publicId: string,
    raw: GuestBookingInput,
    requestId: string,
    workspace?: string,
    options?: { beforeSend?: (email: string) => void },
  ) {
    if (!isInstant(raw.start) || !raw.name.trim() || /[\r\n]/.test(raw.name)) throw new WorkspaceError("invalid_input", "Choose an appointment time and provide a name.");
    const input = { ...raw, start: instant(epochMilliseconds(raw.start)), name: raw.name.trim() };
    const earlier = await repository.guestRequest(publicId, input.requestId);
    if (earlier && workspace !== undefined && earlier.workspace !== workspace) throw missing();
    if (earlier && await isOn(earlier.workspace)) return replay(earlier, input);
    const first = (await active(repository, publicId, workspace)).schedule;
    if (!await isOn(first.workspace)) throw missing();
    const meet = meetings(), sender = mail();
    if (!sender?.prepare || !origin) throw unavailable();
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
        const questions = schedule.questions ?? [];
        const supplied = answers(input);
        const byId = new Map(supplied.map(row => [row.id, row.value]));
        if (byId.size !== supplied.length || supplied.some(row => !row.value || !questions.some(q => q.id === row.id)) ||
          questions.some(q => q.required && !byId.has(q.id))) {
          throw new WorkspaceError("invalid_input", "Answer the required questions on this booking page.");
        }
        const date = dateOf(time.toLocal(input.start, schedule.timeZone));
        const slots = (await available(store, schedule, date, schedule.timeZone, requestId)).get(date) ?? [];
        const slot = slots.find(candidate => candidate.start === input.start);
        if (!slot) throw new WorkspaceError("conflict", "This appointment time is no longer available. Select another time.");
        options?.beforeSend?.(input.email);
        const context: ExecutionContext = { workspace: schedule.workspace, actor: { id: schedule.owner, name: schedule.owner, kind: "person" }, role,
          scopes: ["write"], channel: "http", requestId };
        const firstAt = epochMilliseconds(slot.start), lastAt = epochMilliseconds(slot.end), now = epochMilliseconds(time.now());
        // The host must opt in to disclosing their organizer address on an invitation.
        const organizerEmail = schedule.includeInvitation ? (await memberships?.people(schedule.workspace, [schedule.owner]))?.[0]?.email : undefined;
        if (schedule.includeInvitation && !organizerEmail) throw unavailable();
        if (schedule.conferencing !== "none" && !meet) throw unavailable();
        const meeting = schedule.conferencing === "none" ? undefined
          : await meet!.reserve(context, { title: schedule.title, start: firstAt, end: lastAt, timeZone: schedule.timeZone });
        const event = randomUUID(), secret = randomBytes(32).toString("base64url");
        const leads = schedule.reminderMinutes?.filter(lead => firstAt - lead * 60_000 > now) ?? [];
        if (leads.length && !tasks) throw unavailable();
        const booking: GuestAppointmentRecord = { ...slot, publicId, id: randomUUID(), event, organizerEmail, meeting: meeting?.id, meetingCode: meeting?.code, cancelled: false,
          manageHash: digest(secret), workspace: schedule.workspace, calendar: schedule.calendar, schedule: schedule.id, scheduleVersion: schedule.version, timeZone: schedule.timeZone,
          ...(supplied.length && { answers: supplied }), ...(leads.length && { reminderMinutes: leads }),
          ...(schedule.description && { description: schedule.description }),
          bufferMinutes: schedule.bufferMinutes, title: schedule.title, requestId: input.requestId, name: input.name, email: input.email };
        const join = meeting ? new URL(`/#/meet/${meeting.code}`, origin).href : undefined;
        const contact = [`${input.name} <${input.email}>`, ...questions.filter(q => byId.has(q.id)).map(q => `${q.label}: ${byId.get(q.id)}`)].join("\n");
        const description = [contact, schedule.description].filter(Boolean).join("\n\n").slice(0, 8000);
        const record: EventRecord = { id: event, workspace: schedule.workspace, calendar: schedule.calendar, series: { uid: event, time: { kind: "instant", ...slot } },
          title: schedule.title, description, location: join ?? "", busy: true, visibility: "private", attendees: [],
          attachments: meeting ? [{ type: appointmentMeetingType, id: meeting.id }] : [], firstAt, lastAt, version: 1, createdBy: schedule.owner, createdAt: now, updatedAt: now };
        await store.putEvent(record);
        if (meeting) await syncAttachedMeetings(meetingSync(), context, record);
        await store.putBooking(booking);
        await events.publish(context, "calendar.event.created", { calendar: schedule.calendar, event, version: 1 }, { subject: schedule.calendar });
        for (const lead of leads) {
          await tasks!.enqueue(reminder, { id: booking.id, lead }, context,
            { runAfter: firstAt - lead * 60_000, idempotencyKey: `${reminder}:${booking.id}:${lead}`, priority: "batch" });
        }
        const manage = new URL(`/#/bookings/manage/${secret}`, origin).href;
        const signedIn = new URL(`/#/calendar/booking/${booking.id}`, origin).href;
        await send({ to: input.email, subject: `${schedule.title} — booking confirmation`,
          calendar: invitation(booking, "REQUEST", join),
          text: [...details(booking), ...(schedule.description ? [schedule.description] : []), ...(join ? ["Sign in to join with Open Meet:", join] : []),
            "Keep this message private. Anyone with the guest link can cancel your appointment.",
            "Manage with your private guest link:", manage, "Manage with your verified workspace account:", signedIn].join("\n") });
        return receipt(booking);
      };
      return memberships?.withTransactionReads ? memberships.withTransactionReads(commit) : commit();
    });
  }

  async function cancelIn(store: CalendarRepository, current: GuestAppointmentRecord, context: ExecutionContext) {
    if (!current.cancelled) {
      const event = await store.event(current.workspace, current.event);
      if (event?.calendar === current.calendar) {
        await syncAttachedMeetings(meetingSync(), context, event, true);
        await store.removeEvent(current.workspace, current.event);
        await events.publish(context, "calendar.event.deleted", { calendar: current.calendar, event: current.event, scope: "all" }, { subject: current.calendar });
      }
      await store.putBooking({ ...current, cancelled: true });
    }
    return current;
  }

  // Only the transaction that changed the reservation sends a cancellation. Mail outages cannot hold the slot.
  async function cancelled(previous: GuestAppointmentRecord): Promise<ManagedBooking> {
    if (!previous.cancelled) {
      const { workspace, id, email, title } = previous;
      await mail()?.send({ workspace, to: email, subject: `${title} — appointment cancelled`,
        text: ["Appointment cancelled", ...details(previous)].join("\n"), calendar: invitation(previous, "CANCEL"),
      }, { idempotencyKey: `calendar:booking:${id}:cancelled` }).catch(() => {});
    }
    return { ...receipt(previous), cancelled: true };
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
    const previous = await repository.atomically(store => {
      const apply = async () => cancelIn(store, await authorized(store, true), context);
      return memberships.withTransactionReads ? memberships.withTransactionReads(apply) : apply();
    });
    return cancelled(previous);
  }

  async function manage(token: string, cancel: boolean, requestId: string): Promise<ManagedBooking | PrivateBooking> {
    const hash = digest(token);
    const known = await repository.managedBooking(hash);
    if (!known || !await isOn(known.workspace)) throw missing();
    if (!cancel) return { ...receipt(known), cancelled: known.cancelled, publicId: known.publicId,
      ...(!known.cancelled && { name: known.name, email: known.email, meetingCode: known.meetingCode }) };
    const previous = await repository.atomically(async store => {
      const current = await store.managedBooking(hash);
      if (!current || !await isOn(current.workspace, { fresh: true })) throw missing();
      return cancelIn(store, current, { workspace: current.workspace, actor: SYSTEM_ACTOR, scopes: [], channel: "http", requestId });
    });
    return cancelled(previous);
  }

  return {
    book, manage, recipient,
    async publicPages(workspace: string) {
      if (!await isOn(workspace)) return [];
      const pages = [];
      for (const record of await repository.publishedSchedules(workspace)) {
        if (!record.publicId) continue;
        try {
          const { schedule } = await active(repository, record.publicId, workspace);
          pages.push({ type: "calendar.bookingpage", id: schedule.id, name: schedule.title, action: "book" as const,
            related: { type: "calendar.calendar", id: schedule.calendar } });
        } catch (error) {
          if (!isWorkspaceError(error) || error.code !== "not_found") throw error;
        }
      }
      return pages;
    },
    async page(publicId: string, date: PlainDate, viewerZone: TimeZoneId, requestId: string, workspace?: string, gridStart?: PlainDate): Promise<PublicAppointmentPage> {
      const { schedule } = await active(repository, publicId, workspace);
      if (!await isOn(schedule.workspace)) throw missing();
      const days = await available(repository, schedule, date, viewerZone, requestId, gridStart);
      const grid = gridStart ? { availableDates: [...days.keys()].filter(day => day < addDays(gridStart, 42)), following: Array.from({ length: 6 }, (_, index) => {
        const next = addDays(date, index + 1);
        return { date: next, slots: days.get(next) ?? [] };
      }) } : {};
      const host = schedule.hostName ? { hostName: schedule.hostName } : {};
      return { ...(schedule.questions?.length && { questions: schedule.questions }), ...(schedule.descriptionLines?.length && { descriptionLines: schedule.descriptionLines }),
        version: schedule.version, title: schedule.title, ...(schedule.description && { description: schedule.description }), timeZone: schedule.timeZone,
        durationMinutes: schedule.durationMinutes, viewerTimeZone: viewerZone, date, slots: days.get(date) ?? [], ...host, ...grid, ...(schedule.conferencing && { conferencing: schedule.conferencing }) };
    },
  };
}

const BOOKING_POST_BODY_LIMIT = 16 * 1024;
const BOOKING_CHALLENGE_TTL_MS = 10 * 60 * 1000;
const BOOKING_MAX_NONCES = 10_000;
const BOOKING_PAGE_LIMIT_IP = 60;
const BOOKING_PAGE_LIMIT_SCHEDULE = 180;
const BOOKING_CHALLENGE_LIMIT_IP = 30;
const BOOKING_CHALLENGE_LIMIT_SCHEDULE = 80;
const BOOKING_SUBMIT_LIMIT_IP = 20;
const BOOKING_SUBMIT_LIMIT_SCHEDULE = 40;
const BOOKING_MANAGE_LIMIT_IP = 30;
const BOOKING_MAIL_WINDOW_MS = 15 * 60 * 1000;
const BOOKING_MAIL_LIMIT_IP = 5;
const BOOKING_MAIL_LIMIT_EMAIL = 3;
const BOOKING_MAIL_LIMIT_SCHEDULE = 20;

function bookingRateLimited(reply: FastifyReply, retryAfterSeconds: number, message = "Too many booking requests. Try again later.") {
  reply
    .header("Cache-Control", "no-store")
    .header("Referrer-Policy", "no-referrer")
    .header("Retry-After", String(retryAfterSeconds));
  return reply.code(429).send(new WorkspaceError("rate_limited", message, { retryable: true, detail: { retryAfterSeconds } }).toBody());
}

function refusal(reply: FastifyReply, error: unknown) {
  if (error instanceof WorkspaceError) {
    if (error.code === "not_found") return reply.code(404).send(missing().toBody());
    if (error.code === "invalid_input") return reply.code(400).send(error.toBody());
    if (error.code === "conflict") return reply.code(409).send(error.toBody());
    if (error.code === "rate_limited") {
      const detail = error.toBody().detail;
      const retry = typeof detail === "object" && detail && typeof (detail as { retryAfterSeconds?: unknown }).retryAfterSeconds === "number"
        ? (detail as { retryAfterSeconds: number }).retryAfterSeconds : 60;
      return bookingRateLimited(reply, retry, error.message);
    }
  }
  return reply.code(503).send(unavailable().toBody());
}

export function publicBookingRoutes(context: ServerContext, bookings: ReturnType<typeof publicBookings>) {
  const path = `${API}/bookings/:publicId`, params = { type: "object", required: ["publicId"], properties: { publicId: appointmentIdSchema } };
  const trustedProxy = parseTrustedProxies(context.config.trustedProxies ?? []);
  const routeLimiter = new BoundedRateLimiter({ windowMs: 60_000, maxBuckets: 10_000 });
  const mailLimiter = new BoundedRateLimiter({ windowMs: BOOKING_MAIL_WINDOW_MS, maxBuckets: 10_000 });
  const consumedNonces = new Map<string, { expiresAt: number; requestId: string }>();

  let cachedSigningKey: Buffer | undefined;
  const signingKey = () => {
    if (!cachedSigningKey) {
      const root = secretKey(context.config.secretKey, join(context.config.data, "secret.key"));
      cachedSigningKey = createHmac("sha256", root).update("open-workspace.calendar.booking-challenge.v1").digest();
    }
    return cachedSigningKey;
  };
  const hashIp = (ip: string) => createHmac("sha256", signingKey()).update(`calendar.booking.ip.v1:${ip}`).digest("hex").slice(0, 32);

  function issueChallenge(publicId: string, clientIp: string, now: number): BookingChallengePayload {
    const nonce = randomBytes(16).toString("hex");
    const a = randomInt(3, 19);
    const b = randomInt(2, 15);
    const expiresAt = now + BOOKING_CHALLENGE_TTL_MS;
    const answerHash = createHash("sha256").update(String(a + b)).digest("hex");
    const mac = createHmac("sha256", signingKey())
      .update(`calendar.booking.challenge.v1:${publicId}:${nonce}:${hashIp(clientIp)}:${expiresAt}:${answerHash}`)
      .digest("base64url");
    return { nonce, prompt: `What is ${a} + ${b}?`, token: `${expiresAt}.${mac}`, expiresAt };
  }

  function sweepNonces(now: number): void {
    for (const [key, entry] of consumedNonces) {
      if (entry.expiresAt <= now) consumedNonces.delete(key);
    }
  }

  function verifyAndConsumeChallenge(
    publicId: string,
    clientIp: string,
    requestId: string,
    submission: BookingChallengeSubmission | undefined,
    now: number,
  ): void {
    if (!submission) {
      throw new WorkspaceError("invalid_input", "Complete the verification question before booking.");
    }
    const dot = submission.token.indexOf(".");
    if (dot <= 0) throw new WorkspaceError("invalid_input", "Verification expired or invalid. Refresh and try again.");
    const expiresAt = Number(submission.token.slice(0, dot));
    const mac = submission.token.slice(dot + 1);
    if (!Number.isSafeInteger(expiresAt) || expiresAt <= now || !mac) {
      throw new WorkspaceError("invalid_input", "Verification expired or invalid. Refresh and try again.");
    }
    const answerHash = createHash("sha256").update(submission.answer.trim()).digest("hex");
    const expected = createHmac("sha256", signingKey())
      .update(`calendar.booking.challenge.v1:${publicId}:${submission.nonce}:${hashIp(clientIp)}:${expiresAt}:${answerHash}`)
      .digest("base64url");
    const a = Buffer.from(expected, "utf8");
    const b = Buffer.from(mac, "utf8");
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      throw new WorkspaceError("invalid_input", "Verification answer is incorrect. Try again.");
    }
    if (consumedNonces.size >= BOOKING_MAX_NONCES) sweepNonces(now);
    const existing = consumedNonces.get(submission.nonce);
    if (existing && existing.expiresAt > now) {
      if (existing.requestId !== requestId) {
        throw new WorkspaceError("invalid_input", "Verification already used. Refresh and try again.");
      }
      return;
    }
    if (consumedNonces.size >= BOOKING_MAX_NONCES) {
      const oldest = consumedNonces.keys().next().value;
      if (oldest !== undefined) consumedNonces.delete(oldest);
    }
    consumedNonces.set(submission.nonce, { expiresAt, requestId });
  }

  context.app.get<{ Params: { publicId: string }; Querystring: { date: string; timeZone: string; gridStart?: string } }>(path, {
    schema: { params, querystring: appointmentSchemas.date, response: { 200: appointmentSchemas.page } },
  }, async (request, reply) => {
    reply.header("Cache-Control", "no-store").header("Referrer-Policy", "no-referrer");
    const ip = clientIpAddress(request.raw, trustedProxy);
    const limit = routeLimiter.checkMany([
      { key: `page:ip:${ip}`, limit: BOOKING_PAGE_LIMIT_IP },
      { key: `page:schedule:${request.params.publicId}`, limit: BOOKING_PAGE_LIMIT_SCHEDULE },
    ]);
    if (!limit.allowed) return bookingRateLimited(reply, limit.retryAfterSeconds);
    try { return await bookings.page(request.params.publicId, request.query.date, request.query.timeZone, request.id, undefined, request.query.gridStart); }
    catch (error) { return refusal(reply, error); }
  });

  context.app.post<{ Params: { publicId: string } }>(`${path}/challenge`, {
    bodyLimit: BOOKING_POST_BODY_LIMIT,
    schema: { params, response: { 200: appointmentSchemas.challengeResponse } },
  }, async (request, reply) => {
    reply.header("Cache-Control", "no-store").header("Referrer-Policy", "no-referrer");
    const ip = clientIpAddress(request.raw, trustedProxy);
    const limit = routeLimiter.checkMany([
      { key: `challenge:ip:${ip}`, limit: BOOKING_CHALLENGE_LIMIT_IP },
      { key: `challenge:schedule:${request.params.publicId}`, limit: BOOKING_CHALLENGE_LIMIT_SCHEDULE },
    ]);
    if (!limit.allowed) return bookingRateLimited(reply, limit.retryAfterSeconds);
    return issueChallenge(request.params.publicId, ip, Date.now());
  });

  context.app.post<{ Params: { publicId: string }; Body: GuestBookingInput }>(path, {
    bodyLimit: BOOKING_POST_BODY_LIMIT,
    schema: { params, body: appointmentSchemas.book, response: { 200: appointmentSchemas.receipt } },
  }, async (request, reply) => {
    reply.header("Cache-Control", "no-store").header("Referrer-Policy", "no-referrer");
    const ip = clientIpAddress(request.raw, trustedProxy);
    const limit = routeLimiter.checkMany([
      { key: `submit:ip:${ip}`, limit: BOOKING_SUBMIT_LIMIT_IP },
      { key: `submit:schedule:${request.params.publicId}`, limit: BOOKING_SUBMIT_LIMIT_SCHEDULE },
    ]);
    if (!limit.allowed) return bookingRateLimited(reply, limit.retryAfterSeconds);
    try {
      verifyAndConsumeChallenge(request.params.publicId, ip, request.body.requestId, request.body.challenge, Date.now());
      return await bookings.book(request.params.publicId, request.body, request.id, undefined, {
        beforeSend: (email) => {
          const mailLimit = mailLimiter.checkMany([
            { key: `mail:ip:${ip}`, limit: BOOKING_MAIL_LIMIT_IP },
            { key: `mail:email:${email.trim().toLowerCase()}`, limit: BOOKING_MAIL_LIMIT_EMAIL },
            { key: `mail:schedule:${request.params.publicId}`, limit: BOOKING_MAIL_LIMIT_SCHEDULE },
          ]);
          if (!mailLimit.allowed) {
            throw new WorkspaceError("rate_limited", "Too many booking confirmations have been sent recently. Try again later.", {
              retryable: true,
              detail: { retryAfterSeconds: mailLimit.retryAfterSeconds },
            });
          }
        },
      });
    }
    catch (error) { return refusal(reply, error); }
  });
  for (const operation of ["get", "cancel"] as const) {
    context.app.post<{ Body: { token: string } }>(`${API}/bookings/manage/${operation}`, {
      bodyLimit: BOOKING_POST_BODY_LIMIT,
      schema: { body: appointmentSchemas.manage, response: { 200: operation === "get" ? appointmentSchemas.privateBooking : appointmentSchemas.managed } },
    }, async (request, reply) => {
      reply.header("Cache-Control", "no-store").header("Referrer-Policy", "no-referrer");
      const ip = clientIpAddress(request.raw, trustedProxy);
      const limit = routeLimiter.check(`manage:ip:${ip}`, BOOKING_MANAGE_LIMIT_IP);
      if (!limit.allowed) return bookingRateLimited(reply, limit.retryAfterSeconds);
      try { return await bookings.manage(request.body.token, operation === "cancel", request.id); }
      catch (error) { return refusal(reply, error); }
    });
  }
}
