import { useEffect, useRef, useState } from "react";
import { useT } from "@open-workspace/client-core/i18n";
import { CAMERA_BITS, startRecording, type ActiveRecording, type Recording } from "@open-workspace/client-core/recorder";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { Pause, Play, StopCircle, X } from "@open-workspace/client-core/ui/icons";
import { clock } from "./capture-recording";

/*
 * A video message (CHAT-166), as Google Chat records one: the sender's camera and microphone, a countdown, the time
 * against the limit, Pause and Stop; then the recording played back, with Re-record and Send. Nothing is sent until the
 * person presses Send. The recording is made by client-core's recorder (scripts/capture.mjs refuses any other).
 */

const COUNTDOWN = 3;

type Phase =
  | { at: "opening" }
  | { at: "ready" }
  | { at: "countdown"; left: number }
  | { at: "recording"; seconds: number; paused: boolean }
  | { at: "review"; recording: Recording; url: string; atLimit: boolean }
  | { at: "sending"; recording: Recording; url: string }
  | { at: "failed"; problem: "denied" | "noCamera" | "busy" | "failed" };

export function VideoMessage({ maxSeconds, onSend, onClose }: {
  maxSeconds: number;
  /** Uploads the recording and sends the message; rejects with what went wrong. */
  onSend(recording: Recording): Promise<void>;
  onClose(): void;
}) {
  const t = useT();
  const [phase, setPhase] = useState<Phase>({ at: "opening" });
  const [camera, setCamera] = useState<MediaStream>();
  const [attempt, setAttempt] = useState(0);
  const [problem, setProblem] = useState<string>();
  const preview = useRef<HTMLVideoElement>(null);
  const active = useRef<ActiveRecording | undefined>(undefined);
  const timer = useRef<number | undefined>(undefined);

  // The camera and the microphone, opened by the person's own act of choosing Video message; again for a re-record.
  useEffect(() => {
    let live = true;
    let opened: MediaStream | undefined;
    setPhase({ at: "opening" });
    if (!navigator.mediaDevices?.getUserMedia) { setPhase({ at: "failed", problem: "noCamera" }); return; }
    async function open() {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { width: { ideal: 1280 }, height: { ideal: 720 }, facingMode: "user" },
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      opened = stream;
      if (!live) { stream.getTracks().forEach((track) => track.stop()); return; }
      setCamera(stream);
      setPhase({ at: "ready" });
    }
    void open().catch((error: unknown) => {
      if (!live) return;
      const name = (error as DOMException)?.name;
      if (name === "NotAllowedError" || name === "SecurityError") setPhase({ at: "failed", problem: "denied" });
      else if (name === "NotReadableError" || name === "AbortError") setPhase({ at: "failed", problem: "busy" });
      else setPhase({ at: "failed", problem: "noCamera" });
    });
    return () => { live = false; opened?.getTracks().forEach((track) => track.stop()); };
    // Only a re-record opens the camera again: `t` changes with every drawing and must not close it.
  }, [attempt]);
  useEffect(() => { if (preview.current && camera) { preview.current.srcObject = camera; void preview.current.play().catch(() => {}); } }, [camera, phase.at]);
  // Whatever is open is closed with the dialog; a recording under way is thrown away.
  useEffect(() => () => { window.clearInterval(timer.current); active.current?.discard(); }, []);
  // The playback address lives as long as its recording is the one under review, and no longer than the dialog.
  const shown = phase.at === "review" || phase.at === "sending" ? phase.url : undefined;
  useEffect(() => (shown ? () => URL.revokeObjectURL(shown) : undefined), [shown]);

  function begin() {
    if (!camera) return;
    let left = COUNTDOWN;
    setPhase({ at: "countdown", left });
    timer.current = window.setInterval(() => {
      left -= 1;
      if (left > 0) { setPhase({ at: "countdown", left }); return; }
      window.clearInterval(timer.current);
      const recorder = startRecording(camera, [], {
        maxSeconds, videoBitsPerSecond: CAMERA_BITS,
        onTick: (seconds) => setPhase((now) => now.at === "recording" ? { ...now, seconds } : now),
      });
      active.current = recorder;
      setPhase({ at: "recording", seconds: 0, paused: false });
      void recorder.done.then((recording) => {
        if (active.current !== recorder) return;
        active.current = undefined;
        setCamera(undefined);
        if (!recording) { setPhase({ at: "failed", problem: "failed" }); return; }
        setPhase({ at: "review", recording, url: URL.createObjectURL(recording.blob), atLimit: recording.seconds >= maxSeconds });
      });
    }, 1000);
  }
  function cancelCountdown() { window.clearInterval(timer.current); setPhase({ at: "ready" }); }
  function again() { setProblem(undefined); setCamera(undefined); setAttempt((count) => count + 1); }
  async function send(recording: Recording, url: string) {
    setProblem(undefined);
    setPhase({ at: "sending", recording, url });
    try {
      await onSend(recording);
      onClose();
    } catch (failure) {
      setProblem(failure instanceof Error ? failure.message : String(failure));
      setPhase({ at: "review", recording, url, atLimit: recording.seconds >= maxSeconds });
    }
  }

  const time = phase.at === "recording" ? t("chat.capture.timer", { time: clock(phase.seconds), limit: clock(maxSeconds) }) : undefined;
  const reviewing = phase.at === "review" || phase.at === "sending" ? phase : undefined;
  return <div className="ch-video-backdrop" onKeyDown={(event) => { if (event.key === "Escape" && phase.at !== "sending") onClose(); }}>
    <div className="ch-video-dialog" role="dialog" aria-modal="true" aria-label={t("chat.video.title")} data-testid="chat-video-message">
      <header className="ch-video-head">
        <h2>{t("chat.video.title")}</h2>
        <button type="button" className="ch-capture-icon" aria-label={t("chat.capture.cancel")} title={t("chat.capture.cancel")} disabled={phase.at === "sending"} onClick={onClose}><X size={20}/></button>
      </header>
      <div className="ch-video-frame">
        {/* Two elements, not one: the camera's stream would stay on a reused element and hide the recording. */}
        {reviewing
          ? <video key="review" src={reviewing.url} controls playsInline preload="auto" aria-label={t("chat.video.review")}/>
          : <video key="camera" ref={preview} className="mirror" muted playsInline autoPlay aria-label={t("chat.video.camera")}/>}
        {phase.at === "countdown" && <span className="ch-capture-count big" aria-hidden="true">{phase.left}</span>}
        {phase.at === "opening" && <LoadingBar placement="overlay" label={t("chat.video.opening")}/>}
        {phase.at === "failed" && <p className="ch-video-note" role="alert">{t(`chat.video.${phase.problem}`)}</p>}
      </div>
      <div className="ch-video-status">
        {phase.at === "recording" && <><span className="ch-capture-dot" aria-hidden="true"/><span className="ch-capture-time" role="timer" aria-label={time}>{time}</span></>}
        {phase.at === "countdown" && <span role="status">{t("chat.capture.countdown", { seconds: phase.left })}</span>}
        {reviewing && <span>{clock(reviewing.recording.seconds)}{phase.at === "review" && phase.atLimit ? ` · ${t("chat.capture.atLimit", { limit: clock(maxSeconds) })}` : ""}</span>}
        {problem && <span role="alert" className="ch-video-problem">{problem}</span>}
      </div>
      <footer className="ch-capture-panel ch-video-actions">
        {phase.at === "ready" && <>
          <button type="button" className="ch-capture-text" onClick={onClose}>{t("chat.capture.cancel")}</button>
          <button type="button" className="ch-capture-go" onClick={begin}>{t("chat.video.start")}</button>
        </>}
        {phase.at === "countdown" && <button type="button" className="ch-capture-text" onClick={cancelCountdown}>{t("chat.capture.cancel")}</button>}
        {phase.at === "recording" && <>
          {phase.paused
            ? <button type="button" className="ch-capture-icon" aria-label={t("chat.capture.resume")} title={t("chat.capture.resume")} onClick={() => { active.current?.resume(); setPhase({ ...phase, paused: false }); }}><Play size={20}/></button>
            : <button type="button" className="ch-capture-icon" aria-label={t("chat.capture.pause")} title={t("chat.capture.pause")} onClick={() => { active.current?.pause(); setPhase({ ...phase, paused: true }); }}><Pause size={20}/></button>}
          <span className="ch-grow"/>
          <button type="button" className="ch-capture-go ch-capture-stop" onClick={() => void active.current?.stop()}><StopCircle size={18}/>{t("chat.capture.stop")}</button>
        </>}
        {reviewing && <>
          <button type="button" className="ch-capture-text" disabled={phase.at === "sending"} onClick={onClose}>{t("chat.capture.discard")}</button>
          <button type="button" className="ch-capture-outlined" disabled={phase.at === "sending"} onClick={again}>{t("chat.capture.rerecord")}</button>
          <button type="button" className="ch-capture-go" disabled={phase.at === "sending"} onClick={() => void send(reviewing.recording, reviewing.url)}>{t(phase.at === "sending" ? "chat.video.sending" : "chat.video.send")}</button>
        </>}
        {phase.at === "failed" && <>
          <button type="button" className="ch-capture-text" onClick={onClose}>{t("chat.capture.cancel")}</button>
          <button type="button" className="ch-capture-outlined" onClick={again}>{t("chat.video.tryAgain")}</button>
        </>}
      </footer>
    </div>
  </div>;
}
