import { useState } from "react";
import { callCapability, CapabilityRefusal } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { searchTranscript, type RecordingView, type Transcript, type TranscriptMatches } from "@open-workspace/core/call-artifacts";
import { RecordingTime } from "./RecordingMinutes";
import { TranscriptPassage } from "./TranscriptPassage";

export function TranscriptPassages({ transcript, recording, play, refresh }: {
  transcript: Transcript; recording: RecordingView; play(object: string, seconds: number): void; refresh(): void;
}) {
  const t = useT();
  const [query, setQuery] = useState(""), [page, setPage] = useState<(TranscriptMatches & { query: string })>();
  const [pending, setPending] = useState(false), [problem, setProblem] = useState<string>();
  async function find(words: string, cursor?: string) {
    if (!words.trim() || pending) return;
    setPending(true); setProblem(undefined);
    if (!cursor) setPage({ query: words, revision: transcript.revision, segments: [] });
    try {
      const next = await callCapability<TranscriptMatches>(searchTranscript.id, { transcript: transcript.id, revision: transcript.revision, query: words, cursor });
      setPage({ ...next, query: words, segments: cursor && page ? [...page.segments, ...next.segments] : next.segments });
    } catch (error) {
      setPage({ query: words, revision: transcript.revision, segments: [] }); setProblem(errorText(error));
      if (error instanceof CapabilityRefusal && ["forbidden", "not_found", "unauthenticated"].includes(error.code)) refresh();
    } finally { setPending(false); }
  }
  const segments = page ? page.segments : transcript.segments;
  return <>
    {transcript.state === "ready" && <form role="search" aria-label={t("meet.transcript.find")} onSubmit={event => { event.preventDefault(); void find(query); }}>
      <label>{t("meet.transcript.find")} <input type="search" maxLength={500} value={query} disabled={pending} onChange={event => setQuery(event.target.value)}/></label>
      <button type="submit" disabled={pending || !query.trim()}>{t("meet.transcript.search")}</button>
      {page && <button type="button" disabled={pending} onClick={() => { setPage(undefined); setProblem(undefined); setQuery(""); refresh(); }}>{t("meet.transcript.clearSearch")}</button>}
    </form>}
    {problem && <p role="alert">{problem}</p>}
    {page && !pending && !problem && !segments.length && <p role="status">{t("meet.transcript.noMatches")}</p>}
    {segments.length > 0 && <ol>{segments.map(segment =>
      <li key={segment.segmentId}>
        <RecordingTime segment={segment} recording={recording} play={play}/>{" "}
        <span>{t("meet.transcript.endpoint", { endpoint: segment.speaker.endpointId ?? segment.sourceTrack })}</span>
        <TranscriptPassage transcript={transcript.id} revision={transcript.revision} segment={segment} writable={Boolean(transcript.you?.edit)} refresh={refresh}/>
      </li>)}</ol>}
    {page?.nextCursor && <button type="button" disabled={pending} onClick={() => void find(page.query, page.nextCursor)}>{t("meet.transcript.moreMatches")}</button>}
  </>;
}
