import { createHash } from "node:crypto";
import type { MeetingSummary, RecordingView, Transcript } from "@open-workspace/core/call-artifacts";
import type { AttendanceReport } from "@open-workspace/core/call-attendance";
import type { ExecutionContext } from "@open-workspace/core/context";
import { isWorkspaceError, WorkspaceError } from "@open-workspace/core/errors";
import { REQUEST_INPUT_MAX } from "@open-workspace/core/request";
import { confirmedActOf, holdToConfirmed, readForConfirmation, type Capability, type CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { MeetingMinutesSource } from "@open-workspace/server-core/call-permissions";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type { Notifications } from "@open-workspace/server-core/notifications";
import type { Requests } from "@open-workspace/server-core/requests";
import { requirePrivateChat } from "./conversation.ts";
import { secretaryTexts } from "./secretary-texts.ts";
import type { CopilotRepository } from "./repository.ts";
import type { Work } from "./work.ts";

const capability = "copilot.meeting.distribute";
const id = { type: "string", minLength: 1, maxLength: 256 } as const;
const revision = { type: "integer", minimum: 1 } as const;
const object = (properties: Record<string, object>) => ({ type: "object", additionalProperties: false, properties, required: Object.keys(properties) } as const);
const summaryInput = object({ summary: id });
const input = object({ summary: id, expectedRevision: revision, recipients: { type: "array", uniqueItems: true, minItems: 1, items: id }, text: { type: "string", minLength: 1, maxLength: REQUEST_INPUT_MAX } });
const base = { module: "copilot", version: 1, kind: "command", openWorld: false, execution: "inline", idempotent: true, requires: { scopes: ["read", "write"] } } as const;
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const sameRecipients = (left: string[], right: string[]) => left.length === right.length && left.every((person, index) => person === right[index]);
interface Delivery { summary: string; expectedRevision: number; recipients: string[]; text: string }
const unavailable = () => new WorkspaceError("conflict", "The meeting, its approved text or its current attendees changed. Review the current distribution.");

export function meetingDistribution(options: { work: Work; registry: CapabilityRegistry; repository: CopilotRepository; memberships?: Memberships; requests?: Requests; notifications?: Notifications; minutes(): MeetingMinutesSource | undefined }): Capability[] {
  const { registry, work, memberships, requests, notifications, repository } = options;
  requests?.registerReviewInput(capability, ({ recipients, text }) => ({ recipients, text }));
  async function employees(workspace: string, attendees: string[]) {
    const roles = await memberships?.roles?.(workspace, attendees);
    return attendees.filter(person => roles?.has(person) && roles.get(person) !== "guest");
  }
  async function current(context: ExecutionContext, id: string) {
    if (!memberships || !notifications || !requests || !options.minutes()?.withOrganizerExport) return;
    const source = await readForConfirmation(registry, "minutes.summary.get", { summary: id }, context) as MeetingSummary;
    if (source.state !== "ready" || !source.you?.export) return;
    const transcript = await readForConfirmation(registry, "transcription.transcript.get", { transcript: source.transcriptRef.id, revision: source.sourceRevision }, context) as Transcript;
    let meetingId: string, callId: string;
    if (transcript.recordingRef) {
      const recording = await readForConfirmation(registry, "recording.recording.get", { recording: transcript.recordingRef.id }, context) as RecordingView;
      if (recording.origin.type !== "meet.meeting") return;
      meetingId = recording.origin.id;
      callId = recording.callId;
    } else if (transcript.liveSource?.origin.type === "meet.meeting") {
      meetingId = transcript.liveSource.origin.id;
      callId = transcript.liveSource.call;
    } else return;
    const attendance = await readForConfirmation(registry, "meet.attendance.get", { meeting: meetingId, call: callId }, context) as AttendanceReport;
    if (attendance.state !== "ready") return;
    const attendees = [...new Set(attendance.attendees.map(row => row.user))].filter(person => person !== context.actor.id).sort();
    const recipients = await employees(context.workspace, attendees);
    if (!recipients.length) return;
    const names = new Map((await memberships.people(context.workspace, recipients)).map(person => [person.id, person.name]));
    const text = source.structuredResult.filter(point => point.kind === "decision" || point.kind === "action").map(point => "• " + point.text).join("\n");
    const delivery: Delivery = { summary: id, expectedRevision: source.revision, recipients, text };
    if (!text || Buffer.byteLength(JSON.stringify(delivery)) > REQUEST_INPUT_MAX) return;
    return { delivery, attendees, confirmation: { shown: { recipients: recipients.map(person => names.has(person) && names.get(person) !== person ? names.get(person) + " (" + person + ")" : person), targetVersion: String(source.revision) },
      bound: { summary: id, revision: source.revision, recipients, digest: digest(text), organizer: context.actor.id } } };
  }
  async function checked(context: ExecutionContext, input: Delivery) {
    const source = await current(context, input.summary);
    if (!source || source.delivery.expectedRevision !== input.expectedRevision || source.delivery.text !== input.text ||
        !sameRecipients(source.delivery.recipients, input.recipients)) throw unavailable();
    return source;
  }
  async function offer(context: ExecutionContext, summary: string) {
    if (await work.idle(context) || !await repository.agent(context.workspace, context.actor.id)) return {};
    const acting = await work.routineActor(context);
    let source: Awaited<ReturnType<typeof current>>;
    try { source = await current(acting, summary); }
    catch (error) {
      if (isWorkspaceError(error) && ["not_found", "forbidden", "not_enabled", "not_configured"].includes(error.code)) return {};
      throw error;
    }
    if (!source || (await registry.agentDecision(acting, { id: capability, effect: "external" })).decision === "forbidden") return {};
    const words = secretaryTexts(context.localization?.uiLocale);
    const result = await work.propose(context, { capability, input: source.delivery, effect: "external", operation: "meeting-distribution:" + digest(source.confirmation.bound),
      source: { kind: "event", name: "minutes.summary.ready", id: summary }, title: words.shareMinutes,
      why: words.reviewMinutes });
    return { request: result.request };
  }
  work.onMinutesReady(offer);
  return [
    { definition: { ...base, id: "copilot.meeting.reviewdistribution", effect: "write", channels: ["http", "mcp", "cli"],
      leftOut: { automation: "The private minutes wake already proposes the current attendees when the organizer's secretary is active." }, acts: [{ act: "read", resource: "minutes.summary", target: "summary" }],
      description: "Ask the meeting organizer to review a proposal to send the current decisions and actions to the verified attending employees. Attendance and export access are checked live.",
      input: summaryInput, output: { type: "object", additionalProperties: false, properties: { request: id } } },
      async run(input, context) { requirePrivateChat(context); return offer(context, String(input.summary)); } },
    { definition: { ...base, id: capability, effect: "external", openWorld: true, channels: ["http", "mcp", "cli", "automation"],
      acts: [{ act: "export", resource: "minutes.summary", target: "summary" }, { act: "notify", resource: "minutes.summary", target: "summary", reaches: ["people"] }],
      description: "Send the exact approved meeting highlights to the currently verified attending employees through native workspace notifications. Requires the organizer's approval. Source access stays unchanged.",
      input, output: object({ recipients: { type: "integer", minimum: 1 } }) },
      confirmation: async (input, context) => (await checked(context, input as unknown as Delivery)).confirmation,
      async run(input, context) {
        if (!confirmedActOf(context) || !notifications) throw new WorkspaceError("forbidden", "The organizer must approve the named attendees and the message before sending.");
        const delivery = input as unknown as Delivery;
        const verified = await checked(context, delivery);
        holdToConfirmed(context, verified.confirmation);
        const source = options.minutes();
        if (!source?.withOrganizerExport) throw unavailable();
        return source.withOrganizerExport(context, delivery.summary, delivery.expectedRevision, async () => {
          // A finished call's attendance is fixed. A former guest can become an employee while the organizer is approving.
          if (!sameRecipients(await employees(context.workspace, verified.attendees), delivery.recipients)) throw unavailable();
          await notifications.notify(context, { recipients: delivery.recipients, app: "copilot", category: "message", key: "meeting-highlights:" + delivery.summary + ":" + delivery.expectedRevision,
            title: { id: "copilot.notify.attendeeHighlights" }, body: { id: "copilot.notify.approvedHighlightsContents", params: { text: delivery.text } } });
          return { recipients: delivery.recipients.length };
        });
      } },
  ];
}
