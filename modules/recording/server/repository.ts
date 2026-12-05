import type { RecordingMark, RecordingObject, RecordingQuality, RecordingState, RecordingTrack, RecordingView } from "@open-workspace/core/call-artifacts";
import { token } from "@open-workspace/server-core/module";

/*
 * What the recording module keeps (R5; RTC-037 to RTC-042; requirements, sections 2 and 4.1): one row per recording,
 * with its tracks, marks, delivered objects and gaps, in the workspace database of either kind. No manifest lives
 * anywhere else: the recorder's files are copies until the workspace kept them, and the bytes the workspace keeps are
 * in its store under keys only this row names. The SQL is in platform/database; the memory store is for tests.
 *
 * - A call has at most one recording in progress (`requested`, `starting` or `recording`): adding a second answers
 *   the first, which is what makes starting twice start once (RTC-037, RAT-19). The databases hold this with a
 *   unique index, so two processes racing cannot make two.
 * - Every change replaces the row at the revision it was read at, and fails when another changed it since, so the
 *   sweep of one process and a stop through another never overwrite each other.
 */

/** A track as kept: what the view shows, and the exit that feeds it, which never leaves the server. */
export interface TrackRecord extends RecordingTrack {
  /** The media service's exit, once made, and the operation that makes it (RTC-020). */
  exit?: string;
  exitOperation: string;
  /** Whether the exit was resumed, which happens once the recorder said it is ready (RTC-038). */
  resumed?: boolean;
  /** After a missed recorder heartbeat, verify that this media exit still exists before renewing it. */
  checkExit?: boolean;
  /** Paused at the last look, for the marks of muting. */
  paused?: boolean;
}
/** A delivered object as kept: the view's, and the key of its bytes in the recording module's store. */
export interface StoredObject extends RecordingObject {
  key: string;
  /** Derived private input, timed from the start of the named original object. */
  speech?: { historical?: true; startMs: number; original: string; index: number; count: number; sourceDurationMs: number };
}

export interface RecordingRecord {
  workspace: string;
  id: string;
  call: string;
  origin: { type: string; id: string };
  title?: string;
  mode: "audio" | "tracks";
  quality?: RecordingQuality;
  state: RecordingState;
  startedBy: { id: string; name: string };
  /** Present when an appointed agent started this recording (AGH-171, AGH-176). */
  startedByAgent?: { id: string; name: string; delegation?: string };
  operationId: string;
  requestedAt: number;
  /** When capture began, by this server's clock in UTC: every offset of the timeline counts from it. */
  startedAt?: number;
  /** The origin's business time zone when recording was requested. */
  originTimeZone?: string;
  stoppedAt?: number;
  endedAt?: number;
  durationMs?: number;
  reason?: string;
  revision: number;
  updatedAt: number;
  /** The recorder start the session was opened under: a session of another start is gone. */
  recorderBoot?: string;
  tracks: TrackRecord[];
  marks: RecordingMark[];
  objects: StoredObject[];
  gaps: { startMs: number; endMs: number }[];
  task?: string;
  transcription?: RecordingView["transcription"];
  /** Deleted: its bytes are gone and nobody reads it again. The row stays so that a retried task finds it gone. */
  deletedAt?: number;
  /** Where it was filed in Drive, once it was (migration 222): its access is then the Drive file's. */
  drive?: DriveFiling;
}

/**
 * A recording filed in Drive, as Google Meet files one: a file in its organizer's "Meet Recordings" folder, owned by
 * the organizer, and the people it was shared with when it was filed. The bytes stay in the recording's own store.
 */
export interface DriveFiling {
  file: string;
  folder: string;
  owner: string;
  /** Whether it started within its meeting's scheduled time, which is what shares it with the organizer's invited colleagues. */
  scheduled: boolean;
  /** Who was given access when it was filed, besides its owner: invited colleagues as viewers, the starter as an editor. */
  shared: { user: string; role: "viewer" | "editor" }[];
  at: number;
  /** The organizer's calendar events it was attached to, where the calendar is installed: those that hold its meeting and were under way when it started. */
  events?: { calendar: string; event: string }[];
}

export const inProgress: readonly RecordingState[] = ["requested", "starting", "recording"];

export type RecordingCursor = Pick<RecordingRecord, "updatedAt" | "workspace" | "id">;

export interface RecordingRepository {
  get(workspace: string, id: string): Promise<RecordingRecord | undefined>;
  /** Adds a recording, unless a recording is in progress, or oncePerCall finds any earlier recording including deleted ones. */
  add(recording: RecordingRecord, oncePerCall?: boolean): Promise<RecordingRecord>;
  /** Replaces a recording read at `expected`. Answers `false`, changing nothing, when it is not at that revision any more. */
  put(recording: RecordingRecord, expected: number): Promise<boolean>;
  /** Compare and replace the private derived objects independently of regular recording writes and the public revision. */
  publishSpeechWindows(workspace: string, id: string, revision: number, expected: StoredObject[], next: StoredObject[]): Promise<boolean>;
  /** The call's recording in progress, if it has one. */
  current(workspace: string, call: string): Promise<RecordingRecord | undefined>;
  /** The recordings of these calls that are not deleted, newest first. */
  ofCalls(workspace: string, calls: string[], limit: number): Promise<RecordingRecord[]>;
  /** Recordings in these states, oldest update first with workspace and id breaking ties. A cursor continues a bounded sweep. */
  inStates(states: readonly RecordingState[], limit: number, after?: RecordingCursor): Promise<RecordingRecord[]>;
  /** Recordings of one organization that ended before a time and are not deleted, oldest first: what retention removes. */
  endedBefore(workspace: string, before: number, limit: number): Promise<RecordingRecord[]>;
  /** The organizations with recordings that are not deleted, for the retention sweep. */
  workspaces(): Promise<string[]>;
  /** All non-deleted recordings in one organization, for pooled storage accounting. */
  inWorkspace(workspace: string): Promise<RecordingRecord[]>;
  /** Revalidate the source and delegation under the same write transaction that binds private windows. */
  withSpeechChecks?<T>(change: (store: RecordingRepository) => Promise<T>): Promise<T>;
  /** Runs a change in one transaction, which the outbox and the task queue join: the change and its event commit together. */
  atomically<T>(change: (store: RecordingRepository) => Promise<T>): Promise<T>;
}

export const RECORDING_REPOSITORY = token<RecordingRepository>("recording.repository", "where recordings, their tracks, timeline and delivered objects are kept");

/** A repository in memory, for the module's own tests and a server without a database. */
export function memoryRecordings(): RecordingRepository {
  const rows = new Map<string, RecordingRecord>();
  const key = (workspace: string, id: string) => JSON.stringify([workspace, id]);
  const copy = (row: RecordingRecord | undefined) => row && structuredClone(row);
  const all = () => [...rows.values()];
  const repository: RecordingRepository = {
    atomically: (change) => change(repository),
    async get(workspace, id) { return copy(rows.get(key(workspace, id))); },
    async add(recording, oncePerCall) {
      const current = all().find((row) => row.workspace === recording.workspace && row.call === recording.call && (oncePerCall || inProgress.includes(row.state)));
      if (current) return copy(current)!;
      rows.set(key(recording.workspace, recording.id), structuredClone(recording));
      return structuredClone(recording);
    },
    async put(recording, expected) {
      const row = rows.get(key(recording.workspace, recording.id));
      if (!row || row.revision !== expected) return false;
      if (inProgress.includes(recording.state) && all().some((other) => other !== row && other.workspace === recording.workspace && other.call === recording.call && inProgress.includes(other.state))) return false;
      const retained = recording.deletedAt === undefined ? row.objects.filter(o => o.speech?.historical) : [];
      rows.set(key(recording.workspace, recording.id), structuredClone({ ...recording, objects: [...recording.objects.filter(o => !o.speech?.historical), ...retained] }));
      return true;
    },
    async publishSpeechWindows(workspace, id, revision, expected, next) {
      const row = rows.get(key(workspace, id));
      if (!row || row.deletedAt !== undefined || row.revision !== revision ||
          JSON.stringify(row.objects.filter(o => o.speech?.historical)) !== JSON.stringify(expected)) return false;
      row.objects = [...row.objects.filter(o => !o.speech?.historical), ...structuredClone(next)];
      return true;
    },
    async current(workspace, call) { return copy(all().find((row) => row.workspace === workspace && row.call === call && inProgress.includes(row.state))); },
    async ofCalls(workspace, calls, limit) {
      return all().filter((row) => row.workspace === workspace && calls.includes(row.call) && row.deletedAt === undefined)
        .sort((a, b) => b.requestedAt - a.requestedAt || b.id.localeCompare(a.id)).slice(0, limit).map((row) => structuredClone(row));
    },
    async inStates(states, limit, after) {
      const compare = (a: RecordingCursor, b: RecordingCursor) => a.updatedAt - b.updatedAt || a.workspace.localeCompare(b.workspace) || a.id.localeCompare(b.id);
      return all().filter((row) => states.includes(row.state) && row.deletedAt === undefined && (!after || compare(row, after) > 0))
        .sort(compare).slice(0, limit).map((row) => structuredClone(row));
    },
    async endedBefore(workspace, before, limit) {
      return all().filter((row) => row.workspace === workspace && row.endedAt !== undefined && row.endedAt < before && row.deletedAt === undefined)
        .sort((a, b) => a.endedAt! - b.endedAt!).slice(0, limit).map((row) => structuredClone(row));
    },
    async workspaces() { return [...new Set(all().filter((row) => row.deletedAt === undefined).map((row) => row.workspace))]; },
    async inWorkspace(workspace) {
      return all().filter((row) => row.workspace === workspace && row.deletedAt === undefined).map((row) => structuredClone(row));
    },
  };
  return repository;
}
