import { useEffect, useState } from "react";
import { appById, type FileViewProps } from "@open-workspace/client-core/apps";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { ProductBar } from "@open-workspace/client-core/home/bar";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { ArrowLeft } from "@open-workspace/client-core/ui/icons";
import type { MeetingSummary, RecordingView, Transcript } from "@open-workspace/core/call-artifacts";
import { useRecordingResult } from "./recording-result";
import { RecordingPlayback, type CitedMinutes, type CitedSpeech } from "./RecordingPlayback";
import "./meet.css";

/*
 * A meeting's recording opened from Drive (R5): the file Google Meet saves in its organizer's Meet Recordings folder.
 * The Drive file holds no bytes; its id is the recording's, so the page asks the recording module, which asks the
 * Drive file who may play and download it. A reader without access is told so and nothing more.
 */

export default function RecordingFile({ file, back }: FileViewProps) {
  return <RecordingReader file={file} back={back}/>;
}

export function MinutesSource({ summary, item, revision, evidence }: { summary: string; item: number; revision?: number; evidence?: number }) {
  const t = useT();
  const notes = useRecordingResult<MeetingSummary>("minutes.summary.get", "summary", summary);
  const source = useRecordingResult<Transcript>("transcription.transcript.get", "transcript", notes.result?.transcriptRef.id, notes.result?.sourceRevision);
  if (notes.problem || source.problem) return <p role="alert">{t("meet.minutes.unavailable")}</p>;
  if (!notes.result || !source.result) return <p role="status">{t("meet.recordingFile.loading")}</p>;
  const point = notes.result.structuredResult[item];
  const segment = evidence === undefined ? undefined : point?.evidence[evidence]?.segmentId;
  if (!point || (evidence !== undefined && !segment) || (revision !== undefined && notes.result.revision !== revision) || !source.result.recordingRef) return <p role="alert">{t("meet.minutes.unavailable")}</p>;
  return <RecordingReader file={{ id: source.result.recordingRef.id, name: t("meet.minutes.title") }}
    back={point.todo ? `#/calendar/tasks/item/${encodeURIComponent(point.todo)}` : point.kind === "action" ? "#/calendar/tasks" : "#/meet"}
    target={{ transcript: source.result, summary, item, revision, segment }}/>;
}

export function TranscriptSource({ transcript, segment, revision }: { transcript: string; segment: string | null; revision: number }) {
  const t = useT();
  const source = useRecordingResult<Transcript>("transcription.transcript.get", "transcript", transcript);
  if (source.problem) return <p role="alert">{t("meet.transcript.citationUnavailable")}</p>;
  if (!source.result) return <p role="status">{t("meet.recordingFile.loading")}</p>;
  const passage = source.result.segments.find(item => item.segmentId === segment);
  if (!passage || source.result.revision !== revision || source.result.state !== "ready" || !source.result.recordingRef) return <p role="alert">{t("meet.transcript.citationUnavailable")}</p>;
  return <RecordingReader file={{ id: source.result.recordingRef.id, name: t("meet.transcript.title") }} back="#/meet" target={{ passage }}/>;
}

function RecordingReader({ file, back, target }: { file: { id: string; name: string }; back: string; target?: CitedMinutes | CitedSpeech }) {
  const t = useT();
  const locale = useLocale();
  const [found, setFound] = useState<{ recording?: RecordingView; problem?: string }>();
  useEffect(() => {
    let live = true;
    void callCapability<RecordingView>("recording.recording.get", { recording: file.id })
      .then((recording) => { if (live) setFound({ recording }); }, (error: unknown) => { if (live) setFound({ problem: errorText(error) }); });
    return () => { live = false; };
  }, [file.id]);
  const recording = found?.recording?.id === file.id ? found.recording : undefined;
  return <div className="ph mr-file">
    <ProductBar app={appById("meet")!}/>
    <main className="mr-file-body">
      <div className="mr-file-head">
        <a className="mr-file-back" href={back} aria-label={t("meet.recordingFile.back")} title={t("meet.recordingFile.back")}><ArrowLeft size={20}/></a>
        <h1>{file.name}</h1>
      </div>
      {!found && <p role="status">{t("meet.recordingFile.loading")}</p>}
      {found?.problem && <p role="alert" className="mr-problem">{found.problem}</p>}
      {recording && <>
        <p className="mr-when">{new Date(recording.timeline.startedAt).toLocaleString(locale)}</p>
        <p className={`mr-state mr-state-${recording.state}`}>{t(`meet.recording.state.${recording.state}`)}</p>
        {recording.state === "partial" && <p className="mr-note">{t("meet.recording.partial")}</p>}
        <RecordingPlayback key={recording.id + ":" + recording.revision} recording={recording} target={target}/>
      </>}
    </main>
  </div>;
}
