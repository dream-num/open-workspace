import { createHash } from "node:crypto";
import type { Transcript, TranscriptDriveFile } from "@open-workspace/core/call-artifacts";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { fileRef } from "@open-workspace/core/files";
import type { WorkspaceRole } from "@open-workspace/core/organization";
import type { Authorization } from "@open-workspace/server-core/authorization";
import type { CallMeetingInfo } from "@open-workspace/server-core/call-agents";
import { callerOf, type Caller, type Documents } from "@open-workspace/server-core/documents";
import type { Memberships } from "@open-workspace/server-core/memberships";

/*
 * Filing a finished meeting transcript as a document in Drive (BP27):
 * - Saved in the owner's My Drive › "Meet Recordings" folder (same deterministic folder as Meet Recordings).
 * - Contains timestamped speaker lines in a valid Univer Doc snapshot and searchable preview.
 * - Optionally shares viewer access with invited active organization members (never guests automatically).
 * - Idempotent: repeating returns the existing Drive file (updating its snapshot if the transcript was revised).
 */

const RECORDINGS_FOLDER = "Meet Recordings";
const GENERATIONS = 50;

const ofOrganization = (role: WorkspaceRole | undefined) => role === "owner" || role === "admin" || role === "member";

function stableId(...parts: string[]) {
  const hex = createHash("sha256").update(parts.join("\n")).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-${((parseInt(hex[16], 16) & 3) | 8).toString(16)}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function formatOffset(ms: number) {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return hours > 0 ? `${pad(hours)}:${pad(minutes)}:${pad(seconds)}` : `${pad(minutes)}:${pad(seconds)}`;
}

/** Renders transcript passages into readable timestamped lines for the filed Drive document. */
export function formatTranscriptDocument(title: string, transcript: Transcript, names: ReadonlyMap<string, string>) {
  const lines: string[] = [title, ""];
  if (!transcript.segments.length) {
    lines.push("(No speech segments recorded.)");
  } else {
    for (const seg of transcript.segments) {
      const speaker = (seg.speaker.confirmedUserId ? names.get(seg.speaker.confirmedUserId) : undefined)
        ?? seg.speaker.label
        ?? seg.speaker.endpointId
        ?? "Speaker";
      const text = seg.text.trim() || (seg.evidence?.marks?.includes("inaudible") ? "[inaudible]" : "");
      if (!text) continue;
      lines.push(`[${formatOffset(seg.startMs)}] ${speaker}: ${text}`);
    }
  }
  return lines.join("\n");
}

function docSnapshot(id: string, title: string, text: string) {
  const paragraphs: { startIndex: number }[] = [];
  const normalized = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const dataStream = `${normalized.replace(/\n/g, "\r")}\r\n`;
  for (let i = 0; i < dataStream.length; i++) {
    if (dataStream[i] === "\r") paragraphs.push({ startIndex: i });
  }
  return {
    id,
    title,
    body: { dataStream, textRuns: [], paragraphs, sectionBreaks: [{ startIndex: dataStream.length - 1 }] },
    documentStyle: {},
  };
}

export interface TranscriptDriveOptions {
  documents?: Documents;
  authorization?: Authorization;
  memberships?: Memberships;
  meetingInfo?: () => CallMeetingInfo | undefined;
  now?: () => number;
}

export interface FiledTranscriptResult {
  driveFile: TranscriptDriveFile;
  link: string;
  shared: { user: string; role: "viewer" | "editor" }[];
}

export function createTranscriptDriveFiling(options: TranscriptDriveOptions) {
  const now = options.now ?? Date.now;

  async function folderOf(documents: Documents, owner: Caller) {
    for (let generation = 0, raced = 0; generation < GENERATIONS; generation++) {
      const id = stableId("recording.folder", owner.workspace, owner.user, String(generation));
      const entry = await documents.entry(owner.workspace, id);
      if (entry) {
        if (entry.kind === "folder" && !entry.inTrash && await documents.allowed(owner, id, "create_child")) return id;
        continue;
      }
      try {
        await documents.create(owner, { id, kind: "folder", name: RECORDINGS_FOLDER, parentId: null });
        return id;
      } catch (error) {
        if (raced++ < 3 && await documents.entry(owner.workspace, id)) { generation--; continue; }
        throw error;
      }
    }
    throw new WorkspaceError("unavailable", `No "${RECORDINGS_FOLDER}" folder could be created in Drive.`);
  }

  async function rolesOf(workspace: string, users: string[]) {
    const map = new Map<string, WorkspaceRole>();
    if (!users.length || !options.memberships) return map;
    if (options.memberships.roles) return options.memberships.roles(workspace, users);
    for (const user of users) {
      const found = (await options.memberships.of(user)).find((entry) => entry.id === workspace);
      if (found) map.set(user, found.role);
    }
    return map;
  }

  async function fileTranscript(
    context: ExecutionContext,
    transcript: Transcript,
    callId: string,
    opts: { shareWithInvitees?: boolean } = {},
  ): Promise<FiledTranscriptResult> {
    const { documents, authorization, memberships } = options;
    if (!documents) throw new WorkspaceError("not_configured", "Filing transcripts in Drive requires the Drive module.");

    const info = await options.meetingInfo?.()?.forCall(context.workspace, callId).catch(() => undefined);
    const speakerIds = [...new Set(transcript.segments.map((seg) => seg.speaker.confirmedUserId).filter((v): v is string => Boolean(v)))];
    const people = speakerIds.length && memberships ? await memberships.people(context.workspace, speakerIds).catch(() => []) : [];
    const names = new Map(people.map((person) => [person.id, person.name]));
    const baseTitle = info?.title?.trim() ? `${info.title.trim()} — Transcript` : "Meeting Transcript";
    const text = formatTranscriptDocument(baseTitle, transcript, names);
    const preview = text.slice(0, 280);

    const caller = callerOf(context);
    let resolvedFolder = transcript.driveFile?.folder;

    let fileId = transcript.driveFile?.file;
    let existingEntry = fileId ? await documents.entry(context.workspace, fileId) : undefined;
    if (existingEntry && !existingEntry.inTrash && await documents.allowed(caller, existingEntry.id, "read")) {
      // Update snapshot if caller has edit access so later proofreading corrections are reflected.
      if (await documents.allowed(caller, existingEntry.id, "edit")) {
        const current = await documents.read(caller, existingEntry.id).catch(() => undefined);
        if (current) {
          await documents.save(caller, existingEntry.id, { snapshot: docSnapshot(existingEntry.id, existingEntry.name, text), preview }, current.revision).catch(() => undefined);
        }
      }
      fileId = existingEntry.id;
      resolvedFolder = existingEntry.parentId ?? resolvedFolder;
    } else {
      fileId = stableId("transcription.drive", context.workspace, transcript.id);
      const entryById = await documents.entry(context.workspace, fileId);
      if (entryById && !entryById.inTrash) {
        if (!await documents.allowed(caller, entryById.id, "read")) {
          throw new WorkspaceError("forbidden", "You do not have permission to access the existing Drive file for this transcript.");
        }
        if (await documents.allowed(caller, entryById.id, "edit")) {
          const current = await documents.read(caller, entryById.id).catch(() => undefined);
          if (current) {
            await documents.save(caller, entryById.id, { snapshot: docSnapshot(entryById.id, entryById.name, text), preview }, current.revision).catch(() => undefined);
          }
        }
        existingEntry = entryById;
        resolvedFolder = entryById.parentId ?? resolvedFolder;
      } else {
        const folder = await folderOf(documents, caller);
        if (entryById?.inTrash) fileId = stableId("transcription.drive", context.workspace, transcript.id, String(now()));
        await documents.create(caller, { id: fileId, kind: "doc", name: baseTitle, parentId: folder }, {
          snapshot: docSnapshot(fileId, baseTitle, text),
          preview,
        });
        existingEntry = await documents.entry(context.workspace, fileId);
        resolvedFolder = folder;
      }
    }

    const shared: { user: string; role: "viewer" | "editor" }[] = [];
    if (opts.shareWithInvitees && authorization && info) {
      const candidates = [...new Set([info.host, ...info.invitees])].filter((user) => user !== context.actor.id);
      const roles = await rolesOf(context.workspace, candidates);
      for (const user of candidates) {
        if (!ofOrganization(roles.get(user))) continue;
        try {
          await authorization.grant(context, fileRef(context.workspace, fileId), { kind: "user", id: user }, "viewer");
          shared.push({ user, role: "viewer" });
        } catch {
          // Only report invitees whose viewer grant actually succeeded.
        }
      }
    }

    const driveFile: TranscriptDriveFile = {
      file: fileId,
      ...(resolvedFolder ? { folder: resolvedFolder } : {}),
      name: existingEntry?.name ?? baseTitle,
      at: now(),
    };
    return { driveFile, link: `#/file/${fileId}`, shared };
  }

  return { fileTranscript };
}
