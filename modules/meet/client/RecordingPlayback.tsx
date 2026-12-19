import { lazy, Suspense, useEffect, useMemo, useState } from "react";
import type { RecordingView, Transcript, TranscriptSegment } from "@open-workspace/core/call-artifacts";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { RecordingPlayer, type RecordingPosition } from "./RecordingPlayer";
import { useT } from "@open-workspace/client-core/i18n";
import { passageTarget, replayClocks } from "./recording-timeline";
import { TranscriptPassages } from "./TranscriptPassages";

const RecordingTranscript = lazy(() => import("./RecordingTranscript").then(module => ({ default: module.RecordingTranscript })));
const RecordingMinutes = lazy(() => import("./RecordingMinutes").then(module => ({ default: module.RecordingMinutes })));
export interface CitedSpeech {
  transcript?: Transcript;
  passage: TranscriptSegment;
  startMs?: number;
  status?: "exact" | "moved" | "changed_readonly";
}
export interface CitedMinutes { transcript: Transcript; summary: string; item: number; revision?: number; segment?: string }

/** Meet details and the Drive reader share the same player and clock. A minutes or transcript anchor always opens its source. */
export function RecordingPlayback({ recording, compact = false, target }: { recording: RecordingView; compact?: boolean; target?: CitedMinutes | CitedSpeech }) {
  const t = useT();
  const clocks = useMemo(() => replayClocks(recording), [recording]);
  const speech = target && "passage" in target ? target : undefined;
  const passage = speech?.passage;
  const original = useMemo(() => (passage ? passageTarget(clocks, passage) : undefined), [clocks, passage]);
  const hasSpeech = Boolean(speech && passage);
  const originalObject = original?.object;
  const originalSeconds = original?.seconds;
  const fallbackObject = recording.objects[0]?.name;
  const targetStartMs = speech?.startMs ?? passage?.startMs;
  const initialAnchorPosition = useMemo<RecordingPosition | undefined>(() => {
    if (!hasSpeech) return undefined;
    if (originalObject !== undefined) return { object: originalObject, seconds: originalSeconds, autoplay: false };
    if (!fallbackObject) return undefined;
    return { object: fallbackObject, seconds: Math.max(0, (targetStartMs ?? 0) / 1000), autoplay: false };
  }, [hasSpeech, originalObject, originalSeconds, fallbackObject, targetStartMs]);

  const [position, setPosition] = useState<RecordingPosition | undefined>(() => initialAnchorPosition);
  const [media, setMedia] = useState<HTMLMediaElement | null>(null);

  useEffect(() => {
    if (initialAnchorPosition) setPosition(initialAnchorPosition);
  }, [initialAnchorPosition]);

  function play(object: string, seconds?: number) {
    if (recording.objects.some(item => item.name === object)) setPosition({ object, seconds, autoplay: true });
  }
  const playable = recording.objects.length > 0 && (recording.state === "ready" || recording.state === "partial");
  if (!playable && !target) return null;
  const startMs = speech ? (speech.startMs ?? speech.passage.startMs) : undefined;
  return <div className="mr-replay">
    <div className="mr-replay-player"><RecordingPlayer recording={recording} clocks={clocks} position={position} onSelect={play} onMedia={setMedia} preload={compact ? "none" : "metadata"}/></div>
    {speech && passage && <section className="mr-transcript" aria-label={t("meet.transcript.title")} data-anchor-start-ms={String(startMs ?? 0)}>
      {speech.status === "moved" && <p role="status" className="mr-anchor-notice" data-anchor-status="moved">{t("meet.transcript.passageMoved")}</p>}
      {speech.status === "changed_readonly" && <p role="status" className="mr-anchor-notice" data-anchor-status="changed_readonly">{t("meet.transcript.passageChanged")}</p>}
      {speech.transcript ? (
        <TranscriptPassages
          key={speech.transcript.id + ":" + speech.transcript.revision + ":" + passage.segmentId}
          transcript={speech.transcript}
          clocks={clocks}
          media={media}
          play={play}
          refresh={() => {}}
          highlightedSegmentId={passage.segmentId}
        />
      ) : (
        <div data-segment-id={passage.segmentId} data-anchor-highlight="true">
          <p lang={passage.language}>{passage.text}</p>
          <button type="button" disabled={!original} onClick={() => { if (original) play(original.object, original.seconds); }}>{t("meet.transcript.playOriginal")}</button>
        </div>
      )}
    </section>}
    <Suspense fallback={<LoadingBar/>}>{target && "summary" in target ? <RecordingMinutes transcript={target.transcript} recording={recording} clocks={clocks} play={play} target={target}/>
      : !target && <RecordingTranscript recording={recording} clocks={clocks} media={media} play={play} compact={compact}/>}</Suspense>
  </div>;
}
