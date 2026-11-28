import { useEffect, useRef, useState } from "react";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { serverStatus } from "@open-workspace/client-core/server";
import { errorText } from "@open-workspace/client-core/shell";
import type { MeetingSummary, RecordingView, Transcript, TranscriptSegment } from "@open-workspace/core/call-artifacts";
import { useRecordingResult } from "./recording-result";

export function RecordingTime({ segment, recording, play }: {
  segment: TranscriptSegment; recording: RecordingView; play(track: string, seconds: number): void;
}) {
  const locale = useLocale(), track = recording.tracks.find(entry => entry.id === segment.sourceTrack);
  const start = track?.segments[0]?.startMs, at = Math.floor(segment.startMs / 1000);
  const second = new Intl.NumberFormat(locale, { minimumIntegerDigits: 2, useGrouping: false }).format(at % 60);
  return <button type="button" disabled={!track?.object || start === undefined} onClick={() => {
    if (start !== undefined) play(segment.sourceTrack, (segment.startMs - start) / 1000);
  }}>{Math.floor(at / 60).toLocaleString(locale)}:{second}</button>;
}

export function RecordingMinutes({ transcript, recording, play }: {
  transcript: Transcript; recording: RecordingView; play(track: string, seconds: number): void;
}) {
  const t = useT(), mounted = useRef(false);
  const [available, setAvailable] = useState(false), [id, setId] = useState<string>();
  const [pending, setPending] = useState(false), [problem, setProblem] = useState<string>();
  const read = useRecordingResult<MeetingSummary>("minutes.summary.get", "summary", id);
  useEffect(() => {
    let live = true;
    mounted.current = true;
    void serverStatus().then(async status => {
      if (!live || !status?.modules || !("minutes" in status.modules)) return;
      const found = await callCapability<{ summary?: string; canGenerate?: boolean }>("minutes.summary.find", { transcript: transcript.id });
      if (live) { setId(found.summary); setAvailable(Boolean(found.summary || found.canGenerate)); }
    }).catch(() => { /* An unavailable optional module contributes no reader. */ });
    return () => { live = mounted.current = false; };
  }, [transcript.id, transcript.revision]);
  async function generate() {
    setPending(true); setProblem(undefined);
    try {
      const created = await callCapability<{ summary: string }>("minutes.summary.generate", { transcript: transcript.id });
      if (mounted.current) setId(created.summary);
    } catch (error) { if (mounted.current) setProblem(errorText(error)); }
    finally { if (mounted.current) setPending(false); }
  }
  if (!available) return null;
  const minutes = read.result;
  return <section aria-label={t("meet.minutes.title")} className="mr-transcript">
    <h2>{t("meet.minutes.title")}</h2>
    {!id && <><p>{t("meet.minutes.destination")}</p>
      <button type="button" disabled={pending} onClick={() => void generate()}>{t("meet.minutes.generate")}</button></>}
    {(problem || read.problem) && <p role="alert">{problem || read.problem}</p>}
    {minutes && <>
      <p role="status">{t(`meet.minutes.state.${minutes.state}`)}</p>
      {minutes.state === "ready" && (minutes.structuredResult.length ? <ol>{minutes.structuredResult.map((item, index) =>
        <li key={index}><strong>{t(`meet.minutes.kind.${item.kind}`)}</strong><p>{item.text}</p>
          {item.evidence.map(cite => {
            const segment = transcript.segments.find(entry => entry.segmentId === cite.segmentId);
            if (!segment || cite.transcriptRevision !== transcript.revision || segment.startMs !== cite.startMs || segment.endMs !== cite.endMs) return null;
            return <RecordingTime key={cite.segmentId} segment={segment} recording={recording} play={play}/>;
          })}
        </li>)}</ol> : <p>{t("meet.minutes.empty")}</p>)}
    </>}
  </section>;
}
