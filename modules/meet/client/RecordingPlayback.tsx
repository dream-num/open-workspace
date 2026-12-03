import { lazy, Suspense, useMemo, useState } from "react";
import type { RecordingView, Transcript, TranscriptSegment } from "@open-workspace/core/call-artifacts";
import { RecordingPlayer, type RecordingPosition } from "./RecordingPlayer";
import { useT } from "@open-workspace/client-core/i18n";
import { passageTarget, replayClocks } from "./recording-timeline";

const RecordingTranscript = lazy(() => import("./RecordingTranscript").then(module => ({ default: module.RecordingTranscript })));
const RecordingMinutes = lazy(() => import("./RecordingMinutes").then(module => ({ default: module.RecordingMinutes })));
export interface CitedSpeech { passage: TranscriptSegment }
export interface CitedMinutes { transcript: Transcript; summary: string; item: number; revision?: number; segment?: string }

/** Meet details and the Drive reader share the same player and clock. A minutes citation always opens its source. */
export function RecordingPlayback({ recording, compact = false, target }: { recording: RecordingView; compact?: boolean; target?: CitedMinutes | CitedSpeech }) {
  const t = useT();
  const clocks = useMemo(() => replayClocks(recording), [recording]);
  const [position, setPosition] = useState<RecordingPosition>();
  const [media, setMedia] = useState<HTMLMediaElement | null>(null);
  function play(object: string, seconds?: number) {
    if (recording.objects.some(item => item.name === object)) setPosition({ object, seconds });
  }
  const passage = target && "passage" in target ? target.passage : undefined;
  const original = passage && passageTarget(clocks, passage);
  const playable = recording.objects.length > 0 && (recording.state === "ready" || recording.state === "partial");
  if (!playable && !target) return null;
  return <div className="mr-replay">
    <div className="mr-replay-player"><RecordingPlayer recording={recording} clocks={clocks} position={position} onSelect={play} onMedia={setMedia} preload={compact ? "none" : "metadata"}/></div>
    {passage && <section className="mr-transcript" aria-label={t("meet.transcript.title")}>
      <p lang={passage.language}>{passage.text}</p>
      <button type="button" disabled={!original} onClick={() => { if (original) play(original.object, original.seconds); }}>{t("meet.transcript.playOriginal")}</button>
    </section>}
    <Suspense fallback={null}>{target && "summary" in target ? <RecordingMinutes transcript={target.transcript} recording={recording} clocks={clocks} play={play} target={target}/>
      : !target && <RecordingTranscript recording={recording} clocks={clocks} media={media} play={play} compact={compact}/>}</Suspense>
  </div>;
}
