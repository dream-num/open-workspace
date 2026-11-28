import { useEffect, useRef, useState } from "react";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { serverStatus } from "@open-workspace/client-core/server";
import { errorText } from "@open-workspace/client-core/shell";
import type { RecordingView, Transcript } from "@open-workspace/core/call-artifacts";

export function RecordingTranscript({ recording, play }: { recording: RecordingView; play(track: string, seconds: number): void }) {
  const t = useT(), locale = useLocale();
  const [installed, setInstalled] = useState(false), [loaded, setLoaded] = useState(false);
  const [id, setId] = useState<string>(), [result, setResult] = useState<Transcript>();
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
  useEffect(() => {
    if (!id) return;
    let live = true, timer: ReturnType<typeof setTimeout>;
    async function read() {
      try {
        const next = await callCapability<Transcript>("transcription.transcript.get", { transcript: id });
        if (!live) return;
        setResult(next);
        if (next.state === "queued" || next.state === "running") timer = setTimeout(() => void read(), 1000);
      } catch (error) { if (live) { setResult(undefined); setProblem(errorText(error)); } }
    }
    void read();
    return () => { live = false; clearTimeout(timer); };
  }, [id]);
  async function request() {
    setPending(true); setProblem(undefined);
    try {
      const created = await callCapability<{ transcript: string }>("transcription.transcript.create", { recording: recording.id });
      if (mounted.current) setId(created.transcript);
    } catch (error) { if (mounted.current) setProblem(errorText(error)); }
    finally { if (mounted.current) setPending(false); }
  }
  if (!installed || !loaded || (!id && !["owner", "manager", "editor"].includes(recording.you.role ?? ""))) return null;
  const seconds = new Intl.NumberFormat(locale, { minimumIntegerDigits: 2, useGrouping: false });
  return <section aria-label={t("meet.transcript.title")} className="mr-transcript">
    <h2>{t("meet.transcript.title")}</h2>
    {!id && <>
      <p>{t("meet.transcript.destination")}</p>
      <button disabled={pending} type="button" onClick={() => void request()}>{t("meet.transcript.generate")}</button>
    </>}
    {problem && <p role="alert">{problem}</p>}
    {result && <>
      <p role="status">{t(`meet.transcript.state.${result.state}`)}</p>
      {result.segments.length > 0 && <ol>{result.segments.map(segment => {
        const track = recording.tracks.find(entry => entry.id === segment.sourceTrack);
        const start = track?.segments[0]?.startMs;
        const at = Math.floor(segment.startMs / 1000);
        return <li key={segment.segmentId}>
          <button type="button" disabled={!track?.object || start === undefined} onClick={() => play(segment.sourceTrack, (segment.startMs - start!) / 1000)}>
            {Math.floor(at / 60).toLocaleString(locale)}:{seconds.format(at % 60)}
          </button>{" "}
          <span>{t("meet.transcript.endpoint", { endpoint: segment.speaker.endpointId ?? segment.sourceTrack })}</span>
          <p lang={segment.language}>{segment.text}</p>
        </li>;
      })}</ol>}
      {result.state === "ready" && !result.segments.length && <p>{t("meet.transcript.silence")}</p>}
    </>}
  </section>;
}
