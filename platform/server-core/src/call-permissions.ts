import type { AdmissionState, ArtifactAction, CallAction, CallPolicy, JoinGrantClaims, MediaObjectBinding, ParticipantRole } from "@open-workspace/core/call";
import type { MinutesDocumentRequest, SummaryItem, Transcript } from "@open-workspace/core/call-artifacts";
import type { ParkedItem } from "@open-workspace/core/call-agenda";
import type { CallOpenQuestion } from "@open-workspace/core/call-agent";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { ResourceRef } from "@open-workspace/core/resource";
import type { IdempotencyRepository } from "./idempotency.ts";
import { token } from "./module.ts";

/** Read by the permission service from the call's authoritative owner, on every action. */
export interface CallMembership {
  workspace: string;
  call: string;
  participant: string;
  user: string;
  role: ParticipantRole;
  admission: AdmissionState;
  policy: CallPolicy;
  policyRevision: number;
  mediaEpoch: number;
  stopped?: { audio: boolean; video: boolean; screen: boolean };
}
export interface CallAuthority {
  membership(workspace: string, call: string, user: string, context?: ExecutionContext): Promise<CallMembership | undefined>;
  endpoint(workspace: string, call: string, endpoint: string): Promise<{ participant: string; active: boolean; publishes?: boolean; connectionEpoch?: number } | undefined>;
  mediaObject(workspace: string, call: string, objectId: string): Promise<MediaObjectBinding | undefined>;
}
export interface RtcPermissions {
  /** R2 attaches the source of membership and endpoint ownership. With no authority every lookup is refused. */
  register(authority: CallAuthority): void;
  check(context: ExecutionContext, call: string, action: CallAction): Promise<CallMembership>;
  issue(context: ExecutionContext, call: string, endpoint: string): Promise<string>;
  consume(context: ExecutionContext, call: string, endpoint: string, grant: string): Promise<JoinGrantClaims>;
  /** Only a current producer may be subscribed to. Changes to a media object always require the caller's own endpoint. */
  media(context: ExecutionContext, call: string, endpoint: string, objectId: string, action: "close" | "subscribe"): Promise<void>;
}
export const RTC_PERMISSIONS = token<RtcPermissions>("rtc.permissions", "current call permissions and scoped join grants");
export const JOIN_GRANT_USES = token<Pick<IdempotencyRepository, "claim">>("rtc.grant-uses", "durable one-use join grant claims");

/** An admitted Meet host has usable media. The optional recording module applies its policy as that host. */
export const MEETING_CAPTURE = token<{ hostJoined(context: ExecutionContext, call: string): Promise<void> }>(
  "recording.meeting-capture", "organization-controlled recording on host admission");

export const artifactTypes = ["recording.recording", "transcription.transcript", "minutes.summary"] as const;
export type ArtifactType = typeof artifactTypes[number];
export interface ArtifactPlacement {
  resource: ResourceRef;
  callId: string;
  owner: string;
  revision: number;
  /** Required for any wider share. The call's origin is the source of its recording. */
  source: ResourceRef;
  /**
   * The Drive file that holds the artifact, when it was filed in Drive (R5, as Google Meet saves a recording in its
   * organizer's Drive): its access is then the file's, read through DOCUMENTS, and `owner` is the file's owner.
   */
  file?: string;
}
export interface ArtifactAuthority {
  get(workspace: string, id: string): Promise<ArtifactPlacement | undefined>;
}
export interface ArtifactJobGrant {
  service: "recorder" | "speech" | "summary";
  taskId: string;
  onBehalfOf: string;
  resource: ResourceRef;
  revision: number;
  action: ArtifactAction;
  model?: string;
}
export interface ArtifactJobAuthority {
  /** Reads the delegation that the task scheduler persisted for this task. */
  grant(workspace: string, taskId: string): Promise<ArtifactJobGrant | undefined>;
  /** Checks the current placement policy before protected information leaves the workspace. */
  regionAllows(context: ExecutionContext, grant: ArtifactJobGrant): Promise<boolean>;
}
export interface ArtifactPermissions {
  registerJobs(service: ArtifactJobGrant["service"], source: ArtifactJobAuthority): void;
  register(type: ArtifactType, source: ArtifactAuthority): void;
  record(context: ExecutionContext, call: string, action: "recording.start" | "recording.stop"): Promise<void>;
  artifact(context: ExecutionContext, resource: ResourceRef, action: ArtifactAction): Promise<void>;
  /** Check the whole minutes source chain, then optionally grant or withdraw direct viewer access for one employee. */
  shareEvidence?(context: ExecutionContext, summary: string, change?: { user: string; shared: boolean; expectedRevision: number }): Promise<void>;
  /** Workers receive this narrow grant with the durable task; the region decision is made for the current operation. */
  job(context: ExecutionContext, resource: ResourceRef, action: ArtifactAction): Promise<void>;
}
export const ARTIFACT_PERMISSIONS = token<ArtifactPermissions>("recording.permissions", "permissions on meeting recordings, transcripts and minutes");

/** One recorder track on the call timeline. Identifies the endpoint, without assuming who spoke into that microphone. */
export interface RecordedMicrophone {
  track: string;
  /** Manifest index of the independently verified object when the track is processed in parts. */
  segment?: number;
  /** Index of a lossless, overlapping input on the joined microphone timeline. */
  window?: number;
  endpoint: string;
  object: string;
  offsetMs: number;
  durationMs: number;
}
/** The original recording start and the business time zone kept with it, independent of a later reader. */
export interface RecordingClock {
  startedAt: number;
  timeZone: string;
}
export interface RecordedMeeting {
  clock?: RecordingClock;
  recording: string;
  call: string;
  revision: number;
  microphones: RecordedMicrophone[];
  /** Verified, bounded continuous objects that can replace their own parts before the worker commits any of them. */
  joinedMicrophones?: RecordedMicrophone[];
  /** A complete historical microphone needs the configured private recorder before speech can read its windows. */
  needsPreparation?: boolean;
  speechWindows?: RecordedMicrophone[];
}
export interface RecordingSpeechSource {
  /** The organizer of this recorded occurrence, independent of the person requesting private minutes. */
  organizer?(context: ExecutionContext, recording: string): Promise<string | undefined>;
  /** Reserve work for the selected live recording in the same transaction that checks its call and state. */
  duringCapture?<T>(workspace: string, call: string, recording: string, reserve: () => Promise<T>): Promise<T>;
  /** Optional recording lifecycle for personal automatic transcription. Media always uses the ordinary source checks. */
  automatic?: {
    onStart(park: (context: ExecutionContext, recording: string) => Promise<void>): void;
    /** A Drive installation publishes a second terminal revision after filing. */
    waitsForFiling: boolean;
    /** Returns only the revision currently eligible for this person's organization setting and meeting. */
    revision(context: ExecutionContext, recording: string): Promise<number | undefined>;
  };
  /** A person's current right to derive from the exact recording; no audio or private storage keys are returned. */
  describe(context: ExecutionContext, recording: string): Promise<RecordedMeeting>;
  /** Revalidates the worker's exact delegation and the revision before any model transfer. */
  authorize(context: ExecutionContext, recording: string, revision: number): Promise<void>;
  /** Prepare any missing historical windows under the running task's exact grant. Keeps the recording revision. */
  prepare?(context: ExecutionContext, recording: string, revision: number, signal: AbortSignal, checkTask: () => Promise<void>): Promise<void>;
  /** Returns only a recorded, verified microphone's Opus bytes, checked against the same delegation and revision. */
  read(context: ExecutionContext, recording: string, revision: number, track: string, signal: AbortSignal, part?: number | { window: number }): Promise<Uint8Array>;
}
export const RECORDING_SPEECH_SOURCE = token<RecordingSpeechSource>("recording.speech-source", "authorized recorded microphones for speech recognition");

/** The current private transcript, as its ordinary reader can open it, including the underlying recording check. */
export interface MeetingTranscriptSource {
  /** Pass only the original organizer's delegation; a later consumer must recheck the source and revision. */
  automatic?: {
    onReady(listener: (context: ExecutionContext, transcript: string, revision: number) => Promise<void>): void;
    eligible(context: ExecutionContext, transcript: string, revision: number): Promise<boolean>;
  };
  read(context: ExecutionContext, id: string, revision?: number): Promise<{ transcript: Transcript; call: string; clock?: RecordingClock }>;
}
export const MEETING_TRANSCRIPT_SOURCE = token<MeetingTranscriptSource>("transcription.source", "readable transcript with original recording timestamps");


/** Reads the literal Markdown export of an exact authorized draft for the Office editor. */
export interface MeetingMinutesSource {
  /** Hold an organizer's current minutes revision and export access through an approved delivery. */
  withOrganizerExport?<T>(context: ExecutionContext, summary: string, expectedRevision: number, deliver: () => Promise<T>): Promise<T>;
  /** Recheck access to the entire chain before showing a source link. */
  checkRead?(context: ExecutionContext, summary: string): Promise<void>;
  /** Read the organizer's current, cited action from the latest transcript and minutes. */
  currentAction?(context: ExecutionContext, summary: string, item: string): Promise<MeetingActionProposal | undefined>;
  /** Automatic publication rechecks the original organizer and current policy at the point the file is stored. */
  read(context: ExecutionContext, request: MinutesDocumentRequest, automatic?: boolean): Promise<string>;
  /** Metadata and items of a ready summary for posting back to its originating Chat space thread (AGH-253, AGH-180). */
  describe?(workspace: string, summary: string): Promise<{
    call: string;
    owner: string;
    revision: number;
    items: SummaryItem[];
    document?: string;
    parkedItems?: ParkedItem[];
    openQuestions?: CallOpenQuestion[];
    actions?: MeetingActionProposal[];
  } | undefined>;
}
export const MEETING_MINUTES_SOURCE = token<MeetingMinutesSource>("minutes.source", "exact, authorized meeting minutes for a native document");

export interface MeetingActionProposal {
  id: string;
  item: number;
  at: number;
  title: string;
  owner?: string;
  due?: string;
  /** True when the owner accepted this action item aloud in the meeting; still arrives as pending (AGH-182). */
  acceptedInMeeting?: boolean;
}

/** Minutes supplies the authorized original under the same write fence as the pending to-dos. */
export interface MeetingTodos {
  enabled(context: ExecutionContext): Promise<boolean>;
  propose(context: ExecutionContext, summary: string, source: () => Promise<MeetingActionProposal[]>): Promise<number>;
  visible(context: ExecutionContext, ids: string[]): Promise<Set<string>>;
  /** Live status of one proposed meeting action to-do, for follow-up tracking (AGH-183). Never exposes notes or private fields. */
  status?(workspace: string, id: string): Promise<{ id: string; owner: string; title: string; state: "pending" | "open" | "done" | "dismissed"; dueDate?: string; dueAt?: number } | undefined>;
}
export const MEETING_TODOS = token<MeetingTodos>("todos.meeting-actions", "pending to-dos from authorized meeting minutes", "on-use");
