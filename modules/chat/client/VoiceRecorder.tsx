import { VOICE_AUDIO } from "@open-workspace/core/voice";
import { useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { CirclePause, Mic, Play, RotateCcw, Send, Settings, Stop, Trash2 } from "@open-workspace/client-core/ui/icons";
import { openMicrophone, type Microphone } from "@open-workspace/client-core/voice/capture";
import { useEffect, useRef, useState, type ReactNode } from "react";
import type { VoiceDraft } from "./api";
import { Bars } from "./Message";
import { barsOf, clock, RECORDING_TYPE, wavOf } from "./recording";

/*
 * The composer's microphone when the person chose to send voice messages (V3; VOI-033, VOI-034): record with a meter
 * and a timer, listen, record again or delete, and send. It records with the capture the shared voice input uses, so
 * the microphone, its permission and its failures are the same; nothing reaches the server until Send. On a phone the
 * gestures are the voice input's: hold and release sends, a slide away deletes, a slide up locks (VOI-012).
 *
 * A chunk of its own, fetched when a composer shows it (VOI-053).
 */

type Phase = "starting" | "recording" | "recorded" | "sending";
interface Clip { id: string; bytes: Uint8Array; seconds: number; waveform: number[]; url: string }

/** How far a finger slides to delete (left) or to lock (up), and how long a press is a hold: the voice input's own. */
const SLIDE = 55;
const HOLD_MS = 320;

const base64 = (bytes: Uint8Array) => new Promise<string>((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve(String(reader.result).split(",")[1] ?? "");
  reader.onerror = () => reject(reader.error ?? new Error("The recording could not be read."));
  reader.readAsDataURL(new Blob([bytes as BlobPart]));
});

export interface VoiceRecorderProps {
  /** The longest recording, in seconds: reached, it stops and waits to be heard or sent. */
  maxSeconds: number;
  onSend(clip: VoiceDraft, id: string): Promise<void>;
  /** The composer's own choices for the microphone's menu. */
  children?: ReactNode;
}

export function VoiceRecorder({ maxSeconds, onSend, children }: VoiceRecorderProps) {
  const t = useT();
  const [phase, setPhase] = useState<Phase>();
  const [status, setStatus] = useState("");
  const [seconds, setSeconds] = useState(0);
  const [level, setLevel] = useState(0);
  const [clip, setClip] = useState<Clip>();
  const [playing, setPlaying] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const player = useRef<HTMLAudioElement>(null);
  const capture = useRef<{ lifetime: AbortController; frames: ArrayBuffer[]; levels: number[]; bytes: number; microphone?: Microphone; then?: "review" | "send" | "limit"; ending?: boolean }>(undefined);
  const kept = useRef<Clip | undefined>(undefined);
  const gesture = useRef<{ x: number; y: number; at: number } | undefined>(undefined);
  const suppressClick = useRef(false);
  const send = useRef(onSend);
  send.current = onSend;

  function forget() {
    if (kept.current) URL.revokeObjectURL(kept.current.url);
    kept.current = undefined;
    setClip(undefined);
    setPlaying(false);
  }
  function reset() {
    capture.current = undefined;
    forget();
    setPhase(undefined);
    setSeconds(0);
    setLevel(0);
  }
  // Leaving the composer lets go of the microphone and of what was recorded.
  useEffect(() => () => { capture.current?.lifetime.abort(); if (kept.current) URL.revokeObjectURL(kept.current.url); }, []);

  /** Opens the microphone and records. `afresh` after a recording was given up for another, whose state is not applied yet. */
  function start(afresh = false) {
    if (phase && !afresh) return;
    const own = { lifetime: new AbortController(), frames: [] as ArrayBuffer[], levels: [] as number[], bytes: 0 } as NonNullable<typeof capture.current>;
    capture.current = own;
    setPhase("starting");
    setStatus(t("chat.voice.starting"));
    openMicrophone(own.lifetime.signal, (frame) => {
      if (capture.current !== own) return;
      // What is past the longest recording is not kept; the recording ends there (VOI-008).
      if (own.bytes >= maxSeconds * VOICE_AUDIO.bytesPerSecond) return;
      own.frames.push(frame.pcm);
      own.levels.push(frame.level);
      own.bytes += frame.pcm.byteLength;
      setSeconds(own.bytes / VOICE_AUDIO.bytesPerSecond);
      setLevel(frame.level);
      if (own.bytes >= maxSeconds * VOICE_AUDIO.bytesPerSecond) void finish("limit");
    }, () => {
      if (capture.current !== own || own.ending) return;
      // The microphone went away: what was recorded until then stays, to be heard or sent.
      void finish("review").then(() => { if (!kept.current) setStatus(t("chat.voice.interrupted")); });
    }).then((microphone) => {
      if (capture.current !== own) { microphone.cancel(); return; }
      own.microphone = microphone;
      setPhase("recording");
      setStatus(t("chat.voice.recording"));
      if (own.then) void finish(own.then);
    }, (error: unknown) => {
      if (capture.current !== own) return;
      reset();
      const name = error instanceof DOMException ? error.name : "";
      setStatus(name === "NotAllowedError" || name === "SecurityError" ? t("chat.voice.permission") : t("chat.voice.noMicrophone"));
    });
  }

  /** Ends the recording: to be heard first, or sent at once. */
  async function finish(then: "review" | "send" | "limit") {
    const own = capture.current;
    if (!own || own.ending) return;
    // Asked before the microphone opened: it ends as soon as it has.
    if (!own.microphone) { own.then = then; return; }
    own.ending = true;
    await own.microphone.finish();
    if (capture.current !== own) return;
    if (!own.bytes) { reset(); setStatus(t("chat.voice.nothing")); return; }
    const bytes = wavOf(own.frames, VOICE_AUDIO.sampleRate);
    const made: Clip = { id: crypto.randomUUID(), bytes, seconds: own.bytes / VOICE_AUDIO.bytesPerSecond, waveform: barsOf(own.levels), url: URL.createObjectURL(new Blob([bytes as BlobPart], { type: RECORDING_TYPE })) };
    capture.current = undefined;
    kept.current = made;
    setClip(made);
    setSeconds(made.seconds);
    if (then === "send") return deliver(made);
    setPhase("recorded");
    setStatus(then === "limit" ? t("chat.voice.limit", { minutes: Math.max(1, Math.round(maxSeconds / 60)) }) : t("chat.voice.recorded"));
  }

  async function deliver(made = kept.current) {
    if (!made) return;
    player.current?.pause();
    setPhase("sending");
    setStatus(t("chat.voice.sending"));
    try {
      await send.current({ audio: await base64(made.bytes), mediaType: RECORDING_TYPE, seconds: Math.round(made.seconds * 10) / 10, waveform: made.waveform }, made.id);
      if (!root.current) return;
      reset();
      setStatus(t("chat.voice.sent"));
    } catch (failure) {
      if (!root.current) return;
      // Refused or not delivered: the recording stays, to be sent again or deleted.
      setPhase("recorded");
      setStatus(errorText(failure));
    }
  }

  function discard() {
    if (!phase || phase === "sending") return;
    capture.current?.lifetime.abort();
    reset();
    setStatus(t("chat.voice.deleted"));
  }
  function again() {
    capture.current?.lifetime.abort();
    capture.current = undefined;
    forget();
    setSeconds(0);
    start(true);
  }
  async function toggle() {
    const audio = player.current;
    if (!audio) return;
    if (audio.paused) await audio.play().catch(() => setStatus(t("chat.voice.cannotPlay")));
    else audio.pause();
  }

  const recording = phase === "starting" || phase === "recording";
  const label = recording ? t("chat.voice.stop") : t("chat.voice.record");
  return <div ref={root} className="ch-rec" data-phase={phase ?? "idle"}
    onKeyDown={(event) => { if (event.key === "Escape" && phase && phase !== "sending") { event.preventDefault(); event.stopPropagation(); discard(); } }}>
    {(!phase || recording) && <button type="button" className="ch-rec-mic" aria-label={label} title={label} aria-pressed={recording}
      onPointerDown={(event) => {
        if (event.pointerType !== "touch") { suppressClick.current = false; return; }
        if (phase) return;
        gesture.current = { x: event.clientX, y: event.clientY, at: performance.now() };
        event.currentTarget.setPointerCapture(event.pointerId);
        suppressClick.current = true;
        start();
      }}
      onPointerMove={(event) => {
        const held = gesture.current;
        if (!held) return;
        if (held.x - event.clientX >= SLIDE) { gesture.current = undefined; discard(); }
        // Locked: letting go no longer ends it, Stop and Send do.
        else if (held.y - event.clientY >= SLIDE) gesture.current = undefined;
      }}
      onPointerUp={() => {
        const held = gesture.current;
        gesture.current = undefined;
        setTimeout(() => { suppressClick.current = false; }, 0);
        if (held && performance.now() - held.at >= HOLD_MS) void finish("send");
      }}
      onPointerCancel={() => { if (gesture.current) discard(); gesture.current = undefined; suppressClick.current = false; }}
      // A finger held on the microphone records; it does not ask for a menu.
      onContextMenu={(event) => { if (gesture.current) event.preventDefault(); }}
      onClick={() => {
        if (suppressClick.current) { suppressClick.current = false; return; }
        if (recording) void finish("review"); else start();
      }}><Mic aria-hidden="true" size={22} filled={recording}/></button>}
    {!phase && children && <details className="ch-rec-settings">
      <summary aria-label={t("chat.voice.settings")} title={t("chat.voice.settings")}><Settings aria-hidden="true" size={18}/></summary>
      <div>{children}</div>
    </details>}
    {recording && <>
      <span className="ch-rec-meter" aria-hidden="true"><i style={{ transform: `scaleY(${Math.min(1, .15 + level * 5)})` }}/></span>
      <span className="ch-rec-time" aria-hidden="true">{clock(seconds)}</span>
      <button type="button" aria-label={t("chat.voice.delete")} title={t("chat.voice.delete")} onClick={discard}><Trash2 aria-hidden="true" size={18}/></button>
      <button type="button" aria-label={t("chat.voice.review")} title={t("chat.voice.review")} onClick={() => void finish("review")}><Stop aria-hidden="true" size={20}/></button>
      <button type="button" className="ch-rec-send" aria-label={t("chat.voice.send")} title={t("chat.voice.send")} onClick={() => void finish("send")}><Send aria-hidden="true" size={20}/></button>
    </>}
    {clip && (phase === "recorded" || phase === "sending") && <>
      <audio ref={player} src={clip.url} preload="auto" onPlay={() => setPlaying(true)} onPause={() => setPlaying(false)} onEnded={() => setPlaying(false)}/>
      <button type="button" aria-label={playing ? t("chat.voice.pause") : t("chat.voice.listen")} title={playing ? t("chat.voice.pause") : t("chat.voice.listen")} aria-pressed={playing}
        onClick={() => void toggle()}>{playing ? <CirclePause aria-hidden="true" size={22}/> : <Play aria-hidden="true" size={22}/>}</button>
      <Bars values={clip.waveform}/>
      <span className="ch-rec-time">{clock(clip.seconds)}</span>
      <button type="button" disabled={phase === "sending"} aria-label={t("chat.voice.again")} title={t("chat.voice.again")} onClick={again}><RotateCcw aria-hidden="true" size={18}/></button>
      <button type="button" disabled={phase === "sending"} aria-label={t("chat.voice.delete")} title={t("chat.voice.delete")} onClick={discard}><Trash2 aria-hidden="true" size={18}/></button>
      <button type="button" className="ch-rec-send" disabled={phase === "sending"} aria-label={t("chat.voice.send")} title={t("chat.voice.send")} onClick={() => void deliver()}><Send aria-hidden="true" size={20}/></button>
    </>}
    <span className="ch-rec-status" role="status" aria-live="polite" aria-atomic="true">{status}</span>
  </div>;
}

export default VoiceRecorder;
