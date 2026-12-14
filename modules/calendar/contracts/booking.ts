import type { JsonSchema } from "@open-workspace/core/capability";
import { instantSchema, plainDateSchema, timeZoneSchema, type Instant, type PlainDate, type TimeZoneId, type WeekDay } from "@open-workspace/core/localization";

/** Resource type shared by the appointment event writer and its attachment renderer. */
export const appointmentMeetingType = "meet.meeting";

/** Minutes since midnight in the organizer's zone. The exclusive end of 1440 means midnight the next day. */
export interface BookingWindow { weekday: WeekDay; startMinute: number; endMinute: number }

export interface AppointmentSettings {
  title: string;
  description?: string;
  hostName?: string;
  conferencing?: "meet" | "none";
  timeZone: TimeZoneId;
  includeInvitation?: boolean;
  windows: BookingWindow[];
  durationMinutes: number;
  minimumLeadMinutes: number;
  /** The final bookable organizer-local date is today plus this many calendar days. */
  advanceDays: number;
  bufferMinutes: number;
  dailyLimit?: number;
}

export interface AppointmentSchedule extends AppointmentSettings {
  id: string;
  calendar: string;
  version: number;
  /** Present only while published. Withdrawing and republishing produces a fresh public link. */
  publicId?: string;
}

export interface AppointmentSlot { start: Instant; end: Instant }
/** The visitor's zone and local date select the UTC starts returned here. No busy or guest data crosses this boundary. */
export interface PublicAppointmentPage {
  version: number;
  title: string;
  description?: string;
  hostName?: string;
  conferencing?: "meet" | "none";
  timeZone: TimeZoneId;
  durationMinutes: number;
  viewerTimeZone: TimeZoneId;
  date: PlainDate;
  slots: AppointmentSlot[];
  /** Only requested by clients displaying a six-week picker and a rolling week. */
  availableDates?: PlainDate[];
  following?: { date: PlainDate; slots: AppointmentSlot[] }[];
}

export interface BookingChallengePayload { nonce: string; prompt: string; token: string; expiresAt: number }
export interface BookingChallengeSubmission { nonce: string; token: string; answer: string }
export interface GuestBookingInput {
  requestId: string;
  expectedVersion: number;
  start: Instant;
  name: string;
  email: string;
  challenge?: BookingChallengeSubmission;
}
export interface GuestBookingReceipt extends AppointmentSlot { title: string; timeZone: TimeZoneId }
export interface ManagedBooking extends GuestBookingReceipt { cancelled: boolean }
/** Returned only on presentation of the private email credential. */
export interface PrivateBooking extends ManagedBooking { publicId: string; name?: string; email?: string; meetingCode?: string }

const object = (properties: Record<string, JsonSchema>, required = Object.keys(properties)): JsonSchema & { type: "object" } =>
  ({ type: "object", properties, required, additionalProperties: false });
const whole = (minimum: number, maximum?: number): JsonSchema =>
  ({ type: "integer", minimum, ...(maximum === undefined ? {} : { maximum }) });
const text = (maxLength: number): JsonSchema => ({ type: "string", minLength: 1, maxLength });
export const appointmentIdSchema = { type: "string", pattern: "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$" };
const domainLabel = "[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?";
const localPart = "[A-Za-z0-9!#$%&'*+\\-/=?^_`{|}~]+";
const guestAddress = { type: "string", maxLength: 254, pattern: `^${localPart}(?:\\.${localPart})*@${domainLabel}(?:\\.${domainLabel})+$` };

const settings = {
  title: text(1024), hostName: text(120), description: { type: "string", maxLength: 8000 }, timeZone: timeZoneSchema,
  conferencing: { type: "string", enum: ["meet", "none"] }, includeInvitation: { type: "boolean" },
  windows: { type: "array", items: object({ weekday: whole(1, 7), startMinute: whole(0, 1439), endMinute: whole(1, 1440) }), maxItems: 7 * 1440 },
  durationMinutes: whole(1, 1440), minimumLeadMinutes: whole(0), advanceDays: whole(0),
  bufferMinutes: whole(0, 1440), dailyLimit: whole(1),
};
const requiredSettings = ["title", "timeZone", "windows", "durationMinutes", "minimumLeadMinutes", "advanceDays", "bufferMinutes"];
const interval = { start: instantSchema, end: instantSchema };
const challengeSubmission = object({
  nonce: { type: "string", pattern: "^[0-9a-f]{32}$" },
  token: { type: "string", minLength: 16, maxLength: 200 },
  answer: { type: "string", minLength: 1, maxLength: 32 },
});
export const appointmentSchemas = {
  settings: object(settings, requiredSettings),
  schedule: object({ ...settings, id: appointmentIdSchema, calendar: text(200), version: whole(1), publicId: appointmentIdSchema }, [...requiredSettings, "id", "calendar", "version"]),
  date: object({ date: plainDateSchema, timeZone: timeZoneSchema, gridStart: plainDateSchema }, ["date", "timeZone"]),
  page: object({ version: whole(1), title: settings.title, hostName: settings.hostName, conferencing: settings.conferencing, description: settings.description, timeZone: timeZoneSchema, viewerTimeZone: timeZoneSchema,
    availableDates: { type: "array", items: plainDateSchema, maxItems: 42 },
    following: { type: "array", items: object({ date: plainDateSchema, slots: { type: "array", items: object(interval) } }), maxItems: 6 },
    date: plainDateSchema, durationMinutes: settings.durationMinutes, slots: { type: "array", items: object(interval) } },
  ["version", "title", "timeZone", "viewerTimeZone", "date", "durationMinutes", "slots"]),
  challengeResponse: object({
    nonce: { type: "string", pattern: "^[0-9a-f]{32}$" },
    prompt: text(200),
    token: { type: "string", minLength: 16, maxLength: 200 },
    expiresAt: whole(1),
  }),
  book: object(
    { requestId: appointmentIdSchema, expectedVersion: whole(1), start: instantSchema, name: text(200), email: guestAddress, challenge: challengeSubmission },
    ["requestId", "expectedVersion", "start", "name", "email"],
  ),
  receipt: object({ ...interval, title: settings.title, timeZone: timeZoneSchema }),
  manage: object({ token: { type: "string", pattern: "^[A-Za-z0-9_-]{43}$" } }),
  reference: object({ booking: appointmentIdSchema }),
  privateBooking: object({ ...interval, title: settings.title, timeZone: timeZoneSchema, cancelled: { type: "boolean" },
    publicId: appointmentIdSchema, name: text(200), email: guestAddress, meetingCode: text(64) }, ["title", "timeZone", "start", "end", "cancelled", "publicId"]),
  managed: object({ ...interval, title: settings.title, timeZone: timeZoneSchema, cancelled: { type: "boolean" } }),
};
