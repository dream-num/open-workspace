import { callSourceCitationSchema, type CallSourceCitation } from "./call-agent.ts";
import { recordingQualities, type RecordingQuality } from "./call-artifacts.ts";
import type { JsonSchema } from "./capability.ts";
import type { EventDefinition } from "./event.ts";

/*
 * Meeting management, media preferences, external guest invitations, programmatic media access, and in-call AI
 * assistance contracts (BP27; S10 & S9 parity). Shared between Meet server, Meet client, RTC, Recording,
 * Transcription, and Minutes without cross-module imports.
 */

export const appearanceTouchUpLevels = ["off", "subtle", "smooth"] as const;
export type AppearanceTouchUp = (typeof appearanceTouchUpLevels)[number];

export const hostDelegateRoles = ["host", "cohost", "participant"] as const;
export type HostDelegateRole = (typeof hostDelegateRoles)[number];

export const meetAssistantModes = ["ask", "summary", "actions", "questions", "catchup"] as const;
export type MeetAssistantMode = (typeof meetAssistantModes)[number];

/** Per-meeting automatic capture settings chosen by the host (BP27). */
export interface MeetingAutoCapture {
  recording?: boolean;
  transcript?: boolean;
  notes?: boolean;
  quality?: RecordingQuality;
}

/** An invited external guest email on a meeting, subject to meet.guests and organization.trustedDomainsOnly (BP27). */
export interface MeetExternalInvite {
  id: string;
  meeting: string;
  email: string;
  name?: string;
  invitedBy: string;
  invitedAt: number;
}

/** Per-user Meet audio/video enhancement and recording quality preferences (BP27). */
export interface MeetUserPreferences {
  noiseSuppression: boolean;
  studioSound: boolean;
  appearanceTouchUp: AppearanceTouchUp;
  lightingAdjustment: boolean;
  recordingQuality: RecordingQuality;
  updatedAt: number;
}

export const DEFAULT_MEET_USER_PREFERENCES: Omit<MeetUserPreferences, "updatedAt"> = {
  noiseSuppression: true,
  studioSound: false,
  appearanceTouchUp: "off",
  lightingAdjustment: false,
  recordingQuality: "standard",
};

/** Programmatic summary of a meeting call's media, recordings, transcripts and notes (BP27). */
export interface MeetMediaOverview {
  call: {
    id: string;
    state: string;
    mode: string;
    startedAt?: number;
    endedAt?: number;
    maxDurationMinutes?: number;
  };
  meeting?: {
    id: string;
    code: string;
    title?: string;
  };
  encryption: "transport";
  participants: { id: string; userId: string; name: string; role: string; admission: string }[];
  recordings: {
    id: string;
    state: string;
    mode: string;
    quality?: RecordingQuality;
    startedAt?: number;
    durationMs?: number;
    driveFile?: string;
    canExport: boolean;
  }[];
  transcripts: {
    id: string;
    source: string;
    state: string;
    revision: number;
    language: string;
    driveFile?: { file: string; name: string };
    canExport: boolean;
  }[];
}

/** Grounded reply from in-call AI assistance or "Ask about the meeting in progress" (BP27). */
export interface MeetAssistantReply {
  id: string;
  call: string;
  mode: MeetAssistantMode;
  visibility: "public" | "private";
  status: "answered" | "unknown" | "withheld";
  question?: string;
  answer: string;
  citations: CallSourceCitation[];
  at: number;
}

const text = { type: "string" } as const;
const id = { type: "string", minLength: 1 } as const;
const integer = { type: "integer", minimum: 0 } as const;

export const meetingAutoCaptureSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  description: "Per-meeting automatic capture settings for recording, transcripts, notes and shared-screen recording quality.",
  properties: {
    recording: { type: "boolean", description: "Automatically start recording when a host joins with media (requires organization recording.allowed)." },
    transcript: { type: "boolean", description: "Automatically transcribe the finished recording and file the transcript in Drive." },
    notes: { type: "boolean", description: "Automatically generate cited meeting notes once the transcript is ready." },
    quality: { enum: [...recordingQualities], description: "Recording quality: standard (720p), high (1080p), or screen_hd (high-detail shared screen)." },
  },
};

export const meetExternalInviteSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["id", "meeting", "email", "invitedBy", "invitedAt"],
  properties: {
    id,
    meeting: id,
    email: id,
    name: text,
    invitedBy: id,
    invitedAt: integer,
  },
};

export const meetUserPreferencesSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["noiseSuppression", "studioSound", "appearanceTouchUp", "lightingAdjustment", "recordingQuality", "updatedAt"],
  properties: {
    noiseSuppression: { type: "boolean", description: "Enable WebRTC microphone noise suppression." },
    studioSound: { type: "boolean", description: "Enable studio voice enhancement (EQ, dynamics and noise filtering)." },
    appearanceTouchUp: { enum: [...appearanceTouchUpLevels], description: "Soft-focus camera appearance enhancement: off, subtle, or smooth." },
    lightingAdjustment: { type: "boolean", description: "Enable low-light video brightness and contrast enhancement." },
    recordingQuality: { enum: [...recordingQualities], description: "Default shared-screen and video recording quality: standard, high, or screen_hd." },
    updatedAt: integer,
  },
};

export const meetMediaOverviewSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["call", "encryption", "participants", "recordings", "transcripts"],
  properties: {
    call: {
      type: "object",
      required: ["id", "state", "mode"],
      properties: { id, state: id, mode: id, startedAt: integer, endedAt: integer, maxDurationMinutes: { type: "integer", minimum: 1 } },
    },
    meeting: {
      type: "object",
      required: ["id", "code"],
      properties: { id, code: id, title: text },
    },
    encryption: { const: "transport" },
    participants: {
      type: "array",
      items: {
        type: "object",
        required: ["id", "userId", "name", "role", "admission"],
        properties: { id, userId: id, name: text, role: id, admission: id },
      },
    },
    recordings: {
      type: "array",
      items: {
        type: "object",
        required: ["id", "state", "mode", "canExport"],
        properties: {
          id, state: id, mode: id, quality: { enum: [...recordingQualities] },
          startedAt: integer, durationMs: integer, driveFile: id, canExport: { type: "boolean" },
        },
      },
    },
    transcripts: {
      type: "array",
      items: {
        type: "object",
        required: ["id", "source", "state", "revision", "language", "canExport"],
        properties: {
          id, source: id, state: id, revision: { type: "integer", minimum: 1 }, language: id,
          driveFile: { type: "object", required: ["file", "name"], properties: { file: id, name: text } },
          canExport: { type: "boolean" },
        },
      },
    },
  },
};

export const meetAssistantReplySchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["id", "call", "mode", "visibility", "status", "answer", "citations", "at"],
  properties: {
    id,
    call: id,
    mode: { enum: [...meetAssistantModes] },
    visibility: { enum: ["public", "private"] },
    status: { enum: ["answered", "unknown", "withheld"] },
    question: text,
    answer: text,
    citations: { type: "array", items: callSourceCitationSchema },
    at: integer,
  },
};

export const callManagementEvents: EventDefinition[] = [
  {
    type: "meet.host.delegated",
    version: 1,
    resource: "meet.meeting",
    description: "A meeting's host promoted or demoted a co-host or transferred primary hosting to another member.",
    data: {
      type: "object",
      required: ["meeting", "user", "previousRole", "role", "by"],
      properties: {
        meeting: id,
        call: id,
        user: id,
        previousRole: { enum: [...hostDelegateRoles] },
        role: { enum: [...hostDelegateRoles] },
        by: id,
      },
    },
  },
  {
    type: "meet.external.invited",
    version: 1,
    resource: "meet.meeting",
    description: "A host or co-host invited an external guest email to a meeting under the organization's guest and trusted-domain policies.",
    data: {
      type: "object",
      required: ["meeting", "invite", "email"],
      properties: { meeting: id, invite: id, email: id },
    },
  },
  {
    type: "meet.preferences.updated",
    version: 1,
    resource: "meet.preference",
    description: "A participant updated their Meet audio, video enhancement or recording quality preferences.",
    data: {
      type: "object",
      required: ["user"],
      properties: { user: id },
    },
  },
  {
    type: "meet.assistant.responded",
    version: 1,
    resource: "rtc.call",
    description: "The in-call AI assistant answered a question or generated a meeting summary, action list, open questions or catch-up.",
    data: {
      type: "object",
      required: ["call", "reply", "mode", "visibility"],
      properties: {
        call: id,
        reply: id,
        mode: { enum: [...meetAssistantModes] },
        visibility: { enum: ["public", "private"] },
      },
    },
  },
];
