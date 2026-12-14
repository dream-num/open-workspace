import { appointmentIdSchema, appointmentSchemas, type GuestBookingInput } from "@open-workspace/calendar-contracts/booking";
import type { CapabilityDefinition } from "@open-workspace/core/capability";
import { plainDateSchema, timeZoneSchema } from "@open-workspace/core/localization";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { publicBookings } from "./public-booking.ts";

const published = { resource: "calendar.bookingpage", target: "publicId" } as const;
const base = { module: "calendar", version: 1, channels: ["http", "mcp", "cli", "automation"], execution: "inline", idempotent: true } as const;
const available = {
  ...base, id: "calendar.appointment.available", kind: "query", effect: "none", openWorld: false,
  description: "Read published appointment details and available starts on one local date in an IANA time zone. Optional gridStart adds six weeks of availability indicators and six more days of starts. Supply the public ID from a booking link in this workspace.",
  input: { type: "object", properties: { publicId: appointmentIdSchema, date: plainDateSchema, timeZone: timeZoneSchema, gridStart: plainDateSchema },
    required: ["publicId", "date", "timeZone"], additionalProperties: false },
  output: appointmentSchemas.page, acts: [{ ...published, act: "read" }], requires: { scopes: ["read"] },
} satisfies CapabilityDefinition;
const reserve = {
  ...base, id: "calendar.appointment.reserve", kind: "command", effect: "external", openWorld: true,
  description: "Reserve an offered guest appointment on the published page and send a confirmation to the supplied email address. Supply the version returned by available and reuse the same booking request ID after a lost response. Only the guest receives the private management link.",
  input: { type: "object", properties: { publicId: appointmentIdSchema, booking: appointmentSchemas.book },
    required: ["publicId", "booking"], additionalProperties: false },
  output: appointmentSchemas.receipt, acts: [{ ...published, act: "create", reaches: ["outside"] }], requires: { scopes: ["write"] },
} satisfies CapabilityDefinition;

const reservation = { resource: "calendar.booking", target: "booking" } as const;
const ownBooking = {
  ...base, id: "calendar.booking.get", kind: "query", effect: "none", openWorld: false,
  description: "Read the appointment from the signed-in Calendar link in a booking confirmation. The booking UUID is a reference. Only its recipient's currently verified account in this workspace may read it.",
  input: appointmentSchemas.reference, output: appointmentSchemas.managed, acts: [{ ...reservation, act: "read" }], requires: { scopes: ["read"] },
} satisfies CapabilityDefinition;
const cancelBooking = {
  ...base, id: "calendar.booking.cancel", kind: "command", effect: "destructive", openWorld: false,
  description: "Cancel this verified recipient's appointment and free its organizer's reserved time. Supply the booking UUID from the signed-in Calendar link, without the private guest token. Repeated cancellation leaves the appointment cancelled.",
  input: appointmentSchemas.reference, output: appointmentSchemas.managed, acts: [{ ...reservation, act: "delete" }], requires: { scopes: ["write"] },
} satisfies CapabilityDefinition;

export function visitorBookingCapabilities(bookings: ReturnType<typeof publicBookings>): Capability[] {
  return [
    { definition: ownBooking, run: (input, context) => bookings.recipient(input.booking as string, false, context) },
    { definition: cancelBooking, run: (input, context) => bookings.recipient(input.booking as string, true, context),
      authorizeResult: async (input, context) => { await bookings.recipient(input.booking as string, false, context); } },
    { definition: available, run: (raw, context) => bookings.page(raw.publicId as string, raw.date as string, raw.timeZone as string, context.requestId, context.workspace, raw.gridStart as string | undefined) },
    { definition: reserve, run: (raw, context) => bookings.book(raw.publicId as string, raw.booking as GuestBookingInput, context.requestId, context.workspace) },
  ];
}
