import { useEffect, useRef, useState } from "react";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { PersonName } from "@open-workspace/client-core/people/PersonCard";
import { serverStatus } from "@open-workspace/client-core/server";
import { download, errorText } from "@open-workspace/client-core/shell";
import type { RecordingView, Transcript } from "@open-workspace/core/call-artifacts";

import { RecordingMinutes, RecordingTime } from "./RecordingMinutes";
import { TranscriptPassage } from "./TranscriptPassage";
import { useRecordingResult } from "./recording-result";

export function RecordingTranscript({ recording, play }: { recording: RecordingView; play(track: string, seconds: number): void }) {
  const t = useT();
  const [installed, setInstalled] = useState(false), [loaded, setLoaded] = useState(false);
  const [id, setId] = useState<string>();
  const [revision, setRevision] = useState<number>();
  const { result, problem: readProblem, refresh } = useRecordingResult<Transcript>("transcription.transcript.get", "transcript", id, revision);
  const [problem, setProblem] = useState<string>(), [pending, setPending] = useState(false);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    let live = true;
    void serverStatus().then(async status => {
      if (!live || !status?.modules || !("transcription" in status.modules)) return;
      const found = await callCapability<{ transcript?: string }>("transcription.transcript.find", { recording: recording.id, sourceRevision: recording.revision });
      if (live) { setInstalled(true); setId(found.transcript); setLoaded(true); }
    }).catch(() => { /* An unavailable optional module contributes no reader. */ });
    return () => { live = mounted.current = false; };
  }, [recording.id, recording.revision]);
  async function request() {
    setPending(true); setProblem(undefined);
    try {
      const created = await callCapability<{ transcript: string }>("transcription.transcript.create", { recording: recording.id });
      if (mounted.current) setId(created.transcript);
    } catch (error) { if (mounted.current) setProblem(errorText(error)); }
    finally { if (mounted.current) setPending(false); }
  }
  async function exportSubtitles() {
    if (!result?.you?.export) return;
    setPending(true); setProblem(undefined);
    try {
      const file = await callCapability<{ webvtt: string }>("transcription.transcript.export", { transcript: result.id, expectedRevision: result.revision });
      if (mounted.current) download(new Blob([file.webvtt], { type: "text/vtt;charset=utf-8" }), "meeting-transcript.vtt");
    } catch (error) { if (mounted.current) setProblem(errorText(error)); }
    finally { if (mounted.current) setPending(false); }
  }
  if (!installed || !loaded || (!id && !["owner", "manager", "editor"].includes(recording.you.role ?? ""))) return null;
  return <><section aria-label={t("meet.transcript.title")} className="mr-transcript">
    <h2>{t("meet.transcript.title")}</h2>
    {!id && <>
      <p>{t("meet.transcript.destination")}</p>
      <button disabled={pending} type="button" onClick={() => void request()}>{t("meet.transcript.generate")}</button>
    </>}
    {(problem || readProblem) && <p role="alert">{problem || readProblem}</p>}
    {result && <>
      <p role="status">{t(`meet.transcript.state.${result.state}`)}</p>
      {result.state === "ready" && result.originalRevision !== undefined && result.latestRevision !== undefined && <>
        <p>{result.revision === result.originalRevision ? t("meet.transcript.original") : t("meet.transcript.version", { revision: result.revision })}
          {result.edited && <> · {t("meet.transcript.editedBy")} <PersonName id={result.edited.by}/></>}</p>
        {result.revision < result.latestRevision && <p role="status">{t("meet.transcript.older")}</p>}
        {result.revision > result.originalRevision && <button type="button" disabled={pending} onClick={() => setRevision(result.revision - 1)}>{t("meet.transcript.previous")}</button>}
        {result.revision < result.latestRevision && <button type="button" disabled={pending} onClick={() => setRevision(result.revision + 1 === result.latestRevision ? undefined : result.revision + 1)}>{t("meet.transcript.next")}</button>}
      </>}
      {result.segments.length > 0 && <ol>{result.segments.map(segment =>
        <li key={segment.segmentId}>
          <RecordingTime segment={segment} recording={recording} play={play}/>{" "}
          <span>{t("meet.transcript.endpoint", { endpoint: segment.speaker.endpointId ?? segment.sourceTrack })}</span>
          <TranscriptPassage key={result.revision} transcript={result.id} revision={result.revision} segment={segment} writable={Boolean(result.you?.edit)} refresh={refresh}/>
        </li>)}</ol>}
      {result.you?.export && <button type="button" disabled={pending} onClick={() => void exportSubtitles()}>{t("meet.transcript.download")}</button>}
      {result.state === "ready" && !result.segments.length && <p>{t("meet.transcript.silence")}</p>}
    </>}
  </section>
    {result?.state === "ready" && <RecordingMinutes key={result.id + ":" + result.revision} transcript={result} recording={recording} play={play}/>}
  </>;
}
