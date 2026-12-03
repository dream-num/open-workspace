import { readFile } from "node:fs/promises";
import type { WorkspaceDatabase } from "../../platform/database/src/open.ts";
import { finishedRecording } from "../../apps/api/src/transcription.testing.ts";
import { weeklyReportMeeting as meeting } from "./weekly-report-meeting.ts";

/** Use the same two voices, original object, source ids and business clock as the transcript desktop drill. */
export async function weeklyReportActions(db: WorkspaceDatabase, storage: Parameters<typeof finishedRecording>[1], owner: string, workspace: string, port: number, additionalActions: object[] = [], occurrence?: { meeting: string; call: string }) {
  const { id } = await finishedRecording(db, storage, owner, workspace, { audio: await readFile(meeting.audio), durationMs: meeting.durationMs, occurrence });
  const row = await db.recordings.get(workspace, id);
  if (!row || !await db.recordings.atomically(store => store.put({ ...row, revision: row.revision + 1,
    startedAt: meeting.startedAt, originTimeZone: meeting.timeZone }, row.revision))) throw new Error("Could not set the meeting clock.");
  const script = async (model: string, response: object) => {
    const answer = await fetch(`http://127.0.0.1:${port}/stub/script`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ model, responses: [response] }) });
    if (!answer.ok) throw new Error("Could not configure the model fixture.");
  };
  await script("whisper-1", { transcript: { text: meeting.segments.map(segment => segment.text).join(" "), language: "en", duration: meeting.durationMs / 1000, segments: meeting.segments } });
  const notes = { items: [...meeting.minutes.items.map((action, i) => ({ ...action, owner: i === 0 ? { phrase: "Bob", segmentId: "mic-1:0" } : null })), ...additionalActions] };
  await script("gpt-4.1", { text: JSON.stringify(notes) });
  return { recording: id, notes, script };
}
