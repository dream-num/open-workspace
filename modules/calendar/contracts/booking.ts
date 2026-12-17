import type { JsonSchema } from "@open-workspace/core/capability";
import { instantSchema, plainDateSchema, timeZoneSchema, type Instant, type PlainDate, type TimeZoneId, type WeekDay } from "@open-workspace/core/localization";

/** Resource type shared by the appointment event writer and its attachment renderer. */
export const appointmentMeetingType = "meet.meeting";

/** Minutes since midnight in the organizer's zone. The exclusive end of 1440 means midnight the next day. */
export interface BookingPeriod { startMinute: number; endMinute: number }
export interface BookingWindow extends BookingPeriod { weekday: WeekDay }
/** An empty replacement closes the organizer's entire local day. */
export interface BookingAdjustment { date: PlainDate; periods: BookingPeriod[] }
export interface BookingQuestion { id: string; type: "phone" | "text"; label: string; required: boolean }
export interface BookingAnswer { id: string; value: string }
export interface DescriptionRun { text: string; person?: string; bold?: boolean; italic?: boolean; underline?: boolean; href?: string }
export interface DescriptionLine { list?: "ordered" | "bullet"; runs: DescriptionRun[] }

export function hasAvailability(settings: Pick<AppointmentSettings, "windows" | "adjustments">) {
  return settings.windows.length > 0 || !!settings.adjustments?.some(row => row.periods.length);
}

/** Links are rendered as anchors only for absolute web addresses. */
export function bookingLink(value: string) {
  try {
    const url = new URL(value);
    return (url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password;
  } catch { return false; }
}

/** Text-only email, calendar invitations and older clients retain the destinations of named links. */
export function descriptionText(lines: DescriptionLine[]) {
  let ordinal = 0;
  return lines.map(line => {
    if (line.list !== "ordered") ordinal = 0;
    const prefix = line.list === "ordered" ? `${++ordinal}. ` : line.list ? "• " : "";
    return prefix + line.runs.map(run => run.href && run.href !== run.text ? `${run.text} (${run.href})` : run.text).join("");
  }).join("\n");
}

export interface AppointmentSettings {
  title: string;
  description?: string;
  hostName?: string;
  conferencing?: "meet" | "none";
  timeZone: TimeZoneId;
  includeInvitation?: boolean;
  windows: BookingWindow[];
  adjustments?: BookingAdjustment[];
  questions?: BookingQuestion[];
  descriptionLines?: DescriptionLine[];
  reminderMinutes?: number[];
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
  questions?: BookingQuestion[];
  descriptionLines?: DescriptionLine[];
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
  answers?: BookingAnswer[];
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

const period = { startMinute: whole(0, 1439), endMinute: whole(1, 1440) };
const questionId = { type: "string", pattern: "^[a-zA-Z0-9_-]{1,64}$" };
const flag = { type: "boolean" };
const formatting = { text: text(8000), bold: flag, italic: flag, underline: flag, href: text(2048) };
const linesSchema = (run: ReturnType<typeof object>) => ({ type: "array", maxItems: 500, items: object({ list: { enum: ["ordered", "bullet"] }, runs: { type: "array", maxItems: 500, items: run } }, ["runs"]) });
export const descriptionLinesSchema = linesSchema(object(formatting, ["text"]));
// Only events may address a guest. The public booking page accepts formatting alone.
export const eventLinesSchema = linesSchema(object({ ...formatting, person: { ...text(256), description: "Workspace guest id picked with @. Plain text never sends a mention." } }, ["text"]));
const settings = {
  adjustments: { type: "array", maxItems: 366, items: object({ date: plainDateSchema, periods: { type: "array", items: object(period), maxItems: 1440 } }) },
  questions: { type: "array", maxItems: 10, items: object({ id: questionId, type: { enum: ["phone", "text"] }, label: text(120), required: flag }) },
  descriptionLines: descriptionLinesSchema,
  reminderMinutes: { type: "array", maxItems: 5, items: whole(0, 40320) },
  title: text(1024), hostName: text(120), description: { type: "string", maxLength: 8000 }, timeZone: timeZoneSchema,
  conferencing: { type: "string", enum: ["meet", "none"] }, includeInvitation: { type: "boolean" },
  windows: { type: "array", items: object({ weekday: whole(1, 7), ...period }), maxItems: 7 * 1440 },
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
  page: object({ questions: settings.questions, descriptionLines: settings.descriptionLines, version: whole(1), title: settings.title, hostName: settings.hostName, conferencing: settings.conferencing, description: settings.description, timeZone: timeZoneSchema, viewerTimeZone: timeZoneSchema,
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
    { requestId: appointmentIdSchema, expectedVersion: whole(1), start: instantSchema, name: text(200), email: guestAddress, challenge: challengeSubmission,
      answers: { type: "array", maxItems: 10, items: object({ id: questionId, value: text(300) }) } },
    ["requestId", "expectedVersion", "start", "name", "email"],
  ),
  receipt: object({ ...interval, title: settings.title, timeZone: timeZoneSchema }),
  manage: object({ token: { type: "string", pattern: "^[A-Za-z0-9_-]{43}$" } }),
  reference: object({ booking: appointmentIdSchema }),
  privateBooking: object({ ...interval, title: settings.title, timeZone: timeZoneSchema, cancelled: { type: "boolean" },
    publicId: appointmentIdSchema, name: text(200), email: guestAddress, meetingCode: text(64) }, ["title", "timeZone", "start", "end", "cancelled", "publicId"]),
  managed: object({ ...interval, title: settings.title, timeZone: timeZoneSchema, cancelled: { type: "boolean" } }),
};
